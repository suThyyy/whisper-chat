/*
 * Self-test for Attack Kit f (Q7 / S3): Lab Node TLS MITM proxy vs SPKI pinning (REST + WSS).
 * Also inspects D:\ForIntern\apk\whisperchat-emulator-release.apk (if present) to verify compiled
 * network_security_config pins and trust-anchors match infra/public/pins.json.
 * Does NOT install any CA into Windows or any real phone.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import https from 'node:https';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { io as createSocketClient } from 'socket.io-client';

/* eslint-disable import/extensions, import/no-unresolved, import/no-relative-packages */
import { closeGateway, createGateway } from '../../server/src/app.ts';
import { InMemoryAuthStore } from '../../server/src/auth/index.ts';
import { InMemoryRateLimitStore } from '../../server/src/rate-limit/index.ts';
import { registerUser } from '../../server/test/auth-helpers.ts';
/* eslint-enable import/extensions, import/no-unresolved, import/no-relative-packages */
import {
  createNodeMitmProxy,
  createPinnedCheckServerIdentity,
  generateLabCertAuthority,
} from './mitm-lab.mjs';

const require = createRequire(import.meta.url);
const { redact } = require('../lib/guard');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const APK_PATH = 'D:\\ForIntern\\apk\\whisperchat-emulator-release.apk';

function httpsRequest(url, options = {}) {
  const { body, ...reqOpts } = options;
  return new Promise((resolve, reject) => {
    const req = https.request(url, { agent: false, ...reqOpts }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function connectWss(origin, { accessToken, ca, checkServerIdentity }) {
  return new Promise((resolve, reject) => {
    const socket = createSocketClient(origin, {
      transports: ['websocket'],
      reconnection: false,
      timeout: 3000,
      auth: { accessToken, protocolVersion: 1 },
      ca,
      servername: 'localhost',
      ...(checkServerIdentity ? { checkServerIdentity } : {}),
    });
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('WSS connection timeout'));
    }, 3500);

    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      socket.close();
      reject(err);
    });
  });
}

function findAapt2() {
  const btRoot = path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'build-tools');
  if (!existsSync(btRoot)) return null;
  const versions = readdirSync(btRoot).sort().reverse();
  for (const v of versions) {
    const candidate = path.join(btRoot, v, 'aapt2.exe');
    if (existsSync(candidate)) return candidate;
  }
  return null;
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

  const realCa = generateLabCertAuthority('WhisperChat Lab Real CA');
  const realLeaf = realCa.issueServerCert('localhost');
  const rogueCa = generateLabCertAuthority('WhisperChat Rogue MITM CA');

  const authStore = new InMemoryAuthStore();
  const rateLimitStore = new InMemoryRateLimitStore();
  const gateway = createGateway({ authStore, rateLimitStore, startJobs: false });

  // Attach Fastify & Socket.IO to a real TLS server using the lab server certificate
  await gateway.app.ready();
  const realHttpsServer = https.createServer(
    { key: realLeaf.keyPem, cert: realLeaf.certPem },
    (req, res) => gateway.app.routing(req, res)
  );
  gateway.io.attach(realHttpsServer);

  let mitm = null;

  try {
    await new Promise((resolve) => realHttpsServer.listen(0, '127.0.0.1', resolve));
    const realPort = realHttpsServer.address().port;
    const realOrigin = `https://localhost:${realPort}`;

    const { tokens } = await registerUser(gateway.app, {
      email: 'alice-mitm@example.invalid',
      password: 'Correct-Horse-MITM-2026!',
      displayName: 'Alice MITM',
    });

    mitm = createNodeMitmProxy({
      rogueCa,
      upstreamOrigin: realOrigin,
      upstreamCaPem: realCa.caCertPem,
    });
    const { tlsPort: mitmPort } = await mitm.listen();
    const mitmOrigin = `https://localhost:${mitmPort}`;

    assert.notEqual(mitm.rogueSpkiPin, realLeaf.spkiPin, 'Rogue cert must have a distinct SPKI pin');

    // 1. Control (unpinned client trusting rogue CA): REST + WSS intercepted in plaintext by MITM proxy
    await record('control (unpinned client via Node MITM proxy): REST + WSS succeed and traffic is captured', async () => {
      const restRes = await httpsRequest(`${mitmOrigin}/v1/health`, {
        method: 'GET',
        ca: rogueCa.caCertPem,
        headers: { 'x-demo-canary': 'CANARY_MITM_TRAFFIC_VISIBLE' },
      });
      assert.equal(restRes.status, 200);
      assert.deepEqual(JSON.parse(restRes.body), { status: 'ready' });

      const sock = await connectWss(mitmOrigin, {
        accessToken: tokens.accessToken,
        ca: rogueCa.caCertPem,
      });
      await new Promise((r) => setTimeout(r, 150));
      sock.disconnect();

      assert.equal(mitm.intercepted.restRequests.length, 1);
      assert.equal(mitm.intercepted.restRequests[0].canaryHeader, 'CANARY_MITM_TRAFFIC_VISIBLE');
      assert.equal(mitm.intercepted.wssConnections.length, 1);
      assert.ok(mitm.intercepted.wssFrames.length >= 1, 'MITM proxy must observe WSS frames');
      return {
        capturedRest: mitm.intercepted.restRequests.length,
        capturedWssConn: mitm.intercepted.wssConnections.length,
        capturedWssFrames: mitm.intercepted.wssFrames.length,
      };
    });

    // Reset counters before pinned client tests
    const beforePinnedRest = mitm.intercepted.restRequests.length;
    const beforePinnedWss = mitm.intercepted.wssConnections.length;

    // 2. Pinned client (even when trusting rogue CA): REST, upload path, and WSS all fail closed
    await record('pinned client via Node MITM proxy: REST, upload, and WSS fail with SPKI pin mismatch', async () => {
      const checkPin = createPinnedCheckServerIdentity([realLeaf.spkiPin], { expectedHost: 'localhost' });

      let restErr = null;
      try {
        await httpsRequest(`${mitmOrigin}/v1/health`, {
          method: 'GET',
          ca: rogueCa.caCertPem,
          checkServerIdentity: checkPin,
        });
      } catch (e) {
        restErr = e;
      }
      assert.ok(restErr && /Pin verification failed/.test(restErr.message), `Expected pin mismatch for REST, got ${restErr?.message}`);

      let uploadErr = null;
      try {
        await httpsRequest(`${mitmOrigin}/v1/uploads/00000000-0000-4000-8000-000000000001`, {
          method: 'PUT',
          ca: rogueCa.caCertPem,
          checkServerIdentity: checkPin,
          body: 'encrypted-blob',
        });
      } catch (e) {
        uploadErr = e;
      }
      assert.ok(uploadErr && /Pin verification failed/.test(uploadErr.message), 'Expected pin mismatch for upload');

      let wssErr = null;
      try {
        await connectWss(mitmOrigin, {
          accessToken: tokens.accessToken,
          ca: rogueCa.caCertPem,
          checkServerIdentity: checkPin,
        });
      } catch (e) {
        wssErr = e;
      }
      assert.ok(wssErr, 'WSS must be rejected on pin mismatch');

      assert.equal(mitm.intercepted.restRequests.length, beforePinnedRest, '0 pinned REST requests may reach proxy');
      assert.equal(mitm.intercepted.wssConnections.length, beforePinnedWss, '0 pinned WSS connections may reach proxy');
      return { restError: restErr.code || restErr.message, wssRejected: true };
    });

    // 3. Pinned client directly to real lab gateway passes both REST and WSS
    await record('pinned client direct to real lab gateway: REST + WSS pass', async () => {
      const checkPin = createPinnedCheckServerIdentity([realLeaf.spkiPin], { expectedHost: 'localhost' });
      const restRes = await httpsRequest(`${realOrigin}/v1/health`, {
        method: 'GET',
        ca: realCa.caCertPem,
        checkServerIdentity: checkPin,
      });
      assert.equal(restRes.status, 200);
      assert.deepEqual(JSON.parse(restRes.body), { status: 'ready' });

      const sock = await connectWss(realOrigin, {
        accessToken: tokens.accessToken,
        ca: realCa.caCertPem,
        checkServerIdentity: checkPin,
      });
      sock.disconnect();
      return { status: restRes.status, wssConnected: true };
    });

    // 4. Verify compiled APK network_security_config enforces pin-set & rejects user CAs
    const pinsJsonPath = path.join(repoRoot, 'infra', 'public', 'pins.json');
    const aapt2 = findAapt2();
    if (existsSync(APK_PATH) && existsSync(pinsJsonPath) && aapt2) {
      await record('emulator release APK embeds exact SPKI pin-set and refuses user CAs', async () => {
        const pinsJson = JSON.parse(readFileSync(pinsJsonPath, 'utf8'));
        const resDump = spawnSync(aapt2, ['dump', 'resources', APK_PATH], {
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024,
        });
        assert.equal(resDump.status, 0);
        const m = /xml\/network_security_config[\s\S]*?\(file\)\s+(\S+)/.exec(resDump.stdout);
        assert.ok(m && m[1], 'Compiled network_security_config xml resource must exist in APK');

        const nscDump = spawnSync(aapt2, ['dump', 'xmltree', APK_PATH, '--file', m[1]], { encoding: 'utf8' });
        assert.equal(nscDump.status, 0);
        assert.match(nscDump.stdout, /base-config[\s\S]*?cleartextTrafficPermitted=false[\s\S]*?src="system"/);
        assert.ok(!/src="user"/.test(nscDump.stdout), 'Release APK must not trust user CAs');
        for (const pin of pinsJson.pins) {
          assert.ok(nscDump.stdout.includes(pin), `APK pin-set must contain ${pin}`);
        }
        return { nscResource: m[1], pinnedCount: pinsJson.pins.length };
      });
    }
  } finally {
    if (mitm) await mitm.close();
    await new Promise((resolve) => realHttpsServer.close(() => resolve()));
    await closeGateway(gateway);
  }

  const passed = checks.filter((c) => c.ok).length;
  const pass = passed === checks.length && checks.length > 0;
  console.log(
    redact({
      scenario: 'f',
      mode: 'self-test',
      pass,
      passed,
      total: checks.length,
      checks,
      apkLiveEmulatorStatus: 'not_executed_on_host_no_avd_and_no_unpinned_control_apk',
    })
  );
  process.exitCode = pass ? 0 : 1;
}

runSelfTest().catch((err) => {
  console.error(`[f] SELF-TEST ERROR: ${redact(String(err && err.message))}`);
  process.exitCode = 1;
});
