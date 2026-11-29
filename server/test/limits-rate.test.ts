import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import {
  InMemoryRateLimitStore,
  LOGIN_DELAYS_SECONDS,
  RateLimitedError,
  RateLimiter
} from '../src/rate-limit/index.js';
import {
  makeTestDevice,
  registerUser,
  requestChallenge,
  signedAuthProof,
  signedDeviceBundle
} from './auth-helpers.js';

describe('Rate limiting and progressive login delays', () => {
  let gateway: Gateway | undefined;

  afterEach(async () => {
    if (gateway) await closeGateway(gateway);
    gateway = undefined;
  });

  it('enforces progressive login delays 1/2/4/8/16/30s (capped, never permanently locked) and resets on success', async () => {
    let nowMs = 1_800_000_000_000;
    const limiter = new RateLimiter(new InMemoryRateLimitStore(), randomBytes(32), () => new Date(nowMs));
    const email = 'target@example.invalid';

    const recorded: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      recorded.push(await limiter.loginFailed(email));
      await expect(limiter.assertNoLoginDelay(email)).rejects.toBeInstanceOf(RateLimitedError);
      // Advance just past the delay window so the next failure can occur.
      nowMs += (recorded[i]! + 1) * 1000;
      await expect(limiter.assertNoLoginDelay(email)).resolves.toBeUndefined();
    }
    expect(recorded).toEqual([...LOGIN_DELAYS_SECONDS, 30, 30]);

    // Successful login clears consecutive failure count.
    await limiter.loginSucceeded(email);
    expect(await limiter.loginFailed(email)).toBe(1);
  });

  it(
    'enforces 5/15m/HMAC(email) and progressive delays on /auth/login with 429 + Retry-After and allows recovery after refill',
    async () => {
      let nowMs = 1_800_000_000_000;
      gateway = createGateway({ now: () => new Date(nowMs) });

      const password = 'Correct-Horse-Limits-2026';
      const { device } = await registerUser(gateway.app, {
        email: 'alice@example.invalid',
        password,
        displayName: 'Alice',
        ip: '10.1.0.1'
      });

      // 5 failed attempts on the same email (advancing past progressive delay each time) exhaust 5/15m/email.
      for (let i = 0; i < 5; i += 1) {
        const ch = await requestChallenge(gateway.app, 'login', `10.2.0.${i + 1}`);
        const res = await gateway.app.inject({
          method: 'POST',
          url: '/v1/auth/login',
          remoteAddress: `10.2.0.${i + 1}`,
          payload: {
            email: 'alice@example.invalid',
            password: 'Wrong-Password-Attempt-2026',
            deviceBundle: signedDeviceBundle(device),
            proof: signedAuthProof(device, ch, 'login')
          }
        });
        expect(res.statusCode).toBe(401);
        // Immediate retry hits progressive delay (429 + Retry-After).
        const immediate = await gateway.app.inject({
          method: 'POST',
          url: '/v1/auth/login',
          remoteAddress: `10.2.0.${i + 1}`,
          payload: {
            email: 'alice@example.invalid',
            password: 'Wrong-Password-Attempt-2026',
            deviceBundle: signedDeviceBundle(device),
            proof: signedAuthProof(device, ch, 'login')
          }
        });
        expect(immediate.statusCode).toBe(429);
        expect(Number(immediate.headers['retry-after'])).toBeGreaterThanOrEqual(LOGIN_DELAYS_SECONDS[i]!);
        expect(immediate.json().retryAfterSeconds).toBeGreaterThanOrEqual(LOGIN_DELAYS_SECONDS[i]!);

        // Advance past progressive delay only (stay inside 15-minute bucket window).
        nowMs += (LOGIN_DELAYS_SECONDS[i]! + 1) * 1000;
      }

      // 6th attempt hits the 5/15m/email bucket -> 429 + Retry-After.
      const c6 = await requestChallenge(gateway.app, 'login', '10.2.0.99');
      const blockedEmail = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: '10.2.0.99',
        payload: {
          email: 'alice@example.invalid',
          password,
          deviceBundle: signedDeviceBundle(device),
          proof: signedAuthProof(device, c6, 'login')
        }
      });
      expect(blockedEmail.statusCode).toBe(429);
      expect(Number(blockedEmail.headers['retry-after'])).toBeGreaterThanOrEqual(1);

      // Account is NOT permanently locked: advancing 15 minutes lets the legitimate user log in.
      nowMs += 15 * 60 * 1000;
      const cRecover = await requestChallenge(gateway.app, 'login', '10.2.0.99');
      const recovered = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: '10.2.0.99',
        payload: {
          email: 'alice@example.invalid',
          password,
          deviceBundle: signedDeviceBundle(device),
          proof: signedAuthProof(device, cRecover, 'login')
        }
      });
      expect(recovered.statusCode).toBe(200);
    },
    15_000
  );

  it(
    'enforces 10/10m/IP on /auth/login across distinct emails with 429 + Retry-After',
    async () => {
      const nowMs = 1_800_000_000_000;
      gateway = createGateway({ now: () => new Date(nowMs) });
      const device = makeTestDevice();
      const sharedIp = '10.9.9.9';

      for (let i = 0; i < 10; i += 1) {
        const ch = await requestChallenge(gateway.app, 'login', '10.8.8.8');
        const res = await gateway.app.inject({
          method: 'POST',
          url: '/v1/auth/login',
          remoteAddress: sharedIp,
          payload: {
            email: `spray-${i}@example.invalid`,
            password: 'Wrong-Password-Spray-2026',
            deviceBundle: signedDeviceBundle(device),
            proof: signedAuthProof(device, ch, 'login')
          }
        });
        expect(res.statusCode).toBe(401);
      }
      const ch11 = await requestChallenge(gateway.app, 'login', '10.8.8.8');
      const blockedIp = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: sharedIp,
        payload: {
          email: 'spray-10@example.invalid',
          password: 'Wrong-Password-Spray-2026',
          deviceBundle: signedDeviceBundle(device),
          proof: signedAuthProof(device, ch11, 'login')
        }
      });
      expect(blockedIp.statusCode).toBe(429);
      expect(Number(blockedIp.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(blockedIp.json().code).toBe('RATE_LIMITED');
    },
    15_000
  );

  it('enforces register (3/h/IP), challenge (20/m/IP) and refresh (10/m/family) limits with 429 + Retry-After', async () => {
    const nowMs = 1_800_000_000_000;
    gateway = createGateway({ now: () => new Date(nowMs) });

    // Challenge: 20/min/IP.
    for (let i = 0; i < 20; i += 1) {
      const res = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/challenge',
        remoteAddress: '10.3.0.1',
        payload: { purpose: 'login' }
      });
      expect(res.statusCode).toBe(201);
    }
    const ch21 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/challenge',
      remoteAddress: '10.3.0.1',
      payload: { purpose: 'login' }
    });
    expect(ch21.statusCode).toBe(429);
    expect(Number(ch21.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Register: 3/hour/IP.
    let lastDevice = makeTestDevice();
    let lastRefresh = '';
    for (let i = 0; i < 3; i += 1) {
      const reg = await registerUser(gateway.app, {
        email: `reg-${i}@example.invalid`,
        password: 'Correct-Horse-Register-2026',
        displayName: `Reg ${i}`,
        ip: '10.4.0.1'
      });
      lastDevice = reg.device;
      lastRefresh = reg.tokens.refreshToken;
    }
    const regCh = await requestChallenge(gateway.app, 'enroll', '10.4.0.2');
    const reg4 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      remoteAddress: '10.4.0.1',
      payload: {
        email: 'reg-3@example.invalid',
        password: 'Correct-Horse-Register-2026',
        displayName: 'Reg 3',
        deviceBundle: signedDeviceBundle(makeTestDevice()),
        proof: signedAuthProof(makeTestDevice(), regCh, 'enroll')
      }
    });
    expect(reg4.statusCode).toBe(429);
    expect(Number(reg4.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Refresh: 10/min/family (rotate 10 times successfully, 11th returns 429).
    for (let i = 0; i < 10; i += 1) {
      const ch = await requestChallenge(gateway.app, 'refresh', '10.5.0.1');
      const res = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        remoteAddress: '10.5.0.2',
        payload: { refreshToken: lastRefresh, proof: signedAuthProof(lastDevice, ch, 'refresh') }
      });
      expect(res.statusCode).toBe(200);
      lastRefresh = res.json<{ refreshToken: string }>().refreshToken;
    }
    const ch11 = await requestChallenge(gateway.app, 'refresh', '10.5.0.3');
    const ref11 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      remoteAddress: '10.5.0.2',
      payload: { refreshToken: lastRefresh, proof: signedAuthProof(lastDevice, ch11, 'refresh') }
    });
    expect(ref11.statusCode).toBe(429);
    expect(Number(ref11.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });
});
