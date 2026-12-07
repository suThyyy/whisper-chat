/*
 * Self-test for Attack Kit i: creates real data via gateway API into temporary Postgres
 * (wc-i-db-dump on port 55445), runs pg_dump, asserts absence of plaintext message/password/
 * refresh token, tests rejecting a dumped refresh tokenHash on POST /v1/auth/refresh,
 * and outputs an honest summary of exposed DB metadata.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// eslint-disable-next-line import/extensions
import securityPkg from '../../src/security/index.js';
/* eslint-disable import/extensions, import/no-unresolved, import/no-relative-packages */
import { closeGateway, createGateway } from '../../server/src/app.ts';
import { generateJwtKeySet } from '../../server/src/auth/index.ts';
import { registerUser, requestChallenge, signedAuthProof } from '../../server/test/auth-helpers.ts';
/* eslint-enable import/extensions, import/no-unresolved, import/no-relative-packages */

const {
  decryptMessage,
  deviceKeysFromSecrets,
  encryptMessage,
  makeTextPlaintext,
} = securityPkg.default || securityPkg;

const require = createRequire(import.meta.url);
const { PrismaClient } = require('../../server/node_modules/@prisma/client/default.js');
const { redact } = require('../lib/guard');

const CONTAINER_NAME = 'wc-i-db-dump';
const PG_PORT = 55445;
const PG_DB = 'whisperchat_dump_test';
const PG_USER = 'postgres';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runCmd(cmd, args, env = process.env) {
  return spawnSync(cmd, args, { cwd: repoRoot, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

async function startTempPostgres(pgPassword) {
  const ping = runCmd('docker', ['info', '--format', '{{.ServerVersion}}']);
  if (ping.status !== 0) {
    const err = new Error('Docker daemon is not running; required for temporary Postgres container wc-i-db-dump on port 55445.');
    err.exitCode = 2;
    throw err;
  }

  runCmd('docker', ['rm', '-f', CONTAINER_NAME]);

  const start = runCmd('docker', [
    'run',
    '-d',
    '--rm',
    '--name',
    CONTAINER_NAME,
    '--tmpfs',
    '/var/lib/postgresql/data:rw',
    '-e',
    `POSTGRES_USER=${PG_USER}`,
    '-e',
    `POSTGRES_PASSWORD=${pgPassword}`,
    '-e',
    `POSTGRES_DB=${PG_DB}`,
    '-p',
    `127.0.0.1:${PG_PORT}:5432`,
    'postgres:16-bookworm',
  ]);
  if (start.status !== 0) {
    throw new Error(`Failed to start ${CONTAINER_NAME}: ${start.stderr || start.stdout}`);
  }

  for (let i = 0; i < 30; i += 1) {
    const ready = runCmd('docker', ['exec', CONTAINER_NAME, 'pg_isready', '-U', PG_USER, '-d', PG_DB]);
    if (ready.status === 0) break;
    if (i === 29) throw new Error('Temporary Postgres did not become ready in time.');
    // eslint-disable-next-line no-await-in-loop
    await sleep(1000);
  }

  const databaseUrl = `postgresql://${PG_USER}:${pgPassword}@127.0.0.1:${PG_PORT}/${PG_DB}?schema=public`;
  const prismaCli = path.join(repoRoot, 'server', 'node_modules', 'prisma', 'build', 'index.js');
  const migrate = runCmd(process.execPath, [prismaCli, 'migrate', 'deploy', '--schema=server/prisma/schema.prisma'], {
    ...process.env,
    DATABASE_URL: databaseUrl,
  });
  if (migrate.status !== 0) {
    throw new Error(`Prisma migrate deploy failed: ${migrate.stderr || migrate.stdout}`);
  }
  return databaseUrl;
}

function stopTempPostgres() {
  runCmd('docker', ['rm', '-f', CONTAINER_NAME]);
}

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

  const pgPassword = randomBytes(16).toString('hex');
  let prisma = null;
  let gateway = null;
  let exposedMetadata = null;

  try {
    const databaseUrl = await startTempPostgres(pgPassword);
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await prisma.$connect();

    gateway = createGateway({
      db: prisma,
      jwtKeys: generateJwtKeySet(),
      hmacKey: randomBytes(32),
      startJobs: false,
    });
    await gateway.app.ready();

    const canaryPassA = `DemoI-Canary-Pass-${randomBytes(4).toString('hex')}!`;
    const canaryPassB = `DemoI-Bob-Pass-${randomBytes(4).toString('hex')}!`;
    const canaryMsg = `CANARY_PLAINTEXT_DEMO_I_${randomBytes(6).toString('hex')}`;

    const fetchUserId = async (accessToken) => {
      const me = await gateway.app.inject({
        method: 'GET',
        url: '/v1/me',
        headers: { authorization: `Bearer ${accessToken}` },
      });
      assert.equal(me.statusCode, 200);
      return me.json().id;
    };

    const alice = await registerUser(gateway.app, {
      email: 'alice-dump@example.invalid',
      password: canaryPassA,
      displayName: 'Alice DumpDemo',
    });
    alice.userId = await fetchUserId(alice.tokens.accessToken);
    const bob = await registerUser(gateway.app, {
      email: 'bob-dump@example.invalid',
      password: canaryPassB,
      displayName: 'Bob DumpDemo',
    });
    bob.userId = await fetchUserId(bob.tokens.accessToken);

    const fr = await gateway.app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { targetUserId: bob.userId },
    });
    assert.equal(fr.statusCode, 201);
    const acc = await gateway.app.inject({
      method: 'POST',
      url: `/v1/friend-requests/${fr.json().id}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    assert.equal(acc.statusCode, 200);

    const dc = await gateway.app.inject({
      method: 'POST',
      url: '/v1/chats/direct',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { otherUserId: bob.userId },
    });
    assert.ok(dc.statusCode === 200 || dc.statusCode === 201, `Expected 200/201, got ${dc.statusCode}`);
    const chatId = dc.json().id;

    const rosterRes = await gateway.app.inject({
      method: 'GET',
      url: `/v1/chats/${chatId}/roster`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
    });
    assert.equal(rosterRes.statusCode, 200);
    const roster = rosterRes.json();
    const rosterDevices = roster.devices.map(({ userId, deviceId, keyVersion, x25519Public, ed25519Public }) => ({
      userId,
      deviceId,
      keyVersion,
      x25519Public,
      ed25519Public,
    }));

    const aliceKeys = deviceKeysFromSecrets({
      x25519SecretKey: alice.device.x25519Private,
      ed25519Seed: alice.device.ed25519Seed,
    });
    const bobKeys = deviceKeysFromSecrets({
      x25519SecretKey: bob.device.x25519Private,
      ed25519Seed: bob.device.ed25519Seed,
    });

    const messageId = randomUUID();
    const envelope = encryptMessage({
      sender: {
        userId: alice.userId,
        deviceId: alice.device.deviceId,
        keyVersion: alice.device.keyVersion,
        keys: aliceKeys,
      },
      chatId,
      messageId,
      senderCounter: '1',
      type: 'text',
      clientSentAt: Date.now(),
      expiresAt: null,
      rosterRevision: roster.rosterRevision,
      roster: rosterDevices,
      plaintext: makeTextPlaintext(canaryMsg),
    });

    const sendRes = await gateway.app.inject({
      method: 'POST',
      url: `/v1/chats/${chatId}/messages`,
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'idempotency-key': messageId,
      },
      payload: envelope,
    });
    assert.equal(sendRes.statusCode, 201);

    // Verify Bob genuinely receives and decrypts the E2EE message
    const fetchRes = await gateway.app.inject({
      method: 'GET',
      url: `/v1/chats/${chatId}/messages/${messageId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
    });
    assert.equal(fetchRes.statusCode, 200);
    const decrypted = decryptMessage(fetchRes.json().envelope, {
      recipient: {
        userId: bob.userId,
        deviceId: bob.device.deviceId,
        keyVersion: bob.device.keyVersion,
        keys: bobKeys,
      },
      roster: rosterDevices,
      expectedChatId: chatId,
      expectedMessageId: messageId,
    });
    assert.equal(decrypted.plaintext.text, canaryMsg);

    // 1. Run pg_dump on temporary DB and verify no plaintext secrets appear anywhere
    await record('pg_dump contains zero plaintext messages, passwords, or refresh tokens', async () => {
      const dump = runCmd('docker', ['exec', CONTAINER_NAME, 'pg_dump', '-U', PG_USER, '-d', PG_DB, '--inserts']);
      assert.equal(dump.status, 0, `pg_dump failed: ${dump.stderr}`);
      const dumpText = dump.stdout;
      assert.ok(dumpText.includes('CREATE TABLE public."User"'), 'Dump must contain User table');
      assert.ok(dumpText.includes('CREATE TABLE public."Message"'), 'Dump must contain Message table');

      const msgB64 = Buffer.from(canaryMsg, 'utf8').toString('base64');
      const msgB64Url = Buffer.from(canaryMsg, 'utf8').toString('base64url');
      assert.ok(!dumpText.includes(canaryMsg), 'Plaintext message leaked in DB dump');
      assert.ok(!dumpText.includes(msgB64), 'Base64 plaintext message leaked in DB dump');
      assert.ok(!dumpText.includes(msgB64Url), 'Base64url plaintext message leaked in DB dump');
      assert.ok(!dumpText.includes(canaryPassA) && !dumpText.includes(canaryPassB), 'Plaintext password leaked in DB dump');

      const refreshSecretA = alice.tokens.refreshToken.split('.')[1] || alice.tokens.refreshToken;
      const refreshSecretB = bob.tokens.refreshToken.split('.')[1] || bob.tokens.refreshToken;
      assert.ok(!dumpText.includes(alice.tokens.refreshToken) && !dumpText.includes(refreshSecretA), 'Plaintext refresh token A leaked');
      assert.ok(!dumpText.includes(bob.tokens.refreshToken) && !dumpText.includes(refreshSecretB), 'Plaintext refresh token B leaked');

      const userRows = await prisma.$queryRawUnsafe('SELECT "passwordHash" FROM "User"');
      assert.equal(userRows.length, 2);
      for (const u of userRows) {
        assert.ok(u.passwordHash.startsWith('$argon2id$'), 'Password hash must be Argon2id PHC string');
      }

      const rtRows = await prisma.$queryRawUnsafe('SELECT "selector", "tokenHash" FROM "RefreshToken"');
      assert.equal(rtRows.length, 2);
      for (const r of rtRows) {
        assert.match(r.tokenHash, /^[0-9a-f]{64}$/, 'RefreshToken.tokenHash must be 64-char SHA-256 hex');
      }
      return { dumpBytes: dumpText.length, userRows: userRows.length, refreshRows: rtRows.length };
    });

    // 2. Attempt to authenticate using dumped RefreshToken hash -> must fail 401
    await record('dumped RefreshToken tokenHash is rejected (401) at POST /v1/auth/refresh', async () => {
      const rtRows = await prisma.$queryRawUnsafe('SELECT "selector", "tokenHash" FROM "RefreshToken" LIMIT 1');
      const stolen = rtRows[0];
      assert.ok(stolen);

      const candidates = [`${stolen.selector}.${stolen.tokenHash}`, stolen.tokenHash];
      const statuses = [];
      for (const candidate of candidates) {
        const ch = await requestChallenge(gateway.app, 'refresh');
        const res = await gateway.app.inject({
          method: 'POST',
          url: '/v1/auth/refresh',
          payload: {
            refreshToken: candidate,
            proof: signedAuthProof(alice.device, ch, 'refresh'),
          },
        });
        assert.equal(res.statusCode, 401, `Dumped hash must be rejected with 401, got ${res.statusCode}`);
        assert.equal(res.json().accessToken, undefined);
        statuses.push(res.statusCode);
      }
      return { attemptedFormats: candidates.length, statuses };
    });

    // 3. Honest inventory of metadata exposed in a DB dump
    await record('honest inventory of metadata exposed vs secrets protected', async () => {
      const users = await prisma.$queryRawUnsafe('SELECT "id"::text, "normalizedEmail", "displayName", "globalRole"::text, "createdAt" FROM "User"');
      const friendships = await prisma.$queryRawUnsafe('SELECT "requesterId"::text, "recipientId"::text, "status"::text FROM "Friendship"');
      const messages = await prisma.$queryRawUnsafe(
        'SELECT "id"::text, "chatId"::text, "senderUserId"::text, "senderDeviceId"::text, "seq"::text, octet_length("envelope"::text) AS "envelopeBytes", "createdAt" FROM "Message"'
      );
      const audits = await prisma.$queryRawUnsafe('SELECT "action", "outcome"::text, "createdAt" FROM "AuditEvent"');

      assert.equal(users.length, 2);
      assert.equal(friendships.length, 1);
      assert.equal(messages.length, 1);
      assert.ok(audits.length >= 2);

      exposedMetadata = {
        exposedInDbDump: [
          'User: id, normalizedEmail, displayName, about, globalRole, createdAt, disabledAt/deletedAt',
          'Friendship & Block: ai ket ban / chan ai, trang thai, thoi diem',
          'Chat & Membership: danh sach thanh vien, vai tro nhom, ten nhom, thoi diem tham gia/roi',
          'Device & DeviceKeyVersion: danh sach thiet bi, khoa cong khai X25519/Ed25519, pushProvider/pushToken',
          'Message & MessageRecipient: chatId, senderUserId, senderDeviceId, seq, createdAt, expiresAt, recalledAt, danh sach thiet bi nhan, kich thuoc ciphertext',
          'AuditEvent: hanh dong (register, login, revoke...), actorUserId, outcome, thoi diem',
        ],
        protectedInDbDump: [
          'Mat khau nguoi dung (Argon2id m=64MiB, t=3, p=1 + salt rieng)',
          'Refresh token goc (chi luu SHA-256 tokenHash; khong dung de refresh duoc)',
          'Noi dung tin nhan & tep dinh kem (chi co ciphertext E2EE AES-256-GCM; server khong giu private key)',
        ],
      };
      return {
        exposedRowCounts: {
          users: users.length,
          friendships: friendships.length,
          messages: messages.length,
          auditEvents: audits.length,
          sampleEnvelopeBytes: messages[0].envelopeBytes,
        },
      };
    });
  } finally {
    if (gateway) await closeGateway(gateway);
    if (prisma) await prisma.$disconnect();
    stopTempPostgres();
  }

  const passed = checks.filter((c) => c.ok).length;
  const pass = passed === checks.length && checks.length > 0;
  console.log(
    redact({
      scenario: 'i',
      mode: 'self-test',
      port: PG_PORT,
      pass,
      passed,
      total: checks.length,
      checks,
      exposedMetadata,
    })
  );
  process.exitCode = pass ? 0 : 1;
}

runSelfTest().catch((err) => {
  stopTempPostgres();
  console.error(`[i] SELF-TEST ERROR: ${redact(String(err && err.message))}`);
  process.exitCode = err && err.exitCode ? err.exitCode : 1;
});
