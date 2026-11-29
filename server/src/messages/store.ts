/*
 * Persistence contract for messages. Every implementation stores the envelope exactly as
 * received (ciphertext only) and performs commit atomically: message + recipients + dedup +
 * seq + inbox events + outbox job, or nothing.
 */
import type { Envelope, RosterRevision } from '../crypto-verification/index.js';
import type { InboxEventRecord, InboxEventStore } from '../events/inbox.js';

export interface MessageReceipt {
  chatId: string;
  messageId: string;
  seq: string;
  createdAt: number;
  envelopeHash: string;
  idempotent: boolean;
}

export interface StoredMessage {
  seq: string;
  createdAt: number;
  envelope: Envelope;
}

/**
 * A recalled message as served to its audience: the verified signed recall control instead of
 * the envelope, so the receiving device verifies the signature before marking it recalled.
 */
export interface RecalledMessage {
  seq: string;
  createdAt: number;
  recalledAt: number;
  recallControl: Record<string, unknown>;
}

export interface MessageQuery {
  chatId: string;
  messageId: string;
  userId: string;
  deviceId: string;
  now: Date;
}

export interface CommitRequest {
  envelope: Envelope;
  /** b64url SHA-256 of JCS(envelope). */
  envelopeHash: string;
  /** Revision the envelope was built for; re-checked under lock. */
  rosterRevision: RosterRevision;
  /** Audience: exactly envelope.recipients. */
  now: Date;
  inboxExpiresAt: Date;
}

export type CommitConflict = 'IDEMPOTENCY_CONFLICT' | 'COUNTER_REUSED' | 'ROSTER_CHANGED' | 'NOT_FOUND';

export type CommitResult =
  | { kind: 'created'; receipt: MessageReceipt; events: InboxEventRecord[] }
  | { kind: 'idempotent'; receipt: MessageReceipt }
  | { kind: 'conflict'; code: CommitConflict };

export interface ExistingMessage {
  chatId: string;
  senderDeviceId: string;
  envelopeHash: string;
  seq: bigint;
  createdAt: Date;
}

export interface HistoryQuery {
  chatId: string;
  userId: string;
  deviceId: string;
  /** Exclusive upper bound (seq, messageId) from the previous page. */
  before: { seq: bigint; messageId: string } | null;
  limit: number;
  now: Date;
}

export interface MessageStore extends InboxEventStore {
  findMessage(messageId: string): Promise<ExistingMessage | null>;
  commit(request: CommitRequest): Promise<CommitResult>;
  /** Newest first. Only messages whose audience contains the device, not recalled, not expired, not hidden. */
  listHistory(query: HistoryQuery): Promise<StoredMessage[]>;
  getVisibleMessage(query: MessageQuery): Promise<StoredMessage | null>;
  /** Recalled message in the device's audience, not hidden for the user and not expired at `now`. */
  getRecalledMessage(query: MessageQuery): Promise<RecalledMessage | null>;
}

export function receiptFrom(envelope: Envelope, existing: ExistingMessage, envelopeHash: string, idempotent: boolean): MessageReceipt {
  return {
    chatId: envelope.header.chatId,
    messageId: envelope.header.messageId,
    seq: existing.seq.toString(),
    createdAt: existing.createdAt.getTime(),
    envelopeHash,
    idempotent
  };
}

/** Decide the outcome of a retry against an already committed messageId. */
export function idempotencyOutcome(envelope: Envelope, envelopeHash: string, existing: ExistingMessage): CommitResult {
  if (
    existing.envelopeHash === envelopeHash &&
    existing.chatId === envelope.header.chatId &&
    existing.senderDeviceId === envelope.header.senderDeviceId
  ) {
    return { kind: 'idempotent', receipt: receiptFrom(envelope, existing, envelopeHash, true) };
  }
  return { kind: 'conflict', code: 'IDEMPOTENCY_CONFLICT' };
}

/** Devices that get an inbox event: every recipient device except the sending one. */
export function inboxAudience(envelope: Envelope): string[] {
  const seen = new Set<string>();
  for (const r of envelope.recipients) {
    if (r.deviceId !== envelope.header.senderDeviceId) seen.add(r.deviceId);
  }
  return [...seen];
}
