#!/usr/bin/env node
/*
 * Attack kit e) Refresh token reuse → revoke family + disconnect (H4).
 *
 * Modes:
 *   1. --self-test : in-process Fastify + Socket.IO gateway (no Docker/DB).
 *   2. --demo-only : live demo gateway guarded by security-demo/lib/guard.js.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseArgs, runScenario, notImplemented } = require('../lib/guard');

const meta = {
  id: 'e',
  title: 'Refresh token reuse → revoke family + disconnect',
  masvs: 'MASVS-AUTH',
  endpoints: ['POST /auth/challenge', 'POST /auth/refresh', 'GET /me', 'socket handshake'],
  steps: [
    'S1 refresh R1 → nhận A2 + R2 mới.',
    'Dùng lại R1 cũ → kỳ vọng 401, thu hồi toàn bộ family + session S1, ghi audit auth.refresh_reuse.',
    'Socket của S1 bị disconnect ≤1s với sự kiện session.revoked.',
    'Access JWT cũ (A1, A2) gọi GET /me và mở lại socket đều bị từ chối (401 / UNAUTHORIZED).',
    'Refresh token con R2 cũng bị từ chối (401).',
    'Phiên độc lập S2 vẫn trả 200 (không thu hồi nhầm).',
  ],
};

const runSelfTest = (args) => {
  if (args.values['base-url']) {
    console.error('[e] GUARD: --self-test runs strictly in-process; omit --base-url.');
    process.exitCode = 2;
    return;
  }
  const repoRoot = path.resolve(__dirname, '..', '..');
  const tsxCli = path.join(repoRoot, 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    console.error('[e] SETUP: missing server/node_modules/tsx/dist/cli.mjs required to load TypeScript gateway.');
    process.exitCode = 2;
    return;
  }
  console.log(`[e] ${meta.title} (self-test in-process)`);
  const scriptPath = path.join(__dirname, 'self-test.mjs');
  const result = spawnSync(process.execPath, [tsxCli, scriptPath], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[e] ERROR: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status === null ? 1 : result.status;
};

const canonicalJson = (obj) => {
  const sorted = {};
  Object.keys(obj)
    .sort()
    .forEach((key) => {
      sorted[key] = obj[key];
    });
  return JSON.stringify(sorted);
};

const domainBytes = (domain, obj) =>
  Buffer.concat([Buffer.from(domain, 'utf8'), Buffer.from([0]), Buffer.from(canonicalJson(obj), 'utf8')]);

const signProof = (privateKey, deviceId, challenge, purpose) => ({
  challengeId: challenge.challengeId,
  signature: crypto
    .sign(
      null,
      domainBytes('whisperchat/auth-proof/v1', {
        challengeId: challenge.challengeId,
        challenge: challenge.challenge,
        purpose,
        deviceId,
      }),
      privateKey
    )
    .toString('base64url'),
});

const main = async (ctx) => {
  const email = ctx.args.values.email || process.env.WC_DEMO_EMAIL;
  const password = process.env.WC_DEMO_PASSWORD;
  if (!email || !password) {
    throw notImplemented(
      'Live --demo-only mode registers/uses a disposable demo user when given --email=<fresh-demo-email> and WC_DEMO_PASSWORD. Run with --self-test for full in-process verification.'
    );
  }

  const base = ctx.baseUrl.href.replace(/\/$/, '');
  const ed = crypto.generateKeyPairSync('ed25519');
  const x = crypto.generateKeyPairSync('x25519');
  const deviceId = crypto.randomUUID();
  const baseBundle = {
    deviceId,
    keyVersion: 1,
    x25519Public: x.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url'),
    ed25519Public: ed.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url'),
  };
  const deviceBundle = {
    ...baseBundle,
    bundleSignature: crypto
      .sign(null, domainBytes('whisperchat/device-bundle/v1', baseBundle), ed.privateKey)
      .toString('base64url'),
    displayName: 'Demo E Runner',
  };

  const getChallenge = async (purpose) => {
    const res = await fetch(`${base}/auth/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ purpose }),
    });
    if (res.status !== 201) throw new Error(`challenge(${purpose}) failed: HTTP ${res.status}`);
    return res.json();
  };

  const checks = [];
  const chEnroll = await getChallenge('enroll');
  const regRes = await fetch(`${base}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email,
      password,
      displayName: 'Demo E User',
      deviceBundle,
      proof: signProof(ed.privateKey, deviceId, chEnroll, 'enroll'),
    }),
  });
  if (regRes.status !== 201) {
    return {
      pass: false,
      checks: [{ name: 'live: register fresh demo user for S1', ok: false, status: regRes.status }],
    };
  }
  const s1 = await regRes.json();

  const chRot = await getChallenge('refresh');
  const rotRes = await fetch(`${base}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      refreshToken: s1.refreshToken,
      proof: signProof(ed.privateKey, deviceId, chRot, 'refresh'),
    }),
  });
  const r2 = await rotRes.json();
  checks.push({
    name: 'live: rotate R1 -> R2 returns 200',
    ok: rotRes.status === 200 && r2.refreshToken && r2.refreshToken !== s1.refreshToken,
    status: rotRes.status,
    requestId: rotRes.headers.get('x-request-id') || null,
  });

  const chReuse = await getChallenge('refresh');
  const reuseRes = await fetch(`${base}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      refreshToken: s1.refreshToken,
      proof: signProof(ed.privateKey, deviceId, chReuse, 'refresh'),
    }),
  });
  checks.push({
    name: 'live: replay R1 returns 401 (family revoked)',
    ok: reuseRes.status === 401,
    status: reuseRes.status,
    requestId: reuseRes.headers.get('x-request-id') || null,
  });

  const meStale = await fetch(`${base}/me`, {
    method: 'GET',
    headers: { authorization: `Bearer ${r2.accessToken}` },
  });
  checks.push({
    name: 'live: stale access token A2 rejected with 401 on GET /me',
    ok: meStale.status === 401,
    status: meStale.status,
    requestId: meStale.headers.get('x-request-id') || null,
  });

  const chR2 = await getChallenge('refresh');
  const r2After = await fetch(`${base}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      refreshToken: r2.refreshToken,
      proof: signProof(ed.privateKey, deviceId, chR2, 'refresh'),
    }),
  });
  checks.push({
    name: 'live: child refresh token R2 rejected with 401 after family revocation',
    ok: r2After.status === 401,
    status: r2After.status,
    requestId: r2After.headers.get('x-request-id') || null,
  });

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
