/*
 * Message send/read rules (plan sections 4-6). Check order for send:
 *   schema -> ids bound to path/Idempotency-Key -> membership (404) -> sender binding (403)
 *   -> real Ed25519 signature -> idempotency lookup -> key version current -> expiry range
 *   -> exact roster (revision, hash, recipient set) -> commit (revision re-checked under lock,
 *   counter high-water, seq, recipients, inbox events, outbox job in one transaction).
 */
import {
  checkExactRoster,
  computeEnvelopeHash,
  FormatError,
  isExpiryAcceptable,
  isUuid,
  validateEnvelope,
  verifyEnvelopeSignature,
  type Envelope
} from '../crypto-verification/index.js';
import { INBOX_RETENTION_MS, noopNotifier, type InboxNotifier } from '../events/inbox.js';
import { badRequest, conflict, notFound, verificationFailed, ApiError } from './errors.js';
import type { AuthContext, ChatDirectory, DeviceKeyDirectory } from './ports.js';
import { idempotencyOutcome, type MessageReceipt, type MessageStore, type RecalledMessage, type StoredMessage } from './store.js';

export const MAX_HISTORY_LIMIT = 50;

export interface MessageServiceDeps {
  store: MessageStore;
  chats: ChatDirectory;
  deviceKeys: DeviceKeyDirectory;
  notifier?: InboxNotifier;
  now?: () => Date;
}

export interface SendResult {
  status: 200 | 201;
  receipt: MessageReceipt;
}

export interface MessagePage {
  items: StoredMessage[];
  nextCursor: string | null;
}

const HISTORY_CURSOR_RE = /^([1-9][0-9]{0,18}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export function encodeHistoryCursor(item: StoredMessage): string {
  return `${item.seq}:${item.envelope.header.messageId}`;
}

export function parseHistoryCursor(value: string | undefined): { seq: bigint; messageId: string } | null | 'invalid' {
  if (value === undefined) return null;
  const match = HISTORY_CURSOR_RE.exec(value);
  if (!match?.[1] || !match[2]) return 'invalid';
  const seq = BigInt(match[1]);
  if (seq > 9223372036854775807n) return 'invalid';
  return { seq, messageId: match[2] };
}

export class MessageService {
  private notifier: InboxNotifier;
  private readonly now: () => Date;

  constructor(private readonly deps: MessageServiceDeps) {
    this.notifier = deps.notifier ?? noopNotifier;
    this.now = deps.now ?? (() => new Date());
  }

  get store(): MessageStore {
    return this.deps.store;
  }

  setNotifier(notifier: InboxNotifier): void {
    this.notifier = notifier;
  }

  /** Real-time hint for events committed elsewhere (recall controls); /sync stays the durable path. */
  notify(events: Parameters<InboxNotifier['notify']>[0]): void {
    this.notifier.notify(events);
  }

  currentTime(): Date {
    return this.now();
  }

  async send(auth: AuthContext, chatId: string, idempotencyKey: unknown, body: unknown): Promise<SendResult> {
    if (!isUuid(chatId)) throw notFound();
    if (!isUuid(idempotencyKey)) throw badRequest('INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be the message UUID');

    let envelope: Envelope;
    try {
      envelope = validateEnvelope(body);
    } catch (error) {
      if (error instanceof FormatError) throw badRequest('INVALID_ENVELOPE', 'Envelope does not match wc-e2ee-v1');
      throw error;
    }
    const { header } = envelope;
    if (header.messageId !== idempotencyKey) {
      throw badRequest('INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must equal header.messageId');
    }
    if (header.chatId !== chatId) throw badRequest('CHAT_MISMATCH', 'header.chatId must equal the path chat');

    if (!(await this.deps.chats.isActiveMember(chatId, auth.userId))) throw notFound();
    if (header.senderUserId !== auth.userId || header.senderDeviceId !== auth.deviceId) {
      throw new ApiError(403, 'SENDER_MISMATCH', 'Sender must be the authenticated user and device');
    }

    const key = await this.deps.deviceKeys.getSigningKey(auth.userId, auth.deviceId, header.senderKeyVersion);
    if (!key || !key.approved || !verifyEnvelopeSignature(envelope, key.ed25519Public)) throw verificationFailed();

    const envelopeHash = computeEnvelopeHash(envelope);
    const existing = await this.deps.store.findMessage(header.messageId);
    if (existing) return this.fromCommit(idempotencyOutcome(envelope, envelopeHash, existing));

    if (!key.current) throw conflict('ROSTER_CHANGED', 'Sender key version is no longer current');
    const now = this.now();
    if (!isExpiryAcceptable(header.expiresAt, now.getTime())) {
      throw badRequest('INVALID_EXPIRY', 'expiresAt must be null or 60 seconds to 24 hours ahead');
    }

    const roster = await this.deps.chats.getRoster(chatId);
    if (!roster) throw notFound();
    if (checkExactRoster(envelope, roster) !== 'ok') {
      throw conflict('ROSTER_CHANGED', 'Roster changed; fetch the roster and re-encrypt');
    }

    return this.fromCommit(
      await this.deps.store.commit({
        envelope,
        envelopeHash,
        rosterRevision: header.rosterRevision,
        now,
        inboxExpiresAt: new Date(now.getTime() + INBOX_RETENTION_MS)
      })
    );
  }

  private fromCommit(result: Awaited<ReturnType<MessageStore['commit']>>): SendResult {
    switch (result.kind) {
      case 'created':
        this.notifier.notify(result.events);
        return { status: 201, receipt: result.receipt };
      case 'idempotent':
        return { status: 200, receipt: result.receipt };
      default:
        switch (result.code) {
          case 'IDEMPOTENCY_CONFLICT':
            throw conflict('IDEMPOTENCY_CONFLICT', 'messageId already used with a different envelope');
          case 'COUNTER_REUSED':
            throw conflict('COUNTER_REUSED', 'senderCounter already used or below the device high-water mark');
          case 'ROSTER_CHANGED':
            throw conflict('ROSTER_CHANGED', 'Roster changed; fetch the roster and re-encrypt');
          default:
            throw notFound();
        }
    }
  }

  async list(auth: AuthContext, chatId: string, cursor: string | undefined, limit: number): Promise<MessagePage> {
    if (!isUuid(chatId)) throw notFound();
    const before = parseHistoryCursor(cursor);
    if (before === 'invalid') throw badRequest('INVALID_CURSOR', 'Invalid history cursor');
    if (!(await this.deps.chats.isActiveMember(chatId, auth.userId))) throw notFound();
    const rows = await this.deps.store.listHistory({
      chatId,
      userId: auth.userId,
      deviceId: auth.deviceId,
      before,
      limit: limit + 1,
      now: this.now()
    });
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? encodeHistoryCursor(last) : null };
  }

  /** The envelope, or for a recalled message the signed recall control (contract v1.1.0+). */
  async get(auth: AuthContext, chatId: string, messageId: string): Promise<StoredMessage | RecalledMessage> {
    if (!isUuid(chatId) || !isUuid(messageId)) throw notFound();
    if (!(await this.deps.chats.isActiveMember(chatId, auth.userId))) throw notFound();
    const query = { chatId, messageId, userId: auth.userId, deviceId: auth.deviceId, now: this.now() };
    const message = (await this.deps.store.getVisibleMessage(query)) ?? (await this.deps.store.getRecalledMessage(query));
    if (!message) throw notFound();
    return message;
  }
}
