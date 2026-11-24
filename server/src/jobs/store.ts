/*
 * What the maintenance jobs need from persistence. Implemented by the attachment stores
 * (files/memory-store.ts, files/prisma-store.ts).
 */

export interface PurgeTarget {
  attachmentId: string;
  objectKey: string;
}

export interface MaintenanceStore {
  /** Attachments not yet DELETED whose bound message is expired or recalled at `now`. */
  listDeadAttachments(now: Date, limit: number): Promise<PurgeTarget[]>;
  /**
   * RESERVED/UPLOADED attachments created before `cutoff` that no committed message from the
   * owner device references.
   */
  listOrphanAttachments(cutoff: Date, limit: number): Promise<PurgeTarget[]>;
  markAttachmentDeleted(attachmentId: string, now: Date): Promise<void>;
  /** UPLOADED attachments whose bound message has been committed become COMMITTED. */
  commitLinkedAttachments(now: Date): Promise<number>;
  /**
   * Replaces the stored envelope of messages expired at `now` (or recalled) with a purge marker,
   * so no ciphertext remains. Rows stay: dedup/high-water and recall idempotency need them.
   */
  purgeDeadEnvelopes(now: Date, limit: number): Promise<number>;
}
