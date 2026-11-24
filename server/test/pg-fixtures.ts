/*
 * Shared PostgreSQL fixtures for the *.pg tests: they run only when TEST_DATABASE_URL points at
 * a migrated database whose name ends in "_test" (seedPg TRUNCATEs tables). Run the pg files
 * sequentially (`npm run test:pg`), never in parallel against the same database.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { computeRosterHash, toBase64Url, type CurrentRoster, type Envelope, type RosterDevice } from '../src/crypto-verification/index.js';
import type { AccessTokenVerifier, AuthContext, ChatDirectory, DeviceKeyDirectory } from '../src/messages/ports.js';
import { A1, A2, B, C, D, DIRECT_CHAT, GROUP_CHAT, sign, tokenFor, type VectorDevice } from './message-helpers.js';

export const DATABASE_URL = process.env.TEST_DATABASE_URL;
const databaseName = DATABASE_URL ? new URL(DATABASE_URL).pathname.replace(/^\//, '') : '';
export const pgEnabled = Boolean(DATABASE_URL) && databaseName.endsWith('_test');

if (!pgEnabled) {
  console.warn(
    DATABASE_URL
      ? `[pg tests] SKIPPED: database "${databaseName}" does not end in "_test"; refusing to truncate it.`
      : '[pg tests] SKIPPED: TEST_DATABASE_URL is not set (run `npm run test:pg` against a migrated PostgreSQL test DB).'
  );
}

export const DEVICES = [A1, A2, B, C, D];
/** Extra devices created by the concurrency test. */
export const LOAD_DEVICES: VectorDevice[] = [];

/** TEST-ONLY device with fresh random keys. */
export function makeLoadDevice(userId: string): VectorDevice {
  const seed = ed25519.utils.randomSecretKey();
  const deviceId = randomUUID();
  const bundle: RosterDevice = {
    userId,
    deviceId,
    keyVersion: 1,
    x25519Public: toBase64Url(x25519.getPublicKey(x25519.utils.randomSecretKey())),
    ed25519Public: toBase64Url(ed25519.getPublicKey(seed))
  };
  return { userId, deviceId, keyVersion: 1, ed25519Seed: toBase64Url(seed), bundle };
}

export async function insertDevice(db: PrismaClient, d: VectorDevice): Promise<void> {
  await db.$executeRawUnsafe(
    `INSERT INTO "Device" ("id","userId","displayName","status","currentKeyVersion","approvedAt")
     VALUES ($1::uuid, $2::uuid, 'Test device', 'APPROVED', 1, now())`,
    d.deviceId,
    d.userId
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "DeviceKeyVersion" ("deviceId","keyVersion","x25519Public","ed25519Public","bundleSignature")
     VALUES ($1::uuid, 1, $2, $3, 'test-only')`,
    d.deviceId,
    d.bundle.x25519Public,
    d.bundle.ed25519Public
  );
}

/** Chat/device/token directory read from the real tables (stand-in for the chats and devices modules). */
export class PgDirectory implements ChatDirectory, DeviceKeyDirectory, AccessTokenVerifier {
  constructor(private readonly db: PrismaClient) {}

  async verifyAccessToken(token: string): Promise<AuthContext | null> {
    const d = [...DEVICES, ...LOAD_DEVICES].find((x) => tokenFor(x) === token);
    return d ? { userId: d.userId, deviceId: d.deviceId, sessionId: randomUUID() } : null;
  }

  async getSigningKey(userId: string, deviceId: string, keyVersion: number) {
    const rows = await this.db.$queryRawUnsafe<Array<{ ed25519Public: string; status: string; currentKeyVersion: number }>>(
      `SELECT k."ed25519Public", d."status"::text AS "status", d."currentKeyVersion"
         FROM "DeviceKeyVersion" k JOIN "Device" d ON d."id" = k."deviceId"
        WHERE d."userId" = $1::uuid AND d."id" = $2::uuid AND k."keyVersion" = $3::int`,
      userId,
      deviceId,
      keyVersion
    );
    const row = rows[0];
    return row ? { ed25519Public: row.ed25519Public, approved: row.status === 'APPROVED', current: row.currentKeyVersion === keyVersion } : null;
  }

  async isActiveMember(chatId: string, userId: string): Promise<boolean> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(
      `SELECT 1 FROM "Membership" m JOIN "Chat" c ON c."id" = m."chatId"
        WHERE m."chatId" = $1::uuid AND m."userId" = $2::uuid AND m."leftAt" IS NULL AND c."dissolvedAt" IS NULL`,
      chatId,
      userId
    );
    return rows.length === 1;
  }

  async getRoster(chatId: string): Promise<CurrentRoster | null> {
    const chats = await this.db.$queryRawUnsafe<Array<{ membershipVersion: number }>>(
      `SELECT "membershipVersion" FROM "Chat" WHERE "id" = $1::uuid AND "dissolvedAt" IS NULL`,
      chatId
    );
    const chat = chats[0];
    if (!chat) return null;
    const users = await this.db.$queryRawUnsafe<Array<{ userId: string; version: number }>>(
      `SELECT u."id"::text AS "userId", u."deviceRosterVersion" AS "version" FROM "Membership" m JOIN "User" u ON u."id" = m."userId"
        WHERE m."chatId" = $1::uuid AND m."leftAt" IS NULL ORDER BY u."id"`,
      chatId
    );
    const devices = await this.db.$queryRawUnsafe<RosterDevice[]>(
      `SELECT d."userId"::text AS "userId", d."id"::text AS "deviceId", d."currentKeyVersion" AS "keyVersion",
              k."x25519Public", k."ed25519Public"
         FROM "Membership" m JOIN "Device" d ON d."userId" = m."userId" AND d."status" = 'APPROVED'
         JOIN "DeviceKeyVersion" k ON k."deviceId" = d."id" AND k."keyVersion" = d."currentKeyVersion"
        WHERE m."chatId" = $1::uuid AND m."leftAt" IS NULL`,
      chatId
    );
    return { membershipVersion: chat.membershipVersion, deviceVersions: users, devices };
  }
}

let counter = 1_000n;
export const nextCounter = (): string => {
  counter += 1n;
  return counter.toString();
};

export async function buildPgEnvelope(
  directory: PgDirectory,
  sender: VectorDevice,
  options: { chatId?: string; messageId?: string; counter?: string; type?: 'text' | 'attachment'; expiresAt?: number | null; clientSentAt?: number } = {}
): Promise<Envelope> {
  const chatId = options.chatId ?? DIRECT_CHAT;
  const roster = await directory.getRoster(chatId);
  if (!roster) throw new Error('unknown chat');
  const sorted = [...roster.devices].sort((a, b) =>
    a.userId !== b.userId ? (a.userId < b.userId ? -1 : 1) : a.deviceId < b.deviceId ? -1 : 1
  );
  const b64 = (n: number): string => toBase64Url(new Uint8Array(randomBytes(n)));
  const env: Envelope = {
    version: 'wc-e2ee-v1',
    suite: 'X25519-HKDFSHA256-A256GCM-Ed25519',
    header: {
      chatId,
      messageId: options.messageId ?? randomUUID(),
      senderUserId: sender.userId,
      senderDeviceId: sender.deviceId,
      senderKeyVersion: sender.keyVersion,
      senderCounter: options.counter ?? nextCounter(),
      type: options.type ?? 'text',
      clientSentAt: options.clientSentAt ?? Date.now(),
      expiresAt: options.expiresAt ?? null,
      rosterRevision: { membershipVersion: roster.membershipVersion, deviceVersions: roster.deviceVersions },
      rosterHash: computeRosterHash(roster.devices)
    },
    recipients: sorted.map((d) => ({ userId: d.userId, deviceId: d.deviceId, keyVersion: d.keyVersion })),
    payload: { nonce: b64(12), ciphertext: b64(48), tag: b64(16) },
    wraps: sorted.map((d) => ({ userId: d.userId, deviceId: d.deviceId, keyVersion: d.keyVersion, salt: b64(32), nonce: b64(12), ciphertext: b64(32), tag: b64(16) })),
    signature: ''
  };
  return sign(env, sender);
}

export async function seedPg(db: PrismaClient): Promise<void> {
  await db.$executeRawUnsafe(
    `TRUNCATE "Attachment", "OutboxJob", "InboxEvent", "MessageHide", "DeviceMessageDedup", "MessageRecipient", "Message",
              "Membership", "Chat", "DeviceKeyVersion", "Device", "User" CASCADE`
  );
  for (const userId of [...new Set(DEVICES.map((d) => d.userId))]) {
    await db.$executeRawUnsafe(
      `INSERT INTO "User" ("id","normalizedEmail","passwordHash","displayName","updatedAt")
       VALUES ($1::uuid, $2, 'not-a-real-hash', 'Test user', now())`,
      userId,
      `${userId}@example.invalid`
    );
  }
  for (const d of DEVICES) await insertDevice(db, d);
  await db.$executeRawUnsafe(
    `INSERT INTO "Chat" ("id","type","creatorId","directPairKey","updatedAt") VALUES ($1::uuid,'DIRECT',$2::uuid,$3,now())`,
    DIRECT_CHAT,
    A1.userId,
    `${A1.userId}:${B.userId}`
  );
  await db.$executeRawUnsafe(
    `INSERT INTO "Chat" ("id","type","name","creatorId","updatedAt") VALUES ($1::uuid,'GROUP','Test group',$2::uuid,now())`,
    GROUP_CHAT,
    A1.userId
  );
  for (const [chatId, userId] of [
    [DIRECT_CHAT, A1.userId],
    [DIRECT_CHAT, B.userId],
    [GROUP_CHAT, A1.userId],
    [GROUP_CHAT, B.userId],
    [GROUP_CHAT, C.userId]
  ] as const) {
    await db.$executeRawUnsafe(`INSERT INTO "Membership" ("chatId","userId") VALUES ($1::uuid,$2::uuid)`, chatId, userId);
  }
}
