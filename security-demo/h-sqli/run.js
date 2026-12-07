#!/usr/bin/env node
/*
 * Attack kit h) SQL Injection resistance across search, login, ID, and cursor
 * against real gateway + temporary Postgres container (port 55444), plus an
 * isolated string-concatenation control query inside self-test only.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');

const { parseArgs, runScenario, notImplemented } = require('../lib/guard');

const meta = {
  id: 'h',
  title: 'SQL Injection resistance (search, login, ID, cursor) + vulnerable control',
  masvs: 'MASVS-CODE; backend ASVS V5 (parameterized queries)',
  endpoints: [
    'GET /v1/users?query=&cursor=',
    'POST /v1/auth/login',
    'GET /v1/chats/{chatId}/messages?cursor=',
    'GET /v1/chats?cursor=',
  ],
  steps: [
    'Bản đối chứng ghép chuỗi (chỉ trên DB tạm wc-h-sqli cổng 55444): chứng minh payload SQLi làm rò rỉ toàn bộ bảng User.',
    'Search qua gateway: gửi payload SQLi vào query → 200 rỗng; query hợp lệ vẫn trả đúng user.',
    'Login qua gateway: gửi payload SQLi và DROP TABLE vào email → 400/401, không cấp token, bảng User nguyên vẹn.',
    'ID & Cursor qua gateway: gửi payload SQLi vào :chatId và ?cursor= → 400/rỗng, không lỗi SQL.',
  ],
};

const runSelfTest = (args) => {
  if (args.values['base-url']) {
    console.error('[h] GUARD: --self-test runs against local temporary Postgres container; omit --base-url.');
    process.exitCode = 2;
    return;
  }
  const repoRoot = path.resolve(__dirname, '..', '..');
  const tsxCli = path.join(repoRoot, 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    console.error('[h] SETUP: missing server/node_modules/tsx/dist/cli.mjs required to load TypeScript gateway.');
    process.exitCode = 2;
    return;
  }
  console.log(`[h] ${meta.title} (self-test with temp Postgres port 55444)`);
  const scriptPath = path.join(__dirname, 'self-test.mjs');
  const result = spawnSync(process.execPath, [tsxCli, scriptPath], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[h] ERROR: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status === null ? 1 : result.status;
};

const canonicalJson = (obj) => {
  const sorted = {};
  Object.keys(obj)
    .sort()
    .forEach((k) => {
      sorted[k] = obj[k];
    });
  return JSON.stringify(sorted);
};

const domainBytes = (domain, obj) =>
  Buffer.concat([Buffer.from(domain, 'utf8'), Buffer.from([0]), Buffer.from(canonicalJson(obj), 'utf8')]);

const makeDisposableDevice = () => {
  const ed = crypto.generateKeyPairSync('ed25519');
  const x = crypto.generateKeyPairSync('x25519');
  const edRaw = ed.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const xRaw = x.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const deviceId = crypto.randomUUID();
  const base = {
    deviceId,
    keyVersion: 1,
    x25519Public: xRaw.toString('base64url'),
    ed25519Public: edRaw.toString('base64url'),
  };
  const bundleSignature = crypto.sign(null, domainBytes('whisperchat/device-bundle/v1', base), ed.privateKey).toString('base64url');
  return { deviceId, privateKey: ed.privateKey, bundle: { ...base, bundleSignature } };
};

const main = async (ctx) => {
  const token = ctx.args.values.token || process.env.WC_DEMO_ACCESS_TOKEN;
  if (!token) {
    throw notImplemented(
      'Live --demo-only mode requires --token=<access-jwt> (or WC_DEMO_ACCESS_TOKEN). Run --self-test for automated temp-Postgres verification.'
    );
  }
  const base = ctx.baseUrl.href.replace(/\/$/, '');
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
  const checks = [];

  const searchRes = await fetch(`${base}/users?query=${encodeURIComponent("' OR '1'='1' --")}`, { headers });
  const searchBody = await searchRes.json().catch(() => ({}));
  checks.push({
    name: 'search SQLi returns empty/rejected without SQL error',
    ok: searchRes.status === 200 && Array.isArray(searchBody.items) && searchBody.items.length === 0,
    status: searchRes.status,
    requestId: searchRes.headers.get('x-request-id') || null,
  });

  const idRes = await fetch(`${base}/chats/${encodeURIComponent("' OR '1'='1")}/messages`, { headers });
  checks.push({
    name: 'chatId SQLi rejected at UUID validation (400/404)',
    ok: idRes.status === 400 || idRes.status === 404,
    status: idRes.status,
    requestId: idRes.headers.get('x-request-id') || null,
  });

  const cursorRes = await fetch(`${base}/chats?cursor=${encodeURIComponent("9999999:00000000-0000-0000-0000-000000000000' OR '1'='1")}`, { headers });
  checks.push({
    name: 'cursor SQLi rejected (400)',
    ok: cursorRes.status === 400,
    status: cursorRes.status,
    requestId: cursorRes.headers.get('x-request-id') || null,
  });

  const chRes = await fetch(`${base}/auth/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ purpose: 'login' }),
  });
  if (chRes.ok) {
    const ch = await chRes.json();
    const device = makeDisposableDevice();
    const sig = crypto
      .sign(
        null,
        domainBytes('whisperchat/auth-proof/v1', {
          challengeId: ch.challengeId,
          challenge: ch.challenge,
          purpose: 'login',
          deviceId: device.deviceId,
        }),
        device.privateKey
      )
      .toString('base64url');
    const loginRes = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: "alice@example.invalid' OR '1'='1' --",
        password: 'Wrong-Demo-Password-2026!',
        deviceBundle: device.bundle,
        proof: { challengeId: ch.challengeId, signature: sig },
      }),
    });
    const loginBody = await loginRes.json().catch(() => ({}));
    checks.push({
      name: 'login SQLi rejected (400/401) with no token issued',
      ok: (loginRes.status === 400 || loginRes.status === 401) && !loginBody.accessToken,
      status: loginRes.status,
      requestId: loginRes.headers.get('x-request-id') || null,
    });
  }

  return { pass: checks.every((c) => c.ok), checks };
};

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.has('self-test')) {
    runSelfTest(args);
  } else {
    runScenario(meta, main, { destructive: false });
  }
}

module.exports = { meta, main, runSelfTest };
