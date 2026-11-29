/*
 * PostgreSQL integration test for PrismaMessageStore (parameterized raw SQL + row locks).
 *
 * Runs only when TEST_DATABASE_URL points at a migrated database whose name ends in "_test";
 * the test TRUNCATEs the messaging tables, so it refuses any other database. See the
 * `test:pg` script in package.json.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { Server as SocketServer } from 'socket.io';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Envelope } from '../src/crypto-verification/index.js';
import { PrismaMessageStore, registerMessaging } from '../src/messages/index.js';
import type { StoredMessage } from '../src/messages/store.js';
import { A1, A2, B, C, D, DIRECT_CHAT, GROUP_CHAT, tokenFor, vectors, type VectorDevice } from './message-helpers.js';
import {
  DATABASE_URL,
  LOAD_DEVICES,
  PgDirectory,
  buildPgEnvelope,
  insertDevice,
  makeLoadDevice,
  nextCounter,
  pgEnabled,
  seedPg
} from './pg-fixtures.js';

const golden = vectors.messages[0];
if (!golden) throw new Error('golden vector missing');

describe.skipIf(!pgEnabled)('PrismaMessageStore on PostgreSQL', () => {
  let db: PrismaClient;
  let app: FastifyInstance;
  let io: SocketServer;
  let directory: PgDirectory;
  let store: PrismaMessageStore;

  const post = (sender: VectorDevice, env: Envelope) =>
    app.inject({
      method: 'POST',
      url: `/v1/chats/${env.header.chatId}/messages`,
      headers: {
        authorization: `Bearer ${tokenFor(sender)}`,
        'content-type': 'application/json',
        'idempotency-key': env.header.messageId
      },
      payload: JSON.stringify(env)
    });
  const get = (reader: VectorDevice, url: string) =>
    app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${tokenFor(reader)}` } });
  const count = async (table: string, where = 'TRUE', ...params: unknown[]): Promise<number> => {
    const rows = await db.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS "n" FROM "${table}" WHERE ${where}`, ...params);
    return rows[0]?.n ?? -1;
  };

  beforeAll(async () => {
    if (!DATABASE_URL) throw new Error('TEST_DATABASE_URL missing');
    db = new PrismaClient({ datasourceUrl: DATABASE_URL });
    await seedPg(db);
    directory = new PgDirectory(db);
    store = new PrismaMessageStore(db);
    app = Fastify({ bodyLimit: 256 * 1024, logger: false });
    io = new SocketServer(app.server, { transports: ['websocket'] });
    registerMessaging(app, io, { tokens: directory, deviceKeys: directory, chats: directory, store });
    await app.ready();
  });

  afterAll(async () => {
    if (io) await new Promise<void>((resolve) => io.close(() => resolve()));
    if (app) await app.close();
    if (db) await db.$disconnect();
  });

  it('commits message, recipients, seq, dedup, inbox events and outbox job together; tables hold only ciphertext', async () => {
    const env = JSON.parse(golden.envelopeJcs) as Envelope;
    const response = await post(A1, env);
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ seq: '1', envelopeHash: golden.envelopeHash, idempotent: false });

    const id = env.header.messageId;
    expect(await count('Message', `"id" = $1::uuid`, id)).toBe(1);
    expect(await count('MessageRecipient', `"messageId" = $1::uuid`, id)).toBe(3);
    expect(await count('DeviceMessageDedup', `"messageId" = $1::uuid`, id)).toBe(1);
    expect(await count('InboxEvent', `"objectId" = $1::uuid`, id)).toBe(2);
    expect(await count('InboxEvent', `"objectId" = $1::uuid AND "deviceId" = $2::uuid`, id, A1.deviceId)).toBe(0);
    expect(await count('OutboxJob', `"idempotencyKey" = $1`, `push.message:${id}`)).toBe(1);
    const chat = await db.$queryRawUnsafe<Array<{ nextSeq: bigint }>>(`SELECT "nextSeq" FROM "Chat" WHERE "id" = $1::uuid`, DIRECT_CHAT);
    expect(chat[0]?.nextSeq).toBe(2n);

    const stored = await db.$queryRawUnsafe<Array<{ envelope: Envelope; envelopeHash: string; senderCounter: string }>>(
      `SELECT "envelope", "envelopeHash", "senderCounter"::text AS "senderCounter" FROM "Message" WHERE "id" = $1::uuid`,
      id
    );
    expect(stored[0]?.envelope).toEqual(env);
    expect(stored[0]?.envelopeHash).toBe(Buffer.from(golden.envelopeHash, 'base64url').toString('hex'));
    expect(stored[0]?.senderCounter).toBe('1');

    const plaintext = String(golden.input.plaintext.text);
    const dumps = await db.$queryRawUnsafe<Array<{ t: string }>>(
      `SELECT row_to_json(m)::text AS "t" FROM "Message" m
       UNION ALL SELECT row_to_json(e)::text FROM "InboxEvent" e
       UNION ALL SELECT row_to_json(j)::text FROM "OutboxJob" j
       UNION ALL SELECT row_to_json(d)::text FROM "DeviceMessageDedup" d`
    );
    const all = dumps.map((r) => r.t).join('\n');
    expect(all.length).toBeGreaterThan(0);
    expect(all).not.toContain(plaintext);
    expect(all).not.toContain('Xin ch');
    expect(all).not.toContain(Buffer.from(plaintext, 'utf8').toString('base64url'));
  });

  it('idempotent retry returns 200 without new rows; other hash and reused counter return 409', async () => {
    const env = await buildPgEnvelope(directory, A1);
    const first = await post(A1, env);
    expect(first.statusCode).toBe(201);
    const retry = await post(A1, env);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual({ ...first.json(), idempotent: true });
    expect(await count('Message', `"id" = $1::uuid`, env.header.messageId)).toBe(1);
    expect(await count('InboxEvent', `"objectId" = $1::uuid`, env.header.messageId)).toBe(2);

    const otherHash = await post(A1, await buildPgEnvelope(directory, A1, { messageId: env.header.messageId }));
    expect(otherHash.statusCode).toBe(409);
    expect(otherHash.json().code).toBe('IDEMPOTENCY_CONFLICT');

    const reuse = await post(A1, await buildPgEnvelope(directory, A1, { counter: env.header.senderCounter }));
    expect(reuse.statusCode).toBe(409);
    expect(reuse.json().code).toBe('COUNTER_REUSED');
    const lower = await post(A1, await buildPgEnvelope(directory, A1, { counter: (BigInt(env.header.senderCounter) - 1n).toString() }));
    expect(lower.json().code).toBe('COUNTER_REUSED');
  });

  it('lets exactly one of two parallel sends with the same counter succeed (also across chats)', async () => {
    for (const chats of [
      [DIRECT_CHAT, DIRECT_CHAT],
      [DIRECT_CHAT, GROUP_CHAT]
    ]) {
      const shared = nextCounter();
      const envs = await Promise.all(chats.map((chatId) => buildPgEnvelope(directory, A1, { chatId, counter: shared })));
      const responses = await Promise.all(envs.map((env) => post(A1, env)));
      expect(responses.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(responses.find((r) => r.statusCode === 409)?.json().code).toBe('COUNTER_REUSED');
      expect(await count('DeviceMessageDedup', `"deviceId" = $1::uuid AND "senderCounter" = $2::numeric`, A1.deviceId, shared)).toBe(1);
    }
  });

  it('answers the same message sent twice in parallel with one 201 and one idempotent 200', async () => {
    const env = await buildPgEnvelope(directory, B);
    const responses = await Promise.all([post(B, env), post(B, env)]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 201]);
    expect(await count('Message', `"id" = $1::uuid`, env.header.messageId)).toBe(1);
  });

  const nextSeqOf = async (chatId: string): Promise<bigint> => {
    const rows = await db.$queryRawUnsafe<Array<{ nextSeq: bigint }>>(`SELECT "nextSeq" FROM "Chat" WHERE "id" = $1::uuid`, chatId);
    return rows[0]?.nextSeq ?? -1n;
  };
  const sortBig = (values: bigint[]): bigint[] => [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  it('allocates unique, gap-free seq under 24 concurrent sends from 24 distinct devices', async () => {
    // 20 extra approved devices (TEST-ONLY random keys) spread over the three group members.
    const members = [A1.userId, B.userId, C.userId];
    for (let i = 0; i < 20; i += 1) {
      const userId = members[i % members.length] as string;
      const device = makeLoadDevice(userId);
      LOAD_DEVICES.push(device);
      await insertDevice(db, device);
    }
    await db.$executeRawUnsafe(`UPDATE "User" SET "deviceRosterVersion" = "deviceRosterVersion" + 1 WHERE "id" = ANY($1::uuid[])`, members);

    const start = await nextSeqOf(GROUP_CHAT);
    const senders = [A1, A2, B, C, ...LOAD_DEVICES];
    expect(senders.length).toBe(24);
    const envs = await Promise.all(senders.map(async (sender) => ({ sender, env: await buildPgEnvelope(directory, sender, { chatId: GROUP_CHAT }) })));
    const responses = await Promise.all(envs.map(({ sender, env }) => post(sender, env)));
    expect(responses.map((r) => r.statusCode)).toEqual(Array(24).fill(201));
    const seqs = sortBig(responses.map((r) => BigInt((r.json() as { seq: string }).seq)));
    expect(new Set(seqs).size).toBe(24);
    expect(seqs).toEqual(Array.from({ length: 24 }, (_, i) => start + BigInt(i)));
    expect(await nextSeqOf(GROUP_CHAT)).toBe(start + 24n);
    expect(await count('InboxEvent', `"objectId" = ANY($1::uuid[])`, envs.map((e) => e.env.header.messageId))).toBe(24 * 23);
  });

  it('keeps seq and counters consistent when one device bursts 12 sends at once', async () => {
    // Clients must serialize per device; a burst may lose sends to COUNTER_REUSED but must
    // never duplicate a seq, leave a gap, fail with 500 or commit counters out of order.
    const start = await nextSeqOf(GROUP_CHAT);
    const envs = await Promise.all(Array.from({ length: 12 }, () => buildPgEnvelope(directory, A2, { chatId: GROUP_CHAT })));
    const responses = await Promise.all(envs.map((env) => post(A2, env)));
    const ok = responses.filter((r) => r.statusCode === 201);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const r of responses.filter((x) => x.statusCode !== 201)) {
      expect(r.statusCode).toBe(409);
      expect(r.json().code).toBe('COUNTER_REUSED');
    }
    const seqs = sortBig(ok.map((r) => BigInt((r.json() as { seq: string }).seq)));
    expect(seqs).toEqual(Array.from({ length: ok.length }, (_, i) => start + BigInt(i)));
    expect(await nextSeqOf(GROUP_CHAT)).toBe(start + BigInt(ok.length));

    // Per device, a higher counter always got a higher seq (counter order = commit order).
    for (const sender of [A1, A2, B, C]) {
      const rows = await db.$queryRawUnsafe<Array<{ c: string; s: bigint }>>(
        `SELECT "senderCounter"::text AS "c", "seq" AS "s" FROM "Message" WHERE "chatId" = $1::uuid AND "senderDeviceId" = $2::uuid ORDER BY "seq"`,
        GROUP_CHAT,
        sender.deviceId
      );
      const counters = rows.map((r) => BigInt(r.c));
      expect([...counters].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(counters);
    }
  });

  it('pages history without gaps or duplicates and hides it from devices outside the audience', async () => {
    const pageThrough = async (reader: VectorDevice): Promise<StoredMessage[]> => {
      const out: StoredMessage[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 20; guard += 1) {
        const url: string = `/v1/chats/${GROUP_CHAT}/messages?limit=7${cursor ? `&cursor=${cursor}` : ''}`;
        const res = await get(reader, url);
        expect(res.statusCode).toBe(200);
        const page = res.json() as { items: StoredMessage[]; nextCursor: string | null };
        out.push(...page.items);
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      return out;
    };
    const items = await pageThrough(C);
    const total = await count('Message', `"chatId" = $1::uuid`, GROUP_CHAT);
    expect(items).toHaveLength(total);
    const seqs = items.map((m) => BigInt(m.seq));
    expect(new Set(seqs).size).toBe(total);
    expect(seqs).toEqual([...seqs].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)));
    expect(seqs[seqs.length - 1]).toBe(1n);
    expect(seqs[0]).toBe(BigInt(total));

    // D joins after the fact: active member, but not in any original audience.
    await db.$executeRawUnsafe(`INSERT INTO "Membership" ("chatId","userId") VALUES ($1::uuid,$2::uuid)`, GROUP_CHAT, D.userId);
    await db.$executeRawUnsafe(`UPDATE "Chat" SET "membershipVersion" = "membershipVersion" + 1 WHERE "id" = $1::uuid`, GROUP_CHAT);
    expect(await pageThrough(D)).toEqual([]);
    const known = items[0]?.envelope.header.messageId;
    expect((await get(D, `/v1/chats/${GROUP_CHAT}/messages/${known}`)).statusCode).toBe(404);
    expect((await get(C, `/v1/chats/${GROUP_CHAT}/messages/${known}`)).statusCode).toBe(200);
    // Non-member of the direct chat.
    expect((await get(C, `/v1/chats/${DIRECT_CHAT}/messages`)).statusCode).toBe(404);

    // An envelope built for the old roster is now rejected under the in-transaction re-check.
    const stale = await buildPgEnvelope(directory, C, { chatId: GROUP_CHAT });
    await db.$executeRawUnsafe(`UPDATE "User" SET "deviceRosterVersion" = "deviceRosterVersion" + 1 WHERE "id" = $1::uuid`, B.userId);
    const rejected = await post(C, stale);
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().code).toBe('ROSTER_CHANGED');
  });

  it('applies recall, expiry and hide in SQL, and serves /sync from InboxEvent', async () => {
    const [recalled, hidden, kept] = [
      await buildPgEnvelope(directory, A1),
      await buildPgEnvelope(directory, A1),
      await buildPgEnvelope(directory, A1)
    ] as [Envelope, Envelope, Envelope];
    for (const env of [recalled, hidden, kept]) expect((await post(A1, env)).statusCode).toBe(201);
    await db.$executeRawUnsafe(`UPDATE "Message" SET "recalledAt" = now() WHERE "id" = $1::uuid`, recalled.header.messageId);
    await db.$executeRawUnsafe(`INSERT INTO "MessageHide" ("userId","messageId") VALUES ($1::uuid,$2::uuid)`, B.userId, hidden.header.messageId);
    const expiring = await buildPgEnvelope(directory, A1);
    expect((await post(A1, expiring)).statusCode).toBe(201);
    await db.$executeRawUnsafe(
      `UPDATE "Message" SET "expiresAt" = now() - interval '1 second' WHERE "id" = $1::uuid`,
      expiring.header.messageId
    );

    for (const env of [recalled, hidden, expiring]) {
      expect((await get(B, `/v1/chats/${DIRECT_CHAT}/messages/${env.header.messageId}`)).statusCode).toBe(404);
    }
    expect((await get(B, `/v1/chats/${DIRECT_CHAT}/messages/${kept.header.messageId}`)).statusCode).toBe(200);
    expect((await get(A1, `/v1/chats/${DIRECT_CHAT}/messages/${hidden.header.messageId}`)).statusCode).toBe(200);

    const sync = (await get(B, '/v1/sync?after=0&limit=100')).json() as { items: Array<{ objectId: string; cursor: string }>; cursor: string };
    expect(sync.items.length).toBe(await count('InboxEvent', `"deviceId" = $1::uuid`, B.deviceId));
    const cursors = sync.items.map((i) => BigInt(i.cursor));
    expect(cursors).toEqual([...cursors].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    const after = (await get(B, `/v1/sync?after=${sync.cursor}`)).json() as { items: unknown[] };
    expect(after.items).toEqual([]);

    await db.$executeRawUnsafe(`UPDATE "InboxEvent" SET "expiresAt" = now() - interval '1 second' WHERE "deviceId" = $1::uuid`, B.deviceId);
    expect((await get(B, '/v1/sync?after=1')).statusCode).toBe(410);
  });

  it('leases, completes and retries outbox jobs with SKIP LOCKED', async () => {
    const now = new Date();
    const pending = await count('OutboxJob', `"status" = 'PENDING'`);
    expect(pending).toBeGreaterThan(0);
    const [a, b] = await Promise.all([
      store.leaseDueJobs({ kinds: ['push.message'], owner: 'w1', now, leaseUntil: new Date(now.getTime() + 30_000), limit: 1000 }),
      store.leaseDueJobs({ kinds: ['push.message'], owner: 'w2', now, leaseUntil: new Date(now.getTime() + 30_000), limit: 1000 })
    ]);
    const ids = [...a, ...b].map((j) => j.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(pending);

    const first = a[0] ?? b[0];
    if (!first) throw new Error('no job leased');
    const owner = a[0] ? 'w1' : 'w2';
    await store.failJob(first.id, owner, 'Error', new Date(now.getTime() + 60_000));
    await store.completeJob(first.id, owner, now); // no longer leased by owner: no-op
    const rows = await db.$queryRawUnsafe<Array<{ status: string; lastError: string | null }>>(
      `SELECT "status"::text AS "status", "lastError" FROM "OutboxJob" WHERE "id" = $1::uuid`,
      first.id
    );
    expect(rows[0]).toEqual({ status: 'PENDING', lastError: 'Error' });

    const second = [...a, ...b].find((j) => j.id !== first.id);
    if (second) {
      await store.completeJob(second.id, a.some((j) => j.id === second.id) ? 'w1' : 'w2', now);
      expect(await count('OutboxJob', `"id" = $1::uuid AND "status" = 'COMPLETED'`, second.id)).toBe(1);
    }
    // Expired leases are re-leased.
    const later = new Date(now.getTime() + 31_000);
    const relet = await store.leaseDueJobs({ kinds: ['push.message'], owner: 'w3', now: later, leaseUntil: new Date(later.getTime() + 1_000), limit: 1000 });
    expect(relet.length).toBe(ids.length - (second ? 2 : 1));
  });
});
