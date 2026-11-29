/*
 * Persistence for message controls: recall (Message.recalledAt/recalledByControlId + inbox
 * events kind "recall"), delete-for-me (MessageHide) and clear chat. The schema has no clear
 * cursor column, so clear inserts a MessageHide row for every message with seq <= the chat's
 * current seq for that user only: same visible effect, and history/GET already honour hides.
 */
import { randomUUID } from 'node:crypto';
import type { InboxEventRecord } from '../events/inbox.js';
import type { NewOutboxJob } from '../events/outbox.js';
import type { RecallControl } from './control-crypto.js';
import type { InMemoryMessageStore } from './memory-store.js';
import type { SqlClient, SqlExecutor } from './prisma-store.js';

export interface ControlMessage {
  id: string;
  chatId: string;
  senderUserId: string;
  createdAt: Date;
  expiresAt: Date | null;
  recalledAt: Date | null;
  recalledByControlId: string | null;
  /** Distinct device IDs of the original audience. */
  audience: string[];
}

export interface RecallRequest {
  chatId: string;
  messageId: string;
  /** Verified signed control; stored and served to the audience in place of the envelope. */
  control: RecallControl;
  actorDeviceId: string;
  /** Recall must happen at or before this instant (createdAt + 10 minutes). */
  deadline: Date;
  now: Date;
  inboxExpiresAt: Date;
}

export type RecallResult =
  | { kind: 'recalled'; recalledAt: Date; events: InboxEventRecord[] }
  | { kind: 'idempotent'; recalledAt: Date }
  | { kind: 'conflict'; code: 'ALREADY_RECALLED' | 'CONTROL_ID_REUSED' | 'RECALL_WINDOW_EXPIRED' }
  | { kind: 'not_found' };

export interface ControlStore {
  getMessage(chatId: string, messageId: string): Promise<ControlMessage | null>;
  /** Re-checks idempotency, controlId reuse and the deadline under the message row lock. */
  recall(request: RecallRequest): Promise<RecallResult>;
  hide(userId: string, messageId: string, now: Date): Promise<void>;
  /** Hides every message of the chat with seq <= current for this user; returns that seq. */
  clear(chatId: string, userId: string, now: Date): Promise<bigint>;
}

/** Outbox kind for a committed recall (consumed by the push module, like push.message). */
export const PUSH_RECALL_JOB = 'push.recall';

const recallJob = (request: RecallRequest): NewOutboxJob => ({
  kind: PUSH_RECALL_JOB,
  idempotencyKey: `${PUSH_RECALL_JOB}:${request.messageId}`,
  payload: { chatId: request.chatId, messageId: request.messageId }
});

/** Inbox audience of a recall: every audience device except the one that issued it. */
const recallAudience = (message: ControlMessage, actorDeviceId: string): string[] =>
  message.audience.filter((d) => d !== actorDeviceId);

// --------------------------------------------------------------------------- in-memory

export class InMemoryControlStore implements ControlStore {
  constructor(private readonly messages: InMemoryMessageStore) {}

  async getMessage(chatId: string, messageId: string): Promise<ControlMessage | null> {
    const row = this.messages.messages.get(messageId);
    if (!row || row.chatId !== chatId) return null;
    const audience = [...new Set(this.messages.recipients.filter((r) => r.messageId === messageId).map((r) => r.deviceId))];
    return {
      id: row.id,
      chatId: row.chatId,
      senderUserId: row.senderUserId,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      recalledAt: row.recalledAt,
      recalledByControlId: row.recalledByControlId,
      audience
    };
  }

  async recall(request: RecallRequest): Promise<RecallResult> {
    // Synchronous from here on: no interleaving with commits or other recalls.
    const row = this.messages.messages.get(request.messageId);
    if (!row || row.chatId !== request.chatId) return { kind: 'not_found' };
    if (row.recalledAt !== null) {
      return row.recalledByControlId === request.control.controlId
        ? { kind: 'idempotent', recalledAt: row.recalledAt }
        : { kind: 'conflict', code: 'ALREADY_RECALLED' };
    }
    for (const other of this.messages.messages.values()) {
      if (other.recalledByControlId === request.control.controlId) return { kind: 'conflict', code: 'CONTROL_ID_REUSED' };
    }
    if (request.now.getTime() > request.deadline.getTime()) return { kind: 'conflict', code: 'RECALL_WINDOW_EXPIRED' };
    row.recalledAt = request.now;
    row.recalledByControlId = request.control.controlId;
    row.recallControl = JSON.stringify(request.control);
    const audience = [...new Set(this.messages.recipients.filter((r) => r.messageId === row.id).map((r) => r.deviceId))];
    const events = audience
      .filter((d) => d !== request.actorDeviceId)
      .map<InboxEventRecord>((deviceId) => {
        const event: InboxEventRecord = {
          id: randomUUID(),
          deviceId,
          cursor: this.messages.allocateInboxCursor(),
          kind: 'recall',
          chatId: row.chatId,
          objectId: row.id,
          revision: 1,
          createdAt: request.now,
          expiresAt: request.inboxExpiresAt
        };
        this.messages.inboxEvents.push(event);
        return event;
      });
    this.messages.enqueue(recallJob(request), request.now);
    return { kind: 'recalled', recalledAt: request.now, events };
  }

  async hide(userId: string, messageId: string): Promise<void> {
    this.messages.hidden.add(`${userId}:${messageId}`);
  }

  async clear(chatId: string, userId: string): Promise<bigint> {
    let through = 0n;
    for (const row of this.messages.messages.values()) {
      if (row.chatId === chatId && row.seq > through) through = row.seq;
    }
    for (const row of this.messages.messages.values()) {
      if (row.chatId === chatId && row.seq <= through) this.messages.hidden.add(`${userId}:${row.id}`);
    }
    return through;
  }
}

// --------------------------------------------------------------------------- PostgreSQL

const ts = (date: Date): string => date.toISOString();

interface MessageRow {
  id: string;
  chatId: string;
  senderUserId: string;
  createdAt: Date;
  expiresAt: Date | null;
  recalledAt: Date | null;
  recalledByControlId: string | null;
  audience: string[] | null;
}

const MESSAGE_SELECT = `SELECT m."id"::text AS "id", m."chatId"::text AS "chatId", m."senderUserId"::text AS "senderUserId",
    m."createdAt", m."expiresAt", m."recalledAt", m."recalledByControlId"::text AS "recalledByControlId",
    (SELECT array_agg(DISTINCT r."deviceId"::text) FROM "MessageRecipient" r WHERE r."messageId" = m."id") AS "audience"
  FROM "Message" m`;

const toControlMessage = (row: MessageRow): ControlMessage => ({
  id: row.id,
  chatId: row.chatId,
  senderUserId: row.senderUserId,
  createdAt: row.createdAt,
  expiresAt: row.expiresAt,
  recalledAt: row.recalledAt,
  recalledByControlId: row.recalledByControlId,
  audience: row.audience ?? []
});

export class PrismaControlStore implements ControlStore {
  constructor(private readonly db: SqlClient) {}

  async getMessage(chatId: string, messageId: string): Promise<ControlMessage | null> {
    const rows = await this.db.$queryRawUnsafe<MessageRow[]>(
      `${MESSAGE_SELECT} WHERE m."id" = $1::uuid AND m."chatId" = $2::uuid`,
      messageId,
      chatId
    );
    return rows[0] ? toControlMessage(rows[0]) : null;
  }

  recall(request: RecallRequest): Promise<RecallResult> {
    return this.db.$transaction((tx) => this.recallIn(tx, request), { timeout: 10_000 });
  }

  private async recallIn(tx: SqlExecutor, request: RecallRequest): Promise<RecallResult> {
    await tx.$queryRawUnsafe(`SELECT 1 FROM "Message" WHERE "id" = $1::uuid FOR UPDATE`, request.messageId);
    const rows = await tx.$queryRawUnsafe<MessageRow[]>(
      `${MESSAGE_SELECT} WHERE m."id" = $1::uuid AND m."chatId" = $2::uuid`,
      request.messageId,
      request.chatId
    );
    const row = rows[0];
    if (!row) return { kind: 'not_found' };
    if (row.recalledAt !== null) {
      return row.recalledByControlId === request.control.controlId
        ? { kind: 'idempotent', recalledAt: row.recalledAt }
        : { kind: 'conflict', code: 'ALREADY_RECALLED' };
    }
    const reused = await tx.$queryRawUnsafe<Array<{ found: boolean }>>(
      `SELECT EXISTS (SELECT 1 FROM "Message" WHERE "recalledByControlId" = $1::uuid) AS "found"`,
      request.control.controlId
    );
    if (reused[0]?.found) return { kind: 'conflict', code: 'CONTROL_ID_REUSED' };
    if (request.now.getTime() > request.deadline.getTime()) return { kind: 'conflict', code: 'RECALL_WINDOW_EXPIRED' };

    await tx.$executeRawUnsafe(
      `UPDATE "Message" SET "recalledAt" = $2::timestamp(3), "recalledByControlId" = $3::uuid, "recallControl" = $4::jsonb
        WHERE "id" = $1::uuid`,
      request.messageId,
      ts(request.now),
      request.control.controlId,
      JSON.stringify(request.control)
    );
    const job = recallJob(request);
    await tx.$executeRawUnsafe(
      `INSERT INTO "OutboxJob" ("id","kind","idempotencyKey","payload","status","availableAt","createdAt")
       VALUES ($1::uuid,$2,$3,$4::jsonb,'PENDING'::"JobStatus",$5::timestamp(3),$5::timestamp(3))
       ON CONFLICT ("idempotencyKey") DO NOTHING`,
      randomUUID(),
      job.kind,
      job.idempotencyKey,
      JSON.stringify(job.payload),
      ts(request.now)
    );
    const audience = recallAudience(toControlMessage(row), request.actorDeviceId);
    const eventIds = audience.map(() => randomUUID());
    const inserted =
      audience.length === 0
        ? []
        : await tx.$queryRawUnsafe<Array<{ id: string; deviceId: string; cursor: bigint }>>(
            `INSERT INTO "InboxEvent" ("id","deviceId","kind","chatId","objectId","revision","createdAt","expiresAt")
             SELECT t.i, t.d, 'recall', $3::uuid, $4::uuid, 1, $5::timestamp(3), $6::timestamp(3)
               FROM unnest($1::uuid[], $2::uuid[]) AS t(i, d)
             RETURNING "id"::text AS "id", "deviceId"::text AS "deviceId", "cursor"`,
            eventIds,
            audience,
            request.chatId,
            request.messageId,
            ts(request.now),
            ts(request.inboxExpiresAt)
          );
    return {
      kind: 'recalled',
      recalledAt: request.now,
      events: inserted.map((e) => ({
        id: e.id,
        deviceId: e.deviceId,
        cursor: BigInt(e.cursor),
        kind: 'recall',
        chatId: request.chatId,
        objectId: request.messageId,
        revision: 1,
        createdAt: request.now,
        expiresAt: request.inboxExpiresAt
      }))
    };
  }

  async hide(userId: string, messageId: string, now: Date): Promise<void> {
    await this.db.$executeRawUnsafe(
      `INSERT INTO "MessageHide" ("userId","messageId","hiddenAt") VALUES ($1::uuid,$2::uuid,$3::timestamp(3))
       ON CONFLICT ("userId","messageId") DO NOTHING`,
      userId,
      messageId,
      ts(now)
    );
  }

  clear(chatId: string, userId: string, now: Date): Promise<bigint> {
    return this.db.$transaction(async (tx) => {
      // Chat row lock orders this after any in-flight send (which locks the chat FOR UPDATE).
      const chats = await tx.$queryRawUnsafe<Array<{ nextSeq: bigint }>>(
        `SELECT "nextSeq" FROM "Chat" WHERE "id" = $1::uuid FOR SHARE`,
        chatId
      );
      const chat = chats[0];
      if (!chat) return 0n;
      const through = BigInt(chat.nextSeq) - 1n;
      await tx.$executeRawUnsafe(
        `INSERT INTO "MessageHide" ("userId","messageId","hiddenAt")
         SELECT $1::uuid, m."id", $3::timestamp(3) FROM "Message" m WHERE m."chatId" = $2::uuid AND m."seq" <= $4::bigint
         ON CONFLICT ("userId","messageId") DO NOTHING`,
        userId,
        chatId,
        ts(now),
        through.toString()
      );
      return through;
    });
  }
}
