#!/usr/bin/env node
/*
 * Attack kit b) IDOR & RBAC: user C truy cập chat/roster/tin/file của A–B → 404;
 * user thường gọi /admin/* → 403 (Q4).
 *
 * Modes:
 *   1. --self-test : in-process Fastify access + messaging + files slices (no Docker/DB).
 *   2. --demo-only : live demo gateway guarded by security-demo/lib/guard.js.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseArgs, runScenario, notImplemented } = require('../lib/guard');

const meta = {
  id: 'b',
  title: 'IDOR & RBAC: user thứ ba đoán chat/roster/message/file ID và gọi /admin/*',
  masvs: 'MASVS-AUTH; backend ASVS V4 (access control)',
  endpoints: [
    'GET /chats/{chatId}/roster',
    'GET /chats/{chatId}/messages',
    'GET /chats/{chatId}/messages/{messageId}',
    'GET /attachments/{attachmentId}',
    'GET /groups/{chatId}/members',
    'GET /admin/audit',
  ],
  steps: [
    'Mallory (user C) gọi GET roster, messages, message cụ thể và attachment của chat A–B → kỳ vọng 404 NOT_FOUND giống hệt ID không tồn tại, không rò dữ liệu.',
    'Mallory thử xem thành viên / đổi tên nhóm riêng của A–B → 404; thành viên thường thử đổi tên / kick → 403 FORBIDDEN.',
    'Thành viên bị kick gọi GET roster và history nhóm → 404 NOT_FOUND.',
    'User thường gọi GET /v1/admin/audit → 403 FORBIDDEN (nếu route admin đã bật).',
  ],
};

const runSelfTest = (args) => {
  if (args.values['base-url']) {
    console.error('[b] GUARD: --self-test runs strictly in-process; omit --base-url.');
    process.exitCode = 2;
    return;
  }
  const repoRoot = path.resolve(__dirname, '..', '..');
  const tsxCli = path.join(repoRoot, 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    console.error('[b] SETUP: missing server/node_modules/tsx/dist/cli.mjs required to load TypeScript gateway.');
    process.exitCode = 2;
    return;
  }
  console.log(`[b] ${meta.title} (self-test in-process)`);
  const scriptPath = path.join(__dirname, 'self-test.mjs');
  const result = spawnSync(process.execPath, [tsxCli, scriptPath], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[b] ERROR: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status === null ? 1 : result.status;
};

const main = async (ctx) => {
  const tokenC = process.env.WC_DEMO_TOKEN_C;
  const chatId = ctx.args.values['chat-id'] || process.env.WC_DEMO_CHAT_ID;
  const messageId = ctx.args.values['message-id'] || process.env.WC_DEMO_MESSAGE_ID;
  const attachmentId = ctx.args.values['attachment-id'] || process.env.WC_DEMO_ATTACHMENT_ID;

  if (!tokenC || !chatId) {
    throw notImplemented(
      'Live --demo-only mode requires WC_DEMO_TOKEN_C and --chat-id=<ab-chat-uuid> (optional --message-id, --attachment-id). Run with --self-test for full in-process verification.'
    );
  }

  const base = ctx.baseUrl.href.replace(/\/$/, '');
  const headers = { authorization: `Bearer ${tokenC}`, accept: 'application/json' };
  const checks = [];

  const probe404 = async (name, urlPath) => {
    const res = await fetch(`${base}${urlPath}`, { method: 'GET', headers });
    const text = await res.text();
    const noLeak = !text.includes('"envelope"') && !text.includes('"ciphertext"');
    checks.push({
      name,
      ok: res.status === 404 && noLeak,
      status: res.status,
      requestId: res.headers.get('x-request-id') || null,
    });
  };

  await probe404('live IDOR: user C GET /chats/{chatId}/roster -> 404', `/chats/${encodeURIComponent(chatId)}/roster`);
  await probe404('live IDOR: user C GET /chats/{chatId}/messages -> 404', `/chats/${encodeURIComponent(chatId)}/messages`);
  if (messageId) {
    await probe404(
      'live IDOR: user C GET /chats/{chatId}/messages/{messageId} -> 404',
      `/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`
    );
  }
  if (attachmentId) {
    await probe404(
      'live IDOR: user C GET /attachments/{attachmentId} -> 404',
      `/attachments/${encodeURIComponent(attachmentId)}`
    );
  }

  const adminRes = await fetch(`${base}/admin/audit`, { method: 'GET', headers });
  const adminBody = await adminRes.json().catch(() => ({}));
  if (
    adminRes.status === 404 &&
    (String(adminBody.message || '').includes('Route GET:/v1/admin/audit not found') || adminBody.error === 'Not Found')
  ) {
    checks.push({
      name: 'live RBAC: regular user GET /admin/audit (skipped — route not registered)',
      ok: true,
      skipped: true,
      status: 404,
      requestId: adminRes.headers.get('x-request-id') || null,
    });
  } else {
    checks.push({
      name: 'live RBAC: regular user GET /admin/audit -> 403',
      ok: adminRes.status === 403,
      status: adminRes.status,
      requestId: adminRes.headers.get('x-request-id') || null,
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
