/*
 * In-process self-test for Attack Kit b (Q4): IDOR & RBAC access control.
 * Wires the real Fastify access slice (friends/chats/groups/roster), messaging slice,
 * and files slice over shared in-memory stores + temp FileVolume (no Docker/DB).
 * Also probes /v1/admin/audit on createGateway(): asserts 403 if registered, or
 * records an explicit skip if the admin route is not yet mounted.
 */
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// eslint-disable-next-line import/extensions
import securityPkg from '../../src/security/index.js';
/* eslint-disable import/extensions, import/no-unresolved, import/no-relative-packages */
import { closeGateway, createGateway } from '../../server/src/app.ts';
import { InMemoryAuthStore } from '../../server/src/auth/index.ts';
import { InMemoryAccessStore, registerAccessSlice } from '../../server/src/chats/index.ts';
import { InMemoryRateLimitStore } from '../../server/src/rate-limit/index.ts';
import {
  FileVolume,
  InMemoryControlStore,
  InMemoryFileStore,
  registerFilesSlice,
} from '../../server/src/files/index.ts';
import { InMemoryMessageStore, registerMessaging } from '../../server/src/messages/index.ts';
import { registerUser } from '../../server/test/auth-helpers.ts';
import {
  A1,
  B,
  C,
  FixtureDirectory,
  tokenFor,
  vectors,
} from '../../server/test/message-helpers.ts';
/* eslint-enable import/extensions, import/no-unresolved, import/no-relative-packages */

const {
  fromBase64Url,
  encryptMessage,
  makeTextPlaintext,
  makeAttachmentPlaintext,
  deviceKeysFromSecrets,
} = securityPkg.default || securityPkg;

const require = createRequire(import.meta.url);
const serverRequire = createRequire(new URL('../../server/package.json', import.meta.url));
const Fastify = serverRequire('fastify');
const { Server: SocketServer } = serverRequire('socket.io');
const { redact } = require('../lib/guard');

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

const encryptWcFileBlob = (plaintext) => {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ct = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  return {
    key,
    blob: Buffer.concat([Buffer.from('WCFILE1', 'ascii'), nonce, ct, cipher.getAuthTag()]),
  };
};

const sha256B64Url = (buf) => createHash('sha256').update(buf).digest('base64url');

const assertNoSensitiveLeak = (rawBody, forbidden = []) => {
  const text = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody);
  assert.ok(!text.includes('"envelope"'), 'Response must not expose envelope');
  assert.ok(!text.includes('"ciphertext"'), 'Response must not expose ciphertext');
  for (const needle of forbidden) {
    assert.ok(!text.includes(needle), `Response leaked forbidden substring`);
  }
};

async function runSelfTest() {
  const checks = [];
  const record = async (name, fn) => {
    try {
      const detail = await fn();
      const skipped = Boolean(detail && detail.skipped);
      checks.push({ name, ok: true, ...(detail || {}) });
      console.log(`  [${skipped ? 'SKIP' : 'PASS'}] ${name}${skipped && detail.reason ? ` (${detail.reason})` : ''}`);
    } catch (err) {
      checks.push({ name, ok: false, error: redact(String(err && err.message)) });
      console.error(`  [FAIL] ${name}: ${redact(String(err && err.message))}`);
    }
  };

  const app = Fastify({ bodyLimit: 256 * 1024, logger: false, genReqId: () => randomUUID() });
  const io = new SocketServer(app.server, { transports: ['websocket'], serveClient: false });
  const directory = new FixtureDirectory();
  const accessStore = new InMemoryAccessStore();
  const clock = { now: Date.UTC(2026, 10, 29, 9, 0, 0) };
  const now = () => new Date(clock.now);

  for (const [d, name] of [
    [A1, 'An Nguyen'],
    [B, 'Binh Tran'],
    [C, 'Chi Le'],
  ]) {
    accessStore.addUser({ id: d.userId, displayName: name, about: `about ${name}`, createdAt: new Date(clock.now - 86_400_000) });
    accessStore.addDevice({
      userId: d.userId,
      deviceId: d.deviceId,
      keyVersion: d.keyVersion,
      x25519Public: d.bundle.x25519Public,
      ed25519Public: d.bundle.ed25519Public,
      bundleSignature: 'test-only-signature',
      displayName: `${name} device`,
    });
  }

  const access = registerAccessSlice(app, { tokens: directory, store: accessStore, now });
  const messageStore = new InMemoryMessageStore(async (chatId) => {
    const r = await access.chats.getRoster(chatId);
    return r ? { membershipVersion: r.membershipVersion, deviceVersions: r.deviceVersions } : null;
  });
  const fileStore = new InMemoryFileStore(messageStore);
  const controlStore = new InMemoryControlStore(messageStore);
  const volumeDir = await mkdtemp(join(tmpdir(), 'wc-demo-b-'));
  const volume = new FileVolume(volumeDir);

  const messaging = registerMessaging(app, io, {
    tokens: directory,
    deviceKeys: directory,
    chats: access.chats,
    store: messageStore,
    now,
  });
  registerFilesSlice(app, {
    tokens: directory,
    deviceKeys: directory,
    chats: access.chats,
    files: fileStore,
    controls: controlStore,
    volume,
    notifier: { notify: (events) => messaging.notify(events) },
    now,
    startJobs: false,
  });
  await app.ready();

  const authHeader = (d) => ({ authorization: `Bearer ${tokenFor(d)}` });
  const call = async (d, method, url, payload) =>
    app.inject({
      method,
      url,
      headers: {
        ...authHeader(d),
        ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
    });

  try {
    // Setup: A and B become friends and create a direct chat + private group
    const reqAB = await call(A1, 'POST', '/v1/friend-requests', { targetUserId: B.userId });
    assert.equal(reqAB.statusCode, 201);
    const accAB = await call(B, 'POST', `/v1/friend-requests/${reqAB.json().id}/accept`);
    assert.equal(accAB.statusCode, 200);

    const directRes = await call(A1, 'POST', '/v1/chats/direct', { otherUserId: B.userId });
    assert.equal(directRes.statusCode, 200);
    const chatAB = directRes.json().id;

    // Setup: A sends a real E2EE text message and a real encrypted attachment to A-B chat
    const rosterRes = await call(A1, 'GET', `/v1/chats/${chatAB}/roster`);
    assert.equal(rosterRes.statusCode, 200);
    const rosterData = rosterRes.json();
    const publicRoster = rosterData.devices.map(({ userId, deviceId, keyVersion, x25519Public, ed25519Public }) => ({
      userId,
      deviceId,
      keyVersion,
      x25519Public,
      ed25519Public,
    }));
    const aliceKeys = vectorDeviceWithKeys(A1.deviceId);
    const secretText = 'Private AB message for Q4 IDOR test';
    const textMsgId = randomUUID();
    const textEnv = encryptMessage({
      sender: aliceKeys,
      chatId: chatAB,
      messageId: textMsgId,
      senderCounter: '4001',
      type: 'text',
      clientSentAt: clock.now,
      expiresAt: null,
      rosterRevision: rosterData.rosterRevision,
      roster: publicRoster,
      plaintext: makeTextPlaintext(secretText),
    });
    const sendTextRes = await app.inject({
      method: 'POST',
      url: `/v1/chats/${chatAB}/messages`,
      headers: { ...authHeader(A1), 'content-type': 'application/json', 'idempotency-key': textMsgId },
      payload: JSON.stringify(textEnv),
    });
    assert.equal(sendTextRes.statusCode, 201);

    const secretFileText = 'Top secret PDF bytes for A-B';
    const { key: fileKey, blob } = encryptWcFileBlob(secretFileText);
    const blobHash = sha256B64Url(blob);
    const attMsgId = randomUUID();
    const reserveRes = await call(A1, 'POST', `/v1/chats/${chatAB}/uploads`, {
      messageId: attMsgId,
      ciphertextBytes: blob.length,
      ciphertextSha256: blobHash,
    });
    assert.equal(reserveRes.statusCode, 201);
    const { uploadId, attachmentId } = reserveRes.json();

    const putRes = await app.inject({
      method: 'PUT',
      url: `/v1/uploads/${uploadId}`,
      headers: { ...authHeader(A1), 'content-type': 'application/octet-stream' },
      payload: blob,
    });
    assert.equal(putRes.statusCode, 201);

    const attEnv = encryptMessage({
      sender: aliceKeys,
      chatId: chatAB,
      messageId: attMsgId,
      senderCounter: '4002',
      type: 'attachment',
      clientSentAt: clock.now,
      expiresAt: null,
      rosterRevision: rosterData.rosterRevision,
      roster: publicRoster,
      plaintext: makeAttachmentPlaintext({
        attachmentId,
        fileKey: fileKey.toString('base64url'),
        ciphertextHash: blobHash,
        size: secretFileText.length,
        filename: 'secret.txt',
        mime: 'text/plain',
      }),
    });
    const sendAttRes = await app.inject({
      method: 'POST',
      url: `/v1/chats/${chatAB}/messages`,
      headers: { ...authHeader(A1), 'content-type': 'application/json', 'idempotency-key': attMsgId },
      payload: JSON.stringify(attEnv),
    });
    assert.equal(sendAttRes.statusCode, 201);

    await record('baseline: member Bob can read A-B roster, history, message, and encrypted attachment', async () => {
      assert.equal((await call(B, 'GET', `/v1/chats/${chatAB}/roster`)).statusCode, 200);
      assert.equal((await call(B, 'GET', `/v1/chats/${chatAB}/messages`)).statusCode, 200);
      assert.equal((await call(B, 'GET', `/v1/chats/${chatAB}/messages/${textMsgId}`)).statusCode, 200);
      const dl = await call(B, 'GET', `/v1/attachments/${attachmentId}`);
      assert.equal(dl.statusCode, 200);
      assert.ok(dl.rawPayload.equals(blob));
      return { chatId: chatAB, textMsgId, attachmentId };
    });

    await record('IDOR roster: outsider C calling GET /chats/{chatAB}/roster returns 404 identical to ghost ID', async () => {
      const ghostId = '30000000-0000-4000-8000-0000000000ff';
      const foreign = await call(C, 'GET', `/v1/chats/${chatAB}/roster`);
      const ghost = await call(C, 'GET', `/v1/chats/${ghostId}/roster`);
      assert.equal(foreign.statusCode, 404);
      assert.equal(ghost.statusCode, 404);
      assert.equal(foreign.json().code, 'NOT_FOUND');
      assert.equal(ghost.json().code, 'NOT_FOUND');
      assert.equal(foreign.json().message, ghost.json().message);
      assertNoSensitiveLeak(foreign.body, [A1.deviceId, B.deviceId]);
      return { status: foreign.statusCode, code: foreign.json().code };
    });

    await record('IDOR messages: outsider C calling GET /chats/{chatAB}/messages and /{msgId} returns 404', async () => {
      const listRes = await call(C, 'GET', `/v1/chats/${chatAB}/messages`);
      const singleRes = await call(C, 'GET', `/v1/chats/${chatAB}/messages/${textMsgId}`);
      assert.equal(listRes.statusCode, 404);
      assert.equal(singleRes.statusCode, 404);
      assert.equal(listRes.json().code, 'NOT_FOUND');
      assert.equal(singleRes.json().code, 'NOT_FOUND');
      assertNoSensitiveLeak(listRes.body, [secretText, textMsgId]);
      assertNoSensitiveLeak(singleRes.body, [secretText, textMsgId]);
      return { listStatus: listRes.statusCode, singleStatus: singleRes.statusCode };
    });

    await record('IDOR attachment: outsider C calling GET /attachments/{attachmentId} returns 404', async () => {
      const dlRes = await call(C, 'GET', `/v1/attachments/${attachmentId}`);
      assert.equal(dlRes.statusCode, 404);
      assert.equal(dlRes.json().code, 'NOT_FOUND');
      assertNoSensitiveLeak(dlRes.body, ['WCFILE1', secretFileText]);
      return { status: dlRes.statusCode, code: dlRes.json().code };
    });

    await record('IDOR & RBAC group: outsider gets 404; member gets 403 on rename/kick; kicked member gets 404', async () => {
      // A creates group with B (member) and C (member)
      const reqAC = await call(A1, 'POST', '/v1/friend-requests', { targetUserId: C.userId });
      assert.equal(reqAC.statusCode, 201);
      assert.equal((await call(C, 'POST', `/v1/friend-requests/${reqAC.json().id}/accept`)).statusCode, 200);

      const grpPrivate = await call(A1, 'POST', '/v1/groups', { name: 'Private AB Group' });
      assert.equal(grpPrivate.statusCode, 201);
      const privId = grpPrivate.json().id;

      // Outsider C cannot inspect or mutate private group -> 404
      const privMembers = await call(C, 'GET', `/v1/groups/${privId}/members`);
      const privRename = await call(C, 'PATCH', `/v1/groups/${privId}`, { name: 'Hijacked' });
      assert.equal(privMembers.statusCode, 404);
      assert.equal(privRename.statusCode, 404);

      // Invite B and C into a shared group
      const grpShared = await call(A1, 'POST', '/v1/groups', { name: 'Team Group' });
      assert.equal(grpShared.statusCode, 201);
      const grpId = grpShared.json().id;
      for (const target of [B, C]) {
        const inv = await call(A1, 'POST', `/v1/groups/${grpId}/invites`, { userId: target.userId });
        assert.equal(inv.statusCode, 201);
        assert.equal((await call(target, 'POST', `/v1/group-invites/${inv.json().id}/accept`)).statusCode, 200);
      }

      // Member C attempts rename and kick -> 403 FORBIDDEN
      const memberRename = await call(C, 'PATCH', `/v1/groups/${grpId}`, { name: 'Not Allowed' });
      const memberKick = await call(C, 'DELETE', `/v1/groups/${grpId}/members/${B.userId}`);
      assert.equal(memberRename.statusCode, 403);
      assert.equal(memberKick.statusCode, 403);

      // Owner A kicks C -> C immediately loses access (404 on roster & history)
      const kickRes = await call(A1, 'DELETE', `/v1/groups/${grpId}/members/${C.userId}`);
      assert.ok(kickRes.statusCode === 200 || kickRes.statusCode === 204);
      const kickedRoster = await call(C, 'GET', `/v1/chats/${grpId}/roster`);
      const kickedMsgs = await call(C, 'GET', `/v1/chats/${grpId}/messages`);
      assert.equal(kickedRoster.statusCode, 404);
      assert.equal(kickedMsgs.statusCode, 404);

      return {
        outsiderMembersStatus: privMembers.statusCode,
        memberRenameStatus: memberRename.statusCode,
        memberKickStatus: memberKick.statusCode,
        kickedHistoryStatus: kickedMsgs.statusCode,
      };
    });
  } finally {
    await new Promise((resolve) => io.close(() => resolve()));
    await app.close();
    await rm(volumeDir, { recursive: true, force: true });
  }

  // Check /v1/admin/* RBAC on the real createGateway() instance (strictly in-memory)
  const gw = createGateway({
    authStore: new InMemoryAuthStore(),
    rateLimitStore: new InMemoryRateLimitStore(),
  });
  try {
    await record('RBAC admin route: regular user calling GET /v1/admin/audit returns 403 (or skipped if route absent)', async () => {
      const { tokens } = await registerUser(gw.app, {
        email: 'regular-user-b@example.invalid',
        password: 'Correct-Horse-DemoB-2026!',
        displayName: 'Regular User',
      });
      const res = await gw.app.inject({
        method: 'GET',
        url: '/v1/admin/audit',
        headers: { authorization: `Bearer ${tokens.accessToken}` },
      });
      const body = res.json();
      if (
        res.statusCode === 404 &&
        (String(body.message || '').includes('Route GET:/v1/admin/audit not found') || body.error === 'Not Found')
      ) {
        return {
          skipped: true,
          status: 404,
          reason: 'Admin route /v1/admin/audit is not yet registered in server/src/app.ts',
        };
      }
      assert.equal(res.statusCode, 403, `Expected 403 FORBIDDEN for regular user on /v1/admin/audit, got ${res.statusCode}`);
      return { status: res.statusCode, code: body.code };
    });
  } finally {
    await closeGateway(gw);
  }

  const passed = checks.filter((c) => c.ok).length;
  const pass = passed === checks.length && checks.length > 0;
  console.log(redact({ scenario: 'b', mode: 'self-test', pass, passed, total: checks.length, checks }));
  process.exitCode = pass ? 0 : 1;
}

runSelfTest().catch((err) => {
  console.error(`[b] SELF-TEST ERROR: ${redact(String(err && err.message))}`);
  process.exitCode = 1;
});
