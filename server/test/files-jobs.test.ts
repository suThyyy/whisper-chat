import { randomUUID } from 'node:crypto';
import { utimes, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MaintenanceJobs } from '../src/jobs/index.js';
import {
  createFilesHarness,
  getAttachment,
  objectFiles,
  sendAttachmentMessage,
  signRecall,
  postRecall,
  uploadFor,
  type FilesHarness
} from './files-helpers.js';
import { A1, B, DIRECT_CHAT, getAs } from './message-helpers.js';

const MINUTE = 60_000;

describe('expiry and orphan jobs', () => {
  let h: FilesHarness;
  beforeEach(async () => {
    h = await createFilesHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it('denies expired content by server clock even when no job runs, then the job deletes it physically', async () => {
    const up = await uploadFor(h, A1, 'expiring secret');
    await sendAttachmentMessage(h, A1, up.messageId, { expiresAt: h.clock.now + 2 * MINUTE });
    expect((await getAttachment(h, B, up.attachmentId)).statusCode).toBe(200);

    h.clock.now += 2 * MINUTE; // expiresAt reached; the job is stopped (startJobs: false)
    expect((await getAttachment(h, B, up.attachmentId)).statusCode).toBe(404);
    expect((await getAttachment(h, A1, up.attachmentId)).statusCode).toBe(404);
    expect((await getAs({ app: h.app } as never, B, `/v1/chats/${DIRECT_CHAT}/messages/${up.messageId}`)).statusCode).toBe(404);
    expect(await objectFiles(h)).toHaveLength(1); // still on disk: denial does not depend on cleanup

    const jobs = h.slice.jobs;
    if (!jobs) throw new Error('jobs missing');
    const result = await jobs.runExpiry();
    expect(result).toEqual({ filesDeleted: 1, envelopesPurged: 1 });
    expect(await objectFiles(h)).toHaveLength(0);
    expect(h.files.attachments.get(up.attachmentId)?.state).toBe('DELETED');
    const row = h.messages.messages.get(up.messageId);
    expect(row?.envelope).toBe(JSON.stringify({ purged: 'expired' }));
    // Dedup / high-water metadata survives.
    expect(h.messages.dedup.some((d) => d.messageId === up.messageId)).toBe(true);

    // Idempotent re-run.
    expect(await jobs.runExpiry()).toEqual({ filesDeleted: 0, envelopesPurged: 0 });
  });

  it('catches up on start-up: start() runs the expiry job immediately', async () => {
    const up = await uploadFor(h, A1, 'catch-up secret');
    await sendAttachmentMessage(h, A1, up.messageId, { expiresAt: h.clock.now + MINUTE });
    h.clock.now += 10 * MINUTE; // "server was down"
    const jobs = new MaintenanceJobs({ store: h.files, volume: h.volume, now: () => new Date(h.clock.now), expiryIntervalMs: 60_000_000 });
    jobs.start();
    await jobs.stop(); // waits for the immediate catch-up run
    expect(await objectFiles(h)).toHaveLength(0);
  });

  it('deletes the ciphertext of recalled attachment messages', async () => {
    const up = await uploadFor(h, A1, 'recalled secret');
    await sendAttachmentMessage(h, A1, up.messageId);
    const recall = await postRecall(h, A1, signRecall(A1, { chatId: DIRECT_CHAT, messageId: up.messageId }));
    expect(recall.statusCode).toBe(200);
    expect((await getAttachment(h, B, up.attachmentId)).statusCode).toBe(404);
    expect(await h.slice.jobs?.runExpiry()).toEqual({ filesDeleted: 1, envelopesPurged: 1 });
    expect(await objectFiles(h)).toHaveLength(0);
    // Recall stays idempotent after the purge.
    expect(h.messages.messages.get(up.messageId)?.recalledAt).not.toBeNull();
  });

  it('removes reserved/uploaded orphans after 1 hour and keeps committed uploads', async () => {
    const orphan = await uploadFor(h, A1, 'never sent');
    const kept = await uploadFor(h, A1, 'sent');
    await sendAttachmentMessage(h, A1, kept.messageId);
    const reservedOnly = randomUUID();
    await h.app.inject({
      method: 'POST',
      url: `/v1/chats/${DIRECT_CHAT}/uploads`,
      headers: { authorization: `Bearer test-token-${A1.deviceId}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ messageId: reservedOnly, ciphertextBytes: 100, ciphertextSha256: 'A'.repeat(43) })
    });
    const leftover = join(h.volume.tmpDir, `${'ab'.repeat(16)}.part`);
    await writeFile(leftover, 'partial');
    expect(await objectFiles(h)).toHaveLength(2);

    const jobs = h.slice.jobs;
    if (!jobs) throw new Error('jobs missing');
    expect(await jobs.runOrphans()).toEqual({ orphansDeleted: 0, linked: 1, tmpSwept: 0 });
    expect(await objectFiles(h)).toHaveLength(2);

    h.clock.now += 61 * MINUTE;
    const old = new Date(h.clock.now - 120 * MINUTE);
    await utimes(leftover, old, old);
    expect(await jobs.runOrphans()).toEqual({ orphansDeleted: 2, linked: 0, tmpSwept: 1 });
    expect(h.files.attachments.get(orphan.attachmentId)?.state).toBe('DELETED');
    expect(h.files.attachments.get(kept.attachmentId)?.state).toBe('COMMITTED');
    expect(await objectFiles(h)).toHaveLength(1);
    expect(await readdir(h.volume.tmpDir)).toHaveLength(0);
    expect((await getAttachment(h, B, kept.attachmentId)).statusCode).toBe(200);
  });
});
