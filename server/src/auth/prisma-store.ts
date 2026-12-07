/*
 * PostgreSQL AuthStore over User, Device, DeviceKeyVersion, AuthChallenge, Session, RefreshToken
 * and AuditEvent. Parameterized raw SQL (same structural SqlClient as the messaging store) because
 * refresh rotation needs SELECT ... FOR UPDATE on the token and session rows.
 */
import { randomUUID } from 'node:crypto';
import { isUuid } from '../crypto-verification/index.js';
import { INBOX_RETENTION_MS, type InboxEventRecord } from '../events/inbox.js';
import type { SqlClient, SqlExecutor } from '../messages/prisma-store.js';
import { sameTokenHash } from '../sessions/refresh-token.js';
import type {
  ApproveDeviceResult,
  AuditRecord,
  AuthStore,
  ChallengeRecord,
  DeleteAccountResult,
  DeviceKeyRecord,
  DeviceRecord,
  DeviceState,
  DeviceSummary,
  DisableUserResult,
  GlobalRole,
  NewAccount,
  NewPendingDevice,
  NewRefreshToken,
  NewSession,
  RefreshLookup,
  RotateResult,
  SessionSummary,
  StoredAuditEvent,
  UserRecord
} from './store.js';

const ts = (date: Date): string => date.toISOString();

class Rollback extends Error {
  constructor(readonly reason: 'email_taken' | 'device_taken') {
    super(reason);
  }
}

const USER_COLUMNS = `"id"::text AS "id", "normalizedEmail", "passwordHash", "displayName", "about", "avatarObjectKey", "avatarMime", "globalRole"::text AS "globalRole", "createdAt", "disabledAt", "deletedAt"`;

interface DeviceRow {
  id: string;
  userId: string;
  status: DeviceState;
  currentKeyVersion: number;
  keyVersion: number | null;
  x25519Public: string | null;
  ed25519Public: string | null;
  bundleSignature: string | null;
}

interface TokenRow {
  id: string;
  tokenHash: string;
  familyId: string;
  sessionId: string;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
}

interface SessionRow {
  id: string;
  userId: string;
  deviceId: string;
  active: boolean;
  expiresAt: Date;
  disabledAt: Date | null;
  deletedAt: Date | null;
  deviceStatus: DeviceState;
}

export class PrismaAuthStore implements AuthStore {
  constructor(private readonly db: SqlClient) {}

  private async insertChallengeWith(db: SqlExecutor, c: ChallengeRecord): Promise<void> {
    await db.$executeRawUnsafe(
      `INSERT INTO "AuthChallenge" ("id","purpose","challengeHash","userId","deviceId","expiresAt")
       VALUES ($1::uuid, $2, $3, $4::uuid, $5::uuid, $6::timestamp(3))`,
      c.id,
      c.purpose,
      c.challengeHash,
      c.userId ?? null,
      c.deviceId ?? null,
      ts(c.expiresAt)
    );
  }

  insertChallenge(challenge: ChallengeRecord): Promise<void> {
    return this.insertChallengeWith(this.db, challenge);
  }

  async consumeChallenge(id: string, purpose: string, now: Date): Promise<string | null> {
    const rows = await this.db.$queryRawUnsafe<Array<{ challengeHash: string }>>(
      `UPDATE "AuthChallenge" SET "usedAt" = $3::timestamp(3)
        WHERE "id" = $1::uuid AND "purpose" = $2 AND "usedAt" IS NULL AND "expiresAt" > $3::timestamp(3)
        RETURNING "challengeHash"`,
      id,
      purpose,
      ts(now)
    );
    return rows[0]?.challengeHash ?? null;
  }

  async consumeEnrollmentToken(id: string, now: Date): Promise<{ userId: string; deviceId: string | null } | null> {
    if (!isUuid(id)) return null;
    const rows = await this.db.$queryRawUnsafe<Array<{ userId: string; deviceId: string | null }>>(
      `UPDATE "AuthChallenge" SET "usedAt" = $2::timestamp(3)
        WHERE "id" = $1::uuid AND "purpose" = 'enroll_pending' AND "usedAt" IS NULL
          AND "expiresAt" > $2::timestamp(3) AND "userId" IS NOT NULL
        RETURNING "userId"::text AS "userId", "deviceId"::text AS "deviceId"`,
      id,
      ts(now)
    );
    return rows[0] ?? null;
  }

  async findUserByEmail(normalizedEmail: string): Promise<UserRecord | null> {
    const rows = await this.db.$queryRawUnsafe<UserRecord[]>(
      `SELECT ${USER_COLUMNS} FROM "User" WHERE "normalizedEmail" = $1`,
      normalizedEmail
    );
    return rows[0] ?? null;
  }

  async getUser(userId: string): Promise<UserRecord | null> {
    const rows = await this.db.$queryRawUnsafe<UserRecord[]>(`SELECT ${USER_COLUMNS} FROM "User" WHERE "id" = $1::uuid`, userId);
    return rows[0] ?? null;
  }

  async updateProfile(
    userId: string,
    patch: { displayName?: string; about?: string },
    now: Date
  ): Promise<UserRecord | null> {
    const rows = await this.db.$queryRawUnsafe<UserRecord[]>(
      `UPDATE "User"
          SET "displayName" = COALESCE($2, "displayName"),
              "about" = COALESCE($3, "about"),
              "updatedAt" = $4::timestamp(3)
        WHERE "id" = $1::uuid AND "disabledAt" IS NULL AND "deletedAt" IS NULL
        RETURNING ${USER_COLUMNS}`,
      userId,
      patch.displayName ?? null,
      patch.about ?? null,
      ts(now)
    );
    return rows[0] ?? null;
  }

  async changePassword(
    userId: string,
    keepSessionId: string,
    newPasswordHash: string,
    now: Date
  ): Promise<{ changed: boolean; revokedSessionIds: string[] }> {
    return this.db.$transaction(async (tx) => {
      const users = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT "id"::text AS "id" FROM "User"
          WHERE "id" = $1::uuid AND "disabledAt" IS NULL AND "deletedAt" IS NULL
          FOR UPDATE`,
        userId
      );
      if (users.length === 0) return { changed: false, revokedSessionIds: [] };
      await tx.$executeRawUnsafe(
        `UPDATE "User" SET "passwordHash" = $2, "updatedAt" = $3::timestamp(3) WHERE "id" = $1::uuid`,
        userId,
        newPasswordHash,
        ts(now)
      );
      await tx.$executeRawUnsafe(
        `UPDATE "RefreshToken" SET "revokedAt" = $3::timestamp(3)
          WHERE "sessionId" IN (SELECT "id" FROM "Session" WHERE "userId" = $1::uuid AND "id" <> $2::uuid)
            AND "revokedAt" IS NULL`,
        userId,
        keepSessionId,
        ts(now)
      );
      const revoked = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `UPDATE "Session"
            SET "active" = false, "revokedAt" = $3::timestamp(3), "revokeReason" = 'password_changed'
          WHERE "userId" = $1::uuid AND "id" <> $2::uuid AND "active" = true
          RETURNING "id"::text AS "id"`,
        userId,
        keepSessionId,
        ts(now)
      );
      return { changed: true, revokedSessionIds: revoked.map((r) => r.id) };
    });
  }

  async deleteAccount(userId: string, now: Date, audit: AuditRecord): Promise<DeleteAccountResult> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await this.tryDeleteAccountOnce(userId, now, audit);
      if (result !== 'retry_locks') return result;
    }
    throw new Error('deleteAccount lock retry limit exceeded');
  }

  private async tryDeleteAccountOnce(
    userId: string,
    now: Date,
    audit: AuditRecord
  ): Promise<DeleteAccountResult | 'retry_locks'> {
    return this.db.$transaction(async (tx): Promise<DeleteAccountResult | 'retry_locks'> => {
      // Lock order: Chat rows ascending by id -> User row -> Member/Invite/Friendship/Device/Session.
      const peekChats = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT c."id"::text AS "id"
           FROM "Membership" m
           JOIN "Chat" c ON c."id" = m."chatId"
          WHERE m."userId" = $1::uuid AND m."leftAt" IS NULL AND c."dissolvedAt" IS NULL
          GROUP BY c."id"
          ORDER BY c."id"`,
        userId
      );
      const lockedChatIds = peekChats.map((c) => c.id);
      if (lockedChatIds.length > 0) {
        await tx.$queryRawUnsafe<Array<{ id: string }>>(
          `SELECT "id"::text AS "id" FROM "Chat" WHERE "id" = ANY($1::uuid[]) ORDER BY "id" FOR UPDATE`,
          lockedChatIds
        );
      }
      const lockedSet = new Set(lockedChatIds);

      const users = await tx.$queryRawUnsafe<Array<{ deletedAt: Date | null; avatarObjectKey: string | null }>>(
        `SELECT "deletedAt", "avatarObjectKey" FROM "User" WHERE "id" = $1::uuid FOR UPDATE`,
        userId
      );
      const user = users[0];
      if (!user || user.deletedAt !== null) return { kind: 'not_found' };

      const activeMemberships = await tx.$queryRawUnsafe<
        Array<{ chatId: string; type: string; role: string }>
      >(
        `SELECT m."chatId"::text AS "chatId", c."type"::text AS "type", m."role"::text AS "role"
           FROM "Membership" m
           JOIN "Chat" c ON c."id" = m."chatId"
          WHERE m."userId" = $1::uuid AND m."leftAt" IS NULL AND c."dissolvedAt" IS NULL
          ORDER BY m."chatId"`,
        userId
      );
      if (activeMemberships.some((m) => !lockedSet.has(m.chatId))) {
        return 'retry_locks';
      }
      if (activeMemberships.some((m) => m.type === 'GROUP' && m.role === 'OWNER')) {
        return { kind: 'owns_group' };
      }

      const inboxExpiresAt = new Date(now.getTime() + INBOX_RETENTION_MS);
      const inboxEvents: InboxEventRecord[] = [];
      for (const m of activeMemberships) {
        if (m.type !== 'GROUP') continue;
        await tx.$executeRawUnsafe(
          `UPDATE "Membership" SET "leftAt" = $3::timestamp(3)
            WHERE "chatId" = $1::uuid AND "userId" = $2::uuid AND "leftAt" IS NULL`,
          m.chatId,
          userId,
          ts(now)
        );
        const bumped = await tx.$queryRawUnsafe<Array<{ membershipVersion: number }>>(
          `UPDATE "Chat" SET "membershipVersion" = "membershipVersion" + 1, "updatedAt" = $2::timestamp(3)
            WHERE "id" = $1::uuid
            RETURNING "membershipVersion"`,
          m.chatId,
          ts(now)
        );
        const revision = bumped[0]?.membershipVersion ?? 1;
        const devices = await tx.$queryRawUnsafe<Array<{ deviceId: string }>>(
          `SELECT d."id"::text AS "deviceId"
             FROM "Membership" mem
             JOIN "Device" d ON d."userId" = mem."userId" AND d."status" = 'APPROVED'
            WHERE mem."chatId" = $1::uuid AND mem."leftAt" IS NULL`,
          m.chatId
        );
        if (devices.length > 0) {
          const eventIds = devices.map(() => randomUUID());
          const deviceIds = devices.map((d) => d.deviceId);
          const inserted = await tx.$queryRawUnsafe<Array<{ id: string; deviceId: string; cursor: bigint }>>(
            `INSERT INTO "InboxEvent" ("id","deviceId","kind","chatId","objectId","revision","createdAt","expiresAt")
             SELECT t.i, t.d, 'group', $3::uuid, $4::uuid, $5::int, $6::timestamp(3), $7::timestamp(3)
               FROM unnest($1::uuid[], $2::uuid[]) AS t(i, d)
             RETURNING "id"::text AS "id", "deviceId"::text AS "deviceId", "cursor"`,
            eventIds,
            deviceIds,
            m.chatId,
            userId,
            revision,
            ts(now),
            ts(inboxExpiresAt)
          );
          for (const row of inserted) {
            inboxEvents.push({
              id: row.id,
              deviceId: row.deviceId,
              cursor: BigInt(row.cursor),
              kind: 'group',
              chatId: m.chatId,
              objectId: userId,
              revision,
              createdAt: now,
              expiresAt: inboxExpiresAt
            });
          }
        }
      }

      await tx.$executeRawUnsafe(
        `DELETE FROM "GroupInvite"
          WHERE ("inviteeId" = $1::uuid OR "inviterId" = $1::uuid) AND "status" = 'PENDING'`,
        userId
      );
      await tx.$executeRawUnsafe(
        `DELETE FROM "Friendship" WHERE "requesterId" = $1::uuid OR "recipientId" = $1::uuid`,
        userId
      );
      await tx.$executeRawUnsafe(
        `DELETE FROM "Block" WHERE "ownerId" = $1::uuid OR "targetId" = $1::uuid`,
        userId
      );

      await tx.$executeRawUnsafe(
        `UPDATE "User"
            SET "normalizedEmail" = $2,
                "passwordHash" = '!deleted',
                "displayName" = 'Deleted User',
                "about" = '',
                "avatarObjectKey" = NULL,
                "avatarMime" = NULL,
                "deletedAt" = $3::timestamp(3),
                "deviceRosterVersion" = "deviceRosterVersion" + 1,
                "updatedAt" = $3::timestamp(3)
          WHERE "id" = $1::uuid`,
        userId,
        `deleted:${userId}`,
        ts(now)
      );
      await tx.$executeRawUnsafe(
        `UPDATE "Device"
            SET "status" = 'REVOKED'::"DeviceStatus",
                "revokedAt" = COALESCE("revokedAt", $2::timestamp(3)),
                "pushProvider" = NULL,
                "pushToken" = NULL
          WHERE "userId" = $1::uuid AND "status" <> 'REVOKED'::"DeviceStatus"`,
        userId,
        ts(now)
      );
      await tx.$executeRawUnsafe(
        `UPDATE "RefreshToken" SET "revokedAt" = $2::timestamp(3)
          WHERE "sessionId" IN (SELECT "id" FROM "Session" WHERE "userId" = $1::uuid)
            AND "revokedAt" IS NULL`,
        userId,
        ts(now)
      );
      const revoked = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `UPDATE "Session"
            SET "active" = false, "revokedAt" = $2::timestamp(3), "revokeReason" = 'account_deleted'
          WHERE "userId" = $1::uuid AND "active" = true
          RETURNING "id"::text AS "id"`,
        userId,
        ts(now)
      );
      await this.auditWith(tx, audit);
      return {
        kind: 'deleted',
        revokedSessionIds: revoked.map((r) => r.id),
        previousAvatarKey: user.avatarObjectKey,
        inboxEvents
      };
    });
  }

  async setUserAvatar(
    userId: string,
    objectKey: string,
    mime: 'image/jpeg' | 'image/png',
    now: Date
  ): Promise<{ ok: boolean; previousObjectKey: string | null }> {
    return this.db.$transaction(async (tx) => {
      const users = await tx.$queryRawUnsafe<Array<{ avatarObjectKey: string | null }>>(
        `SELECT "avatarObjectKey" FROM "User"
          WHERE "id" = $1::uuid AND "disabledAt" IS NULL AND "deletedAt" IS NULL
          FOR UPDATE`,
        userId
      );
      const user = users[0];
      if (!user) return { ok: false, previousObjectKey: null };
      await tx.$executeRawUnsafe(
        `UPDATE "User" SET "avatarObjectKey" = $2, "avatarMime" = $3, "updatedAt" = $4::timestamp(3) WHERE "id" = $1::uuid`,
        userId,
        objectKey,
        mime,
        ts(now)
      );
      return { ok: true, previousObjectKey: user.avatarObjectKey };
    });
  }

  async clearUserAvatar(userId: string, now: Date): Promise<{ ok: boolean; previousObjectKey: string | null }> {
    return this.db.$transaction(async (tx) => {
      const users = await tx.$queryRawUnsafe<Array<{ avatarObjectKey: string | null }>>(
        `SELECT "avatarObjectKey" FROM "User"
          WHERE "id" = $1::uuid AND "disabledAt" IS NULL AND "deletedAt" IS NULL
          FOR UPDATE`,
        userId
      );
      const user = users[0];
      if (!user) return { ok: false, previousObjectKey: null };
      if (user.avatarObjectKey !== null) {
        await tx.$executeRawUnsafe(
          `UPDATE "User" SET "avatarObjectKey" = NULL, "avatarMime" = NULL, "updatedAt" = $2::timestamp(3) WHERE "id" = $1::uuid`,
          userId,
          ts(now)
        );
      }
      return { ok: true, previousObjectKey: user.avatarObjectKey };
    });
  }

  async getUserAvatarMeta(userId: string): Promise<{ objectKey: string; mime: 'image/jpeg' | 'image/png' } | null> {
    const rows = await this.db.$queryRawUnsafe<Array<{ avatarObjectKey: string | null; avatarMime: string | null }>>(
      `SELECT "avatarObjectKey", "avatarMime" FROM "User"
        WHERE "id" = $1::uuid AND "disabledAt" IS NULL AND "deletedAt" IS NULL`,
      userId
    );
    const row = rows[0];
    if (!row || !row.avatarObjectKey || (row.avatarMime !== 'image/jpeg' && row.avatarMime !== 'image/png')) {
      return null;
    }
    return { objectKey: row.avatarObjectKey, mime: row.avatarMime };
  }

  private async insertDeviceWith(db: SqlExecutor, userId: string, displayName: string, key: DeviceKeyRecord, status: DeviceState, now: Date): Promise<boolean> {
    const inserted = await db.$queryRawUnsafe<Array<{ id: string }>>(
      `INSERT INTO "Device" ("id","userId","displayName","status","currentKeyVersion","enrolledAt","approvedAt")
       VALUES ($1::uuid, $2::uuid, $3, $4::"DeviceStatus", $5::int, $6::timestamp(3), $7::timestamp(3))
       ON CONFLICT ("id") DO NOTHING RETURNING "id"::text AS "id"`,
      key.deviceId,
      userId,
      displayName,
      status,
      key.keyVersion,
      ts(now),
      status === 'APPROVED' ? ts(now) : null
    );
    if (inserted.length === 0) return false;
    await db.$executeRawUnsafe(
      `INSERT INTO "DeviceKeyVersion" ("deviceId","keyVersion","x25519Public","ed25519Public","bundleSignature","createdAt")
       VALUES ($1::uuid, $2::int, $3, $4, $5, $6::timestamp(3))`,
      key.deviceId,
      key.keyVersion,
      key.x25519Public,
      key.ed25519Public,
      key.bundleSignature,
      ts(now)
    );
    return true;
  }

  private async insertRefreshWith(db: SqlExecutor, t: NewRefreshToken, sessionId: string, familyId: string, parentId: string | null, now: Date): Promise<void> {
    await db.$executeRawUnsafe(
      `INSERT INTO "RefreshToken" ("id","sessionId","familyId","selector","tokenHash","parentId","createdAt","expiresAt")
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid, $7::timestamp(3), $8::timestamp(3))`,
      t.id,
      sessionId,
      familyId,
      t.selector,
      t.tokenHash,
      parentId,
      ts(now),
      ts(t.expiresAt)
    );
  }

  private async insertSessionWith(db: SqlExecutor, s: NewSession, now: Date): Promise<void> {
    await db.$executeRawUnsafe(
      `INSERT INTO "Session" ("id","userId","deviceId","active","familyId","createdAt","lastSeenAt","expiresAt")
       VALUES ($1::uuid, $2::uuid, $3::uuid, true, $4::uuid, $5::timestamp(3), $5::timestamp(3), $6::timestamp(3))`,
      s.id,
      s.userId,
      s.deviceId,
      s.familyId,
      ts(now),
      ts(s.expiresAt)
    );
    await this.insertRefreshWith(db, s.refresh, s.id, s.familyId, null, now);
  }

  async createAccount(account: NewAccount, now: Date): Promise<'created' | 'email_taken' | 'device_taken'> {
    try {
      await this.db.$transaction(async (tx) => {
        const user = await tx.$queryRawUnsafe<Array<{ id: string }>>(
          `INSERT INTO "User" ("id","normalizedEmail","passwordHash","displayName","createdAt","updatedAt")
           VALUES ($1::uuid, $2, $3, $4, $5::timestamp(3), $5::timestamp(3))
           ON CONFLICT ("normalizedEmail") DO NOTHING RETURNING "id"::text AS "id"`,
          account.user.id,
          account.user.normalizedEmail,
          account.user.passwordHash,
          account.user.displayName,
          ts(now)
        );
        if (user.length === 0) throw new Rollback('email_taken');
        if (!(await this.insertDeviceWith(tx, account.user.id, account.device.displayName, account.device.key, 'APPROVED', now))) {
          throw new Rollback('device_taken');
        }
        await this.insertSessionWith(tx, account.session, now);
      });
      return 'created';
    } catch (error) {
      if (error instanceof Rollback) return error.reason;
      throw error;
    }
  }

  private toDevice(row: DeviceRow): DeviceRecord {
    const currentKey =
      row.keyVersion !== null && row.x25519Public !== null && row.ed25519Public !== null && row.bundleSignature !== null
        ? { deviceId: row.id, keyVersion: row.keyVersion, x25519Public: row.x25519Public, ed25519Public: row.ed25519Public, bundleSignature: row.bundleSignature }
        : null;
    return { id: row.id, userId: row.userId, status: row.status, currentKeyVersion: row.currentKeyVersion, currentKey };
  }

  async getDevice(deviceId: string): Promise<DeviceRecord | null> {
    const rows = await this.db.$queryRawUnsafe<DeviceRow[]>(
      `SELECT d."id"::text AS "id", d."userId"::text AS "userId", d."status"::text AS "status", d."currentKeyVersion",
              k."keyVersion", k."x25519Public", k."ed25519Public", k."bundleSignature"
         FROM "Device" d
         LEFT JOIN "DeviceKeyVersion" k ON k."deviceId" = d."id" AND k."keyVersion" = d."currentKeyVersion"
        WHERE d."id" = $1::uuid`,
      deviceId
    );
    return rows[0] ? this.toDevice(rows[0]) : null;
  }

  async getDeviceKey(userId: string, deviceId: string, keyVersion: number) {
    const rows = await this.db.$queryRawUnsafe<
      Array<{ x25519Public: string; ed25519Public: string; bundleSignature: string; status: DeviceState; currentKeyVersion: number }>
    >(
      `SELECT k."x25519Public", k."ed25519Public", k."bundleSignature", d."status"::text AS "status", d."currentKeyVersion"
         FROM "DeviceKeyVersion" k JOIN "Device" d ON d."id" = k."deviceId"
        WHERE d."userId" = $1::uuid AND d."id" = $2::uuid AND k."keyVersion" = $3::int`,
      userId,
      deviceId,
      keyVersion
    );
    const row = rows[0];
    if (!row) return null;
    return {
      key: { deviceId, keyVersion, x25519Public: row.x25519Public, ed25519Public: row.ed25519Public, bundleSignature: row.bundleSignature },
      status: row.status,
      currentKeyVersion: row.currentKeyVersion
    };
  }

  async createPendingDevice(device: NewPendingDevice, now: Date): Promise<'created' | 'device_taken'> {
    try {
      await this.db.$transaction(async (tx) => {
        if (!(await this.insertDeviceWith(tx, device.userId, device.displayName, device.key, 'PENDING', now))) {
          throw new Rollback('device_taken');
        }
        await this.insertChallengeWith(tx, device.enrollment);
      });
      return 'created';
    } catch (error) {
      if (error instanceof Rollback) return 'device_taken';
      throw error;
    }
  }

  renewEnrollment(enrollment: ChallengeRecord): Promise<void> {
    return this.insertChallengeWith(this.db, enrollment);
  }

  async approveDevice(params: {
    userId: string;
    approvingDeviceId: string;
    targetDeviceId: string;
    approvalSignature: string;
    maxApprovedDevices: number;
    now: Date;
    verifySignature: (approvingEd25519Public: string, target: DeviceKeyRecord) => boolean;
  }): Promise<ApproveDeviceResult> {
    return this.db.$transaction(async (tx): Promise<ApproveDeviceResult> => {
      const users = await tx.$queryRawUnsafe<Array<{ disabledAt: Date | null; deletedAt: Date | null }>>(
        `SELECT "disabledAt", "deletedAt" FROM "User" WHERE "id" = $1::uuid FOR UPDATE`,
        params.userId
      );
      const user = users[0];
      if (!user || user.disabledAt !== null || user.deletedAt !== null) {
        return { kind: 'not_approved_approver' };
      }

      const ids = [...new Set([params.approvingDeviceId, params.targetDeviceId])].sort();
      const lockedDevices = await tx.$queryRawUnsafe<
        Array<{
          id: string;
          userId: string;
          status: DeviceState;
          keyVersion: number;
          displayName: string;
          enrolledAt: Date;
          revokedAt: Date | null;
        }>
      >(
        `SELECT "id"::text AS "id", "userId"::text AS "userId", "status"::text AS "status",
                "currentKeyVersion" AS "keyVersion", "displayName", "enrolledAt", "revokedAt"
           FROM "Device"
          WHERE "id" = ANY($1::uuid[])
          ORDER BY "id"
            FOR UPDATE`,
        ids
      );

      const approving = lockedDevices.find((d) => d.id === params.approvingDeviceId);
      const target = lockedDevices.find((d) => d.id === params.targetDeviceId);

      if (!approving || approving.userId !== params.userId || approving.status !== 'APPROVED') {
        return { kind: 'not_approved_approver' };
      }
      if (!target || target.userId !== params.userId) {
        return { kind: 'not_found' };
      }
      if (target.status === 'REVOKED') return { kind: 'revoked' };
      if (target.status === 'APPROVED') return { kind: 'already_approved' };

      const keys = await tx.$queryRawUnsafe<DeviceKeyRecord[]>(
        `SELECT "deviceId"::text AS "deviceId", "keyVersion", "x25519Public", "ed25519Public", "bundleSignature"
           FROM "DeviceKeyVersion"
          WHERE ("deviceId" = $1::uuid AND "keyVersion" = $2::int)
             OR ("deviceId" = $3::uuid AND "keyVersion" = $4::int)`,
        approving.id,
        approving.keyVersion,
        target.id,
        target.keyVersion
      );
      const approvingKey = keys.find((k) => k.deviceId === approving.id);
      const targetKey = keys.find((k) => k.deviceId === target.id);
      if (!approvingKey) return { kind: 'not_approved_approver' };
      if (!targetKey || !params.verifySignature(approvingKey.ed25519Public, targetKey)) {
        return { kind: 'invalid_signature' };
      }

      const counts = await tx.$queryRawUnsafe<Array<{ n: number }>>(
        `SELECT count(*)::int AS "n" FROM "Device" WHERE "userId" = $1::uuid AND "status" = 'APPROVED'`,
        params.userId
      );
      if ((counts[0]?.n ?? 0) >= params.maxApprovedDevices) {
        return { kind: 'max_devices' };
      }

      await tx.$executeRawUnsafe(
        `UPDATE "Device"
            SET "status" = 'APPROVED'::"DeviceStatus",
                "approvedAt" = $2::timestamp(3),
                "approvedByDeviceId" = $3::uuid,
                "approvalSignature" = $4
          WHERE "id" = $1::uuid`,
        target.id,
        ts(params.now),
        approving.id,
        params.approvalSignature
      );
      await tx.$executeRawUnsafe(
        `UPDATE "User" SET "deviceRosterVersion" = "deviceRosterVersion" + 1, "updatedAt" = $2::timestamp(3)
          WHERE "id" = $1::uuid`,
        params.userId,
        ts(params.now)
      );

      return {
        kind: 'approved',
        device: {
          id: target.id,
          status: 'APPROVED',
          keyVersion: target.keyVersion,
          displayName: target.displayName,
          enrolledAt: target.enrolledAt,
          revokedAt: target.revokedAt,
          bundle: targetKey
        }
      };
    });
  }

  async listUserDevices(userId: string): Promise<DeviceSummary[]> {
    const rows = await this.db.$queryRawUnsafe<
      Array<{
        id: string;
        status: DeviceState;
        keyVersion: number;
        displayName: string;
        enrolledAt: Date;
        revokedAt: Date | null;
        x25519Public: string | null;
        ed25519Public: string | null;
        bundleSignature: string | null;
      }>
    >(
      `SELECT d."id"::text AS "id", d."status"::text AS "status", d."currentKeyVersion" AS "keyVersion",
              d."displayName", d."enrolledAt", d."revokedAt",
              k."x25519Public", k."ed25519Public", k."bundleSignature"
         FROM "Device" d
         LEFT JOIN "DeviceKeyVersion" k ON k."deviceId" = d."id" AND k."keyVersion" = d."currentKeyVersion"
        WHERE d."userId" = $1::uuid
        ORDER BY d."enrolledAt" DESC, d."id" ASC`,
      userId
    );
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      keyVersion: row.keyVersion,
      displayName: row.displayName,
      enrolledAt: row.enrolledAt,
      revokedAt: row.revokedAt,
      bundle:
        row.x25519Public && row.ed25519Public && row.bundleSignature
          ? {
              deviceId: row.id,
              keyVersion: row.keyVersion,
              x25519Public: row.x25519Public,
              ed25519Public: row.ed25519Public,
              bundleSignature: row.bundleSignature
            }
          : null
    }));
  }

  async listUserSessions(userId: string): Promise<SessionSummary[]> {
    return this.db.$queryRawUnsafe<SessionSummary[]>(
      `SELECT "id"::text AS "id", "deviceId"::text AS "deviceId", "active",
              "createdAt", "expiresAt", "lastSeenAt"
         FROM "Session"
        WHERE "userId" = $1::uuid
        ORDER BY "createdAt" DESC, "id" ASC`,
      userId
    );
  }

  async revokeOwnSession(userId: string, sessionId: string, reason: string, now: Date): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<{ userId: string; familyId: string }>>(
        `SELECT "userId"::text AS "userId", "familyId"::text AS "familyId" FROM "Session" WHERE "id" = $1::uuid FOR UPDATE`,
        sessionId
      );
      const row = rows[0];
      if (!row || row.userId !== userId) return false;
      await this.revokeFamilyWith(tx, sessionId, row.familyId, reason, now);
      return true;
    });
  }

  async revokeOwnDevice(
    userId: string,
    deviceId: string,
    reason: string,
    now: Date
  ): Promise<{ found: boolean; revokedSessionIds: string[] }> {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT 1 FROM "User" WHERE "id" = $1::uuid FOR UPDATE`, userId);
      const rows = await tx.$queryRawUnsafe<Array<{ userId: string; status: DeviceState }>>(
        `SELECT "userId"::text AS "userId", "status"::text AS "status" FROM "Device" WHERE "id" = $1::uuid FOR UPDATE`,
        deviceId
      );
      const device = rows[0];
      if (!device || device.userId !== userId) return { found: false, revokedSessionIds: [] };
      if (device.status !== 'REVOKED') {
        await tx.$executeRawUnsafe(
          `UPDATE "Device" SET "status" = 'REVOKED'::"DeviceStatus", "revokedAt" = $2::timestamp(3),
                  "pushProvider" = NULL, "pushToken" = NULL
            WHERE "id" = $1::uuid`,
          deviceId,
          ts(now)
        );
        await tx.$executeRawUnsafe(
          `UPDATE "User" SET "deviceRosterVersion" = "deviceRosterVersion" + 1, "updatedAt" = $2::timestamp(3)
            WHERE "id" = $1::uuid`,
          userId,
          ts(now)
        );
      }
      await tx.$executeRawUnsafe(
        `UPDATE "RefreshToken" SET "revokedAt" = $2::timestamp(3)
          WHERE "sessionId" IN (SELECT "id" FROM "Session" WHERE "deviceId" = $1::uuid)
            AND "revokedAt" IS NULL`,
        deviceId,
        ts(now)
      );
      const revoked = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `UPDATE "Session" SET "active" = false, "revokedAt" = $2::timestamp(3), "revokeReason" = $3
          WHERE "deviceId" = $1::uuid AND "active" = true
          RETURNING "id"::text AS "id"`,
        deviceId,
        ts(now),
        reason
      );
      return { found: true, revokedSessionIds: revoked.map((r) => r.id) };
    });
  }

  async setDevicePushToken(
    userId: string,
    deviceId: string,
    provider: string,
    token: string
  ): Promise<'ok' | 'not_found' | 'not_approved'> {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<{ userId: string; status: DeviceState }>>(
        `SELECT "userId"::text AS "userId", "status"::text AS "status" FROM "Device" WHERE "id" = $1::uuid FOR UPDATE`,
        deviceId
      );
      const device = rows[0];
      if (!device || device.userId !== userId) return 'not_found';
      if (device.status !== 'APPROVED') return 'not_approved';
      await tx.$executeRawUnsafe(
        `UPDATE "Device" SET "pushProvider" = $2, "pushToken" = $3 WHERE "id" = $1::uuid`,
        deviceId,
        provider,
        token
      );
      return 'ok';
    });
  }

  async clearDevicePushToken(userId: string, deviceId: string): Promise<boolean> {
    const changed = await this.db.$executeRawUnsafe(
      `UPDATE "Device" SET "pushProvider" = NULL, "pushToken" = NULL WHERE "id" = $1::uuid AND "userId" = $2::uuid`,
      deviceId,
      userId
    );
    return changed === 1;
  }

  async createSession(session: NewSession, now: Date): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT d."id"::text AS "id" FROM "User" u JOIN "Device" d ON d."userId" = u."id"
          WHERE u."id" = $1::uuid AND d."id" = $2::uuid AND d."status" = 'APPROVED'
            AND u."disabledAt" IS NULL AND u."deletedAt" IS NULL
          FOR SHARE OF u, d`,
        session.userId,
        session.deviceId
      );
      if (rows.length === 0) return false;
      await this.insertSessionWith(tx, session, now);
      return true;
    });
  }

  async findRefresh(selector: string): Promise<RefreshLookup | null> {
    const rows = await this.db.$queryRawUnsafe<Array<RefreshLookup & { usedAt: Date | null }>>(
      `SELECT r."tokenHash", r."familyId"::text AS "familyId", s."id"::text AS "sessionId", s."userId"::text AS "userId",
              s."deviceId"::text AS "deviceId", r."usedAt"
         FROM "RefreshToken" r JOIN "Session" s ON s."id" = r."sessionId"
        WHERE r."selector" = $1`,
      selector
    );
    const row = rows[0];
    if (!row) return null;
    return { tokenHash: row.tokenHash, familyId: row.familyId, sessionId: row.sessionId, userId: row.userId, deviceId: row.deviceId, used: row.usedAt !== null };
  }

  private async revokeFamilyWith(db: SqlExecutor, sessionId: string, familyId: string, reason: string, now: Date): Promise<void> {
    await db.$executeRawUnsafe(
      `UPDATE "RefreshToken" SET "revokedAt" = $2::timestamp(3) WHERE "familyId" = $1::uuid AND "revokedAt" IS NULL`,
      familyId,
      ts(now)
    );
    await db.$executeRawUnsafe(
      `UPDATE "Session" SET "active" = false, "revokedAt" = $2::timestamp(3), "revokeReason" = $3
        WHERE "id" = $1::uuid AND "active" = true`,
      sessionId,
      ts(now),
      reason
    );
  }

  async rotateRefresh(selector: string, tokenHash: string, child: NewRefreshToken, now: Date, audit: AuditRecord): Promise<RotateResult> {
    return this.db.$transaction(async (tx): Promise<RotateResult> => {
      const tokens = await tx.$queryRawUnsafe<TokenRow[]>(
        `SELECT "id"::text AS "id", "tokenHash", "familyId"::text AS "familyId", "sessionId"::text AS "sessionId",
                "expiresAt", "usedAt", "revokedAt"
           FROM "RefreshToken" WHERE "selector" = $1 FOR UPDATE`,
        selector
      );
      const token = tokens[0];
      if (!token || !sameTokenHash(token.tokenHash, tokenHash)) return { kind: 'invalid' };
      const sessions = await tx.$queryRawUnsafe<SessionRow[]>(
        `SELECT s."id"::text AS "id", s."userId"::text AS "userId", s."deviceId"::text AS "deviceId", s."active", s."expiresAt",
                u."disabledAt", u."deletedAt", d."status"::text AS "deviceStatus"
           FROM "Session" s JOIN "User" u ON u."id" = s."userId" JOIN "Device" d ON d."id" = s."deviceId"
          WHERE s."id" = $1::uuid
          FOR UPDATE OF s`,
        token.sessionId
      );
      const session = sessions[0];
      if (!session) return { kind: 'invalid' };
      if (token.usedAt) {
        await this.revokeFamilyWith(tx, session.id, token.familyId, 'refresh_reuse', now);
        await this.auditWith(tx, { ...audit, actorUserId: session.userId, actorSessionId: session.id, targetType: 'session', targetId: session.id });
        return { kind: 'reused', sessionId: session.id, userId: session.userId };
      }
      if (
        token.revokedAt ||
        token.expiresAt <= now ||
        !session.active ||
        session.expiresAt <= now ||
        session.disabledAt ||
        session.deletedAt ||
        session.deviceStatus !== 'APPROVED'
      ) {
        return { kind: 'invalid' };
      }
      await tx.$executeRawUnsafe(`UPDATE "RefreshToken" SET "usedAt" = $2::timestamp(3) WHERE "id" = $1::uuid`, token.id, ts(now));
      const boundedChild: NewRefreshToken = {
        ...child,
        expiresAt: child.expiresAt < session.expiresAt ? child.expiresAt : session.expiresAt
      };
      await this.insertRefreshWith(tx, boundedChild, session.id, token.familyId, token.id, now);
      await tx.$executeRawUnsafe(`UPDATE "Session" SET "lastSeenAt" = $2::timestamp(3) WHERE "id" = $1::uuid`, session.id, ts(now));
      return { kind: 'rotated', sessionId: session.id, userId: session.userId, deviceId: session.deviceId, familyId: token.familyId };
    });
  }

  async revokeSession(sessionId: string, reason: string, now: Date): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<{ familyId: string }>>(
        `SELECT "familyId"::text AS "familyId" FROM "Session" WHERE "id" = $1::uuid FOR UPDATE`,
        sessionId
      );
      if (rows[0]) await this.revokeFamilyWith(tx, sessionId, rows[0].familyId, reason, now);
    });
  }

  async isSessionUsable(sessionId: string, userId: string, deviceId: string, now: Date): Promise<boolean> {
    const rows = await this.db.$queryRawUnsafe<Array<{ ok: number }>>(
      `SELECT 1 AS "ok"
         FROM "Session" s JOIN "User" u ON u."id" = s."userId" JOIN "Device" d ON d."id" = s."deviceId"
        WHERE s."id" = $1::uuid AND s."userId" = $2::uuid AND s."deviceId" = $3::uuid
          AND s."active" = true AND s."expiresAt" > $4::timestamp(3)
          AND u."disabledAt" IS NULL AND u."deletedAt" IS NULL
          AND d."userId" = u."id" AND d."status" = 'APPROVED'`,
      sessionId,
      userId,
      deviceId,
      ts(now)
    );
    return rows.length === 1;
  }

  async listAuditEvents(
    limit: number,
    cursor: { ms: number; id: string } | null
  ): Promise<{ items: StoredAuditEvent[]; nextCursor: string | null }> {
    const rows = await this.db.$queryRawUnsafe<StoredAuditEvent[]>(
      `SELECT "id"::text AS "id", "actorUserId"::text AS "actorUserId", "action",
              "targetType", "targetId", "outcome"::text AS "outcome", "requestId", "createdAt"
         FROM "AuditEvent"
        WHERE ($1::timestamp(3) IS NULL OR ("createdAt", "id") < ($1::timestamp(3), $2::uuid))
        ORDER BY "createdAt" DESC, "id" DESC
        LIMIT $3::int`,
      cursor ? new Date(cursor.ms).toISOString() : null,
      cursor?.id ?? null,
      limit + 1
    );
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: rows.length > limit && last ? `${last.createdAt.getTime()}:${last.id}` : null
    };
  }

  async disableUser(targetUserId: string, reason: string, now: Date, audit: AuditRecord): Promise<DisableUserResult> {
    return this.db.$transaction(async (tx): Promise<DisableUserResult> => {
      const locked = await tx.$queryRawUnsafe<
        Array<{ id: string; globalRole: GlobalRole; disabledAt: Date | null; deletedAt: Date | null }>
      >(
        `SELECT "id"::text AS "id", "globalRole"::text AS "globalRole", "disabledAt", "deletedAt"
           FROM "User"
          WHERE "id" = $1::uuid
             OR ("globalRole" = 'ADMIN'::"GlobalRole" AND "disabledAt" IS NULL AND "deletedAt" IS NULL)
          ORDER BY "id"
            FOR UPDATE`,
        targetUserId
      );
      const target = locked.find((r) => r.id === targetUserId);
      if (!target || target.deletedAt !== null) return { kind: 'not_found' };
      const activeAdmins = locked.filter((r) => r.globalRole === 'ADMIN' && r.disabledAt === null && r.deletedAt === null);
      if (target.globalRole === 'ADMIN' && target.disabledAt === null && activeAdmins.length <= 1) {
        return { kind: 'sole_admin' };
      }
      await tx.$executeRawUnsafe(
        `UPDATE "User" SET "disabledAt" = COALESCE("disabledAt", $2::timestamp(3)), "updatedAt" = $2::timestamp(3)
          WHERE "id" = $1::uuid`,
        targetUserId,
        ts(now)
      );
      await tx.$executeRawUnsafe(
        `UPDATE "RefreshToken" SET "revokedAt" = $2::timestamp(3)
          WHERE "sessionId" IN (SELECT "id" FROM "Session" WHERE "userId" = $1::uuid)
            AND "revokedAt" IS NULL`,
        targetUserId,
        ts(now)
      );
      const revoked = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `UPDATE "Session" SET "active" = false, "revokedAt" = $2::timestamp(3), "revokeReason" = $3
          WHERE "userId" = $1::uuid AND "active" = true
          RETURNING "id"::text AS "id"`,
        targetUserId,
        ts(now),
        reason
      );
      await this.auditWith(tx, audit);
      return { kind: 'disabled', revokedSessionIds: revoked.map((r) => r.id) };
    });
  }

  private async auditWith(db: SqlExecutor, e: AuditRecord): Promise<void> {
    await db.$executeRawUnsafe(
      `INSERT INTO "AuditEvent" ("id","actorUserId","actorSessionId","action","targetType","targetId","outcome","requestId","metadata")
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::"AuditOutcome", $8, $9::jsonb)`,
      randomUUID(),
      e.actorUserId ?? null,
      e.actorSessionId ?? null,
      e.action,
      e.targetType ?? null,
      e.targetId ?? null,
      e.outcome,
      e.requestId,
      e.metadata ? JSON.stringify(e.metadata) : null
    );
  }

  audit(event: AuditRecord): Promise<void> {
    return this.auditWith(this.db, event);
  }
}
