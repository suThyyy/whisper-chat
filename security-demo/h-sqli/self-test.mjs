/*
 * Self-test for Attack Kit h: SQL injection resistance across search, login, ID, and cursor
 * via the real Fastify gateway connected to a temporary Postgres container (wc-h-sqli on port 55444),
 * paired with an intentionally string-concatenated control query run ONLY against that temp DB.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* eslint-disable import/extensions, import/no-unresolved, import/no-relative-packages */
import { closeGateway, createGateway } from '../../server/src/app.ts';
import { generateJwtKeySet } from '../../server/src/auth/index.ts';
import { registerUser, requestChallenge, signedAuthProof, signedDeviceBundle } from '../../server/test/auth-helpers.ts';
/* eslint-enable import/extensions, import/no-unresolved, import/no-relative-packages */

const require = createRequire(import.meta.url);
const { PrismaClient } = require('../../server/node_modules/@prisma/client/default.js');
const { redact } = require('../lib/guard');

const CONTAINER_NAME = 'wc-h-sqli';
const PG_PORT = 55444;
const PG_DB = 'whisperchat_sqli_test';
const PG_USER = 'postgres';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runCmd(cmd, args, env = process.env) {
  return spawnSync(cmd, args, { cwd: repoRoot, env, encoding: 'utf8' });
}

async function startTempPostgres(pgPassword) {
  const ping = runCmd('docker', ['info', '--format', '{{.ServerVersion}}']);
  if (ping.status !== 0) {
    const err = new Error('Docker daemon is not running; required for temporary Postgres container wc-h-sqli on port 55444.');
    err.exitCode = 2;
    throw err;
  }

  // Clean up any stale container from an interrupted run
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

    // Seed real users + direct chat via real gateway endpoints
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
      email: 'alice-sqli@example.invalid',
      password: 'Correct-Horse-SQLi-2026!',
      displayName: 'Alice SQLi',
    });
    alice.userId = await fetchUserId(alice.tokens.accessToken);
    const bob = await registerUser(gateway.app, {
      email: 'bob-sqli@example.invalid',
      password: 'Correct-Horse-SQLi-2026!',
      displayName: 'Bob SQLi',
    });
    bob.userId = await fetchUserId(bob.tokens.accessToken);
    const charlie = await registerUser(gateway.app, {
      email: 'charlie-sqli@example.invalid',
      password: 'Correct-Horse-SQLi-2026!',
      displayName: 'Charlie SQLi',
    });
    charlie.userId = await fetchUserId(charlie.tokens.accessToken);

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

    // 1. Deliberately vulnerable control query (ONLY in this demo script against temp DB)
    await record('control (unsafe string concat on temp DB): SQLi dumps all users', async () => {
      const injectedPrefix = "' OR '1'='1' --";
      // INTENTIONALLY VULNERABLE CONTROL ONLY FOR TEMP LAB DB COMPARISON
      const unsafeSql = `SELECT "id"::text AS "id", "displayName" FROM "User" WHERE lower("displayName") LIKE '${injectedPrefix.toLowerCase()}%'`;
      const leakedRows = await prisma.$queryRawUnsafe(unsafeSql);
      assert.ok(Array.isArray(leakedRows) && leakedRows.length >= 3, 'Control query should leak all 3 users');
      return { leakedCount: leakedRows.length };
    });

    // 2. Search surface through real gateway
    await record('gateway search: SQLi payloads return 0 leaked users, normal search works', async () => {
      const payloads = ["' OR '1'='1' --", "zz' UNION SELECT id::text, 'pwn', '', now() FROM \"User\" --", "'; DROP TABLE \"User\"; --"];
      for (const p of payloads) {
        const res = await gateway.app.inject({
          method: 'GET',
          url: `/v1/users?query=${encodeURIComponent(p)}`,
          headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        });
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.json().items, [], `Payload must not match users: ${p}`);
      }
      const legit = await gateway.app.inject({
        method: 'GET',
        url: '/v1/users?query=bob',
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      });
      assert.equal(legit.statusCode, 200);
      assert.equal(legit.json().items.length, 1);
      assert.equal(legit.json().items[0].id, bob.userId);
      assert.ok(charlie.userId);
      return { payloadsTested: payloads.length };
    });

    // 3. Login surface through real gateway
    await record('gateway login: SQLi & stacked DROP TABLE rejected without token, User table intact', async () => {
      const emailPayloads = [
        "alice-sqli@example.invalid' OR '1'='1' --",
        "' OR 1=1 --@example.invalid",
        "x@example.invalid'; DROP TABLE \"User\"; --",
      ];
      for (const emailPayload of emailPayloads) {
        const ch = await requestChallenge(gateway.app, 'login');
        const res = await gateway.app.inject({
          method: 'POST',
          url: '/v1/auth/login',
          payload: {
            email: emailPayload,
            password: 'Wrong-Password-Demo-2026!',
            deviceBundle: signedDeviceBundle(alice.device),
            proof: signedAuthProof(alice.device, ch, 'login'),
          },
        });
        assert.ok(res.statusCode === 400 || res.statusCode === 401, `Expected 400/401, got ${res.statusCode}`);
        const body = res.json();
        assert.equal(body.accessToken, undefined);
      }
      const countRows = await prisma.$queryRawUnsafe('SELECT count(*)::int AS n FROM "User"');
      assert.equal(countRows[0].n, 3);
      return { userRowsIntact: countRows[0].n };
    });

    // 4. ID surface through real gateway
    await record('gateway IDs: SQLi in chatId rejected (400/404) before SQL', async () => {
      const badIds = ["' OR '1'='1", `${chatId}' OR 1=1 --`, "1; DROP TABLE \"Message\"; --"];
      for (const badId of badIds) {
        const msgRes = await gateway.app.inject({
          method: 'GET',
          url: `/v1/chats/${encodeURIComponent(badId)}/messages`,
          headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        });
        assert.ok(msgRes.statusCode === 400 || msgRes.statusCode === 404, `Expected 400/404, got ${msgRes.statusCode}`);
        assert.ok(!msgRes.body.includes('Postgres') && !msgRes.body.includes('syntax error') && !msgRes.body.includes('envelope'));

        const rosterRes = await gateway.app.inject({
          method: 'GET',
          url: `/v1/chats/${encodeURIComponent(badId)}/roster`,
          headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        });
        assert.ok(rosterRes.statusCode === 400 || rosterRes.statusCode === 404, `Expected 400/404, got ${rosterRes.statusCode}`);
      }
      return { badIdsTested: badIds.length };
    });

    // 5. Cursor surface across users/chats/messages
    await record('gateway cursors: SQLi in search/chats/messages cursors safely handled or rejected', async () => {
      const rawBadCursorRes = await gateway.app.inject({
        method: 'GET',
        url: `/v1/users?query=bob&cursor=${encodeURIComponent("' OR '1'='1")}`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      });
      assert.equal(rawBadCursorRes.statusCode, 400);

      const injectedNameCursor = Buffer.from(
        JSON.stringify(["' OR '1'='1", randomUUID()]),
        'utf8'
      ).toString('base64url');
      const userCursorRes = await gateway.app.inject({
        method: 'GET',
        url: `/v1/users?query=bob&cursor=${encodeURIComponent(injectedNameCursor)}`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      });
      assert.equal(userCursorRes.statusCode, 200);
      assert.ok(Array.isArray(userCursorRes.json().items) && userCursorRes.json().items.length <= 1);
      assert.ok(!userCursorRes.json().items.some((u) => u.id === alice.userId || u.id === charlie.userId));

      const badChatCursor = await gateway.app.inject({
        method: 'GET',
        url: `/v1/chats?cursor=${encodeURIComponent(`999999:${chatId}' OR '1'='1`)}`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      });
      assert.equal(badChatCursor.statusCode, 400);

      const badMsgCursor = await gateway.app.inject({
        method: 'GET',
        url: `/v1/chats/${chatId}/messages?cursor=${encodeURIComponent("1' OR '1'='1")}`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      });
      assert.equal(badMsgCursor.statusCode, 400);
      return { chatId };
    });
  } finally {
    if (gateway) await closeGateway(gateway);
    if (prisma) await prisma.$disconnect();
    stopTempPostgres();
  }

  const passed = checks.filter((c) => c.ok).length;
  const pass = passed === checks.length && checks.length > 0;
  console.log(redact({ scenario: 'h', mode: 'self-test', port: PG_PORT, pass, passed, total: checks.length, checks }));
  process.exitCode = pass ? 0 : 1;
}

runSelfTest().catch((err) => {
  stopTempPostgres();
  console.error(`[h] SELF-TEST ERROR: ${redact(String(err && err.message))}`);
  process.exitCode = err && err.exitCode ? err.exitCode : 1;
});
