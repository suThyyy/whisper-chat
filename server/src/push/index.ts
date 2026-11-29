import { isUuid } from '../crypto-verification/index.js';
import { PUSH_MESSAGE_JOB, type OutboxHandler } from '../events/outbox.js';
import { PUSH_RECALL_JOB } from '../messages/control-store.js';
import { buildGenericPushMessages, ExpoPushSender, type PushSender } from './sender.js';
import type { PushTargetStore } from './store.js';

export interface PushOutboxDeps {
  targets: PushTargetStore;
  sender?: PushSender;
}

export function createPushOutboxHandlers(deps: PushOutboxDeps): Record<string, OutboxHandler> {
  const sender = deps.sender ?? new ExpoPushSender();

  const handle = (kind: 'message' | 'recall'): OutboxHandler => async (job) => {
    const messageId = job.payload.messageId;
    if (!isUuid(messageId)) return;
    const targets = await deps.targets.listMessagePushTargets(messageId);
    const expoTokens = targets.filter((t) => t.provider === 'expo').map((t) => t.token);
    if (expoTokens.length === 0) return;
    const messages = buildGenericPushMessages(expoTokens, kind);
    if (messages.length === 0) return;
    await sender.send(messages);
  };

  return {
    [PUSH_MESSAGE_JOB]: handle('message'),
    [PUSH_RECALL_JOB]: handle('recall')
  };
}

export {
  buildGenericPushMessages,
  ExpoPushSender,
  GENERIC_PUSH_BODY,
  GENERIC_PUSH_TITLE,
  type ExpoClientLike,
  type ExpoPushSenderOptions,
  type PushSender
} from './sender.js';
export { InMemoryPushTargetStore, PrismaPushTargetStore, type PushTarget, type PushTargetStore } from './store.js';
