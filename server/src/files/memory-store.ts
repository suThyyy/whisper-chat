/*
 * In-memory FileStore/MaintenanceStore over the tables of an InMemoryMessageStore, with the same
 * semantics as the PostgreSQL store. Used by tests and local runs without a database.
 */
import type { InMemoryMessageStore } from '../messages/index.js';
import type { MemoryMessageRow } from '../messages/memory-store.js';
import type { MaintenanceStore, PurgeTarget } from '../jobs/store.js';
import {
  PURGED_ENVELOPE_KEY,
  type AttachmentRecord,
  type DownloadQuery,
  type FileStore,
  type ReservationLimits,
  type ReserveOutcome
} from './store.js';

const isExpired = (row: MemoryMessageRow, now: Date): boolean =>
  row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime();

const envelopeType = (row: MemoryMessageRow): string | null => {
  const parsed = JSON.parse(row.envelope) as { header?: { type?: unknown } };
  return typeof parsed.header?.type === 'string' ? parsed.header.type : null;
};

/** Message committed by the device that reserved the attachment, in the same chat. */
function boundMessage(messages: InMemoryMessageStore, record: AttachmentRecord): MemoryMessageRow | null {
  const row = messages.messages.get(record.messageId);
  return row && row.chatId === record.chatId && row.senderDeviceId === record.ownerDeviceId ? row : null;
}

export class InMemoryFileStore implements FileStore, MaintenanceStore {
  readonly attachments = new Map<string, AttachmentRecord>();

  constructor(private readonly messages: InMemoryMessageStore) {}

  async reserve(record: AttachmentRecord, limits: ReservationLimits): Promise<ReserveOutcome> {
    // No await below: the check and the insert run without interleaving.
    if (this.messages.messages.has(record.messageId)) return 'MESSAGE_EXISTS';
    let hourCount = 0;
    let dayBytes = 0;
    for (const a of this.attachments.values()) {
      if (a.ownerUserId !== record.ownerUserId) continue;
      if (a.createdAt.getTime() >= limits.hourStart.getTime()) hourCount += 1;
      if (a.createdAt.getTime() >= limits.dayStart.getTime()) dayBytes += a.expectedBytes;
      if (a.messageId === record.messageId && a.ownerDeviceId === record.ownerDeviceId && a.state !== 'DELETED') {
        return 'DUPLICATE';
      }
    }
    if (hourCount >= limits.maxReservationsPerHour) return 'RATE_LIMITED';
    if (dayBytes + record.expectedBytes > limits.maxBytesPerDay) return 'QUOTA_EXCEEDED';
    this.attachments.set(record.id, { ...record });
    return 'ok';
  }

  async findByUploadId(uploadId: string): Promise<AttachmentRecord | null> {
    for (const a of this.attachments.values()) if (a.uploadId === uploadId) return { ...a };
    return null;
  }

  async markUploaded(uploadId: string, actualBytes: number): Promise<boolean> {
    for (const a of this.attachments.values()) {
      if (a.uploadId !== uploadId) continue;
      if (a.state !== 'RESERVED') return false;
      a.state = 'UPLOADED';
      a.actualBytes = actualBytes;
      return true;
    }
    return false;
  }

  async markDeleted(attachmentId: string): Promise<void> {
    const a = this.attachments.get(attachmentId);
    if (a) a.state = 'DELETED';
  }

  async findDownloadable(query: DownloadQuery): Promise<AttachmentRecord | null> {
    const a = this.attachments.get(query.attachmentId);
    if (!a || (a.state !== 'UPLOADED' && a.state !== 'COMMITTED')) return null;
    const row = boundMessage(this.messages, a);
    if (!row || row.recalledAt !== null || isExpired(row, query.now)) return null;
    if (envelopeType(row) !== 'attachment') return null;
    if (this.messages.hidden.has(`${query.userId}:${row.id}`)) return null;
    if (!this.messages.recipients.some((r) => r.messageId === row.id && r.deviceId === query.deviceId)) return null;
    return { ...a };
  }

  // ------------------------------------------------------------ maintenance

  async listDeadAttachments(now: Date, limit: number): Promise<PurgeTarget[]> {
    const out: PurgeTarget[] = [];
    for (const a of this.attachments.values()) {
      if (out.length >= limit) break;
      if (a.state === 'DELETED') continue;
      const row = boundMessage(this.messages, a);
      if (row && (row.recalledAt !== null || isExpired(row, now))) out.push({ attachmentId: a.id, objectKey: a.objectKey });
    }
    return out;
  }

  async listOrphanAttachments(cutoff: Date, limit: number): Promise<PurgeTarget[]> {
    const out: PurgeTarget[] = [];
    for (const a of this.attachments.values()) {
      if (out.length >= limit) break;
      if (a.state !== 'RESERVED' && a.state !== 'UPLOADED') continue;
      if (a.createdAt.getTime() >= cutoff.getTime()) continue;
      if (a.state === 'UPLOADED' && boundMessage(this.messages, a)) continue;
      out.push({ attachmentId: a.id, objectKey: a.objectKey });
    }
    return out;
  }

  async markAttachmentDeleted(attachmentId: string): Promise<void> {
    await this.markDeleted(attachmentId);
  }

  async commitLinkedAttachments(): Promise<number> {
    let linked = 0;
    for (const a of this.attachments.values()) {
      if (a.state === 'UPLOADED' && boundMessage(this.messages, a)) {
        a.state = 'COMMITTED';
        linked += 1;
      }
    }
    return linked;
  }

  async purgeDeadEnvelopes(now: Date, limit: number): Promise<number> {
    let purged = 0;
    for (const row of this.messages.messages.values()) {
      if (purged >= limit) break;
      const reason = row.recalledAt !== null ? 'recalled' : isExpired(row, now) ? 'expired' : null;
      if (!reason) continue;
      if ((JSON.parse(row.envelope) as Record<string, unknown>)[PURGED_ENVELOPE_KEY] !== undefined) continue;
      row.envelope = JSON.stringify({ [PURGED_ENVELOPE_KEY]: reason });
      purged += 1;
    }
    return purged;
  }
}
