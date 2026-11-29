import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeGateway, createGateway } from '../src/app.js';
import { MAX_BLOB_BYTES } from '../src/files/constants.js';
import {
  auth,
  createFilesHarness,
  encryptBlob,
  getAttachment,
  objectFiles,
  putBlob,
  reserve,
  sendAttachmentMessage,
  sha256B64,
  uploadFor,
  type FilesHarness
} from './files-helpers.js';
import { A1, A2, B, C, D, DIRECT_CHAT, GROUP_CHAT, UNKNOWN_CHAT, tokenFor } from './message-helpers.js';

const PLAINTEXT = 'TOP-SECRET-PLAINTEXT-SAMPLE: board meeting notes, do not leak';

describe('attachments: reserve / upload / download', () => {
  let h: FilesHarness;
  beforeEach(async () => {
    h = await createFilesHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it('reserves bound to actor/chat/message and accepts exactly one upload', async () => {
    const blob = encryptBlob(PLAINTEXT);
    const messageId = randomUUID();
    const res = await reserve(h, A1, { messageId, ciphertextBytes: blob.length, ciphertextSha256: sha256B64(blob) });
    expect(res.statusCode).toBe(201);
    const reservation = res.json() as { uploadId: string; attachmentId: string; uploadPath: string; expiresAt: number; maxBytes: number };
    expect(Object.keys(reservation).sort()).toEqual(['attachmentId', 'expiresAt', 'maxBytes', 'uploadId', 'uploadPath']);
    expect(reservation.uploadPath).toBe(`/v1/uploads/${reservation.uploadId}`);
    expect(reservation.maxBytes).toBe(blob.length);

    const stored = [...h.files.attachments.values()][0];
    expect(stored).toMatchObject({ chatId: DIRECT_CHAT, messageId, ownerUserId: A1.userId, ownerDeviceId: A1.deviceId, state: 'RESERVED' });

    const put = await putBlob(h, A1, reservation.uploadId, blob);
    expect(put.statusCode).toBe(201);
    expect(put.json()).toEqual({
      attachmentId: reservation.attachmentId,
      ciphertextBytes: blob.length,
      ciphertextSha256: sha256B64(blob),
      state: 'uploaded'
    });

    const again = await putBlob(h, A1, reservation.uploadId, blob);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'UPLOAD_ALREADY_USED' });
    expect(await objectFiles(h)).toHaveLength(1);
  });

  it('rejects a body without the WCFILE1 magic and keeps nothing on disk', async () => {
    const blob = encryptBlob(PLAINTEXT);
    blob.write('XCFILE1', 0, 'ascii');
    const res = await reserve(h, A1, { messageId: randomUUID(), ciphertextBytes: blob.length, ciphertextSha256: sha256B64(blob) });
    const { uploadId } = res.json() as { uploadId: string };
    const put = await putBlob(h, A1, uploadId, blob);
    expect(put.statusCode).toBe(400);
    expect(put.json()).toMatchObject({ code: 'INVALID_FILE_FORMAT' });
    expect(await objectFiles(h)).toHaveLength(0);
    expect(await import('node:fs/promises').then((fs) => fs.readdir(h.volume.tmpDir))).toHaveLength(0);
  });

  it('rejects oversize reservations and bodies larger than reserved (declared or streamed)', async () => {
    const tooBig = await reserve(h, A1, { messageId: randomUUID(), ciphertextBytes: MAX_BLOB_BYTES + 1, ciphertextSha256: sha256B64(Buffer.alloc(1)) });
    expect(tooBig.statusCode).toBe(413);

    const tiny = await reserve(h, A1, { messageId: randomUUID(), ciphertextBytes: 30, ciphertextSha256: sha256B64(Buffer.alloc(1)) });
    expect(tiny.statusCode).toBe(400);

    const blob = encryptBlob(PLAINTEXT);
    const res = await reserve(h, A1, { messageId: randomUUID(), ciphertextBytes: blob.length, ciphertextSha256: sha256B64(blob) });
    const { uploadId } = res.json() as { uploadId: string };
    const bigger = Buffer.concat([blob, Buffer.alloc(64)]);
    const declared = await putBlob(h, A1, uploadId, bigger);
    expect(declared.statusCode).toBe(413);

    // Chunked body without Content-Length: rejected while streaming.
    const streamed = await putBlob(h, A1, uploadId, Readable.from([bigger.subarray(0, 40), bigger.subarray(40)]));
    expect(streamed.statusCode).toBe(413);
    expect(await objectFiles(h)).toHaveLength(0);

    // The reservation is still usable with the right body.
    expect((await putBlob(h, A1, uploadId, blob)).statusCode).toBe(201);
  });

  it('rejects a body whose SHA-256 differs from the reservation', async () => {
    const blob = encryptBlob(PLAINTEXT);
    const res = await reserve(h, A1, { messageId: randomUUID(), ciphertextBytes: blob.length, ciphertextSha256: sha256B64(blob) });
    const { uploadId } = res.json() as { uploadId: string };
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    const put = await putBlob(h, A1, uploadId, tampered);
    expect(put.statusCode).toBe(400);
    expect(put.json()).toMatchObject({ code: 'HASH_MISMATCH' });
    expect(await objectFiles(h)).toHaveLength(0);
  });

  it('binds uploads to the reserving device and hides foreign or unknown IDs', async () => {
    const blob = encryptBlob(PLAINTEXT);
    expect((await reserve(h, C, { messageId: randomUUID(), ciphertextBytes: blob.length, ciphertextSha256: sha256B64(blob) })).statusCode).toBe(404);
    expect((await reserve(h, A1, { messageId: randomUUID(), ciphertextBytes: blob.length, ciphertextSha256: sha256B64(blob) }, UNKNOWN_CHAT)).statusCode).toBe(404);

    const res = await reserve(h, A1, { messageId: randomUUID(), ciphertextBytes: blob.length, ciphertextSha256: sha256B64(blob) });
    const { uploadId } = res.json() as { uploadId: string };
    expect((await putBlob(h, A2, uploadId, blob)).statusCode).toBe(404); // same user, other device
    expect((await putBlob(h, B, uploadId, blob)).statusCode).toBe(404);
    expect((await putBlob(h, A1, randomUUID(), blob)).statusCode).toBe(404);
    expect((await putBlob(h, A1, 'not-a-uuid', blob)).statusCode).toBe(404);
    expect((await getAttachment(h, A1, randomUUID())).statusCode).toBe(404);

    const unauth = await h.app.inject({ method: 'PUT', url: `/v1/uploads/${uploadId}`, headers: { 'content-type': 'application/octet-stream' }, payload: blob });
    expect(unauth.statusCode).toBe(401);
  });

  it('rejects an upload after its reservation window', async () => {
    const blob = encryptBlob(PLAINTEXT);
    const res = await reserve(h, A1, { messageId: randomUUID(), ciphertextBytes: blob.length, ciphertextSha256: sha256B64(blob) });
    const { uploadId } = res.json() as { uploadId: string };
    h.clock.now += 60 * 60 * 1000 + 1;
    const put = await putBlob(h, A1, uploadId, blob);
    expect(put.statusCode).toBe(409);
    expect(put.json()).toMatchObject({ code: 'UPLOAD_EXPIRED' });
  });

  it('enforces one open reservation per message and the hourly / daily quotas', async () => {
    const sha = sha256B64(Buffer.alloc(1));
    const first = { messageId: randomUUID(), ciphertextBytes: MAX_BLOB_BYTES, ciphertextSha256: sha };
    expect((await reserve(h, A1, first)).statusCode).toBe(201);
    const dup = await reserve(h, A1, first);
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toMatchObject({ code: 'UPLOAD_ALREADY_RESERVED' });

    // Daily bytes (per user, all devices): the 10th max-size reservation would pass 100 MiB.
    for (let i = 0; i < 8; i += 1) {
      const ok = await reserve(h, i % 2 ? A2 : A1, { messageId: randomUUID(), ciphertextBytes: MAX_BLOB_BYTES, ciphertextSha256: sha });
      expect(ok.statusCode).toBe(201);
    }
    const over = await reserve(h, A1, { messageId: randomUUID(), ciphertextBytes: MAX_BLOB_BYTES, ciphertextSha256: sha });
    expect(over.statusCode).toBe(413);
    expect(over.json()).toMatchObject({ code: 'QUOTA_EXCEEDED' });

    // Hourly count: the 10th reservation passes, the 11th is limited.
    expect((await reserve(h, A2, { messageId: randomUUID(), ciphertextBytes: 100, ciphertextSha256: sha })).statusCode).toBe(201);
    const limited = await reserve(h, A1, { messageId: randomUUID(), ciphertextBytes: 100, ciphertextSha256: sha });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();

    // Other users are not affected; the window rolls.
    expect((await reserve(h, B, { messageId: randomUUID(), ciphertextBytes: 100, ciphertextSha256: sha })).statusCode).toBe(201);
    h.clock.now += 24 * 60 * 60 * 1000 + 1;
    expect((await reserve(h, A1, { messageId: randomUUID(), ciphertextBytes: 100, ciphertextSha256: sha })).statusCode).toBe(201);
  });

  it('serves ciphertext only to audience devices of the live message; disk holds no plaintext', async () => {
    const up = await uploadFor(h, A1, PLAINTEXT);
    // Not downloadable before the message is committed.
    expect((await getAttachment(h, B, up.attachmentId)).statusCode).toBe(404);
    await sendAttachmentMessage(h, A1, up.messageId);

    const got = await getAttachment(h, B, up.attachmentId);
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('application/octet-stream');
    expect(got.headers['cache-control']).toBe('no-store');
    expect(got.rawPayload.equals(up.blob)).toBe(true);
    expect((await getAttachment(h, A2, up.attachmentId)).statusCode).toBe(200);

    // Not a member / not in audience: indistinguishable from an unknown ID.
    expect((await getAttachment(h, C, up.attachmentId)).statusCode).toBe(404);
    expect((await getAttachment(h, D, up.attachmentId)).statusCode).toBe(404);

    const files = await objectFiles(h);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f]{32}\.bin$/);
    const onDisk = await readFile(join(h.volume.objectsDir, files[0] ?? ''));
    expect(onDisk.equals(up.blob)).toBe(true);
    expect(onDisk.includes(Buffer.from('TOP-SECRET', 'utf8'))).toBe(false);
    expect(onDisk.includes(Buffer.from(PLAINTEXT, 'utf8'))).toBe(false);
  });

  it('denies a member who joined after the message (no original audience)', async () => {
    const up = await uploadFor(h, A1, PLAINTEXT, GROUP_CHAT);
    await sendAttachmentMessage(h, A1, up.messageId, { chatId: GROUP_CHAT });
    expect((await getAttachment(h, C, up.attachmentId)).statusCode).toBe(200);
    h.directory.addMember(GROUP_CHAT, D.userId);
    expect((await getAttachment(h, D, up.attachmentId)).statusCode).toBe(404);
    // A member who left loses server access.
    const chat = h.directory.chats.get(GROUP_CHAT);
    if (chat) chat.members = chat.members.filter((m) => m !== C.userId);
    expect((await getAttachment(h, C, up.attachmentId)).statusCode).toBe(404);
  });

  it('only links an upload to a message sent by the reserving device in the same chat', async () => {
    const up = await uploadFor(h, A1, PLAINTEXT);
    // A2 (same user, other device) commits a message with that id: not the bound sender.
    await sendAttachmentMessage(h, A2, up.messageId);
    expect((await getAttachment(h, B, up.attachmentId)).statusCode).toBe(404);
  });

  it('denies a hidden attachment message to the user who hid it only', async () => {
    const up = await uploadFor(h, A1, PLAINTEXT);
    await sendAttachmentMessage(h, A1, up.messageId);
    const hide = await h.app.inject({ method: 'DELETE', url: `/v1/chats/${DIRECT_CHAT}/messages/${up.messageId}/local`, headers: auth(B) });
    expect(hide.statusCode).toBe(204);
    expect((await getAttachment(h, B, up.attachmentId)).statusCode).toBe(404);
    expect((await getAttachment(h, A1, up.attachmentId)).statusCode).toBe(200);
  });
});

describe('files slice without dependencies', () => {
  it('is fail-closed: every file route answers 401', async () => {
    const gateway = createGateway();
    await gateway.app.ready();
    try {
      for (const req of [
        { method: 'POST' as const, url: `/v1/chats/${DIRECT_CHAT}/uploads` },
        { method: 'PUT' as const, url: `/v1/uploads/${randomUUID()}` },
        { method: 'GET' as const, url: `/v1/attachments/${randomUUID()}` },
        { method: 'POST' as const, url: `/v1/chats/${DIRECT_CHAT}/clear` }
      ]) {
        const res = await gateway.app.inject({ ...req, headers: { authorization: `Bearer ${tokenFor(A1)}` } });
        expect(res.statusCode).toBe(401);
      }
    } finally {
      await closeGateway(gateway);
    }
  });
});
