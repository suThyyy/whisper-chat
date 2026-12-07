#!/usr/bin/env node
/*
 * Attack kit i) DB dump inspection: verify no plaintext messages, passwords, or refresh tokens
 * exist in PostgreSQL dump, verify stolen refresh tokenHash cannot authenticate, and report
 * honestly what metadata remains exposed in a DB compromise.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseArgs, runScenario, notImplemented } = require('../lib/guard');

const meta = {
  id: 'i',
  title: 'DB dump check (E2EE ciphertext, Argon2id, SHA-256 refresh hash, exposed metadata)',
  masvs: 'MASVS-STORAGE, MASVS-CRYPTO, MASVS-AUTH',
  endpoints: [
    'POST /v1/auth/register',
    'POST /v1/chats/{chatId}/messages',
    'POST /v1/auth/refresh',
  ],
  steps: [
    'Tạo dữ liệu thật qua API trên Postgres tạm wc-i-db-dump (cổng 55445): 2 user, friendship, direct chat, tin nhắn E2EE.',
    'Chạy pg_dump toàn bộ DB tạm và kiểm tra 0 canary plaintext/mật khẩu/refresh token dạng rõ.',
    'Lấy selector + tokenHash từ bảng RefreshToken trong dump và gửi tới POST /v1/auth/refresh → bị từ chối 401.',
    'Liệt kê trung thực metadata vẫn lộ khi DB bị dump (email, displayName, đồ thị chat, timestamp, kích thước ciphertext).',
  ],
};

const runSelfTest = (args) => {
  if (args.values['base-url']) {
    console.error('[i] GUARD: --self-test runs against local temporary Postgres container; omit --base-url.');
    process.exitCode = 2;
    return;
  }
  const repoRoot = path.resolve(__dirname, '..', '..');
  const tsxCli = path.join(repoRoot, 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    console.error('[i] SETUP: missing server/node_modules/tsx/dist/cli.mjs required to load TypeScript gateway.');
    process.exitCode = 2;
    return;
  }
  console.log(`[i] ${meta.title} (self-test with temp Postgres port 55445)`);
  const scriptPath = path.join(__dirname, 'self-test.mjs');
  const result = spawnSync(process.execPath, [tsxCli, scriptPath], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[i] ERROR: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status === null ? 1 : result.status;
};

const main = async () => {
  throw notImplemented(
    'Live --demo-only mode requires direct DB dump access; run `node security-demo/i-db-dump/run.js --self-test` for automated temporary Postgres dump & verification.'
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
