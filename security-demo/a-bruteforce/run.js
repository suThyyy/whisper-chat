#!/usr/bin/env node
/*
 * Attack kit a) Brute-force login → 429/Retry-After/backoff (H3).
 *
 * Modes:
 *   1. --self-test : in-process Fastify gateway + RateLimiter (no Docker/DB).
 *   2. --demo-only : live demo gateway guarded by security-demo/lib/guard.js.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseArgs, runScenario, notImplemented } = require('../lib/guard');

const meta = {
  id: 'a',
  title: 'Brute-force login → 429/Retry-After/backoff',
  masvs: 'MASVS-AUTH, MASVS-NETWORK; backend ASVS V2/V11 (rate limiting)',
  endpoints: ['POST /auth/challenge', 'POST /auth/login'],
  steps: [
    'Gửi nhiều login sai liên tiếp cho cùng email → xác nhận 401 chung (không lộ email tồn tại) và 429 + Retry-After với độ trễ lũy tiến 1/2/4/8/16/30s.',
    'Vượt ngưỡng 5/15phút/HMAC(email) và 10/10phút/IP → trả 429 RATE_LIMITED kèm Retry-After.',
    'Xác nhận bucket bền vững qua restart gateway (PostgreSQL RateBucket / shared store).',
    'Sau khi hết cửa sổ, victim đăng nhập đúng mật khẩu → 200 (không khóa vĩnh viễn tài khoản).',
  ],
};

const runSelfTest = (args) => {
  if (args.values['base-url']) {
    console.error('[a] GUARD: --self-test runs strictly in-process; omit --base-url.');
    process.exitCode = 2;
    return;
  }
  const repoRoot = path.resolve(__dirname, '..', '..');
  const tsxCli = path.join(repoRoot, 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    console.error('[a] SETUP: missing server/node_modules/tsx/dist/cli.mjs required to load TypeScript gateway.');
    process.exitCode = 2;
    return;
  }
  console.log(`[a] ${meta.title} (self-test in-process)`);
  const scriptPath = path.join(__dirname, 'self-test.mjs');
  const result = spawnSync(process.execPath, [tsxCli, scriptPath], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[a] ERROR: ${result.error.message}`);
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
  return {
    deviceId,
    privateKey: ed.privateKey,
    bundle: { ...base, bundleSignature },
  };
};

const main = async (ctx) => {
  const email = ctx.args.values.email || process.env.WC_DEMO_EMAIL;
  if (!email) {
    throw notImplemented(
      'Live --demo-only mode requires --email=<demo-email> (or WC_DEMO_EMAIL). Run with --self-test for full in-process verification.'
    );
  }

  const base = ctx.baseUrl.href.replace(/\/$/, '');
  const device = makeDisposableDevice();
  const checks = [];
  let saw401 = false;
  let saw429 = false;
  let retryAfterObserved = null;
  let stopped = false;

  await [0, 1, 2, 3, 4, 5].reduce(
    (chain, i) =>
      chain.then(async () => {
        if (stopped) return;
        const chRes = await fetch(`${base}/auth/challenge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ purpose: 'login' }),
        });
        if (chRes.status === 429) {
          saw429 = true;
          retryAfterObserved = Number(chRes.headers.get('retry-after'));
          checks.push({
            name: `attempt ${i + 1}: challenge rate-limited (429)`,
            ok: Number.isInteger(retryAfterObserved) && retryAfterObserved >= 1,
            status: chRes.status,
            retryAfter: retryAfterObserved,
            requestId: chRes.headers.get('x-request-id') || null,
          });
          stopped = true;
          return;
        }
        const ch = await chRes.json();
        const proofSig = crypto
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
            email,
            password: `Wrong-Demo-Pass-${i}-2026!`,
            deviceBundle: device.bundle,
            proof: { challengeId: ch.challengeId, signature: proofSig },
          }),
        });
        const body = await loginRes.json().catch(() => ({}));
        const requestId = loginRes.headers.get('x-request-id') || body.requestId || null;
        if (loginRes.status === 401) {
          saw401 = true;
          checks.push({
            name: `attempt ${i + 1}: wrong login returns generic 401`,
            ok: body.code === 'UNAUTHORIZED',
            status: 401,
            requestId,
          });
        } else if (loginRes.status === 429) {
          saw429 = true;
          retryAfterObserved = Number(loginRes.headers.get('retry-after'));
          checks.push({
            name: `attempt ${i + 1}: brute-force blocked with 429 + Retry-After`,
            ok:
              Number.isInteger(retryAfterObserved) &&
              retryAfterObserved >= 1 &&
              body.code === 'RATE_LIMITED',
            status: 429,
            retryAfter: retryAfterObserved,
            requestId,
          });
          stopped = true;
        } else {
          checks.push({
            name: `attempt ${i + 1}: unexpected HTTP ${loginRes.status}`,
            ok: false,
            status: loginRes.status,
            requestId,
          });
          stopped = true;
        }
      }),
    Promise.resolve()
  );

  checks.push({ name: 'observed at least one 429 with positive Retry-After', ok: saw429 && retryAfterObserved >= 1 });
  return { pass: checks.every((c) => c.ok) && (saw401 || saw429), checks };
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
