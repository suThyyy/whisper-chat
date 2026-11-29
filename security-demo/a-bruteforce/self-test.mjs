/*
 * In-process self-test for Attack Kit a (H3): Brute-force login rate limiting,
 * Retry-After header, progressive backoff (1/2/4/8/16/30s), persistence across
 * gateway restart, and non-permanent lockout. Runs against the real Fastify
 * gateway with in-memory stores and a controllable clock (no Docker/DB).
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

/* eslint-disable import/extensions, import/no-unresolved, import/no-relative-packages */
import { closeGateway, createGateway } from '../../server/src/app.ts';
import { GENERIC_LOGIN_ERROR, generateJwtKeySet, InMemoryAuthStore } from '../../server/src/auth/index.ts';
import { InMemoryRateLimitStore, LOGIN_DELAYS_SECONDS } from '../../server/src/rate-limit/index.ts';
import {
  makeTestDevice,
  registerUser,
  requestChallenge,
  signedAuthProof,
  signedDeviceBundle,
} from '../../server/test/auth-helpers.ts';
/* eslint-enable import/extensions, import/no-unresolved, import/no-relative-packages */

const require = createRequire(import.meta.url);
const { redact } = require('../lib/guard');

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

  let nowMs = 1_800_000_000_000;
  const authStore = new InMemoryAuthStore();
  const rateLimitStore = new InMemoryRateLimitStore();
  const jwtKeys = generateJwtKeySet();
  const hmacKey = randomBytes(32);
  let gateway = createGateway({
    authStore,
    rateLimitStore,
    jwtKeys,
    hmacKey,
    now: () => new Date(nowMs),
  });

  try {
    const victimEmail = 'victim-demo-a@example.invalid';
    const victimPassword = 'Correct-Horse-DemoA-2026!';
    const wrongPassword = 'Wrong-Password-Attempt-2026!';

    const { device: victimDevice } = await registerUser(gateway.app, {
      email: victimEmail,
      password: victimPassword,
      displayName: 'Victim Demo A',
      ip: '10.10.0.1',
    });

    await record('generic 401: wrong password and unknown email return identical error envelope', async () => {
      const chUnknown = await requestChallenge(gateway.app, 'login', '10.10.0.2');
      const resUnknown = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: '10.10.0.2',
        payload: {
          email: 'nonexistent-user@example.invalid',
          password: wrongPassword,
          deviceBundle: signedDeviceBundle(victimDevice),
          proof: signedAuthProof(victimDevice, chUnknown, 'login'),
        },
      });
      assert.equal(resUnknown.statusCode, 401);
      const bodyUnknown = resUnknown.json();
      assert.equal(bodyUnknown.code, 'UNAUTHORIZED');
      assert.equal(bodyUnknown.message, GENERIC_LOGIN_ERROR);
      assert.ok(typeof bodyUnknown.requestId === 'string' && bodyUnknown.requestId.length > 0);
      return { status: resUnknown.statusCode, code: bodyUnknown.code };
    });

    await record('progressive login delay: immediate retries return 429 + increasing Retry-After (1/2/4/8/16s)', async () => {
      const observedDelays = [];

      for (let i = 0; i < 5; i += 1) {
        const attackerIp = `10.20.0.${i + 1}`;
        const ch = await requestChallenge(gateway.app, 'login', attackerIp);
        const failRes = await gateway.app.inject({
          method: 'POST',
          url: '/v1/auth/login',
          remoteAddress: attackerIp,
          payload: {
            email: victimEmail,
            password: wrongPassword,
            deviceBundle: signedDeviceBundle(victimDevice),
            proof: signedAuthProof(victimDevice, ch, 'login'),
          },
        });
        assert.equal(failRes.statusCode, 401);
        assert.equal(failRes.json().message, GENERIC_LOGIN_ERROR);

        const immediate = await gateway.app.inject({
          method: 'POST',
          url: '/v1/auth/login',
          remoteAddress: attackerIp,
          payload: {
            email: victimEmail,
            password: wrongPassword,
            deviceBundle: signedDeviceBundle(victimDevice),
            proof: signedAuthProof(victimDevice, ch, 'login'),
          },
        });
        assert.equal(immediate.statusCode, 429);
        const retryHeader = Number(immediate.headers['retry-after']);
        const body = immediate.json();
        assert.equal(body.code, 'RATE_LIMITED');
        assert.ok(Number.isInteger(retryHeader) && retryHeader >= LOGIN_DELAYS_SECONDS[i],
          `Expected Retry-After >= ${LOGIN_DELAYS_SECONDS[i]}, got ${retryHeader}`);
        assert.ok(body.retryAfterSeconds >= LOGIN_DELAYS_SECONDS[i]);
        observedDelays.push(retryHeader);

        // Advance past progressive delay while staying inside 15-minute email bucket window
        nowMs += (LOGIN_DELAYS_SECONDS[i] + 1) * 1000;
      }

      for (let i = 1; i < observedDelays.length; i += 1) {
        assert.ok(
          observedDelays[i] > observedDelays[i - 1],
          `Delays must strictly increase: ${JSON.stringify(observedDelays)}`
        );
      }

      return { observedDelays };
    });

    await record('email bucket (5/15m/HMAC(email)): 6th attempt returns 429 + Retry-After', async () => {
      const ch6 = await requestChallenge(gateway.app, 'login', '10.20.0.99');
      const blocked = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: '10.20.0.99',
        payload: {
          email: victimEmail,
          password: victimPassword,
          deviceBundle: signedDeviceBundle(victimDevice),
          proof: signedAuthProof(victimDevice, ch6, 'login'),
        },
      });
      assert.equal(blocked.statusCode, 429);
      const retryAfter = Number(blocked.headers['retry-after']);
      assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1);
      assert.equal(blocked.json().code, 'RATE_LIMITED');
      return { status: blocked.statusCode, retryAfter };
    });

    const sprayIp = '10.30.0.77';
    const sprayDevice = makeTestDevice();

    await record('IP bucket (10/10m/IP): 11th failed login across distinct emails returns 429 + Retry-After', async () => {
      for (let i = 0; i < 10; i += 1) {
        const ch = await requestChallenge(gateway.app, 'login', '10.30.0.1');
        const res = await gateway.app.inject({
          method: 'POST',
          url: '/v1/auth/login',
          remoteAddress: sprayIp,
          payload: {
            email: `spray-${i}@example.invalid`,
            password: wrongPassword,
            deviceBundle: signedDeviceBundle(sprayDevice),
            proof: signedAuthProof(sprayDevice, ch, 'login'),
          },
        });
        assert.equal(res.statusCode, 401);
      }
      const ch11 = await requestChallenge(gateway.app, 'login', '10.30.0.1');
      const blockedIp = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: sprayIp,
        payload: {
          email: 'spray-10@example.invalid',
          password: wrongPassword,
          deviceBundle: signedDeviceBundle(sprayDevice),
          proof: signedAuthProof(sprayDevice, ch11, 'login'),
        },
      });
      assert.equal(blockedIp.statusCode, 429);
      const retryAfter = Number(blockedIp.headers['retry-after']);
      assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1);
      assert.equal(blockedIp.json().code, 'RATE_LIMITED');
      return { status: blockedIp.statusCode, retryAfter };
    });

    await record('persistence across gateway restart: shared rateLimitStore still returns 429 after recreating gateway', async () => {
      await closeGateway(gateway);
      gateway = createGateway({
        authStore,
        rateLimitStore,
        jwtKeys,
        hmacKey,
        now: () => new Date(nowMs),
      });

      const chAfterRestart = await requestChallenge(gateway.app, 'login', '10.30.0.2');
      const stillBlocked = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: sprayIp,
        payload: {
          email: 'spray-after-restart@example.invalid',
          password: wrongPassword,
          deviceBundle: signedDeviceBundle(sprayDevice),
          proof: signedAuthProof(sprayDevice, chAfterRestart, 'login'),
        },
      });
      assert.equal(stillBlocked.statusCode, 429);
      const retryAfter = Number(stillBlocked.headers['retry-after']);
      assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1);
      return { status: stillBlocked.statusCode, retryAfter };
    });

    await record('no permanent lockout: victim logs in with 200 after 15-minute window refills', async () => {
      nowMs += 15 * 60 * 1000;
      const chRecover = await requestChallenge(gateway.app, 'login', '10.20.0.99');
      const recovered = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: '10.20.0.99',
        payload: {
          email: victimEmail,
          password: victimPassword,
          deviceBundle: signedDeviceBundle(victimDevice),
          proof: signedAuthProof(victimDevice, chRecover, 'login'),
        },
      });
      assert.equal(recovered.statusCode, 200);
      const body = recovered.json();
      assert.equal(typeof body.accessToken, 'string');
      assert.equal(typeof body.refreshToken, 'string');
      return { status: recovered.statusCode };
    });
  } finally {
    await closeGateway(gateway);
  }

  const passed = checks.filter((c) => c.ok).length;
  const pass = passed === checks.length && checks.length > 0;
  console.log(redact({ scenario: 'a', mode: 'self-test', pass, passed, total: checks.length, checks }));
  process.exitCode = pass ? 0 : 1;
}

runSelfTest().catch((err) => {
  console.error(`[a] SELF-TEST ERROR: ${redact(String(err && err.message))}`);
  process.exitCode = 1;
});
