import { Expo, type ExpoPushMessage, type ExpoPushTicket } from 'expo-server-sdk';

export const GENERIC_PUSH_TITLE = 'WhisperChat';
export const GENERIC_PUSH_BODY = 'Có tin nhắn mới';

export interface ExpoClientLike {
  chunkPushNotifications(messages: ExpoPushMessage[]): ExpoPushMessage[][];
  sendPushNotificationsAsync(messages: ExpoPushMessage[]): Promise<ExpoPushTicket[]>;
}

export interface PushSender {
  send(messages: ExpoPushMessage[]): Promise<void>;
}

export interface ExpoPushSenderOptions {
  accessToken?: string;
  enabled?: boolean;
  client?: ExpoClientLike;
}

/**
 * Builds strictly generic Expo push payloads ("Có tin nhắn mới") with no message content,
 * no chatId, no messageId and no sender metadata. Invalid tokens are skipped safely.
 */
export function buildGenericPushMessages(tokens: readonly string[], kind: 'message' | 'recall'): ExpoPushMessage[] {
  const unique = new Set<string>();
  const out: ExpoPushMessage[] = [];
  for (const token of tokens) {
    if (!Expo.isExpoPushToken(token) || unique.has(token)) continue;
    unique.add(token);
    out.push({
      to: token,
      title: GENERIC_PUSH_TITLE,
      body: GENERIC_PUSH_BODY,
      sound: kind === 'message' ? 'default' : null,
      priority: kind === 'message' ? 'high' : 'default',
      data: { kind: 'sync' }
    });
  }
  return out;
}

export class ExpoPushSender implements PushSender {
  private readonly enabled: boolean;
  private readonly accessToken: string | undefined;
  private client: ExpoClientLike | null;

  constructor(options: ExpoPushSenderOptions = {}) {
    this.accessToken = options.accessToken ?? process.env.EXPO_ACCESS_TOKEN;
    this.client = options.client ?? null;
    this.enabled =
      options.enabled ??
      Boolean(options.client || this.accessToken || process.env.EXPO_PUSH_ENABLED === 'true');
  }

  async send(messages: ExpoPushMessage[]): Promise<void> {
    if (!this.enabled || messages.length === 0) return;
    if (!this.client) {
      this.client = new Expo(this.accessToken ? { accessToken: this.accessToken } : {});
    }
    const chunks = this.client.chunkPushNotifications(messages);
    for (const chunk of chunks) {
      await this.client.sendPushNotificationsAsync(chunk);
    }
  }
}
