#!/usr/bin/env node
/*
 * Attack kit c) Tamper 1 byte ciphertext/tag/nonce/wrap/signature/header (B4).
 *
 * Modes:
 *   1. --self-test : in-process Fastify gateway + wc-e2ee-v1 crypto core (no Docker/DB).
 *   2. --demo-only : live demo gateway guarded by security-demo/lib/guard.js (prepared;
 *                    requires real integrated auth token + demo DB SQL role).
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseArgs, runScenario, notImplemented } = require('../lib/guard');

const meta = {
  id: 'c',
  title: 'Tamper 1 byte ciphertext/tag/nonce/AAD/wrap/signature',
  masvs: 'MASVS-CRYPTO',
  endpoints: ['POST /chats/{chatId}/messages', 'GET /chats/{chatId}/messages/{messageId}', 'SQL fixture role demo'],
  steps: [
    'Snapshot envelope gốc (SHA-256 hash) trước khi sửa để khôi phục.',
    'Lật 1 byte lần lượt ở payload.ciphertext, payload.tag, payload.nonce, wraps[i].ciphertext, signature và header (AAD).',
    'Chứng minh server từ chối envelope bị sửa trước commit (400 E2EE_VERIFICATION_FAILED) và receiver decryptMessage báo lỗi chung "E2EE verification failed" (UI: "Không xác thực được tin nhắn"), không trả plaintext.',
    'Khôi phục envelope gốc → xác minh hash khớp và giải mã lại bình thường.',
  ],
};

const runSelfTest = (args) => {
  if (args.values['base-url']) {
    console.error('[c] GUARD: --self-test runs strictly in-process; omit --base-url.');
    process.exitCode = 2;
    return;
  }
  const repoRoot = path.resolve(__dirname, '..', '..');
  const tsxCli = path.join(repoRoot, 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    console.error('[c] SETUP: missing server/node_modules/tsx/dist/cli.mjs required to load TypeScript gateway.');
    process.exitCode = 2;
    return;
  }
  console.log(`[c] ${meta.title} (self-test in-process)`);
  const scriptPath = path.join(__dirname, 'self-test.mjs');
  const result = spawnSync(process.execPath, [tsxCli, scriptPath], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[c] ERROR: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status === null ? 1 : result.status;
};

const main = async (ctx) => {
  const token = process.env.WC_DEMO_ACCESS_TOKEN;
  const chatId = ctx.args.values['chat-id'] || process.env.WC_DEMO_CHAT_ID;
  const messageId = ctx.args.values['message-id'] || process.env.WC_DEMO_MESSAGE_ID;

  if (!token || !chatId || !messageId) {
    throw notImplemented(
      'Live --demo-only mode requires integrated real auth (WC_DEMO_ACCESS_TOKEN, --chat-id, --message-id) and demo DB SQL fixture role. Run with --self-test for in-process verification.'
    );
  }

  const targetUrl = new URL(
    `${ctx.baseUrl.pathname.replace(/\/$/, '')}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`,
    ctx.baseUrl.origin
  );
  const res = await fetch(targetUrl, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
  });
  const requestId = res.headers.get('x-request-id') || null;
  if (!res.ok) {
    return {
      pass: false,
      checks: [{ name: 'live: fetch baseline message over HTTPS', ok: false, status: res.status, requestId }],
    };
  }

  throw notImplemented(
    `Baseline message fetched (requestId=${requestId || 'n/a'}). Live SQL byte-flip tamper step awaits integrated demo DB fixture role; run --self-test for full automated assertions.`
  );
};

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.has('self-test')) {
    runSelfTest(args);
  } else {
    runScenario(meta, main, { destructive: true });
  }
}

module.exports = { meta, main, runSelfTest };
