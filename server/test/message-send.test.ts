import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeGateway, createGateway } from '../src/app.js';
import type { Envelope } from '../src/crypto-verification/index.js';
import {
  A1,
  A2,
  B,
  C,
  DIRECT_CHAT,
  GROUP_CHAT,
  UNKNOWN_CHAT,
  buildEnvelope,
  createHarness,
  postEnvelope,
  sign,
  tokenFor,
  vectors,
  type Harness
} from './message-helpers.js';

const golden = vectors.messages[0];
if (!golden) throw new Error('golden vector missing');
const goldenEnvelope = (): Envelope => JSON.parse(golden.envelopeJcs) as Envelope;

describe('POST /v1/chats/:chatId/messages', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it('commits the golden direct-text envelope and stores only ciphertext', async () => {
    const response = await postEnvelope(h, A1, goldenEnvelope());
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({
      chatId: DIRECT_CHAT,
      messageId: golden.envelope.header.messageId,
      seq: '1',
      createdAt: h.clock.now,
      envelopeHash: golden.envelopeHash,
      idempotent: false
    });

    const dump = JSON.stringify(
      {
        messages: [...h.store.messages.values()],
        recipients: h.store.recipients,
        dedup: h.store.dedup,
        events: h.store.inboxEvents,
        jobs: h.store.jobs
      },
      (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value)
    );
    const plaintext = String(golden.input.plaintext.text);
    expect(plaintext.length).toBeGreaterThan(0);
    expect(dump).not.toContain(plaintext);
    expect(dump).not.toContain('Xin ch');
    expect(dump).not.toContain(Buffer.from(plaintext, 'utf8').toString('base64url'));
    const row = h.store.messages.get(golden.envelope.header.messageId);
    expect(row?.envelope).toBe(JSON.stringify(goldenEnvelope()));
    // Audience = exactly the envelope recipients; inbox events for every device but the sender's.
    expect(h.store.recipients.map((r) => r.deviceId).sort()).toEqual([A1.deviceId, A2.deviceId, B.deviceId].sort());
    expect(h.store.inboxEvents.map((e) => e.deviceId).sort()).toEqual([A2.deviceId, B.deviceId].sort());
    expect(h.store.jobs).toHaveLength(1);
    expect(h.store.jobs[0]?.payload).toEqual({ chatId: DIRECT_CHAT, messageId: golden.envelope.header.messageId });
  });

  it('answers a duplicate send with 200 and the original result, without new rows or events', async () => {
    const first = await postEnvelope(h, A1, goldenEnvelope());
    const second = await postEnvelope(h, A1, goldenEnvelope());
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ ...first.json(), idempotent: true });
    expect(h.store.messages.size).toBe(1);
    expect(h.store.inboxEvents).toHaveLength(2);
    expect(h.store.jobs).toHaveLength(1);
  });

  it('rejects the same messageId with a different envelope hash (409)', async () => {
    const env = await buildEnvelope(h.directory, A1);
    expect((await postEnvelope(h, A1, env)).statusCode).toBe(201);
    const other = await buildEnvelope(h.directory, A1, { messageId: env.header.messageId });
    const response = await postEnvelope(h, A1, other);
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('IDEMPOTENCY_CONFLICT');
    expect(h.store.messages.size).toBe(1);
  });

  it('rejects a counter already used for another messageId, and a lower counter (409)', async () => {
    const env = await buildEnvelope(h.directory, A1, { counter: '5000' });
    expect((await postEnvelope(h, A1, env)).statusCode).toBe(201);
    const reuse = await postEnvelope(h, A1, await buildEnvelope(h.directory, A1, { counter: '5000' }));
    expect(reuse.statusCode).toBe(409);
    expect(reuse.json().code).toBe('COUNTER_REUSED');
    const lower = await postEnvelope(h, A1, await buildEnvelope(h.directory, A1, { counter: '4999' }));
    expect(lower.statusCode).toBe(409);
    expect(lower.json().code).toBe('COUNTER_REUSED');
    // Counters are per device: another device of the same user may use 5000.
    expect((await postEnvelope(h, A2, await buildEnvelope(h.directory, A2, { counter: '5000' }))).statusCode).toBe(201);
  });

  it('returns 404 for a non-member and for an unknown chat', async () => {
    const env = await buildEnvelope(h.directory, A1);
    // Schema-valid envelope from an outsider who lists their own device as a recipient.
    const asOutsider = await buildEnvelope(h.directory, C, {
      mutate: (e) => {
        const wrap = e.wraps[0];
        if (!wrap) throw new Error('no wrap');
        e.recipients.push({ userId: C.userId, deviceId: C.deviceId, keyVersion: 1 });
        e.wraps.push({ ...wrap, userId: C.userId, deviceId: C.deviceId, keyVersion: 1 });
      }
    });
    const nonMember = await postEnvelope(h, C, asOutsider);
    expect(nonMember.statusCode).toBe(404);
    expect(nonMember.json().code).toBe('NOT_FOUND');
    const unknown = await postEnvelope(h, A1, { ...env, header: { ...env.header, chatId: UNKNOWN_CHAT } }, { chatId: UNKNOWN_CHAT });
    expect(unknown.statusCode).toBe(404);
    expect(h.store.messages.size).toBe(0);
  });

  it('rejects a wrong signature and any edit after signing with one generic error', async () => {
    const flipped = await buildEnvelope(h.directory, A1);
    const sig = Buffer.from(flipped.signature, 'base64url');
    sig[0] = (sig[0] ?? 0) ^ 1;
    flipped.signature = sig.toString('base64url');

    const edits: Array<(e: Envelope) => void> = [
      (e) => (e.payload.ciphertext = Buffer.from('tampered-ciphertext').toString('base64url')),
      (e) => (e.header.senderCounter = '999999'),
      (e) => (e.header.type = 'attachment'),
      (e) => {
        const w = e.wraps[0];
        if (w) w.tag = Buffer.alloc(16, 7).toString('base64url');
      }
    ];
    const bodies: Envelope[] = [flipped];
    for (const edit of edits) {
      const env = await buildEnvelope(h.directory, A1);
      edit(env);
      bodies.push(env);
    }
    // Signed by A2's key but claiming to be A1.
    bodies.push(sign(await buildEnvelope(h.directory, A1), A2));

    for (const body of bodies) {
      const response = await postEnvelope(h, A1, body);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'E2EE_VERIFICATION_FAILED', message: 'E2EE verification failed' });
    }
    expect(h.store.messages.size).toBe(0);
  });

  it('rejects the golden negative vectors over HTTP', async () => {
    const post = (jcs: string) =>
      postEnvelope(h, A1, jcs, { chatId: DIRECT_CHAT, idempotencyKey: (JSON.parse(jcs) as Envelope).header.messageId });
    // A ciphertext flipped and re-signed by the real sender is only detectable by the
    // recipient's GCM check (the server never decrypts); it is covered by the client tests.
    const recipientOnly = new Set(['payload-ciphertext-flipped-resigned']);
    for (const vector of vectors.negative.filter((v) => !recipientOnly.has(v.id))) {
      const response = await post(vector.envelopeJcs);
      expect(response.statusCode, vector.id).toBeGreaterThanOrEqual(400);
      const code = (response.json() as { code: string }).code;
      if (vector.rejectedAt === 'schema') expect(code, vector.id).toBe('INVALID_ENVELOPE');
      else if (vector.id === 'chat-id-changed') expect(code, vector.id).toBe('CHAT_MISMATCH');
      else if (vector.rejectedAt === 'signature') expect(code, vector.id).toBe('E2EE_VERIFICATION_FAILED');
      else expect(code, vector.id).toBe('ROSTER_CHANGED');
    }
    expect(h.store.messages.size).toBe(0);
  });

  it('rejects an envelope not built for the exact current roster (409 ROSTER_CHANGED)', async () => {
    const env = await buildEnvelope(h.directory, A1);
    h.directory.addMember(DIRECT_CHAT, C.userId);
    const response = await postEnvelope(h, A1, env);
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('ROSTER_CHANGED');

    const missing = await buildEnvelope(h.directory, A1, {
      mutate: (e) => {
        e.recipients = e.recipients.filter((r) => r.deviceId !== C.deviceId);
        e.wraps = e.wraps.filter((w) => w.deviceId !== C.deviceId);
      }
    });
    const second = await postEnvelope(h, A1, missing);
    expect(second.statusCode).toBe(409);
    expect(second.json().code).toBe('ROSTER_CHANGED');
  });

  it('binds the sender to the authenticated user and device (403)', async () => {
    const env = await buildEnvelope(h.directory, A1);
    const asB = await postEnvelope(h, B, env);
    expect(asB.statusCode).toBe(403);
    expect(asB.json().code).toBe('SENDER_MISMATCH');
    const asOtherDevice = await postEnvelope(h, A2, env);
    expect(asOtherDevice.statusCode).toBe(403);
  });

  it('rejects malformed requests before crypto', async () => {
    const env = await buildEnvelope(h.directory, A1);
    const text = JSON.stringify(env);
    const duplicateKey = `{"version":"wc-e2ee-v1",${text.slice(1)}`;
    expect((await postEnvelope(h, A1, duplicateKey, { chatId: DIRECT_CHAT, idempotencyKey: env.header.messageId })).json().code).toBe(
      'INVALID_ENVELOPE'
    );
    const mismatch = await postEnvelope(h, A1, env, { idempotencyKey: randomUUID() });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().code).toBe('INVALID_IDEMPOTENCY_KEY');
    const wrongChat = await postEnvelope(h, A1, env, { chatId: GROUP_CHAT });
    expect(wrongChat.json().code).toBe('CHAT_MISMATCH');
    const huge = await postEnvelope(h, A1, `{"pad":"${'a'.repeat(300 * 1024)}"}`, { chatId: DIRECT_CHAT });
    expect(huge.statusCode).toBe(413);
    const noAuth = await h.app.inject({ method: 'POST', url: `/v1/chats/${DIRECT_CHAT}/messages`, payload: env });
    expect(noAuth.statusCode).toBe(401);
    expect(h.store.messages.size).toBe(0);
  });

  it('accepts expiresAt only between 60 seconds and 24 hours ahead of the server clock', async () => {
    const tooSoon = await postEnvelope(h, A1, await buildEnvelope(h.directory, A1, { expiresAt: h.clock.now + 30_000 }));
    expect(tooSoon.statusCode).toBe(400);
    expect(tooSoon.json().code).toBe('INVALID_EXPIRY');
    const tooLate = await postEnvelope(h, A1, await buildEnvelope(h.directory, A1, { expiresAt: h.clock.now + 25 * 3600_000 }));
    expect(tooLate.json().code).toBe('INVALID_EXPIRY');
    const ok = await postEnvelope(h, A1, await buildEnvelope(h.directory, A1, { expiresAt: h.clock.now + 120_000 }));
    expect(ok.statusCode).toBe(201);
  });

  it('allocates increasing seq per chat', async () => {
    const seqs: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const response = await postEnvelope(h, B, await buildEnvelope(h.directory, B));
      seqs.push((response.json() as { seq: string }).seq);
    }
    expect(seqs).toEqual(['1', '2', '3']);
    const group = await postEnvelope(h, C, await buildEnvelope(h.directory, C, { chatId: GROUP_CHAT }));
    expect(group.json().seq).toBe('1');
  });
});

describe('gateway default wiring', () => {
  it('registers the messaging routes fail-closed until auth is configured', async () => {
    const gateway = createGateway();
    try {
      const response = await gateway.app.inject({
        method: 'GET',
        url: `/v1/chats/${DIRECT_CHAT}/messages`,
        headers: { authorization: `Bearer ${tokenFor(A1)}` }
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().code).toBe('UNAUTHORIZED');
    } finally {
      await closeGateway(gateway);
    }
  });
});
