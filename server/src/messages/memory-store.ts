/*
 * In-memory MessageStore/OutboxStore with the same semantics as the PostgreSQL store.
 * Used by tests and by local runs without a database. Commits are serialized by a mutex,
 * which plays the role of the chat/device row locks.
 */
import { randomUUID } from 'node:crypto';
import type { Envelope } from '../crypto-verification/index.js';
import { sameRosterRevision } from '../crypto-verification/index.js';
import type { InboxEventRecord } from '../events/inbox.js';
import { PUSH_MESSAGE_JOB, type NewOutboxJob, type OutboxJobRecord, type OutboxStore } from '../events/outbox.js';
import type { RosterRevisionSource } from './ports.js';
import {
  idempotencyOutcome,
  inboxAudience,
  type CommitRequest,
  type CommitResult,
  type ExistingMessage,
  type HistoryQuery,
  type MessageQuery,
  type RecalledMessage,
  type MessageStore,
  type StoredMessage
} from './store.js';

export interface MemoryMessageRow {
  id: string;
  chatId: string;
  senderUserId: string;
  senderDeviceId: string;
  senderKeyVersion: number;
  senderCounter: bigint;
  seq: bigint;
  rosterRevision: unknown;
  rosterHash: string;
  /** JSON text, as a jsonb column would hold it. */
  envelope: string;
  envelopeHash: string;
  createdAt: Date;
  expiresAt: Date | null;
  recalledAt: Date | null;
  recalledByControlId: string | null;
  /** JSON text of the verified signed recall control. */
  recallControl: string | null;
}

export interface MemoryRecipientRow {
  messageId: string;
  deviceId: string;
  userId: string;
  keyVersion: number;
}

export interface MemoryDedupRow {
  deviceId: string;
  senderCounter: bigint;
  messageId: string;
  envelopeHash: string;
  acceptedAt: Date;
}

interface MemoryJobRow extends OutboxJobRecord {
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  availableAt: Date;
  leaseOwner: string | null;
  leaseUntil: Date | null;
  lastError: string | null;
}

export class InMemoryMessageStore implements MessageStore, OutboxStore {
  readonly messages = new Map<string, MemoryMessageRow>();
  readonly recipients: MemoryRecipientRow[] = [];
  readonly dedup: MemoryDedupRow[] = [];
  readonly inboxEvents: InboxEventRecord[] = [];
  readonly jobs: MemoryJobRow[] = [];
  readonly hidden = new Set<string>();
  private readonly nextSeq = new Map<string, bigint>();
  private nextCursor = 1n;
  private lock: Promise<void> = Promise.resolve();

  constructor(private readonly rosterRevisionSource: RosterRevisionSource) {}

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lock;
    let release: () => void = () => undefined;
    this.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async findMessage(messageId: string): Promise<ExistingMessage | null> {
    const row = this.messages.get(messageId);
    return row
      ? { chatId: row.chatId, senderDeviceId: row.senderDeviceId, envelopeHash: row.envelopeHash, seq: row.seq, createdAt: row.createdAt }
      : null;
  }

  commit(request: CommitRequest): Promise<CommitResult> {
    return this.exclusive(async () => {
      const { envelope, envelopeHash, now } = request;
      const { header } = envelope;

      const existing = await this.findMessage(header.messageId);
      if (existing) return idempotencyOutcome(envelope, envelopeHash, existing);

      const revision = await this.rosterRevisionSource(header.chatId);
      if (!revision) return { kind: 'conflict', code: 'NOT_FOUND' };
      if (!sameRosterRevision(revision, request.rosterRevision)) return { kind: 'conflict', code: 'ROSTER_CHANGED' };

      const counter = BigInt(header.senderCounter);
      let highWater = -1n;
      for (const row of this.dedup) {
        if (row.deviceId === header.senderDeviceId && row.senderCounter > highWater) highWater = row.senderCounter;
      }
      if (counter <= highWater) return { kind: 'conflict', code: 'COUNTER_REUSED' };

      const seq = this.nextSeq.get(header.chatId) ?? 1n;
      this.nextSeq.set(header.chatId, seq + 1n);

      this.messages.set(header.messageId, {
        id: header.messageId,
        chatId: header.chatId,
        senderUserId: header.senderUserId,
        senderDeviceId: header.senderDeviceId,
        senderKeyVersion: header.senderKeyVersion,
        senderCounter: counter,
        seq,
        rosterRevision: JSON.parse(JSON.stringify(header.rosterRevision)) as unknown,
        rosterHash: header.rosterHash,
        envelope: JSON.stringify(envelope),
        envelopeHash,
        createdAt: now,
        expiresAt: header.expiresAt === null ? null : new Date(header.expiresAt),
        recalledAt: null,
        recalledByControlId: null,
        recallControl: null
      });
      for (const r of envelope.recipients) {
        this.recipients.push({ messageId: header.messageId, deviceId: r.deviceId, userId: r.userId, keyVersion: r.keyVersion });
      }
      this.dedup.push({ deviceId: header.senderDeviceId, senderCounter: counter, messageId: header.messageId, envelopeHash, acceptedAt: now });

      const events = inboxAudience(envelope).map<InboxEventRecord>((deviceId) => {
        const event: InboxEventRecord = {
          id: randomUUID(),
          deviceId,
          cursor: this.nextCursor,
          kind: 'message',
          chatId: header.chatId,
          objectId: header.messageId,
          revision: 0,
          createdAt: now,
          expiresAt: request.inboxExpiresAt
        };
        this.nextCursor += 1n;
        this.inboxEvents.push(event);
        return event;
      });
      this.enqueue({
        kind: PUSH_MESSAGE_JOB,
        idempotencyKey: `${PUSH_MESSAGE_JOB}:${header.messageId}`,
        payload: { chatId: header.chatId, messageId: header.messageId }
      }, now);

      return {
        kind: 'created',
        receipt: {
          chatId: header.chatId,
          messageId: header.messageId,
          seq: seq.toString(),
          createdAt: now.getTime(),
          envelopeHash,
          idempotent: false
        },
        events
      };
    });
  }

  private isVisible(row: MemoryMessageRow, userId: string, deviceId: string, now: Date): boolean {
    if (row.recalledAt !== null) return false;
    if (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()) return false;
    if (this.hidden.has(`${userId}:${row.id}`)) return false;
    return this.recipients.some((r) => r.messageId === row.id && r.deviceId === deviceId);
  }

  private toStored(row: MemoryMessageRow): StoredMessage {
    return { seq: row.seq.toString(), createdAt: row.createdAt.getTime(), envelope: JSON.parse(row.envelope) as Envelope };
  }

  async listHistory(query: HistoryQuery): Promise<StoredMessage[]> {
    const rows = [...this.messages.values()]
      .filter((row) => row.chatId === query.chatId)
      .filter((row) => query.before === null || row.seq < query.before.seq)
      .filter((row) => this.isVisible(row, query.userId, query.deviceId, query.now))
      .sort((a, b) => (a.seq === b.seq ? 0 : a.seq > b.seq ? -1 : 1));
    return rows.slice(0, query.limit).map((row) => this.toStored(row));
  }

  async getVisibleMessage(query: MessageQuery): Promise<StoredMessage | null> {
    const row = this.messages.get(query.messageId);
    if (!row || row.chatId !== query.chatId || !this.isVisible(row, query.userId, query.deviceId, query.now)) return null;
    return this.toStored(row);
  }

  async getRecalledMessage(query: MessageQuery): Promise<RecalledMessage | null> {
    const row = this.messages.get(query.messageId);
    if (!row || row.chatId !== query.chatId || row.recalledAt === null || row.recallControl === null) return null;
    if (row.expiresAt !== null && row.expiresAt.getTime() <= query.now.getTime()) return null;
    if (this.hidden.has(`${query.userId}:${row.id}`)) return null;
    if (!this.recipients.some((r) => r.messageId === row.id && r.deviceId === query.deviceId)) return null;
    return {
      seq: row.seq.toString(),
      createdAt: row.createdAt.getTime(),
      recalledAt: row.recalledAt.getTime(),
      recallControl: JSON.parse(row.recallControl) as Record<string, unknown>
    };
  }

  /** Next durable inbox cursor (shared by message and control events). */
  allocateInboxCursor(): bigint {
    const cursor = this.nextCursor;
    this.nextCursor += 1n;
    return cursor;
  }

  async listInboxEvents(deviceId: string, after: bigint, limit: number, now: Date): Promise<InboxEventRecord[]> {
    return this.inboxEvents
      .filter((e) => e.deviceId === deviceId && e.cursor > after && e.expiresAt.getTime() > now.getTime())
      .sort((a, b) => (a.cursor === b.cursor ? 0 : a.cursor < b.cursor ? -1 : 1))
      .slice(0, limit);
  }

  async hasExpiredEventsAfter(deviceId: string, after: bigint, now: Date): Promise<boolean> {
    return this.inboxEvents.some((e) => e.deviceId === deviceId && e.cursor > after && e.expiresAt.getTime() <= now.getTime());
  }

  // ---------------------------------------------------------------- outbox

  /** Inserts an outbox job unless one with the same idempotency key exists. */
  enqueue(job: NewOutboxJob, now: Date): void {
    if (this.jobs.some((j) => j.idempotencyKey === job.idempotencyKey)) return;
    this.jobs.push({
      id: randomUUID(),
      kind: job.kind,
      idempotencyKey: job.idempotencyKey,
      payload: { ...job.payload },
      attempts: 0,
      status: 'PENDING',
      availableAt: now,
      leaseOwner: null,
      leaseUntil: null,
      lastError: null
    });
  }

  async leaseDueJobs(params: { kinds: string[]; owner: string; now: Date; leaseUntil: Date; limit: number }): Promise<OutboxJobRecord[]> {
    const now = params.now.getTime();
    const due = this.jobs
      .filter((j) => params.kinds.includes(j.kind))
      .filter(
        (j) =>
          (j.status === 'PENDING' && j.availableAt.getTime() <= now) ||
          (j.status === 'PROCESSING' && j.leaseUntil !== null && j.leaseUntil.getTime() < now)
      )
      .slice(0, params.limit);
    for (const job of due) {
      job.status = 'PROCESSING';
      job.leaseOwner = params.owner;
      job.leaseUntil = params.leaseUntil;
      job.attempts += 1;
    }
    return due.map((j) => ({ id: j.id, kind: j.kind, idempotencyKey: j.idempotencyKey, payload: { ...j.payload }, attempts: j.attempts }));
  }

  async completeJob(id: string, owner: string): Promise<void> {
    const job = this.jobs.find((j) => j.id === id && j.leaseOwner === owner && j.status === 'PROCESSING');
    if (!job) return;
    job.status = 'COMPLETED';
    job.leaseOwner = null;
    job.leaseUntil = null;
  }

  async failJob(id: string, owner: string, error: string, retryAt: Date | null): Promise<void> {
    const job = this.jobs.find((j) => j.id === id && j.leaseOwner === owner && j.status === 'PROCESSING');
    if (!job) return;
    job.status = retryAt ? 'PENDING' : 'FAILED';
    job.availableAt = retryAt ?? job.availableAt;
    job.leaseOwner = null;
    job.leaseUntil = null;
    job.lastError = error;
  }
}
