/*
 * PostgreSQL FileStore/MaintenanceStore over server/prisma/schema.prisma (tables Attachment,
 * Message, MessageRecipient, MessageHide). Parameterized raw SQL only ($1..$n, never built from
 * input), typed against the structural SqlClient of the messages module.
 *
 * ciphertextSha256 is stored as 64 lowercase hex chars (CHAR(64)); the API uses base64url. The
 * messageId bound at reservation is "reservedMessageId" (no FK; "messageId" is set on link). A purged
 * envelope is replaced by {"purged": "expired" | "recalled"} (PURGED_ENVELOPE_KEY).
 */
import type { SqlClient } from '../messages/index.js';
import type { MaintenanceStore, PurgeTarget } from '../jobs/store.js';
import { type AttachmentRecord, type AttachmentState, type DownloadQuery, type FileStore, type ReservationLimits, type ReserveOutcome } from './store.js';

const ts = (date: Date): string => date.toISOString();
const hexFromB64 = (b64: string): string => Buffer.from(b64, 'base64url').toString('hex');
const b64FromHex = (hex: string): string => Buffer.from(hex.trim(), 'hex').toString('base64url');

interface AttachmentRow {
  id: string;
  uploadId: string;
  chatId: string;
  ownerUserId: string;
  reservedMessageId: string;
  ownerDeviceId: string;
  objectKey: string;
  expectedBytes: number;
  actualBytes: number | null;
  ciphertextSha256: string;
  state: AttachmentState;
  expiresAt: Date;
  createdAt: Date;
}

const COLUMNS = `a."id"::text AS "id", a."uploadId"::text AS "uploadId", a."chatId"::text AS "chatId",
  a."reservedMessageId"::text AS "reservedMessageId", a."ownerUserId"::text AS "ownerUserId", a."ownerDeviceId"::text AS "ownerDeviceId", a."objectKey",
  a."expectedBytes", a."actualBytes", a."ciphertextSha256", a."state"::text AS "state", a."expiresAt", a."createdAt"`;

/** Message bound to attachment `a`: reserved id, same chat, sent by the reserving device. */
const BOUND_MESSAGE = `m."id" = a."reservedMessageId" AND m."chatId" = a."chatId" AND m."senderDeviceId" = a."ownerDeviceId"`;

function toRecord(row: AttachmentRow): AttachmentRecord {
  return {
    id: row.id,
    uploadId: row.uploadId,
    chatId: row.chatId,
    messageId: row.reservedMessageId,
    ownerUserId: row.ownerUserId,
    ownerDeviceId: row.ownerDeviceId,
    objectKey: row.objectKey,
    expectedBytes: row.expectedBytes,
    actualBytes: row.actualBytes,
    ciphertextSha256: b64FromHex(row.ciphertextSha256),
    state: row.state,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt
  };
}

export class PrismaFileStore implements FileStore, MaintenanceStore {
  constructor(private readonly db: SqlClient) {}

  reserve(record: AttachmentRecord, limits: ReservationLimits): Promise<ReserveOutcome> {
    return this.db.$transaction(async (tx): Promise<ReserveOutcome> => {
      // Serialize reservations per user so the quota check and the insert are atomic.
      await tx.$queryRawUnsafe(`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtextextended('wc-upload:' || $1, 0))`, record.ownerUserId);
      const committed = await tx.$queryRawUnsafe<Array<{ found: boolean }>>(
        `SELECT EXISTS (SELECT 1 FROM "Message" WHERE "id" = $1::uuid) AS "found"`,
        record.messageId
      );
      if (committed[0]?.found) return 'MESSAGE_EXISTS';
      const dup = await tx.$queryRawUnsafe<Array<{ found: boolean }>>(
        `SELECT EXISTS (SELECT 1 FROM "Attachment" WHERE "ownerDeviceId" = $1::uuid AND "reservedMessageId" = $2::uuid
            AND "state" <> 'DELETED'::"AttachmentState") AS "found"`,
        record.ownerDeviceId,
        record.messageId
      );
      if (dup[0]?.found) return 'DUPLICATE';
      const usage = await tx.$queryRawUnsafe<Array<{ hourCount: number; dayBytes: string | null }>>(
        `SELECT count(*) FILTER (WHERE "createdAt" >= $2::timestamp(3))::int AS "hourCount",
                sum("expectedBytes") FILTER (WHERE "createdAt" >= $3::timestamp(3))::text AS "dayBytes"
           FROM "Attachment" WHERE "ownerUserId" = $1::uuid AND "createdAt" >= least($2::timestamp(3), $3::timestamp(3))`,
        record.ownerUserId,
        ts(limits.hourStart),
        ts(limits.dayStart)
      );
      const hourCount = usage[0]?.hourCount ?? 0;
      const dayBytes = Number(usage[0]?.dayBytes ?? '0');
      if (hourCount >= limits.maxReservationsPerHour) return 'RATE_LIMITED';
      if (dayBytes + record.expectedBytes > limits.maxBytesPerDay) return 'QUOTA_EXCEEDED';
      await tx.$executeRawUnsafe(
        `INSERT INTO "Attachment" ("id","uploadId","chatId","reservedMessageId","ownerUserId","ownerDeviceId","objectKey",
                                   "expectedBytes","ciphertextSha256","state","expiresAt","createdAt","updatedAt")
         VALUES ($1::uuid,$2::uuid,$3::uuid,$11::uuid,$4::uuid,$5::uuid,$6,$7::int,$8,'RESERVED'::"AttachmentState",
                 $9::timestamp(3),$10::timestamp(3),$10::timestamp(3))`,
        record.id,
        record.uploadId,
        record.chatId,
        record.ownerUserId,
        record.ownerDeviceId,
        record.objectKey,
        record.expectedBytes,
        hexFromB64(record.ciphertextSha256),
        ts(record.expiresAt),
        ts(record.createdAt),
        record.messageId
      );
      return 'ok';
    });
  }

  async findByUploadId(uploadId: string): Promise<AttachmentRecord | null> {
    const rows = await this.db.$queryRawUnsafe<AttachmentRow[]>(
      `SELECT ${COLUMNS} FROM "Attachment" a WHERE a."uploadId" = $1::uuid`,
      uploadId
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async markUploaded(uploadId: string, actualBytes: number, now: Date): Promise<boolean> {
    const changed = await this.db.$executeRawUnsafe(
      `UPDATE "Attachment" SET "state" = 'UPLOADED'::"AttachmentState", "actualBytes" = $2::int, "updatedAt" = $3::timestamp(3)
        WHERE "uploadId" = $1::uuid AND "state" = 'RESERVED'::"AttachmentState"`,
      uploadId,
      actualBytes,
      ts(now)
    );
    return changed === 1;
  }

  async markDeleted(attachmentId: string, now: Date): Promise<void> {
    await this.db.$executeRawUnsafe(
      `UPDATE "Attachment" SET "state" = 'DELETED'::"AttachmentState", "updatedAt" = $2::timestamp(3) WHERE "id" = $1::uuid`,
      attachmentId,
      ts(now)
    );
  }

  async findDownloadable(query: DownloadQuery): Promise<AttachmentRecord | null> {
    const rows = await this.db.$queryRawUnsafe<AttachmentRow[]>(
      `SELECT ${COLUMNS} FROM "Attachment" a JOIN "Message" m ON ${BOUND_MESSAGE}
        WHERE a."id" = $1::uuid
          AND a."state" IN ('UPLOADED'::"AttachmentState", 'COMMITTED'::"AttachmentState")
          AND m."recalledAt" IS NULL
          AND (m."expiresAt" IS NULL OR m."expiresAt" > $3::timestamp(3))
          AND m."envelope"->'header'->>'type' = 'attachment'
          AND EXISTS (SELECT 1 FROM "MessageRecipient" r WHERE r."messageId" = m."id" AND r."deviceId" = $2::uuid)
          AND NOT EXISTS (SELECT 1 FROM "MessageHide" h WHERE h."messageId" = m."id" AND h."userId" = $4::uuid)`,
      query.attachmentId,
      query.deviceId,
      ts(query.now),
      query.userId
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  // ------------------------------------------------------------ maintenance

  async listDeadAttachments(now: Date, limit: number): Promise<PurgeTarget[]> {
    return this.db.$queryRawUnsafe<PurgeTarget[]>(
      `SELECT a."id"::text AS "attachmentId", a."objectKey" FROM "Attachment" a JOIN "Message" m ON ${BOUND_MESSAGE}
        WHERE a."state" <> 'DELETED'::"AttachmentState"
          AND (m."recalledAt" IS NOT NULL OR m."expiresAt" <= $1::timestamp(3))
        LIMIT $2::int`,
      ts(now),
      limit
    );
  }

  async listOrphanAttachments(cutoff: Date, limit: number): Promise<PurgeTarget[]> {
    return this.db.$queryRawUnsafe<PurgeTarget[]>(
      `SELECT a."id"::text AS "attachmentId", a."objectKey" FROM "Attachment" a
        WHERE a."createdAt" < $1::timestamp(3)
          AND (a."state" = 'RESERVED'::"AttachmentState"
               OR (a."state" = 'UPLOADED'::"AttachmentState" AND NOT EXISTS (SELECT 1 FROM "Message" m WHERE ${BOUND_MESSAGE})))
        LIMIT $2::int`,
      ts(cutoff),
      limit
    );
  }

  async markAttachmentDeleted(attachmentId: string, now: Date): Promise<void> {
    await this.markDeleted(attachmentId, now);
  }

  async commitLinkedAttachments(now: Date): Promise<number> {
    return this.db.$executeRawUnsafe(
      `UPDATE "Attachment" a SET "state" = 'COMMITTED'::"AttachmentState", "messageId" = m."id", "updatedAt" = $1::timestamp(3)
         FROM "Message" m
        WHERE a."state" = 'UPLOADED'::"AttachmentState" AND ${BOUND_MESSAGE}`,
      ts(now)
    );
  }

  async purgeDeadEnvelopes(now: Date, limit: number): Promise<number> {
    return this.db.$executeRawUnsafe(
      `UPDATE "Message" SET "envelope" = jsonb_build_object('purged',
              CASE WHEN "recalledAt" IS NOT NULL THEN 'recalled' ELSE 'expired' END)
        WHERE "id" IN (SELECT "id" FROM "Message"
                        WHERE ("recalledAt" IS NOT NULL OR "expiresAt" <= $1::timestamp(3))
                          AND "envelope"->>'purged' IS NULL
                        LIMIT $2::int)`,
      ts(now),
      limit
    );
  }
}
