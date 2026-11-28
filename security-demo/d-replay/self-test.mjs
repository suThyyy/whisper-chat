/*
 * In-process self-test for Attack Kit d (B5): Replay and retry idempotency.
 * Runs against the real Fastify messaging gateway with InMemoryMessageStore and
 * real wc-e2ee-v1 signed envelopes (no Docker/DB).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

// eslint-disable-next-line import/extensions
import securityPkg from '../../src/security/index.js';
/* eslint-disable import/extensions, import/no-unresolved, import/no-relative-packages */
import {
  B,
  A1,
  getAs,
  vectors,
  GROUP_CHAT,
  DIRECT_CHAT,
  postEnvelope,
  createHarness,
} from '../../server/test/message-helpers.ts';
/* eslint-enable import/extensions, import/no-unresolved, import/no-relative-packages */

const {
  fromBase64Url,
  encryptMessage,
  makeTextPlaintext,
  deviceKeysFromSecrets,
} = securityPkg.default || securityPkg;

const require = createRequire(import.meta.url);
const { redact } = require('../lib/guard');

const clone = (value) => JSON.parse(JSON.stringify(value));

const vectorDeviceWithKeys = (deviceId) => {
  const entry = vectors.devices.find((d) => d.deviceId === deviceId);
  if (!entry) throw new Error(`Missing test vector device ${deviceId}`);
  const keys = deviceKeysFromSecrets({
    x25519SecretKey: fromBase64Url(entry.x25519SecretKey, 32),
    ed25519Seed: fromBase64Url(entry.ed25519Seed, 32),
  });
  return {
    userId: entry.userId,
    deviceId: entry.deviceId,
    keyVersion: entry.keyVersion,
    keys,
  };
};

async function runSelfTest() {
  const checks = [];
  const record = async (name, fn) => {
    try {
      const detail = await fn();
      checks.push({ name, ok: true, ...(detail || {}) });
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      checks.push({ name, ok: false, error: redact(String(err && err.message)) });
      console.error(`  [FAIL] ${name}: ${redact(String(err && err.message))}`);
    }
  };

  const h = await createHarness();
  try {
    const alice = vectorDeviceWithKeys(A1.deviceId);
    const rosterSnapshot = await h.directory.getRoster(DIRECT_CHAT);
    assert.ok(rosterSnapshot, 'Fixture direct chat roster must exist');
    const roster = rosterSnapshot.devices;
    const rosterRevision = {
      membershipVersion: rosterSnapshot.membershipVersion,
      deviceVersions: rosterSnapshot.deviceVersions,
    };

    const buildSigned = ({ messageId = randomUUID(), senderCounter, text }) =>
      encryptMessage({
        sender: alice,
        chatId: DIRECT_CHAT,
        messageId,
        senderCounter,
        type: 'text',
        clientSentAt: h.clock.now,
        expiresAt: null,
        rosterRevision,
        roster,
        plaintext: makeTextPlaintext(text),
      });

    const originalMessageId = randomUUID();
    const originalEnvelope = buildSigned({
      messageId: originalMessageId,
      senderCounter: '3001',
      text: 'Demo B5 original message',
    });

    let firstReceipt = null;

    await record('baseline: initial send commits with 201 and emits 1 sync event for Bob', async () => {
      const res = await postEnvelope(h, A1, originalEnvelope);
      assert.equal(res.statusCode, 201);
      firstReceipt = res.json();
      assert.equal(firstReceipt.idempotent, false);
      assert.equal(firstReceipt.messageId, originalMessageId);
      assert.equal(firstReceipt.seq, '1');
      assert.equal(h.store.messages.size, 1);
      assert.equal(h.store.jobs.length, 1);

      const syncRes = await getAs(h, B, '/v1/sync?after=0&limit=100');
      assert.equal(syncRes.statusCode, 200);
      const bobEvents = syncRes.json().items.filter((e) => e.objectId === originalMessageId);
      assert.equal(bobEvents.length, 1);
      return { status: res.statusCode, seq: firstReceipt.seq };
    });

    await record('exact retry: same messageId + same envelope returns 200 idempotent with 1 message/event/job', async () => {
      const retryRes = await postEnvelope(h, A1, clone(originalEnvelope));
      assert.equal(retryRes.statusCode, 200);
      assert.deepEqual(retryRes.json(), { ...firstReceipt, idempotent: true });

      assert.equal(h.store.messages.size, 1);
      assert.equal(h.store.jobs.length, 1);

      const syncRes = await getAs(h, B, '/v1/sync?after=0&limit=100');
      assert.equal(syncRes.statusCode, 200);
      const bobEvents = syncRes.json().items.filter((e) => e.objectId === originalMessageId);
      assert.equal(bobEvents.length, 1);

      const historyRes = await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages`);
      assert.equal(historyRes.statusCode, 200);
      assert.equal(historyRes.json().items.length, 1);
      return { status: retryRes.statusCode, idempotent: true };
    });

    await record('idempotency conflict: same messageId with different envelope content returns 409', async () => {
      const conflictingEnvelope = buildSigned({
        messageId: originalMessageId,
        senderCounter: '3002',
        text: 'Demo B5 conflicting body',
      });
      const res = await postEnvelope(h, A1, conflictingEnvelope);
      assert.equal(res.statusCode, 409);
      const body = res.json();
      assert.equal(body.code, 'IDEMPOTENCY_CONFLICT');
      assert.equal(h.store.messages.size, 1);
      return { status: res.statusCode, code: body.code };
    });

    await record('counter replay: reused counter (3001) for a different messageId returns 409', async () => {
      const reusedCounterEnv = buildSigned({
        senderCounter: '3001',
        text: 'Demo B5 reused counter',
      });
      const res = await postEnvelope(h, A1, reusedCounterEnv);
      assert.equal(res.statusCode, 409);
      const body = res.json();
      assert.equal(body.code, 'COUNTER_REUSED');
      assert.equal(h.store.messages.size, 1);
      return { status: res.statusCode, code: body.code };
    });

    await record('counter rollback: lower counter (3000) for a new messageId returns 409', async () => {
      const lowerCounterEnv = buildSigned({
        senderCounter: '3000',
        text: 'Demo B5 lower counter',
      });
      const res = await postEnvelope(h, A1, lowerCounterEnv);
      assert.equal(res.statusCode, 409);
      const body = res.json();
      assert.equal(body.code, 'COUNTER_REUSED');
      assert.equal(h.store.messages.size, 1);
      return { status: res.statusCode, code: body.code };
    });

    await record('mutated header after signing: changed messageId without re-signing rejected (400)', async () => {
      const forgedId = randomUUID();
      const mutated = clone(originalEnvelope);
      mutated.header.messageId = forgedId;
      const res = await postEnvelope(h, A1, mutated, { idempotencyKey: forgedId });
      assert.equal(res.statusCode, 400);
      const body = res.json();
      assert.equal(body.code, 'E2EE_VERIFICATION_FAILED');
      assert.equal(h.store.messages.size, 1);
      return { status: res.statusCode, code: body.code };
    });

    await record('mutated header after signing: changed senderCounter without re-signing rejected (400)', async () => {
      const fresh = buildSigned({
        senderCounter: '3003',
        text: 'Demo B5 header counter tamper',
      });
      fresh.header.senderCounter = '3099';
      const res = await postEnvelope(h, A1, fresh);
      assert.equal(res.statusCode, 400);
      const body = res.json();
      assert.equal(body.code, 'E2EE_VERIFICATION_FAILED');
      assert.equal(h.store.messages.size, 1);
      return { status: res.statusCode, code: body.code };
    });

    await record('cross-chat replay: sending signed envelope to another chatId rejected (400)', async () => {
      const wrongPath = await postEnvelope(h, A1, clone(originalEnvelope), { chatId: GROUP_CHAT });
      assert.equal(wrongPath.statusCode, 400);
      assert.equal(wrongPath.json().code, 'CHAT_MISMATCH');

      const mutatedChat = clone(originalEnvelope);
      mutatedChat.header.chatId = GROUP_CHAT;
      const forgedChat = await postEnvelope(h, A1, mutatedChat, { chatId: GROUP_CHAT });
      assert.equal(forgedChat.statusCode, 400);
      assert.equal(forgedChat.json().code, 'E2EE_VERIFICATION_FAILED');
      assert.equal(h.store.messages.size, 1);
      return { wrongPathCode: wrongPath.json().code, forgedChatCode: forgedChat.json().code };
    });

    await record('next valid message: higher counter (3002) with new messageId commits cleanly (201)', async () => {
      const nextEnv = buildSigned({
        senderCounter: '3002',
        text: 'Demo B5 valid follow-up',
      });
      const res = await postEnvelope(h, A1, nextEnv);
      assert.equal(res.statusCode, 201);
      assert.equal(res.json().seq, '2');
      assert.equal(h.store.messages.size, 2);
      return { status: res.statusCode, seq: res.json().seq };
    });
  } finally {
    await h.close();
  }

  const passed = checks.filter((c) => c.ok).length;
  const pass = passed === checks.length && checks.length > 0;
  console.log(redact({ scenario: 'd', mode: 'self-test', pass, passed, total: checks.length, checks }));
  process.exitCode = pass ? 0 : 1;
}

runSelfTest().catch((err) => {
  console.error(`[d] SELF-TEST ERROR: ${redact(String(err && err.message))}`);
  process.exitCode = 1;
});
