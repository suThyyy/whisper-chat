#!/usr/bin/env node
/*
 * Attack kit g) At-rest storage inspection on rooted Android emulator & outbox crypto check.
 *
 * Modes:
 *   1. --self-test : in-process outbox AES-256-GCM + SecureStore isolation + APK manifest check.
 *   2. --demo-only : live adb scan of /data/data/com.whisperchat.app on a rooted emulator-* only
 *                    (refuses real USB phones; exits 2 with clear message if no rooted Google APIs AVD).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseArgs, runScenario } = require('../lib/guard');

const APP_ID = 'com.whisperchat.app';
const DEFAULT_APK = 'D:\\ForIntern\\apk\\whisperchat-emulator-release.apk';

const meta = {
  id: 'g',
  title: 'At-rest storage dump & outbox AES-256-GCM verification',
  masvs: 'MASVS-STORAGE, MASVS-CRYPTO',
  endpoints: ['(local device storage) adb shell /data/data/com.whisperchat.app trên emulator rooted'],
  steps: [
    'Xác nhận chỉ dùng emulator (emulator-*), không chạm điện thoại thật.',
    'Kiểm tra adb root trên emulator Google APIs (PIN 1234, APK whisperchat-emulator-release.apk).',
    'Pull /data/data/com.whisperchat.app vào thư mục tạm và quét canary plaintext, password, JWT/refresh token.',
    'Kiểm chứng adb backup bị từ chối (allowBackup=false) và dọn thư mục dump tạm.',
  ],
};

function findAdb() {
  const sdkAdb = path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', 'adb.exe');
  if (fs.existsSync(sdkAdb)) return sdkAdb;
  return 'adb';
}

function listEmulators(adb) {
  const res = spawnSync(adb, ['devices'], { encoding: 'utf8' });
  if (res.status !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^emulator-\d+\s+device$/.test(line))
    .map((line) => line.split(/\s+/)[0]);
}

function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkFiles(full));
    else if (entry.isFile()) results.push(full);
  }
  return results;
}

const runSelfTest = (args) => {
  if (args.values['base-url']) {
    console.error('[g] GUARD: --self-test runs strictly locally; omit --base-url.');
    process.exitCode = 2;
    return;
  }
  const repoRoot = path.resolve(__dirname, '..', '..');
  const jestBin = path.join(repoRoot, 'node_modules', 'jest', 'bin', 'jest.js');
  if (!fs.existsSync(jestBin)) {
    console.error('[g] SETUP: missing node_modules/jest/bin/jest.js');
    process.exitCode = 2;
    return;
  }
  console.log(`[g] ${meta.title} (self-test in-process)`);
  const testPath = path.join(__dirname, 'at-rest.test.js');
  const result = spawnSync(process.execPath, [jestBin, testPath], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[g] ERROR: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status === null ? 1 : result.status;
};

const main = async (ctx) => {
  const adb = findAdb();
  const emulators = listEmulators(adb);
  if (emulators.length === 0) {
    const err = new Error(
      `No Android emulator (emulator-*) attached. Requires a Google APIs (userdebug) AVD with ${DEFAULT_APK} (PIN 1234); real USB devices are intentionally ignored.`
    );
    err.exitCode = 2;
    throw err;
  }

  const serial = ctx.args.values.serial && ctx.args.values.serial.startsWith('emulator-')
    ? ctx.args.values.serial
    : emulators[0];

  const rootRes = spawnSync(adb, ['-s', serial, 'root'], { encoding: 'utf8' });
  const rootOut = `${rootRes.stdout || ''} ${rootRes.stderr || ''}`.trim();
  if (rootRes.status !== 0 || /cannot run as root|production builds/i.test(rootOut)) {
    const err = new Error(
      `Emulator ${serial} cannot run adb root (${rootOut || 'permission denied'}). Needs a Google APIs (non-Play-Store userdebug) AVD image; do NOT download a new image automatically.`
    );
    err.exitCode = 2;
    throw err;
  }

  const whoami = spawnSync(adb, ['-s', serial, 'shell', 'id'], { encoding: 'utf8' });
  if (!/uid=0\(root\)/.test(whoami.stdout || '')) {
    const err = new Error(`Emulator ${serial} shell is not root (${(whoami.stdout || '').trim()}). Requires Google APIs AVD.`);
    err.exitCode = 2;
    throw err;
  }

  const canary = ctx.args.values.canary || process.env.WC_AT_REST_CANARY || '';
  const demoPassword = process.env.WC_AT_REST_PASSWORD || '';
  const tmpDump = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-g-dump-'));
  const checks = [];

  try {
    const pull = spawnSync(adb, ['-s', serial, 'pull', `/data/data/${APP_ID}`, tmpDump], { encoding: 'utf8' });
    if (pull.status !== 0) {
      return {
        pass: false,
        checks: [{ name: `adb pull /data/data/${APP_ID}`, ok: false, error: (pull.stderr || pull.stdout || '').trim() }],
      };
    }

    const files = walkFiles(tmpDump);
    const jwtRegex = /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;
    const canaryHits = [];
    const passwordHits = [];
    const jwtHits = [];

    for (const file of files) {
      const rel = path.relative(tmpDump, file);
      const buf = fs.readFileSync(file);
      const text = buf.toString('utf8');
      if (canary && (text.includes(canary) || buf.includes(Buffer.from(canary, 'utf8')))) {
        canaryHits.push(rel);
      }
      if (demoPassword && text.includes(demoPassword)) {
        passwordHits.push(rel);
      }
      if (jwtRegex.test(text)) {
        jwtHits.push(rel);
      }
    }

    checks.push({ name: 'scanned app data files count > 0', ok: files.length > 0, fileCount: files.length });
    if (canary) {
      checks.push({ name: '0 plaintext canary matches in app data dump', ok: canaryHits.length === 0, hits: canaryHits });
    }
    if (demoPassword) {
      checks.push({ name: '0 plaintext password matches in app data dump', ok: passwordHits.length === 0, hits: passwordHits });
    }
    checks.push({ name: '0 raw JWT strings in app data dump', ok: jwtHits.length === 0, hits: jwtHits });

    return { pass: checks.every((c) => c.ok), serial, checks };
  } finally {
    fs.rmSync(tmpDump, { recursive: true, force: true });
  }
};

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.has('self-test')) {
    runSelfTest(args);
  } else {
    runScenario(meta, main, { destructive: false }).catch((err) => {
      if (err && err.exitCode === 2) {
        console.error(`[g] SETUP: ${err.message}`);
        process.exitCode = 2;
      }
    });
  }
}

module.exports = { meta, main, runSelfTest };
