/*
 * In-process self-test for Attack Kit e (H4): Refresh token rotation & reuse detection.
 * Runs against the real Fastify + Socket.IO gateway (in-memory stores, bound to 127.0.0.1:0)
 * to verify R1 -> R2 rotation, R1 reuse -> family revocation + audit + real socket disconnect <= 1s,
 * stale access JWT rejection, R2 rejection, and isolation of independent session S2.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { io as createClient } from 'socket.io-client';

/* eslint-disable import/extensions, import/no-unresolved, import/no-relative-packages */
import { closeGateway, createGateway } from '../../server/src/app.ts';
import { InMemoryAuthStore } from '../../server/src/auth/index.ts';
import { InMemoryRateLimitStore } from '../../server/src/rate-limit/index.ts';
import {
  registerUser,
  requestChallenge,
  signedAuthProof,
  signedDeviceBundle,
} from '../../server/test/auth-helpers.ts';
/* eslint-enable import/extensions, import/no-unresolved, import/no-relative-packages */

const require = createRequire(import.meta.url);
const { redact } = require('../lib/guard');

const waitConnected = (socket) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('socket connect timeout')), 3000);
    socket.once('connect', () => {
      clearTimeout(t);
      resolve();
    });
    socket.once('connect_error', (err) => {
      clearTimeout(t);
      reject(err);
    });
  });

const waitRejected = (socket) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('socket connect_error timeout')), 3000);
    socket.once('connect', () => {
      clearTimeout(t);
      reject(new Error('unexpectedly connected with revoked token'));
    });
    socket.once('connect_error', (err) => {
      clearTimeout(t);
      resolve(err);
    });
  });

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

  const authStore = new InMemoryAuthStore();
  const rateLimitStore = new InMemoryRateLimitStore();
  const gateway = createGateway({ authStore, rateLimitStore });
  const clients = [];

  try {
    await gateway.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = gateway.app.server.address();
    assert.ok(addr && typeof addr !== 'string', 'Expected TCP listen address');
    const port = addr.port;

    const email = 'alice-demo-e@example.invalid';
    const password = 'Correct-Horse-DemoE-2026!';

    // Session S1 via register
    const { device, tokens: s1 } = await registerUser(gateway.app, {
      email,
      password,
      displayName: 'Alice Demo E',
    });

    // Session S2 via login on the same approved device (independent family/session)
    const chLogin = await requestChallenge(gateway.app, 'login');
    const s2Res = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email,
        password,
        deviceBundle: signedDeviceBundle(device),
        proof: signedAuthProof(device, chLogin, 'login'),
      },
    });
    assert.equal(s2Res.statusCode, 200);
    const s2 = s2Res.json();
    assert.notEqual(s2.sessionId, s1.sessionId);

    // Connect live Socket.IO client on S1
    const s1Socket = createClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      reconnection: false,
      timeout: 2000,
      auth: { accessToken: s1.accessToken, protocolVersion: 1 },
    });
    clients.push(s1Socket);
    await waitConnected(s1Socket);

    let r2 = null;
    await record('rotation: S1 refreshes R1 -> receives fresh A2 + R2', async () => {
      const ch = await requestChallenge(gateway.app, 'refresh');
      const res = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        payload: {
          refreshToken: s1.refreshToken,
          proof: signedAuthProof(device, ch, 'refresh'),
        },
      });
      assert.equal(res.statusCode, 200);
      r2 = res.json();
      assert.equal(r2.sessionId, s1.sessionId);
      assert.notEqual(r2.refreshToken, s1.refreshToken);
      assert.notEqual(r2.accessToken, s1.accessToken);
      return { status: res.statusCode, sameSession: true };
    });

    await record('reuse detection: replaying R1 returns 401, revokes family + logs audit + disconnects S1 socket <= 1s', async () => {
      let revokedReason = null;
      s1Socket.once('session.revoked', (payload) => {
        revokedReason = payload && payload.reason ? payload.reason : null;
      });
      const disconnectPromise = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('S1 socket did not disconnect within 1000ms')), 1000);
        s1Socket.once('disconnect', (reason) => {
          clearTimeout(t);
          resolve({ reason, at: Date.now() });
        });
      });

      const chReuse = await requestChallenge(gateway.app, 'refresh');
      const t0 = Date.now();
      const replayRes = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        payload: {
          refreshToken: s1.refreshToken,
          proof: signedAuthProof(device, chReuse, 'refresh'),
        },
      });
      assert.equal(replayRes.statusCode, 401);

      const disc = await disconnectPromise;
      const disconnectLatencyMs = Math.max(0, disc.at - t0);
      assert.equal(s1Socket.connected, false);
      assert.ok(disconnectLatencyMs <= 1000, `Disconnect latency ${disconnectLatencyMs}ms exceeded 1000ms`);

      const hasAudit = authStore.auditEvents.some(
        (e) => e.action === 'auth.refresh_reuse' && e.outcome === 'DENIED' && e.actorSessionId === s1.sessionId
      );
      assert.ok(hasAudit, 'Expected auth.refresh_reuse DENIED audit event for S1');

      return {
        status: replayRes.statusCode,
        disconnectLatencyMs,
        revokedReason,
        auditRecorded: hasAudit,
      };
    });

    await record('stale access tokens: A1 and A2 are rejected on GET /v1/me (401) and Socket.IO handshake', async () => {
      for (const staleAccess of [s1.accessToken, r2.accessToken]) {
        const res = await gateway.app.inject({
          method: 'GET',
          url: '/v1/me',
          headers: { authorization: `Bearer ${staleAccess}` },
        });
        assert.equal(res.statusCode, 401);
      }
      const reconnect = createClient(`http://127.0.0.1:${port}`, {
        transports: ['websocket'],
        reconnection: false,
        timeout: 2000,
        auth: { accessToken: r2.accessToken, protocolVersion: 1 },
      });
      clients.push(reconnect);
      const err = await waitRejected(reconnect);
      assert.equal(err.data?.code, 'UNAUTHORIZED');
      return { restStatus: 401, socketCode: err.data?.code };
    });

    await record('family revoked: child refresh token R2 is also rejected (401)', async () => {
      const chAfter = await requestChallenge(gateway.app, 'refresh');
      const res = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        payload: {
          refreshToken: r2.refreshToken,
          proof: signedAuthProof(device, chAfter, 'refresh'),
        },
      });
      assert.equal(res.statusCode, 401);
      return { status: res.statusCode };
    });

    await record('session isolation: independent session S2 still returns 200 on GET /v1/me', async () => {
      const res = await gateway.app.inject({
        method: 'GET',
        url: '/v1/me',
        headers: { authorization: `Bearer ${s2.accessToken}` },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().displayName, 'Alice Demo E');
      return { status: res.statusCode };
    });
  } finally {
    for (const c of clients) c.close();
    await closeGateway(gateway);
  }

  const passed = checks.filter((c) => c.ok).length;
  const pass = passed === checks.length && checks.length > 0;
  console.log(redact({ scenario: 'e', mode: 'self-test', pass, passed, total: checks.length, checks }));
  process.exitCode = pass ? 0 : 1;
}

runSelfTest().catch((err) => {
  console.error(`[e] SELF-TEST ERROR: ${redact(String(err && err.message))}`);
  process.exitCode = 1;
});
