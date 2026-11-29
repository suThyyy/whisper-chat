/*
 * PostgreSQL AuthStore over User, Device, DeviceKeyVersion, AuthChallenge, Session, RefreshToken
 * and AuditEvent. Parameterized raw SQL (same structural SqlClient as the messaging store) because
 * refresh rotation needs SELECT ... FOR UPDATE on the token and session rows.
 */
import { randomUUID } from 'node:crypto';
import type { SqlClient, SqlExecutor } from '../messages/prisma-store.js';
import { sameTokenHash } from '../sessions/refresh-token.js';
import type {
  AuditRecord,
  AuthStore,
  ChallengeRecord,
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

const USER_COLUMNS = `"id"::text AS "id", "normalizedEmail", "passwordHash", "displayName", "about", "globalRole"::text AS "globalRole", "createdAt", "disabledAt", "deletedAt"`;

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

  async listUserDevices(userId: string): Promise<DeviceSummary[]> {
    return this.db.$queryRawUnsafe<DeviceSummary[]>(
      `SELECT "id"::text AS "id", "status"::text AS "status", "currentKeyVersion" AS "keyVersion",
              "displayName", "enrolledAt", "revokedAt"
         FROM "Device"
        WHERE "userId" = $1::uuid
        ORDER BY "enrolledAt" DESC, "id" ASC`,
      userId
    );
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
