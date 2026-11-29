import type { InMemoryAuthStore } from '../auth/memory-store.js';
import type { InMemoryMessageStore } from '../messages/memory-store.js';
import type { SqlClient } from '../messages/prisma-store.js';

export interface PushTarget {
  deviceId: string;
  provider: string;
  token: string;
}

export interface PushTargetStore {
  listMessagePushTargets(messageId: string): Promise<PushTarget[]>;
}

export class PrismaPushTargetStore implements PushTargetStore {
  constructor(private readonly db: SqlClient) {}

  async listMessagePushTargets(messageId: string): Promise<PushTarget[]> {
    return this.db.$queryRawUnsafe<PushTarget[]>(
      `SELECT DISTINCT d."id"::text AS "deviceId", d."pushProvider" AS "provider", d."pushToken" AS "token"
         FROM "MessageRecipient" r
         JOIN "Message" m ON m."id" = r."messageId"
         JOIN "Device" d ON d."id" = r."deviceId"
         JOIN "User" u ON u."id" = d."userId"
        WHERE r."messageId" = $1::uuid
          AND r."deviceId" <> m."senderDeviceId"
          AND d."status" = 'APPROVED'::"DeviceStatus"
          AND d."pushProvider" IS NOT NULL
          AND d."pushToken" IS NOT NULL
          AND u."disabledAt" IS NULL
          AND u."deletedAt" IS NULL`,
      messageId
    );
  }
}

export class InMemoryPushTargetStore implements PushTargetStore {
  constructor(
    private readonly messages: InMemoryMessageStore,
    private readonly auth: InMemoryAuthStore
  ) {}

  async listMessagePushTargets(messageId: string): Promise<PushTarget[]> {
    const msg = this.messages.messages.get(messageId);
    if (!msg) return [];
    const deviceIds = new Set<string>();
    for (const r of this.messages.recipients) {
      if (r.messageId === messageId && r.deviceId !== msg.senderDeviceId) {
        deviceIds.add(r.deviceId);
      }
    }
    return this.auth.getDevicePushTargets([...deviceIds]);
  }
}
