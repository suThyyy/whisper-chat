/*
 * PostgreSQL MessageStore/OutboxStore over the tables of server/prisma/schema.prisma.
 *
 * Uses parameterized raw SQL ($1..$n, never string-built from input) because the commit needs
 * explicit row locks: Chat row FOR UPDATE, member User rows FOR SHARE in UID order, then the
 * sending Device row FOR UPDATE (plan section 4 lock order). Typed against a structural subset
 * of PrismaClient so the module compiles before `prisma generate` has run.
 *
 * envelopeHash is stored as 64 lowercase hex chars (CHAR(64)); the API uses base64url.
 */
import { randomUUID } from 'node:crypto';
import type { Envelope } from '../crypto-verification/index.js';
import type { InboxEventRecord } from '../events/inbox.js';
import { PUSH_MESSAGE_JOB, type OutboxJobRecord, type OutboxStore } from '../events/outbox.js';
import {
  idempotencyOutcome,
  inboxAudience,
  type CommitRequest,
  type CommitResult,
  type ExistingMessage,
  type HistoryQuery,
  type MessageQuery,
  type RecalledMessage,
  type MessageStore,
  type StoredMessage
} from './store.js';

export interface SqlExecutor {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

export interface SqlClient extends SqlExecutor {
  $transaction<R>(fn: (tx: SqlExecutor) => Promise<R>, options?: { timeout?: number }): Promise<R>;
}

const ts = (date: Date): string => date.toISOString();
const hexFromB64 = (b64: string): string => Buffer.from(b64, 'base64url').toString('hex');
const b64FromHex = (hex: string): string => Buffer.from(hex.trim(), 'hex').toString('base64url');

interface MessageRow {
  chatId: string;
  senderDeviceId: string;
  envelopeHash: string;
  seq: bigint;
  createdAt: Date;
}

interface StoredRow {
  seq: bigint;
  createdAt: Date;
  envelope: Envelope;
}

const toExisting = (row: MessageRow): ExistingMessage => ({
  chatId: row.chatId,
  senderDeviceId: row.senderDeviceId,
  envelopeHash: b64FromHex(row.envelopeHash),
  seq: BigInt(row.seq),
  createdAt: row.createdAt
});

const toStored = (row: StoredRow): StoredMessage => ({
  seq: BigInt(row.seq).toString(),
  createdAt: row.createdAt.getTime(),
  envelope: row.envelope
});

const VISIBLE_FOR_DEVICE = `
  m."recalledAt" IS NULL
  AND (m."expiresAt" IS NULL OR m."expiresAt" > $3::timestamp(3))
  AND EXISTS (SELECT 1 FROM "MessageRecipient" r WHERE r."messageId" = m."id" AND r."deviceId" = $2::uuid)
  AND NOT EXISTS (SELECT 1 FROM "MessageHide" h WHERE h."messageId" = m."id" AND h."userId" = $4::uuid)`;

export class PrismaMessageStore implements MessageStore, OutboxStore {
  constructor(private readonly db: SqlClient) {}

  private async findWith(db: SqlExecutor, messageId: string): Promise<ExistingMessage | null> {
    const rows = await db.$queryRawUnsafe<MessageRow[]>(
      `SELECT "chatId"::text AS "chatId", "senderDeviceId"::text AS "senderDeviceId", "envelopeHash", "seq", "createdAt"
         FROM "Message" WHERE "id" = $1::uuid`,
      messageId
    );
    const row = rows[0];
    return row ? toExisting(row) : null;
  }

  findMessage(messageId: string): Promise<ExistingMessage | null> {
    return this.findWith(this.db, messageId);
  }

  async commit(request: CommitRequest): Promise<CommitResult> {
    try {
      return await this.db.$transaction((tx) => this.commitIn(tx, request), { timeout: 10_000 });
    } catch (error) {
      // A concurrent commit of the same messageId (other chat lock) loses on the primary key:
      // answer from the committed row instead of surfacing a 500.
      const existing = await this.findMessage(request.envelope.header.messageId);
      if (existing) return idempotencyOutcome(request.envelope, request.envelopeHash, existing);
      throw error;
    }
  }

  private async commitIn(tx: SqlExecutor, request: CommitRequest): Promise<CommitResult> {
    const { envelope, envelopeHash, now } = request;
    const { header } = envelope;

    const chats = await tx.$queryRawUnsafe<Array<{ membershipVersion: number; nextSeq: bigint }>>(
      `SELECT "membershipVersion", "nextSeq" FROM "Chat" WHERE "id" = $1::uuid AND "dissolvedAt" IS NULL FOR UPDATE`,
      header.chatId
    );
    const chat = chats[0];
    if (!chat) return { kind: 'conflict', code: 'NOT_FOUND' };

    const existing = await this.findWith(tx, header.messageId);
    if (existing) return idempotencyOutcome(envelope, envelopeHash, existing);

    const expected = request.rosterRevision;
    if (chat.membershipVersion !== expected.membershipVersion) return { kind: 'conflict', code: 'ROSTER_CHANGED' };
    const userIds = expected.deviceVersions.map((dv) => dv.userId);
    const users = await tx.$queryRawUnsafe<Array<{ id: string; deviceRosterVersion: number }>>(
      `SELECT "id"::text AS "id", "deviceRosterVersion" FROM "User" WHERE "id" = ANY($1::uuid[]) ORDER BY "id" FOR SHARE`,
      userIds
    );
    const versions = new Map(users.map((u) => [u.id, u.deviceRosterVersion]));
    if (users.length !== userIds.length || expected.deviceVersions.some((dv) => versions.get(dv.userId) !== dv.version)) {
      return { kind: 'conflict', code: 'ROSTER_CHANGED' };
    }

    // Serialize this device's counter.
    await tx.$queryRawUnsafe(`SELECT 1 FROM "Device" WHERE "id" = $1::uuid FOR UPDATE`, header.senderDeviceId);
    const hw = await tx.$queryRawUnsafe<Array<{ hw: string | null }>>(
      `SELECT MAX("senderCounter")::text AS "hw" FROM "DeviceMessageDedup" WHERE "deviceId" = $1::uuid`,
      header.senderDeviceId
    );
    const highWater = hw[0]?.hw ?? null;
    if (highWater !== null && BigInt(header.senderCounter) <= BigInt(highWater)) {
      return { kind: 'conflict', code: 'COUNTER_REUSED' };
    }

    const seq = BigInt(chat.nextSeq);
    await tx.$executeRawUnsafe(
      `UPDATE "Chat" SET "nextSeq" = "nextSeq" + 1, "updatedAt" = $2::timestamp(3) WHERE "id" = $1::uuid`,
      header.chatId,
      ts(now)
    );
    const hashHex = hexFromB64(envelopeHash);
    await tx.$executeRawUnsafe(
      `INSERT INTO "Message" ("id","chatId","senderUserId","senderDeviceId","senderKeyVersion","senderCounter","seq",
         "rosterRevision","rosterHash","envelope","envelopeHash","createdAt","expiresAt")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::int,$6::numeric,$7::bigint,$8::jsonb,$9,$10::jsonb,$11,
         $12::timestamp(3),$13::timestamp(3))`,
      header.messageId,
      header.chatId,
      header.senderUserId,
      header.senderDeviceId,
      header.senderKeyVersion,
      header.senderCounter,
      seq.toString(),
      JSON.stringify(header.rosterRevision),
      header.rosterHash,
      JSON.stringify(envelope),
      hashHex,
      ts(now),
      header.expiresAt === null ? null : ts(new Date(header.expiresAt))
    );
    await tx.$executeRawUnsafe(
      `INSERT INTO "MessageRecipient" ("messageId","deviceId","userId","keyVersion")
       SELECT $1::uuid, t.d, t.u, t.k FROM unnest($2::uuid[], $3::uuid[], $4::int[]) AS t(d, u, k)`,
      header.messageId,
      envelope.recipients.map((r) => r.deviceId),
      envelope.recipients.map((r) => r.userId),
      envelope.recipients.map((r) => r.keyVersion)
    );
    await tx.$executeRawUnsafe(
      `INSERT INTO "DeviceMessageDedup" ("deviceId","senderCounter","messageId","envelopeHash","acceptedAt")
       VALUES ($1::uuid,$2::numeric,$3::uuid,$4,$5::timestamp(3))`,
      header.senderDeviceId,
      header.senderCounter,
      header.messageId,
      hashHex,
      ts(now)
    );

    const audience = inboxAudience(envelope);
    const eventIds = audience.map(() => randomUUID());
    const inserted =
      audience.length === 0
        ? []
        : await tx.$queryRawUnsafe<Array<{ id: string; deviceId: string; cursor: bigint }>>(
            `INSERT INTO "InboxEvent" ("id","deviceId","kind","chatId","objectId","revision","createdAt","expiresAt")
             SELECT t.i, t.d, 'message', $3::uuid, $4::uuid, 0, $5::timestamp(3), $6::timestamp(3)
               FROM unnest($1::uuid[], $2::uuid[]) AS t(i, d)
             RETURNING "id"::text AS "id", "deviceId"::text AS "deviceId", "cursor"`,
            eventIds,
            audience,
            header.chatId,
            header.messageId,
            ts(now),
            ts(request.inboxExpiresAt)
          );
    const events: InboxEventRecord[] = inserted.map((row) => ({
      id: row.id,
      deviceId: row.deviceId,
      cursor: BigInt(row.cursor),
      kind: 'message',
      chatId: header.chatId,
      objectId: header.messageId,
      revision: 0,
      createdAt: now,
      expiresAt: request.inboxExpiresAt
    }));

    await tx.$executeRawUnsafe(
      `INSERT INTO "OutboxJob" ("id","kind","idempotencyKey","payload","status","availableAt","createdAt")
       VALUES ($1::uuid,$2,$3,$4::jsonb,'PENDING'::"JobStatus",$5::timestamp(3),$5::timestamp(3))
       ON CONFLICT ("idempotencyKey") DO NOTHING`,
      randomUUID(),
      PUSH_MESSAGE_JOB,
      `${PUSH_MESSAGE_JOB}:${header.messageId}`,
      JSON.stringify({ chatId: header.chatId, messageId: header.messageId }),
      ts(now)
    );

    return {
      kind: 'created',
      receipt: {
        chatId: header.chatId,
        messageId: header.messageId,
        seq: seq.toString(),
        createdAt: now.getTime(),
        envelopeHash,
        idempotent: false
      },
      events
    };
  }

  async listHistory(query: HistoryQuery): Promise<StoredMessage[]> {
    const rows = await this.db.$queryRawUnsafe<StoredRow[]>(
      `SELECT m."seq", m."createdAt", m."envelope" FROM "Message" m
        WHERE m."chatId" = $1::uuid AND ${VISIBLE_FOR_DEVICE}
          AND ($5::bigint IS NULL OR m."seq" < $5::bigint)
        ORDER BY m."seq" DESC LIMIT $6::int`,
      query.chatId,
      query.deviceId,
      ts(query.now),
      query.userId,
      query.before ? query.before.seq.toString() : null,
      query.limit
    );
    return rows.map(toStored);
  }

  async getVisibleMessage(query: MessageQuery): Promise<StoredMessage | null> {
    const rows = await this.db.$queryRawUnsafe<StoredRow[]>(
      `SELECT m."seq", m."createdAt", m."envelope" FROM "Message" m
        WHERE m."chatId" = $1::uuid AND ${VISIBLE_FOR_DEVICE} AND m."id" = $5::uuid`,
      query.chatId,
      query.deviceId,
      ts(query.now),
      query.userId,
      query.messageId
    );
    const row = rows[0];
    return row ? toStored(row) : null;
  }

  async getRecalledMessage(query: MessageQuery): Promise<RecalledMessage | null> {
    const rows = await this.db.$queryRawUnsafe<
      Array<{ seq: bigint; createdAt: Date; recalledAt: Date; recallControl: Record<string, unknown> }>
    >(
      `SELECT m."seq", m."createdAt", m."recalledAt", m."recallControl" FROM "Message" m
        WHERE m."chatId" = $1::uuid AND m."id" = $5::uuid
          AND m."recalledAt" IS NOT NULL AND m."recallControl" IS NOT NULL
          AND (m."expiresAt" IS NULL OR m."expiresAt" > $3::timestamp(3))
          AND EXISTS (SELECT 1 FROM "MessageRecipient" r WHERE r."messageId" = m."id" AND r."deviceId" = $2::uuid)
          AND NOT EXISTS (SELECT 1 FROM "MessageHide" h WHERE h."messageId" = m."id" AND h."userId" = $4::uuid)`,
      query.chatId,
      query.deviceId,
      ts(query.now),
      query.userId,
      query.messageId
    );
    const row = rows[0];
    return row
      ? {
          seq: BigInt(row.seq).toString(),
          createdAt: row.createdAt.getTime(),
          recalledAt: row.recalledAt.getTime(),
          recallControl: row.recallControl
        }
      : null;
  }

  async listInboxEvents(deviceId: string, after: bigint, limit: number, now: Date): Promise<InboxEventRecord[]> {
    const rows = await this.db.$queryRawUnsafe<
      Array<{ id: string; cursor: bigint; kind: string; chatId: string | null; objectId: string; revision: number; createdAt: Date; expiresAt: Date }>
    >(
      `SELECT "id"::text AS "id", "cursor", "kind", "chatId"::text AS "chatId", "objectId"::text AS "objectId",
              "revision", "createdAt", "expiresAt"
         FROM "InboxEvent"
        WHERE "deviceId" = $1::uuid AND "cursor" > $2::bigint AND "expiresAt" > $3::timestamp(3)
        ORDER BY "cursor" ASC LIMIT $4::int`,
      deviceId,
      after.toString(),
      ts(now),
      limit
    );
    return rows.map((row) => ({
      id: row.id,
      deviceId,
      cursor: BigInt(row.cursor),
      kind: row.kind as InboxEventRecord['kind'],
      chatId: row.chatId,
      objectId: row.objectId,
      revision: row.revision,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt
    }));
  }

  async hasExpiredEventsAfter(deviceId: string, after: bigint, now: Date): Promise<boolean> {
    const rows = await this.db.$queryRawUnsafe<Array<{ found: boolean }>>(
      `SELECT EXISTS (SELECT 1 FROM "InboxEvent"
          WHERE "deviceId" = $1::uuid AND "cursor" > $2::bigint AND "expiresAt" <= $3::timestamp(3)) AS "found"`,
      deviceId,
      after.toString(),
      ts(now)
    );
    return rows[0]?.found === true;
  }

  // ---------------------------------------------------------------- outbox

  async leaseDueJobs(params: { kinds: string[]; owner: string; now: Date; leaseUntil: Date; limit: number }): Promise<OutboxJobRecord[]> {
    const rows = await this.db.$queryRawUnsafe<
      Array<{ id: string; kind: string; idempotencyKey: string; payload: Record<string, unknown>; attempts: number }>
    >(
      `UPDATE "OutboxJob" SET "status" = 'PROCESSING'::"JobStatus", "leaseOwner" = $1, "leaseUntil" = $2::timestamp(3),
              "attempts" = "attempts" + 1
        WHERE "id" IN (
          SELECT "id" FROM "OutboxJob"
           WHERE "kind" = ANY($3::text[])
             AND (("status" = 'PENDING'::"JobStatus" AND "availableAt" <= $4::timestamp(3))
               OR ("status" = 'PROCESSING'::"JobStatus" AND "leaseUntil" < $4::timestamp(3)))
           ORDER BY "availableAt" ASC LIMIT $5::int
           FOR UPDATE SKIP LOCKED)
        RETURNING "id"::text AS "id", "kind", "idempotencyKey", "payload", "attempts"`,
      params.owner,
      ts(params.leaseUntil),
      params.kinds,
      ts(params.now),
      params.limit
    );
    return rows;
  }

  async completeJob(id: string, owner: string, now: Date): Promise<void> {
    await this.db.$executeRawUnsafe(
      `UPDATE "OutboxJob" SET "status" = 'COMPLETED'::"JobStatus", "completedAt" = $3::timestamp(3),
              "leaseOwner" = NULL, "leaseUntil" = NULL
        WHERE "id" = $1::uuid AND "leaseOwner" = $2 AND "status" = 'PROCESSING'::"JobStatus"`,
      id,
      owner,
      ts(now)
    );
  }

  async failJob(id: string, owner: string, error: string, retryAt: Date | null): Promise<void> {
    await this.db.$executeRawUnsafe(
      `UPDATE "OutboxJob"
          SET "status" = CASE WHEN $4::timestamp(3) IS NULL THEN 'FAILED'::"JobStatus" ELSE 'PENDING'::"JobStatus" END,
              "availableAt" = COALESCE($4::timestamp(3), "availableAt"),
              "lastError" = $3, "leaseOwner" = NULL, "leaseUntil" = NULL
        WHERE "id" = $1::uuid AND "leaseOwner" = $2 AND "status" = 'PROCESSING'::"JobStatus"`,
      id,
      owner,
      error.slice(0, 500),
      retryAt ? ts(retryAt) : null
    );
  }
}
