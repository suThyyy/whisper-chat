/*
 * Persistence contract for attachments (table Attachment). Records hold only ciphertext
 * metadata: size, SHA-256 of the blob and an opaque object key. The file key never reaches the
 * server.
 */

export type AttachmentState = 'RESERVED' | 'UPLOADED' | 'COMMITTED' | 'DELETED';

export interface AttachmentRecord {
  id: string;
  uploadId: string;
  chatId: string;
  /** messageId bound at reservation (column reservedMessageId, no FK until linked). */
  messageId: string;
  ownerUserId: string;
  ownerDeviceId: string;
  objectKey: string;
  expectedBytes: number;
  actualBytes: number | null;
  /** b64url SHA-256 of the whole WCFILE1 blob. */
  ciphertextSha256: string;
  state: AttachmentState;
  /** Upload deadline for the reservation. */
  expiresAt: Date;
  createdAt: Date;
}

export interface ReservationLimits {
  /** Usage is counted from this instant (rolling windows). */
  hourStart: Date;
  dayStart: Date;
  maxReservationsPerHour: number;
  maxBytesPerDay: number;
}

export type ReserveOutcome = 'ok' | 'RATE_LIMITED' | 'QUOTA_EXCEEDED' | 'DUPLICATE' | 'MESSAGE_EXISTS';

export interface DownloadQuery {
  attachmentId: string;
  userId: string;
  deviceId: string;
  now: Date;
}

export interface FileStore {
  /**
   * Atomically (per user) checks hourly count, daily bytes, an open reservation for the same
   * (messageId, owner device) and an already committed messageId, then inserts the record.
   */
  reserve(record: AttachmentRecord, limits: ReservationLimits): Promise<ReserveOutcome>;
  findByUploadId(uploadId: string): Promise<AttachmentRecord | null>;
  /** RESERVED -> UPLOADED only if still RESERVED; false when another PUT got there first. */
  markUploaded(uploadId: string, actualBytes: number, now: Date): Promise<boolean>;
  markDeleted(attachmentId: string, now: Date): Promise<void>;
  /**
   * The attachment if it is uploaded and bound to a live message: same chat, sent by the owner
   * device, type attachment, not recalled, not expired at `now`, the device in its audience and
   * the message not hidden or cleared for the user. Otherwise null.
   */
  findDownloadable(query: DownloadQuery): Promise<AttachmentRecord | null>;
}

/** Key of the marker object that replaces a purged envelope: {"purged": "expired" | "recalled"}. */
export const PURGED_ENVELOPE_KEY = 'purged';
