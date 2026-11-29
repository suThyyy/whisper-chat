/*
 * In-process self-test for Attack Kit c (B4): Tamper 1 byte in ciphertext, tag, nonce,
 * key wrap, signature, and header (AAD). Runs against the real Fastify messaging gateway
 * with InMemoryMessageStore and the real wc-e2ee-v1 client crypto core (no Docker/DB).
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
  sign,
  getAs,
  vectors,
  DIRECT_CHAT,
  postEnvelope,
  createHarness,
} from '../../server/test/message-helpers.ts';
/* eslint-enable import/extensions, import/no-unresolved, import/no-relative-packages */

const {
  toBase64Url,
  fromBase64Url,
  decryptMessage,
  encryptMessage,
  makeTextPlaintext,
  computeEnvelopeHash,
  deviceKeysFromSecrets,
  E2EEVerificationError,
} = securityPkg.default || securityPkg;

const require = createRequire(import.meta.url);
const { redact } = require('../lib/guard');

const GENERIC_ERROR_CODE = 'E2EE_VERIFICATION_FAILED';
const GENERIC_ERROR_MESSAGE = 'E2EE verification failed';

const clone = (value) => JSON.parse(JSON.stringify(value));

const flipOneByte = (b64, index = 0) => {
  const bytes = fromBase64Url(b64);
  const pos = index % bytes.length;
  bytes[pos] = (bytes[pos] + 1) % 256;
  return toBase64Url(bytes);
};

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

const assertGenericDecryptFailure = (envelope, bobRecipient, roster, messageId, secretText) => {
  let caught = null;
  try {
    decryptMessage(envelope, {
      recipient: bobRecipient,
      roster,
      expectedChatId: DIRECT_CHAT,
      expectedMessageId: messageId,
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof E2EEVerificationError, 'decryptMessage must throw E2EEVerificationError');
  assert.equal(caught.code, GENERIC_ERROR_CODE);
  assert.equal(caught.message, GENERIC_ERROR_MESSAGE);
  assert.ok(!caught.message.includes(secretText), 'Error message must not leak plaintext');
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
    const bob = vectorDeviceWithKeys(B.deviceId);
    const rosterSnapshot = await h.directory.getRoster(DIRECT_CHAT);
    assert.ok(rosterSnapshot, 'Fixture direct chat roster must exist');
    const roster = rosterSnapshot.devices;
    const rosterRevision = {
      membershipVersion: rosterSnapshot.membershipVersion,
      deviceVersions: rosterSnapshot.deviceVersions,
    };

    const secretText = 'Demo B4 confidential payload';
    const messageId = randomUUID();
    const validEnvelope = encryptMessage({
      sender: alice,
      chatId: DIRECT_CHAT,
      messageId,
      senderCounter: '2001',
      type: 'text',
      clientSentAt: h.clock.now,
      expiresAt: null,
      rosterRevision,
      roster,
      plaintext: makeTextPlaintext(secretText),
    });

    let originalEnvelopeJson = '';
    let originalHash = '';

    await record('baseline: commit valid E2EE message, store ciphertext only, Bob decrypts', async () => {
      const res = await postEnvelope(h, A1, validEnvelope);
      assert.equal(res.statusCode, 201);
      const receipt = res.json();
      assert.equal(receipt.idempotent, false);
      assert.equal(receipt.messageId, messageId);

      const storedRow = h.store.messages.get(messageId);
      assert.ok(storedRow, 'Committed message row must exist');
      originalEnvelopeJson = storedRow.envelope;
      originalHash = computeEnvelopeHash(JSON.parse(originalEnvelopeJson));
      assert.equal(originalHash, receipt.envelopeHash);

      assert.ok(!originalEnvelopeJson.includes(secretText), 'DB row must not contain plaintext');
      assert.ok(
        !originalEnvelopeJson.includes(Buffer.from(secretText, 'utf8').toString('base64url')),
        'DB row must not contain base64url plaintext'
      );

      const fetched = await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages/${messageId}`);
      assert.equal(fetched.statusCode, 200);
      const decrypted = decryptMessage(fetched.json().envelope, {
        recipient: bob,
        roster,
        expectedChatId: DIRECT_CHAT,
        expectedMessageId: messageId,
      });
      assert.equal(decrypted.plaintext.text, secretText);
      return { status: res.statusCode, envelopeHash: originalHash };
    });

    const variants = [
      {
        name: 'payload.ciphertext (flip 1 byte)',
        canResign: true,
        mutate: (env) => {
          env.payload.ciphertext = flipOneByte(env.payload.ciphertext, 0);
        },
      },
      {
        name: 'payload.tag (flip 1 byte)',
        canResign: true,
        mutate: (env) => {
          env.payload.tag = flipOneByte(env.payload.tag, 0);
        },
      },
      {
        name: 'payload.nonce (flip 1 byte)',
        canResign: true,
        mutate: (env) => {
          env.payload.nonce = flipOneByte(env.payload.nonce, 0);
        },
      },
      {
        name: 'wraps[bob].ciphertext (flip 1 byte)',
        canResign: true,
        mutate: (env) => {
          const wrap = env.wraps.find((w) => w.deviceId === B.deviceId);
          assert.ok(wrap, 'Bob wrap must exist');
          wrap.ciphertext = flipOneByte(wrap.ciphertext, 0);
        },
      },
      {
        name: 'signature (flip 1 byte)',
        canResign: false,
        mutate: (env) => {
          env.signature = flipOneByte(env.signature, 0);
        },
      },
      {
        name: 'header / AAD (mutate clientSentAt after signing)',
        canResign: true,
        mutate: (env) => {
          env.header.clientSentAt += 1;
        },
      },
    ];

    await variants.reduce(
      (chain, variant) =>
        chain.then(async () => {
          const tampered = clone(validEnvelope);
          variant.mutate(tampered);

          await record(`server pre-commit rejects tampered ${variant.name}`, async () => {
            const res = await postEnvelope(h, A1, tampered);
            assert.equal(res.statusCode, 400);
            const body = res.json();
            assert.equal(body.code, GENERIC_ERROR_CODE);
            assert.equal(body.message, GENERIC_ERROR_MESSAGE);
            assert.equal(h.store.messages.size, 1);
            return { status: res.statusCode, code: body.code };
          });

          await record(`receiver decryptMessage rejects DB-tampered ${variant.name} with generic error`, async () => {
            const storedRow = h.store.messages.get(messageId);
            storedRow.envelope = JSON.stringify(tampered);

            const fetched = await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages/${messageId}`);
            assert.equal(fetched.statusCode, 200);
            assertGenericDecryptFailure(fetched.json().envelope, bob, roster, messageId, secretText);

            // Also verify AEAD/GCM layer catches tampering even if an attacker somehow re-signed.
            if (variant.canResign) {
              const resigned = sign(clone(tampered), A1);
              storedRow.envelope = JSON.stringify(resigned);
              const fetchedResigned = await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages/${messageId}`);
              assert.equal(fetchedResigned.statusCode, 200);
              assertGenericDecryptFailure(fetchedResigned.json().envelope, bob, roster, messageId, secretText);
            }
            return { genericError: GENERIC_ERROR_CODE };
          });
        }),
      Promise.resolve()
    );

    await record('reset: restore original envelope hash, Bob decrypts again', async () => {
      const storedRow = h.store.messages.get(messageId);
      storedRow.envelope = originalEnvelopeJson;

      const fetched = await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages/${messageId}`);
      assert.equal(fetched.statusCode, 200);
      const restoredHash = computeEnvelopeHash(fetched.json().envelope);
      assert.equal(restoredHash, originalHash);

      const decrypted = decryptMessage(fetched.json().envelope, {
        recipient: bob,
        roster,
        expectedChatId: DIRECT_CHAT,
        expectedMessageId: messageId,
      });
      assert.equal(decrypted.plaintext.text, secretText);
      return { restoredHash };
    });
  } finally {
    await h.close();
  }

  const passed = checks.filter((c) => c.ok).length;
  const pass = passed === checks.length && checks.length > 0;
  console.log(redact({ scenario: 'c', mode: 'self-test', pass, passed, total: checks.length, checks }));
  process.exitCode = pass ? 0 : 1;
}

runSelfTest().catch((err) => {
  console.error(`[c] SELF-TEST ERROR: ${redact(String(err && err.message))}`);
  process.exitCode = 1;
});
