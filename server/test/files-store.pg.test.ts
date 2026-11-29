/*
 * PostgreSQL integration test for PrismaFileStore / PrismaControlStore and the maintenance jobs:
 * reserve / PUT / GET / quota, recall storing the signed control and GET serving it, expiry purge,
 * orphan cleanup and clear chat. Skipped unless TEST_DATABASE_URL names a "_test" database
 * (see test/pg-fixtures.ts and `npm run test:pg`).
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { Server as SocketServer } from 'socket.io';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_BLOB_BYTES } from '../src/files/constants.js';
import { FileVolume, PrismaControlStore, PrismaFileStore, registerFilesSlice, type FilesSlice } from '../src/files/index.js';
import { PrismaMessageStore, registerMessaging } from '../src/messages/index.js';
import { verifyRecallSignature, type RecallControl } from '../src/messages/control-crypto.js';
import { encryptBlob, sha256B64, signRecall } from './files-helpers.js';
import { A1, A2, B, C, D, DIRECT_CHAT, GROUP_CHAT, tokenFor, type VectorDevice } from './message-helpers.js';
import { DATABASE_URL, PgDirectory, buildPgEnvelope, pgEnabled, seedPg } from './pg-fixtures.js';

const MINUTE = 60_000;
const PLAINTEXT = 'TOP-SECRET-PLAINTEXT-SAMPLE for the pg attachment test';

describe.skipIf(!pgEnabled)('PrismaFileStore / PrismaControlStore on PostgreSQL', () => {
  let db: PrismaClient;
  let app: FastifyInstance;
  let io: SocketServer;
  let directory: PgDirectory;
  let volume: FileVolume;
  let root: string;
  let slice: FilesSlice;
  const clock = { now: Date.now() };

  const headers = (d: VectorDevice): Record<string, string> => ({ authorization: `Bearer ${tokenFor(d)}` });
  const reserve = (d: VectorDevice, chatId: string, body: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/v1/chats/${chatId}/uploads`, headers: { ...headers(d), 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  const put = (d: VectorDevice, uploadId: string, blob: Buffer) =>
    app.inject({ method: 'PUT', url: `/v1/uploads/${uploadId}`, headers: { ...headers(d), 'content-type': 'application/octet-stream' }, payload: blob });
  const download = (d: VectorDevice, attachmentId: string) =>
    app.inject({ method: 'GET', url: `/v1/attachments/${attachmentId}`, headers: headers(d) });
  const get = (d: VectorDevice, url: string) => app.inject({ method: 'GET', url, headers: headers(d) });
  const recall = (d: VectorDevice, control: RecallControl) =>
    app.inject({
      method: 'POST',
      url: `/v1/chats/${control.chatId}/messages/${control.messageId}/recall`,
      headers: { ...headers(d), 'content-type': 'application/json' },
      payload: JSON.stringify(control)
    });

  async function send(
    sender: VectorDevice,
    options: { chatId?: string; messageId?: string; type?: 'text' | 'attachment'; expiresAt?: number | null } = {}
  ): Promise<string> {
    const env = await buildPgEnvelope(directory, sender, { ...options, clientSentAt: clock.now });
    const res = await app.inject({
      method: 'POST',
      url: `/v1/chats/${env.header.chatId}/messages`,
      headers: { ...headers(sender), 'content-type': 'application/json', 'idempotency-key': env.header.messageId },
      payload: JSON.stringify(env)
    });
    if (res.statusCode !== 201) throw new Error(`send failed ${res.statusCode} ${res.body}`);
    return env.header.messageId;
  }

  async function upload(sender: VectorDevice, chatId = DIRECT_CHAT): Promise<{ messageId: string; attachmentId: string; uploadId: string; blob: Buffer }> {
    const blob = encryptBlob(PLAINTEXT);
    const messageId = randomUUID();
    const res = await reserve(sender, chatId, { messageId, ciphertextBytes: blob.length, ciphertextSha256: sha256B64(blob) });
    expect(res.statusCode).toBe(201);
    const { uploadId, attachmentId } = res.json() as { uploadId: string; attachmentId: string };
    expect((await put(sender, uploadId, blob)).statusCode).toBe(201);
    return { messageId, attachmentId, uploadId, blob };
  }

  const attachmentRow = async (id: string) =>
    (
      await db.$queryRawUnsafe<Array<{ state: string; reservedMessageId: string | null; messageId: string | null; objectKey: string; ciphertextSha256: string; actualBytes: number | null }>>(
        `SELECT "state"::text AS "state", "reservedMessageId"::text AS "reservedMessageId", "messageId"::text AS "messageId",
                "objectKey", "ciphertextSha256", "actualBytes" FROM "Attachment" WHERE "id" = $1::uuid`,
        id
      )
    )[0];
  const messageRow = async (id: string) =>
    (
      await db.$queryRawUnsafe<Array<{ envelope: Record<string, unknown>; recallControl: Record<string, unknown> | null; recalledByControlId: string | null }>>(
        `SELECT "envelope", "recallControl", "recalledByControlId"::text AS "recalledByControlId" FROM "Message" WHERE "id" = $1::uuid`,
        id
      )
    )[0];

  beforeAll(async () => {
    if (!DATABASE_URL) throw new Error('TEST_DATABASE_URL missing');
    db = new PrismaClient({ datasourceUrl: DATABASE_URL });
    await seedPg(db);
    directory = new PgDirectory(db);
    root = await mkdtemp(join(tmpdir(), 'wc-files-pg-'));
    volume = new FileVolume(root);
    app = Fastify({ bodyLimit: 256 * 1024, logger: false });
    io = new SocketServer(app.server, { transports: ['websocket'] });
    const now = (): Date => new Date(clock.now);
    const messaging = registerMessaging(app, io, { tokens: directory, deviceKeys: directory, chats: directory, store: new PrismaMessageStore(db), now });
    slice = registerFilesSlice(app, {
      tokens: directory,
      deviceKeys: directory,
      chats: directory,
      files: new PrismaFileStore(db),
      controls: new PrismaControlStore(db),
      volume,
      notifier: { notify: (events) => messaging.notify(events) },
      now,
      startJobs: false
    });
    await app.ready();
  });

  afterAll(async () => {
    if (io) await new Promise<void>((resolve) => io.close(() => resolve()));
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('reserves into reservedMessageId, uploads once, links lazily and serves only the audience', async () => {
    const up = await upload(A1);
    const row = await attachmentRow(up.attachmentId);
    expect(row).toMatchObject({ state: 'UPLOADED', reservedMessageId: up.messageId, messageId: null, actualBytes: up.blob.length });
    expect(row?.objectKey).toMatch(/^[0-9a-f]{32}$/);
    expect(row?.ciphertextSha256.trim()).toBe(Buffer.from(sha256B64(up.blob), 'base64url').toString('hex'));

    expect((await put(A1, up.uploadId, up.blob)).statusCode).toBe(409);
    expect((await download(B, up.attachmentId)).statusCode).toBe(404); // no message yet

    await send(A1, { messageId: up.messageId, type: 'attachment' });
    const got = await download(B, up.attachmentId);
    expect(got.statusCode).toBe(200);
    expect(got.rawPayload.equals(up.blob)).toBe(true);
    expect((await download(C, up.attachmentId)).statusCode).toBe(404);
    expect((await download(D, up.attachmentId)).statusCode).toBe(404);
    expect((await download(B, randomUUID())).statusCode).toBe(404);

    const files = await readdir(volume.objectsDir);
    expect(files).toContain(`${row?.objectKey}.bin`);
    const onDisk = await readFile(join(volume.objectsDir, `${row?.objectKey}.bin`));
    expect(onDisk.includes(Buffer.from('TOP-SECRET', 'utf8'))).toBe(false);

    // Wrong magic and an existing messageId are rejected.
    const bad = encryptBlob(PLAINTEXT);
    bad.write('XCFILE1', 0, 'ascii');
    const r = await reserve(A1, DIRECT_CHAT, { messageId: randomUUID(), ciphertextBytes: bad.length, ciphertextSha256: sha256B64(bad) });
    expect((await put(A1, (r.json() as { uploadId: string }).uploadId, bad)).statusCode).toBe(400);
    expect((await reserve(A1, DIRECT_CHAT, { messageId: up.messageId, ciphertextBytes: 100, ciphertextSha256: sha256B64(bad) })).statusCode).toBe(409);
  });

  it('enforces the daily byte quota and the hourly reservation count per user', async () => {
    const sha = sha256B64(Buffer.alloc(1));
    for (let i = 0; i < 9; i += 1) {
      expect((await reserve(C, GROUP_CHAT, { messageId: randomUUID(), ciphertextBytes: MAX_BLOB_BYTES, ciphertextSha256: sha })).statusCode).toBe(201);
    }
    const over = await reserve(C, GROUP_CHAT, { messageId: randomUUID(), ciphertextBytes: MAX_BLOB_BYTES, ciphertextSha256: sha });
    expect(over.statusCode).toBe(413);
    expect(over.json()).toMatchObject({ code: 'QUOTA_EXCEEDED' });
    expect((await reserve(C, GROUP_CHAT, { messageId: randomUUID(), ciphertextBytes: 100, ciphertextSha256: sha })).statusCode).toBe(201);
    const limited = await reserve(C, GROUP_CHAT, { messageId: randomUUID(), ciphertextBytes: 100, ciphertextSha256: sha });
    expect(limited.statusCode).toBe(429);
    // Concurrent reservations cannot overshoot the hourly cap (per-user advisory lock).
    await db.$executeRawUnsafe(`DELETE FROM "Attachment" WHERE "ownerUserId" = $1::uuid`, B.userId);
    const burst = await Promise.all(
      Array.from({ length: 15 }, () => reserve(B, GROUP_CHAT, { messageId: randomUUID(), ciphertextBytes: 100, ciphertextSha256: sha }))
    );
    expect(burst.filter((res) => res.statusCode === 201)).toHaveLength(10);
    expect(burst.filter((res) => res.statusCode === 429)).toHaveLength(5);
  });

  it('stores the verified recall control, serves it instead of the envelope and stays idempotent', async () => {
    const messageId = await send(A1);
    const control = signRecall(A1, { chatId: DIRECT_CHAT, messageId });
    const res = await recall(A1, control);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ messageId, recalledAt: clock.now, idempotent: false });

    const row = await messageRow(messageId);
    expect(row?.recallControl).toEqual(control);
    expect(row?.recalledByControlId).toBe(control.controlId);

    const served = await get(B, `/v1/chats/${DIRECT_CHAT}/messages/${messageId}`);
    expect(served.statusCode).toBe(200);
    const body = served.json() as { recallControl: RecallControl; envelope?: unknown };
    expect(body.envelope).toBeUndefined();
    expect(body.recallControl).toEqual(control);
    expect(verifyRecallSignature(body.recallControl, A1.bundle.ed25519Public)).toBe(true);
    expect((await get(D, `/v1/chats/${DIRECT_CHAT}/messages/${messageId}`)).statusCode).toBe(404);

    const events = await db.$queryRawUnsafe<Array<{ deviceId: string; revision: number }>>(
      `SELECT "deviceId"::text AS "deviceId", "revision" FROM "InboxEvent" WHERE "kind" = 'recall' AND "objectId" = $1::uuid ORDER BY "deviceId"`,
      messageId
    );
    expect(events.map((e) => e.deviceId).sort()).toEqual([A2.deviceId, B.deviceId].sort());
    const jobs = await db.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS "n" FROM "OutboxJob" WHERE "idempotencyKey" = $1`,
      `push.recall:${messageId}`
    );
    expect(jobs[0]?.n).toBe(1);

    const again = await recall(A1, control);
    expect(again.json()).toMatchObject({ idempotent: true });
    const other = await recall(A2, signRecall(A2, { chatId: DIRECT_CHAT, messageId }));
    expect(other.statusCode).toBe(409);
    const otherMessage = await send(A1);
    const reused = await recall(A1, signRecall(A1, { chatId: DIRECT_CHAT, messageId: otherMessage, controlId: control.controlId }));
    expect(reused.json()).toMatchObject({ code: 'CONTROL_ID_REUSED' });
    expect((await recall(B, signRecall(B, { chatId: DIRECT_CHAT, messageId: otherMessage }))).statusCode).toBe(403);
  });

  it('clears the chat for the calling user only', async () => {
    await send(A1, { chatId: GROUP_CHAT });
    await send(C, { chatId: GROUP_CHAT });
    const res = await app.inject({ method: 'POST', url: `/v1/chats/${GROUP_CHAT}/clear`, headers: headers(B) });
    expect(res.statusCode).toBe(200);
    const chat = await db.$queryRawUnsafe<Array<{ nextSeq: bigint }>>(`SELECT "nextSeq" FROM "Chat" WHERE "id" = $1::uuid`, GROUP_CHAT);
    expect(res.json()).toEqual({ clearedThroughSeq: (BigInt(chat[0]?.nextSeq ?? 1n) - 1n).toString() });
    const history = async (d: VectorDevice) =>
      ((await get(d, `/v1/chats/${GROUP_CHAT}/messages`)).json() as { items: unknown[] }).items.length;
    expect(await history(B)).toBe(0);
    expect(await history(A1)).toBe(2);
    expect(await history(C)).toBe(2);
    await send(C, { chatId: GROUP_CHAT });
    expect(await history(B)).toBe(1);
  });

  it('expiry job deletes expired/recalled ciphertext physically; reads were denied before it ran', async () => {
    const expiring = await upload(A1);
    await send(A1, { messageId: expiring.messageId, type: 'attachment', expiresAt: clock.now + 2 * MINUTE });
    const recalledUp = await upload(A1);
    await send(A1, { messageId: recalledUp.messageId, type: 'attachment' });
    expect((await recall(A1, signRecall(A1, { chatId: DIRECT_CHAT, messageId: recalledUp.messageId }))).statusCode).toBe(200);
    expect((await download(B, expiring.attachmentId)).statusCode).toBe(200);

    clock.now += 2 * MINUTE;
    expect((await download(B, expiring.attachmentId)).statusCode).toBe(404);
    expect((await download(B, recalledUp.attachmentId)).statusCode).toBe(404);
    expect((await get(B, `/v1/chats/${DIRECT_CHAT}/messages/${expiring.messageId}`)).statusCode).toBe(404);

    const jobs = slice.jobs;
    if (!jobs) throw new Error('jobs missing');
    const before = (await readdir(volume.objectsDir)).length;
    const result = await jobs.runExpiry();
    expect(result.filesDeleted).toBeGreaterThanOrEqual(2);
    expect((await readdir(volume.objectsDir)).length).toBe(before - result.filesDeleted);
    expect((await attachmentRow(expiring.attachmentId))?.state).toBe('DELETED');
    expect((await attachmentRow(recalledUp.attachmentId))?.state).toBe('DELETED');
    expect((await messageRow(expiring.messageId))?.envelope).toEqual({ purged: 'expired' });
    const recalledRow = await messageRow(recalledUp.messageId);
    expect(recalledRow?.envelope).toEqual({ purged: 'recalled' });
    expect(recalledRow?.recallControl).not.toBeNull();
    // The signed control is still served after the purge.
    expect((await get(B, `/v1/chats/${DIRECT_CHAT}/messages/${recalledUp.messageId}`)).statusCode).toBe(200);
    expect(await jobs.runExpiry()).toEqual({ filesDeleted: 0, envelopesPurged: 0 });
  });

  it('orphan job links committed uploads and deletes the rest after 1 hour', async () => {
    clock.now += 61 * MINUTE; // roll the hourly reservation window used up by the quota test
    const orphan = await upload(A1);
    const kept = await upload(B);
    await send(B, { messageId: kept.messageId, type: 'attachment' });
    const jobs = slice.jobs;
    if (!jobs) throw new Error('jobs missing');
    await jobs.runOrphans();
    expect(await attachmentRow(kept.attachmentId)).toMatchObject({ state: 'COMMITTED', messageId: kept.messageId });
    expect((await attachmentRow(orphan.attachmentId))?.state).toBe('UPLOADED');

    clock.now += 61 * MINUTE;
    const result = await jobs.runOrphans();
    expect(result.orphansDeleted).toBeGreaterThanOrEqual(1);
    expect((await attachmentRow(orphan.attachmentId))?.state).toBe('DELETED');
    expect((await attachmentRow(kept.attachmentId))?.state).toBe('COMMITTED');
    const files = await readdir(volume.objectsDir);
    expect(files).not.toContain(`${(await attachmentRow(orphan.attachmentId))?.objectKey}.bin`);
    expect(files).toContain(`${(await attachmentRow(kept.attachmentId))?.objectKey}.bin`);
    expect((await download(A1, kept.attachmentId)).statusCode).toBe(200);
  });
});
