/*
 * PostgreSQL AccessStore over the tables of server/prisma/schema.prisma.
 *
 * Parameterized raw SQL only ($1..$n, never built from input), because the services need explicit
 * row locks: pair advisory lock, Chat row FOR UPDATE, member User rows FOR SHARE in id order
 * (plan section 4 lock order, shared with message commit and device revoke). Typed against the
 * structural SqlClient of the messages store so it compiles before `prisma generate`.
 */
import type { SqlClient, SqlExecutor } from '../messages/prisma-store.js';
import { canonicalPair, directPairKey, type GroupRole } from '../policy/index.js';
import {
  decodeNameCursor,
  encodeNameCursor,
  parseChatCursor,
  type AccessStore,
  type AccessTx,
  type ChatKind,
  type ChatRecord,
  type FriendStatus,
  type FriendshipRecord,
  type InviteRecord,
  type InviteState,
  type MemberRecord,
  type MemberView,
  type PendingInvite,
  type Page,
  type RosterDeviceView,
  type RosterSnapshot,
  type UserRecord
} from './store.js';

const ts = (date: Date): string => date.toISOString();

interface UserRow {
  id: string;
  displayName: string;
  about: string;
  createdAt: Date;
  disabledAt?: Date | null;
  deletedAt?: Date | null;
}

interface FriendshipRow {
  id: string;
  requesterId: string;
  recipientId: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

interface ChatRow {
  id: string;
  type: string;
  name: string | null;
  creatorId: string;
  membershipVersion: number;
  dissolvedAt: Date | null;
  createdAt: Date;
}

interface MemberRow {
  chatId: string;
  userId: string;
  role: string;
  joinedAt: Date;
  leftAt: Date | null;
}

interface InviteRow {
  id: string;
  chatId: string;
  inviterId: string;
  inviteeId: string;
  status: string;
  expiresAt: Date;
  createdAt: Date;
}

const USER_COLUMNS = `u."id"::text AS "id", u."displayName", u."about", u."createdAt"`;
const FRIENDSHIP_COLUMNS = `"id"::text AS "id", "requesterId"::text AS "requesterId", "recipientId"::text AS "recipientId",
  "status"::text AS "status", "createdAt", "updatedAt"`;
const CHAT_COLUMNS = `"id"::text AS "id", "type"::text AS "type", "name", "creatorId"::text AS "creatorId",
  "membershipVersion", "dissolvedAt", "createdAt"`;
const MEMBER_COLUMNS = `"chatId"::text AS "chatId", "userId"::text AS "userId", "role"::text AS "role", "joinedAt", "leftAt"`;
const INVITE_COLUMNS = `"id"::text AS "id", "chatId"::text AS "chatId", "inviterId"::text AS "inviterId",
  "inviteeId"::text AS "inviteeId", "status"::text AS "status", "expiresAt", "createdAt"`;

const toUser = (row: UserRow): UserRecord => ({
  id: row.id,
  displayName: row.displayName,
  about: row.about,
  createdAt: row.createdAt,
  active: !row.disabledAt && !row.deletedAt
});
const toFriendship = (row: FriendshipRow): FriendshipRecord => ({
  id: row.id,
  requesterId: row.requesterId,
  recipientId: row.recipientId,
  status: row.status.toLowerCase() as FriendStatus,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
});
const toChat = (row: ChatRow): ChatRecord => ({
  id: row.id,
  type: row.type.toLowerCase() as ChatKind,
  name: row.name,
  creatorId: row.creatorId,
  membershipVersion: row.membershipVersion,
  dissolvedAt: row.dissolvedAt,
  createdAt: row.createdAt
});
const toMember = (row: MemberRow): MemberRecord => ({
  chatId: row.chatId,
  userId: row.userId,
  role: row.role.toLowerCase() as GroupRole,
  joinedAt: row.joinedAt,
  leftAt: row.leftAt
});
const toInvite = (row: InviteRow): InviteRecord => ({
  id: row.id,
  chatId: row.chatId,
  inviterId: row.inviterId,
  inviteeId: row.inviteeId,
  status: row.status.toLowerCase() as InviteState,
  expiresAt: row.expiresAt,
  createdAt: row.createdAt
});

/** `\`, `%` and `_` are literal in a user-typed prefix. */
const likePrefix = (prefix: string): string => `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

function pageOf<T>(rows: T[], limit: number, cursorOf: (row: T) => string): Page<T> {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit && items.length > 0 ? cursorOf(items[items.length - 1] as T) : null };
}

class PrismaAccessTx implements AccessTx {
  constructor(private readonly db: SqlExecutor) {}

  private one<T>(rows: T[]): T | null {
    return rows[0] ?? null;
  }

  async lockPair(a: string, b: string): Promise<void> {
    await this.db.$queryRawUnsafe(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))::text AS "locked"`, directPairKey(a, b));
  }

  async lockUsers(ids: readonly string[]): Promise<void> {
    const sorted = [...new Set(ids)].sort();
    if (sorted.length === 0) return;
    await this.db.$queryRawUnsafe(`SELECT 1 FROM "User" WHERE "id" = ANY($1::uuid[]) ORDER BY "id" FOR SHARE`, sorted);
  }

  async getUser(id: string): Promise<UserRecord | null> {
    const rows = await this.db.$queryRawUnsafe<UserRow[]>(
      `SELECT ${USER_COLUMNS}, u."disabledAt", u."deletedAt" FROM "User" u WHERE u."id" = $1::uuid`,
      id
    );
    const row = this.one(rows);
    return row ? toUser(row) : null;
  }

  async hasBlock(ownerId: string, targetId: string): Promise<boolean> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(
      `SELECT 1 FROM "Block" WHERE "ownerId" = $1::uuid AND "targetId" = $2::uuid`,
      ownerId,
      targetId
    );
    return rows.length > 0;
  }

  async putBlock(ownerId: string, targetId: string, now: Date): Promise<void> {
    await this.db.$executeRawUnsafe(
      `INSERT INTO "Block" ("ownerId","targetId","createdAt") VALUES ($1::uuid,$2::uuid,$3::timestamp(3))
       ON CONFLICT ("ownerId","targetId") DO NOTHING`,
      ownerId,
      targetId,
      ts(now)
    );
  }

  async deleteBlock(ownerId: string, targetId: string): Promise<void> {
    await this.db.$executeRawUnsafe(`DELETE FROM "Block" WHERE "ownerId" = $1::uuid AND "targetId" = $2::uuid`, ownerId, targetId);
  }

  async findFriendship(a: string, b: string): Promise<FriendshipRecord | null> {
    const { low, high } = canonicalPair(a, b);
    const rows = await this.db.$queryRawUnsafe<FriendshipRow[]>(
      `SELECT ${FRIENDSHIP_COLUMNS} FROM "Friendship" WHERE "lowUserId" = $1::uuid AND "highUserId" = $2::uuid FOR UPDATE`,
      low,
      high
    );
    const row = this.one(rows);
    return row ? toFriendship(row) : null;
  }

  async getFriendship(id: string): Promise<FriendshipRecord | null> {
    const rows = await this.db.$queryRawUnsafe<FriendshipRow[]>(
      `SELECT ${FRIENDSHIP_COLUMNS} FROM "Friendship" WHERE "id" = $1::uuid FOR UPDATE`,
      id
    );
    const row = this.one(rows);
    return row ? toFriendship(row) : null;
  }

  async insertFriendship(input: { id: string; requesterId: string; recipientId: string; now: Date }): Promise<boolean> {
    const { low, high } = canonicalPair(input.requesterId, input.recipientId);
    const inserted = await this.db.$executeRawUnsafe(
      `INSERT INTO "Friendship" ("id","lowUserId","highUserId","requesterId","recipientId","status","createdAt","updatedAt")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'PENDING',$6::timestamp(3),$6::timestamp(3))
       ON CONFLICT ("lowUserId","highUserId") DO NOTHING`,
      input.id,
      low,
      high,
      input.requesterId,
      input.recipientId,
      ts(input.now)
    );
    return inserted === 1;
  }

  async setFriendship(id: string, patch: { status: FriendStatus; requesterId?: string; recipientId?: string }, now: Date): Promise<void> {
    await this.db.$executeRawUnsafe(
      `UPDATE "Friendship" SET "status" = $2::"FriendshipStatus",
              "requesterId" = COALESCE($3::uuid, "requesterId"), "recipientId" = COALESCE($4::uuid, "recipientId"),
              "updatedAt" = $5::timestamp(3)
        WHERE "id" = $1::uuid`,
      id,
      patch.status.toUpperCase(),
      patch.requesterId ?? null,
      patch.recipientId ?? null,
      ts(now)
    );
  }

  async deleteFriendship(id: string): Promise<void> {
    await this.db.$executeRawUnsafe(`DELETE FROM "Friendship" WHERE "id" = $1::uuid`, id);
  }

  async lockChat(chatId: string): Promise<ChatRecord | null> {
    const rows = await this.db.$queryRawUnsafe<ChatRow[]>(`SELECT ${CHAT_COLUMNS} FROM "Chat" WHERE "id" = $1::uuid FOR UPDATE`, chatId);
    const row = this.one(rows);
    return row ? toChat(row) : null;
  }

  async findDirectChat(pairKey: string): Promise<ChatRecord | null> {
    const rows = await this.db.$queryRawUnsafe<ChatRow[]>(`SELECT ${CHAT_COLUMNS} FROM "Chat" WHERE "directPairKey" = $1`, pairKey);
    const row = this.one(rows);
    return row ? toChat(row) : null;
  }

  async insertChat(input: {
    id: string;
    type: ChatKind;
    name: string | null;
    creatorId: string;
    directPairKey: string | null;
    now: Date;
  }): Promise<ChatRecord> {
    const rows = await this.db.$queryRawUnsafe<ChatRow[]>(
      `INSERT INTO "Chat" ("id","type","name","creatorId","directPairKey","createdAt","updatedAt")
       VALUES ($1::uuid,$2::"ChatType",$3,$4::uuid,$5,$6::timestamp(3),$6::timestamp(3))
       RETURNING ${CHAT_COLUMNS}`,
      input.id,
      input.type.toUpperCase(),
      input.name,
      input.creatorId,
      input.directPairKey,
      ts(input.now)
    );
    return toChat(rows[0] as ChatRow);
  }

  async setChatName(chatId: string, name: string, now: Date): Promise<ChatRecord> {
    const rows = await this.db.$queryRawUnsafe<ChatRow[]>(
      `UPDATE "Chat" SET "name" = $2, "updatedAt" = $3::timestamp(3) WHERE "id" = $1::uuid RETURNING ${CHAT_COLUMNS}`,
      chatId,
      name,
      ts(now)
    );
    return toChat(rows[0] as ChatRow);
  }

  async bumpMembership(chatId: string, now: Date, dissolve = false): Promise<ChatRecord> {
    const rows = await this.db.$queryRawUnsafe<ChatRow[]>(
      `UPDATE "Chat" SET "membershipVersion" = "membershipVersion" + 1,
              "dissolvedAt" = CASE WHEN $3::boolean THEN $2::timestamp(3) ELSE "dissolvedAt" END,
              "updatedAt" = $2::timestamp(3)
        WHERE "id" = $1::uuid RETURNING ${CHAT_COLUMNS}`,
      chatId,
      ts(now),
      dissolve
    );
    return toChat(rows[0] as ChatRow);
  }

  async getMember(chatId: string, userId: string): Promise<MemberRecord | null> {
    const rows = await this.db.$queryRawUnsafe<MemberRow[]>(
      `SELECT ${MEMBER_COLUMNS} FROM "Membership" WHERE "chatId" = $1::uuid AND "userId" = $2::uuid`,
      chatId,
      userId
    );
    const row = this.one(rows);
    return row ? toMember(row) : null;
  }

  async activeMemberCount(chatId: string): Promise<number> {
    const rows = await this.db.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS "n" FROM "Membership" WHERE "chatId" = $1::uuid AND "leftAt" IS NULL`,
      chatId
    );
    return rows[0]?.n ?? 0;
  }

  async upsertMember(chatId: string, userId: string, role: GroupRole, now: Date): Promise<void> {
    await this.db.$executeRawUnsafe(
      `INSERT INTO "Membership" ("chatId","userId","role","joinedAt","leftAt")
       VALUES ($1::uuid,$2::uuid,$3::"MembershipRole",$4::timestamp(3),NULL)
       ON CONFLICT ("chatId","userId") DO UPDATE SET "role" = EXCLUDED."role", "joinedAt" = EXCLUDED."joinedAt", "leftAt" = NULL`,
      chatId,
      userId,
      role.toUpperCase(),
      ts(now)
    );
  }

  async setMemberRole(chatId: string, userId: string, role: GroupRole): Promise<void> {
    await this.db.$executeRawUnsafe(
      `UPDATE "Membership" SET "role" = $3::"MembershipRole" WHERE "chatId" = $1::uuid AND "userId" = $2::uuid`,
      chatId,
      userId,
      role.toUpperCase()
    );
  }

  async endMember(chatId: string, userId: string, now: Date): Promise<void> {
    await this.db.$executeRawUnsafe(
      `UPDATE "Membership" SET "leftAt" = $3::timestamp(3) WHERE "chatId" = $1::uuid AND "userId" = $2::uuid AND "leftAt" IS NULL`,
      chatId,
      userId,
      ts(now)
    );
  }

  async peekInvite(id: string): Promise<InviteRecord | null> {
    const rows = await this.db.$queryRawUnsafe<InviteRow[]>(`SELECT ${INVITE_COLUMNS} FROM "GroupInvite" WHERE "id" = $1::uuid`, id);
    const row = this.one(rows);
    return row ? toInvite(row) : null;
  }

  async getInvite(id: string): Promise<InviteRecord | null> {
    const rows = await this.db.$queryRawUnsafe<InviteRow[]>(
      `SELECT ${INVITE_COLUMNS} FROM "GroupInvite" WHERE "id" = $1::uuid FOR UPDATE`,
      id
    );
    const row = this.one(rows);
    return row ? toInvite(row) : null;
  }

  async findPendingInvite(chatId: string, inviteeId: string): Promise<InviteRecord | null> {
    const rows = await this.db.$queryRawUnsafe<InviteRow[]>(
      `SELECT ${INVITE_COLUMNS} FROM "GroupInvite" WHERE "chatId" = $1::uuid AND "inviteeId" = $2::uuid AND "status" = 'PENDING'`,
      chatId,
      inviteeId
    );
    const row = this.one(rows);
    return row ? toInvite(row) : null;
  }

  async insertInvite(input: { id: string; chatId: string; inviterId: string; inviteeId: string; expiresAt: Date; now: Date }): Promise<boolean> {
    const inserted = await this.db.$executeRawUnsafe(
      `INSERT INTO "GroupInvite" ("id","chatId","inviterId","inviteeId","status","expiresAt","createdAt")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,'PENDING',$5::timestamp(3),$6::timestamp(3))
       ON CONFLICT ("chatId","inviteeId") WHERE "status" = 'PENDING' DO NOTHING`,
      input.id,
      input.chatId,
      input.inviterId,
      input.inviteeId,
      ts(input.expiresAt),
      ts(input.now)
    );
    return inserted === 1;
  }

  async setInviteStatus(id: string, status: InviteState, now: Date): Promise<void> {
    await this.db.$executeRawUnsafe(
      `UPDATE "GroupInvite" SET "status" = $2::"InviteStatus", "respondedAt" = $3::timestamp(3) WHERE "id" = $1::uuid`,
      id,
      status.toUpperCase(),
      ts(now)
    );
  }

  async expirePendingInvites(chatId: string, now: Date): Promise<void> {
    await this.db.$executeRawUnsafe(
      `UPDATE "GroupInvite" SET "status" = 'EXPIRED', "respondedAt" = $2::timestamp(3) WHERE "chatId" = $1::uuid AND "status" = 'PENDING'`,
      chatId,
      ts(now)
    );
  }
}

interface RosterRow {
  membershipVersion: number;
  deviceVersions: Array<{ userId: string; version: number }>;
  devices: RosterDeviceView[];
}

export class PrismaAccessStore implements AccessStore {
  constructor(private readonly db: SqlClient) {}

  transaction<T>(fn: (tx: AccessTx) => Promise<T>): Promise<T> {
    return this.db.$transaction((executor) => fn(new PrismaAccessTx(executor)), { timeout: 10_000 });
  }

  async searchUsers(actorId: string, prefix: string, limit: number, cursor: string | null): Promise<Page<UserRecord>> {
    const at = cursor === null ? null : decodeNameCursor(cursor);
    const rows = await this.db.$queryRawUnsafe<UserRow[]>(
      `SELECT ${USER_COLUMNS} FROM "User" u
        WHERE u."id" <> $1::uuid AND u."disabledAt" IS NULL AND u."deletedAt" IS NULL
          AND lower(u."displayName") LIKE $2 ESCAPE '\\'
          AND NOT EXISTS (SELECT 1 FROM "Block" b WHERE b."ownerId" = u."id" AND b."targetId" = $1::uuid)
          AND ($3::text IS NULL OR (lower(u."displayName"), u."id"::text) > ($3::text, $4::text))
        ORDER BY lower(u."displayName"), u."id"
        LIMIT $5::int`,
      actorId,
      likePrefix(prefix.toLowerCase()),
      at?.name ?? null,
      at?.id ?? null,
      limit + 1
    );
    return pageOf(
      rows.map(toUser),
      limit,
      (u) => encodeNameCursor(u.displayName.toLowerCase(), u.id)
    );
  }

  async listFriends(actorId: string, limit: number, cursor: string | null): Promise<Page<UserRecord>> {
    const at = cursor === null ? null : decodeNameCursor(cursor);
    const rows = await this.db.$queryRawUnsafe<UserRow[]>(
      `SELECT ${USER_COLUMNS} FROM "Friendship" f
         JOIN "User" u ON u."id" = CASE WHEN f."requesterId" = $1::uuid THEN f."recipientId" ELSE f."requesterId" END
        WHERE f."status" = 'ACCEPTED' AND (f."requesterId" = $1::uuid OR f."recipientId" = $1::uuid)
          AND u."disabledAt" IS NULL AND u."deletedAt" IS NULL
          AND ($2::text IS NULL OR (lower(u."displayName"), u."id"::text) > ($2::text, $3::text))
        ORDER BY lower(u."displayName"), u."id"
        LIMIT $4::int`,
      actorId,
      at?.name ?? null,
      at?.id ?? null,
      limit + 1
    );
    return pageOf(
      rows.map(toUser),
      limit,
      (u) => encodeNameCursor(u.displayName.toLowerCase(), u.id)
    );
  }

  async listFriendRequests(actorId: string, direction: 'incoming' | 'outgoing'): Promise<Array<{ request: FriendshipRecord; user: UserRecord }>> {
    const [self, other] = direction === 'incoming' ? ['recipientId', 'requesterId'] : ['requesterId', 'recipientId'];
    const rows = await this.db.$queryRawUnsafe<Array<FriendshipRow & { uId: string; uName: string; uAbout: string; uCreatedAt: Date }>>(
      `SELECT f."id"::text AS "id", f."requesterId"::text AS "requesterId", f."recipientId"::text AS "recipientId",
              f."status"::text AS "status", f."createdAt", f."updatedAt",
              u."id"::text AS "uId", u."displayName" AS "uName", u."about" AS "uAbout", u."createdAt" AS "uCreatedAt"
         FROM "Friendship" f JOIN "User" u ON u."id" = f."${other}"
        WHERE f."status" = 'PENDING' AND f."${self}" = $1::uuid AND u."disabledAt" IS NULL AND u."deletedAt" IS NULL
        ORDER BY f."createdAt" DESC, f."id" LIMIT 100`,
      actorId
    );
    return rows.map((row) => ({
      request: toFriendship(row),
      user: { id: row.uId, displayName: row.uName, about: row.uAbout, createdAt: row.uCreatedAt, active: true }
    }));
  }

  async listBlocks(actorId: string): Promise<UserRecord[]> {
    const rows = await this.db.$queryRawUnsafe<UserRow[]>(
      `SELECT ${USER_COLUMNS}, u."disabledAt", u."deletedAt" FROM "Block" b JOIN "User" u ON u."id" = b."targetId"
        WHERE b."ownerId" = $1::uuid ORDER BY b."createdAt" DESC, u."id" LIMIT 200`,
      actorId
    );
    return rows.map(toUser);
  }

  async listChats(actorId: string, limit: number, cursor: string | null): Promise<Page<ChatRecord>> {
    const at = cursor === null ? null : parseChatCursor(cursor);
    const rows = await this.db.$queryRawUnsafe<ChatRow[]>(
      `SELECT c."id"::text AS "id", c."type"::text AS "type", c."name", c."creatorId"::text AS "creatorId",
              c."membershipVersion", c."dissolvedAt", c."createdAt"
         FROM "Membership" m JOIN "Chat" c ON c."id" = m."chatId"
        WHERE m."userId" = $1::uuid AND m."leftAt" IS NULL AND c."dissolvedAt" IS NULL
          AND ($2::timestamp(3) IS NULL OR (c."createdAt", c."id") < ($2::timestamp(3), $3::uuid))
        ORDER BY c."createdAt" DESC, c."id" DESC
        LIMIT $4::int`,
      actorId,
      at ? new Date(at.ms).toISOString() : null,
      at?.id ?? null,
      limit + 1
    );
    return pageOf(rows.map(toChat), limit, (c) => `${c.createdAt.getTime()}:${c.id}`);
  }

  async isActiveMember(chatId: string, userId: string): Promise<boolean> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(
      `SELECT 1 FROM "Membership" m JOIN "Chat" c ON c."id" = m."chatId"
        WHERE m."chatId" = $1::uuid AND m."userId" = $2::uuid AND m."leftAt" IS NULL AND c."dissolvedAt" IS NULL
          AND (
            c."type" <> 'DIRECT'
            OR NOT EXISTS (
              SELECT 1 FROM "Membership" o
               JOIN "Block" b
                 ON (b."ownerId" = m."userId" AND b."targetId" = o."userId")
                 OR (b."ownerId" = o."userId" AND b."targetId" = m."userId")
              WHERE o."chatId" = m."chatId" AND o."userId" <> m."userId" AND o."leftAt" IS NULL
            )
          )`,
      chatId,
      userId
    );
    return rows.length === 1;
  }

  async snapshotRoster(chatId: string): Promise<RosterSnapshot | null> {
    // One statement = one MVCC snapshot: membershipVersion, device versions and devices cannot disagree.
    const rows = await this.db.$queryRawUnsafe<RosterRow[]>(
      `SELECT c."membershipVersion",
              COALESCE((SELECT json_agg(json_build_object('userId', m."userId"::text, 'version', u."deviceRosterVersion")
                                        ORDER BY m."userId")
                          FROM "Membership" m JOIN "User" u ON u."id" = m."userId"
                         WHERE m."chatId" = c."id" AND m."leftAt" IS NULL), '[]'::json) AS "deviceVersions",
              COALESCE((SELECT json_agg(json_build_object('userId', d."userId"::text, 'deviceId', d."id"::text,
                                          'keyVersion', d."currentKeyVersion", 'x25519Public', k."x25519Public",
                                          'ed25519Public', k."ed25519Public", 'bundleSignature', k."bundleSignature",
                                          'displayName', d."displayName")
                                        ORDER BY d."userId", d."id")
                          FROM "Membership" m
                          JOIN "Device" d ON d."userId" = m."userId" AND d."status" = 'APPROVED'
                          JOIN "DeviceKeyVersion" k ON k."deviceId" = d."id" AND k."keyVersion" = d."currentKeyVersion"
                         WHERE m."chatId" = c."id" AND m."leftAt" IS NULL), '[]'::json) AS "devices"
         FROM "Chat" c WHERE c."id" = $1::uuid AND c."dissolvedAt" IS NULL`,
      chatId
    );
    const row = rows[0];
    if (!row) return null;
    return {
      chatId,
      membershipVersion: row.membershipVersion,
      activeMemberIds: row.deviceVersions.map((dv) => dv.userId),
      deviceVersions: row.deviceVersions,
      devices: row.devices
    };
  }

  async listMembers(chatId: string, actorId: string): Promise<{ chat: ChatRecord; members: MemberView[] } | null> {
    const chats = await this.db.$queryRawUnsafe<ChatRow[]>(
      `SELECT c."id"::text AS "id", c."type"::text AS "type", c."name", c."creatorId"::text AS "creatorId",
              c."membershipVersion", c."dissolvedAt", c."createdAt"
         FROM "Chat" c
        WHERE c."id" = $1::uuid AND c."dissolvedAt" IS NULL
          AND EXISTS (SELECT 1 FROM "Membership" a WHERE a."chatId" = c."id" AND a."userId" = $2::uuid AND a."leftAt" IS NULL)`,
      chatId,
      actorId
    );
    const chat = chats[0];
    if (!chat) return null;
    const rows = await this.db.$queryRawUnsafe<Array<{ userId: string; displayName: string; role: string; joinedAt: Date }>>(
      `SELECT m."userId"::text AS "userId", u."displayName", m."role"::text AS "role", m."joinedAt"
         FROM "Membership" m JOIN "User" u ON u."id" = m."userId"
        WHERE m."chatId" = $1::uuid AND m."leftAt" IS NULL
        ORDER BY m."joinedAt", m."userId"`,
      chatId
    );
    return {
      chat: toChat(chat),
      members: rows.map((r) => ({ userId: r.userId, displayName: r.displayName, role: r.role.toLowerCase() as GroupRole, joinedAt: r.joinedAt }))
    };
  }

  async listPendingInvites(inviteeId: string, now: Date): Promise<PendingInvite[]> {
    const rows = await this.db.$queryRawUnsafe<Array<InviteRow & { chatName: string | null; inviterName: string }>>(
      `SELECT i."id"::text AS "id", i."chatId"::text AS "chatId", i."inviterId"::text AS "inviterId",
              i."inviteeId"::text AS "inviteeId", i."status"::text AS "status", i."expiresAt", i."createdAt",
              c."name" AS "chatName", u."displayName" AS "inviterName"
         FROM "GroupInvite" i JOIN "Chat" c ON c."id" = i."chatId" JOIN "User" u ON u."id" = i."inviterId"
        WHERE i."inviteeId" = $1::uuid AND i."status" = 'PENDING' AND i."expiresAt" > $2::timestamp(3) AND c."dissolvedAt" IS NULL
        ORDER BY i."createdAt" DESC, i."id" LIMIT 100`,
      inviteeId,
      ts(now)
    );
    return rows.map((row) => ({ invite: toInvite(row), chatName: row.chatName, inviterName: row.inviterName }));
  }

  async listPresencePeers(userId: string): Promise<string[]> {
    const rows = await this.db.$queryRawUnsafe<Array<{ peerId: string }>>(
      `SELECT DISTINCT peer_id AS "peerId" FROM (
         SELECT CASE WHEN f."requesterId" = $1::uuid THEN f."recipientId"::text ELSE f."requesterId"::text END AS peer_id
           FROM "Friendship" f
           JOIN "User" u ON u."id" = CASE WHEN f."requesterId" = $1::uuid THEN f."recipientId" ELSE f."requesterId" END
          WHERE f."status" = 'ACCEPTED'
            AND (f."requesterId" = $1::uuid OR f."recipientId" = $1::uuid)
            AND u."disabledAt" IS NULL AND u."deletedAt" IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM "Block" b
               WHERE (b."ownerId" = $1::uuid AND b."targetId" = u."id")
                  OR (b."ownerId" = u."id" AND b."targetId" = $1::uuid)
            )
         UNION
         SELECT m2."userId"::text AS peer_id
           FROM "Membership" m1
           JOIN "Chat" c ON c."id" = m1."chatId"
           JOIN "Membership" m2 ON m2."chatId" = m1."chatId" AND m2."userId" <> m1."userId"
           JOIN "User" u ON u."id" = m2."userId"
          WHERE m1."userId" = $1::uuid AND m1."leftAt" IS NULL
            AND m2."leftAt" IS NULL
            AND c."dissolvedAt" IS NULL
            AND u."disabledAt" IS NULL AND u."deletedAt" IS NULL
            AND (
              c."type" <> 'DIRECT'
              OR NOT EXISTS (
                SELECT 1 FROM "Block" b
                 WHERE (b."ownerId" = m1."userId" AND b."targetId" = m2."userId")
                    OR (b."ownerId" = m2."userId" AND b."targetId" = m1."userId")
              )
            )
       ) peers`,
      userId
    );
    return rows.map((r) => r.peerId);
  }

  async filterPresenceTargets(viewerId: string, targetIds: readonly string[]): Promise<string[]> {
    if (targetIds.length === 0) return [];
    const allowed = new Set(await this.listPresencePeers(viewerId));
    allowed.add(viewerId);
    return targetIds.filter((id) => allowed.has(id));
  }
}
