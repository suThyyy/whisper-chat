/*
 * Message controls (plan section 5 "File và control messages", section 6, Amendment A1):
 *   recall: path ids -> strict control schema -> control bound to path -> active member (404)
 *           -> actor is the authenticated user/device (403) -> approved current key + real
 *           Ed25519 signature -> message in chat and visible to the caller (404) -> original
 *           sender UID (403) -> idempotent controlId / already recalled (409) -> createdAt
 *           (server) + 10 minutes -> recall + "recall" inbox events in one transaction.
 *   hide:   own user state only; message in chat and in the caller device's audience.
 *   clear:  own user state only; hides every message with seq <= current.
 */
import { FormatError, isUuid } from '../crypto-verification/index.js';
import { INBOX_RETENTION_MS, noopNotifier, type InboxNotifier } from '../events/inbox.js';
import { validateRecallControl, verifyRecallSignature, type RecallControl } from './control-crypto.js';
import type { ControlStore } from './control-store.js';
import { ApiError, badRequest, conflict, notFound, verificationFailed } from './errors.js';
import type { AuthContext, ChatDirectory, DeviceKeyDirectory } from './ports.js';

export const RECALL_WINDOW_MS = 10 * 60 * 1000;

export interface ControlServiceDeps {
  store: ControlStore;
  chats: ChatDirectory;
  deviceKeys: DeviceKeyDirectory;
  notifier?: InboxNotifier;
  now?: () => Date;
}

export interface RecallReceipt {
  messageId: string;
  recalledAt: number;
  idempotent: boolean;
}

export class ControlService {
  private readonly now: () => Date;
  private readonly notifier: InboxNotifier;

  constructor(private readonly deps: ControlServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.notifier = deps.notifier ?? noopNotifier;
  }

  async recall(auth: AuthContext, chatId: string, messageId: string, body: unknown): Promise<RecallReceipt> {
    if (!isUuid(chatId) || !isUuid(messageId)) throw notFound();
    let control: RecallControl;
    try {
      control = validateRecallControl(body);
    } catch (error) {
      if (error instanceof FormatError) throw badRequest('INVALID_CONTROL', 'Control does not match wc-e2ee-v1 recall');
      throw error;
    }
    if (control.chatId !== chatId || control.messageId !== messageId) {
      throw badRequest('CONTROL_MISMATCH', 'Control ids must equal the path');
    }
    if (!(await this.deps.chats.isActiveMember(chatId, auth.userId))) throw notFound();
    if (control.actorUid !== auth.userId || control.actorDid !== auth.deviceId) {
      throw new ApiError(403, 'ACTOR_MISMATCH', 'Actor must be the authenticated user and device');
    }
    const key = await this.deps.deviceKeys.getSigningKey(auth.userId, auth.deviceId, control.actorKeyVersion);
    if (!key || !key.approved || !key.current || !verifyRecallSignature(control, key.ed25519Public)) {
      throw verificationFailed();
    }

    const message = await this.deps.store.getMessage(chatId, messageId);
    if (!message || !message.audience.includes(auth.deviceId)) throw notFound();
    if (message.senderUserId !== auth.userId) {
      throw new ApiError(403, 'NOT_ORIGINAL_SENDER', 'Only the original sender can recall');
    }
    const now = this.now();
    if (message.recalledAt === null && message.expiresAt !== null && message.expiresAt.getTime() <= now.getTime()) {
      throw notFound();
    }

    const result = await this.deps.store.recall({
      chatId,
      messageId,
      control,
      actorDeviceId: auth.deviceId,
      deadline: new Date(message.createdAt.getTime() + RECALL_WINDOW_MS),
      now,
      inboxExpiresAt: new Date(now.getTime() + INBOX_RETENTION_MS)
    });
    switch (result.kind) {
      case 'recalled':
        this.notifier.notify(result.events);
        return { messageId, recalledAt: result.recalledAt.getTime(), idempotent: false };
      case 'idempotent':
        return { messageId, recalledAt: result.recalledAt.getTime(), idempotent: true };
      case 'conflict':
        switch (result.code) {
          case 'RECALL_WINDOW_EXPIRED':
            throw conflict('RECALL_WINDOW_EXPIRED', 'Recall is only possible within 10 minutes of sending');
          case 'CONTROL_ID_REUSED':
            throw conflict('CONTROL_ID_REUSED', 'controlId already used for another message');
          default:
            throw conflict('ALREADY_RECALLED', 'Message already recalled');
        }
      default:
        throw notFound();
    }
  }

  async hide(auth: AuthContext, chatId: string, messageId: string): Promise<void> {
    if (!isUuid(chatId) || !isUuid(messageId)) throw notFound();
    if (!(await this.deps.chats.isActiveMember(chatId, auth.userId))) throw notFound();
    const message = await this.deps.store.getMessage(chatId, messageId);
    if (!message || !message.audience.includes(auth.deviceId)) throw notFound();
    await this.deps.store.hide(auth.userId, messageId, this.now());
  }

  async clear(auth: AuthContext, chatId: string): Promise<{ clearedThroughSeq: string }> {
    if (!isUuid(chatId)) throw notFound();
    if (!(await this.deps.chats.isActiveMember(chatId, auth.userId))) throw notFound();
    const through = await this.deps.store.clear(chatId, auth.userId, this.now());
    return { clearedThroughSeq: through.toString() };
  }
}
