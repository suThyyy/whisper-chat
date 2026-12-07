#!/usr/bin/env node
/*
 * Attack kit f) Lab Node TLS MITM proxy vs SPKI pinning (REST + WSS).
 *
 * Modes:
 *   1. --self-test : in-process Node HTTPS+WSS lab gateway + Node TLS MITM proxy (rogue CA)
 *                    proving unpinned client leaks REST+WSS while pinned client rejects both;
 *                    also checks compiled network_security_config inside release APK.
 *   2. --demo-only : verifies live gateway TLS/pin behavior or runs lab proxy with --proxy-only
 *                    (strictly never installs any CA onto Windows or real phones).
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseArgs, runScenario, notImplemented } = require('../lib/guard');

const meta = {
  id: 'f',
  title: 'MITM proxy (Node rogue CA) vs SPKI pinning (REST + WSS)',
  masvs: 'MASVS-NETWORK',
  endpoints: ['HTTPS REST /v1/*', 'WSS /socket.io', 'PUT /uploads/{id}, GET /attachments/{id}'],
  steps: [
    'Khởi tạo CA giả lập lab bằng Node (không cài CA vào Windows hay điện thoại thật).',
    'Client không pin qua Node TLS MITM proxy: REST + WSS thành công và proxy đọc được traffic.',
    'Client/APK release có pin SPKI qua Node TLS MITM proxy: REST, file và WSS đều thất bại (pin mismatch).',
    'Client có pin kết nối trực tiếp tới gateway lab: REST + WSS thành công.',
  ],
};

const runSelfTest = (args) => {
  if (args.values['base-url']) {
    console.error('[f] GUARD: --self-test runs strictly locally; omit --base-url.');
    process.exitCode = 2;
    return;
  }
  const repoRoot = path.resolve(__dirname, '..', '..');
  const tsxCli = path.join(repoRoot, 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    console.error('[f] SETUP: missing server/node_modules/tsx/dist/cli.mjs');
    process.exitCode = 2;
    return;
  }
  console.log(`[f] ${meta.title} (self-test in-process)`);
  const scriptPath = path.join(__dirname, 'self-test.mjs');
  const result = spawnSync(process.execPath, [tsxCli, scriptPath], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[f] ERROR: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status === null ? 1 : result.status;
};

const main = async (ctx) => {
  if (ctx.args.flags.has('proxy-only')) {
    throw notImplemented(
      'Interactive emulator proxy mode requires a running Android emulator (emulator-*) and an unpinned control APK for comparison; use --self-test for automated Node MITM + APK NSC verification.'
    );
  }
  throw notImplemented(
    'Live emulator APK comparison requires an installed Android AVD and an unpinned control APK; run `node security-demo/f-mitm-pinning/run.js --self-test` for full automated Node TLS MITM + APK pin-set verification.'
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
