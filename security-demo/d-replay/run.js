#!/usr/bin/env node
/*
 * Attack kit d) Replay / retry idempotency (B5).
 *
 * Modes:
 *   1. --self-test : in-process Fastify gateway + wc-e2ee-v1 crypto core (no Docker/DB).
 *   2. --demo-only : live demo gateway guarded by security-demo/lib/guard.js (prepared;
 *                    requires real integrated auth token + captured signed envelope).
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseArgs, runScenario, notImplemented } = require('../lib/guard');

const meta = {
  id: 'd',
  title: 'Replay / retry idempotency',
  masvs: 'MASVS-CRYPTO, MASVS-NETWORK',
  endpoints: ['POST /chats/{chatId}/messages', 'GET /sync'],
  steps: [
    'Gửi lại E y nguyên (cùng messageId + envelopeHash) → 200 idempotent, đúng 1 message/unread/event, không push trùng.',
    'Cùng messageId, nội dung / envelopeHash khác → 409 IDEMPOTENCY_CONFLICT.',
    'Counter đã dùng (hoặc nhỏ hơn high-water mark) cho messageId khác → 409 COUNTER_REUSED.',
    'Sửa header sau khi ký (đổi messageId / senderCounter / chatId không ký lại) → 400 E2EE_VERIFICATION_FAILED hoặc CHAT_MISMATCH.',
  ],
};

const runSelfTest = (args) => {
  if (args.values['base-url']) {
    console.error('[d] GUARD: --self-test runs strictly in-process; omit --base-url.');
    process.exitCode = 2;
    return;
  }
  const repoRoot = path.resolve(__dirname, '..', '..');
  const tsxCli = path.join(repoRoot, 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    console.error('[d] SETUP: missing server/node_modules/tsx/dist/cli.mjs required to load TypeScript gateway.');
    process.exitCode = 2;
    return;
  }
  console.log(`[d] ${meta.title} (self-test in-process)`);
  const scriptPath = path.join(__dirname, 'self-test.mjs');
  const result = spawnSync(process.execPath, [tsxCli, scriptPath], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[d] ERROR: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status === null ? 1 : result.status;
};

const main = async (ctx) => {
  const token = process.env.WC_DEMO_ACCESS_TOKEN;
  const envelopeFile = ctx.args.values['envelope-file'] || process.env.WC_DEMO_ENVELOPE_FILE;

  if (!token || !envelopeFile) {
    throw notImplemented(
      'Live --demo-only mode requires integrated real auth (WC_DEMO_ACCESS_TOKEN) and a captured signed envelope (--envelope-file). Run with --self-test for in-process verification.'
    );
  }

  const raw = fs.readFileSync(path.resolve(envelopeFile), 'utf8');
  const envelope = JSON.parse(raw);
  const { chatId, messageId } = envelope.header || {};
  if (!chatId || !messageId) {
    return {
      pass: false,
      checks: [{ name: 'live: load captured envelope header', ok: false, requestId: null }],
    };
  }

  const postUrl = new URL(
    `${ctx.baseUrl.pathname.replace(/\/$/, '')}/chats/${encodeURIComponent(chatId)}/messages`,
    ctx.baseUrl.origin
  );
  const res = await fetch(postUrl, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': messageId,
    },
    body: raw,
  });
  const requestId = res.headers.get('x-request-id') || null;
  if (res.status !== 200 && res.status !== 201) {
    return {
      pass: false,
      checks: [{ name: 'live: exact retry POST envelope', ok: false, status: res.status, requestId }],
    };
  }

  throw notImplemented(
    `Exact replay probe returned HTTP ${res.status} (requestId=${requestId || 'n/a'}). Full live suite (signed conflict/counter envelopes + /sync check) awaits integrated auth fixture; run --self-test for full automated assertions.`
  );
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
