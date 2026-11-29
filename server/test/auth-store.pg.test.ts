/*
 * PostgreSQL integration test for PrismaAuthStore + PrismaRateLimitStore + Gateway auth routes.
 *
 * Runs only when TEST_DATABASE_URL points at a migrated database whose name ends in "_test";
 * the test TRUNCATEs the auth/rate-limit tables, so it refuses any other database.
 */
import { createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import { generateJwtKeySet, type JwtKeySet } from '../src/auth/index.js';
import {
  makeTestDevice,
  registerUser,
  requestChallenge,
  signedAuthProof,
  signedDeviceBundle
} from './auth-helpers.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const databaseName = DATABASE_URL ? new URL(DATABASE_URL).pathname.replace(/^\//, '') : '';
const pgEnabled = Boolean(DATABASE_URL) && databaseName.endsWith('_test');

if (!pgEnabled) {
  console.warn(
    DATABASE_URL
      ? `[auth pg tests] SKIPPED: database "${databaseName}" does not end in "_test"; refusing to truncate it.`
      : '[auth pg tests] SKIPPED: TEST_DATABASE_URL is not set.'
  );
}

describe.skipIf(!pgEnabled)('Auth & RateLimit stores on PostgreSQL', () => {
  let db: PrismaClient;
  let gateway: Gateway;
  let jwtKeys: JwtKeySet;
  const hmacKey = createHash('sha256').update('pg-auth-test-hmac-key').digest();

  beforeAll(async () => {
    if (!DATABASE_URL) throw new Error('TEST_DATABASE_URL missing');
    db = new PrismaClient({ datasourceUrl: DATABASE_URL });
    await db.$executeRawUnsafe(
      `TRUNCATE "RateBucket", "AuditEvent", "RefreshToken", "Session", "AuthChallenge", "DeviceKeyVersion", "Device", "User" CASCADE`
    );
    jwtKeys = generateJwtKeySet();
    gateway = createGateway({ db, jwtKeys, hmacKey, startJobs: false });
    await gateway.app.ready();
  });

  afterAll(async () => {
    if (gateway) await closeGateway(gateway);
    if (db) await db.$disconnect();
  });

  it('persists Argon2id user, approved device, SHA-256-only refresh token, and serves /v1/me', async () => {
    const password = 'Correct-Horse-PG-Test-2026';
    const { device, tokens } = await registerUser(gateway.app, {
      email: 'Alice.PG@Example.Invalid',
      password,
      displayName: 'Alice PG',
      ip: '10.10.0.1'
    });

    const users = await db.$queryRawUnsafe<
      Array<{ id: string; normalizedEmail: string; passwordHash: string; globalRole: string }>
    >(`SELECT "id"::text AS "id", "normalizedEmail", "passwordHash", "globalRole"::text AS "globalRole" FROM "User" WHERE "normalizedEmail" = $1`, 'alice.pg@example.invalid');
    expect(users).toHaveLength(1);
    expect(users[0]!.globalRole).toBe('USER');
    expect(users[0]!.passwordHash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);

    // RefreshToken table holds ONLY the SHA-256 hex of the secret, never the raw token.
    const [selector, secret] = tokens.refreshToken.split('.');
    const rtRows = await db.$queryRawUnsafe<Array<{ selector: string; tokenHash: string }>>(
      `SELECT "selector", "tokenHash" FROM "RefreshToken" WHERE "selector" = $1`,
      selector
    );
    expect(rtRows).toHaveLength(1);
    const expectedHash = createHash('sha256').update(Buffer.from(secret!, 'base64url')).digest('hex');
    expect(rtRows[0]!.tokenHash).toBe(expectedHash);
    expect(rtRows[0]!.tokenHash).not.toContain(secret);

    // DeviceKeyDirectory reads from Postgres including historical key versions.
    const signingKey = await gateway.auth.deviceKeys.getSigningKey(users[0]!.id, device.deviceId, 1);
    expect(signingKey).toEqual({ ed25519Public: device.ed25519Public, approved: true, current: true });

    // GET /v1/me returns profile without passwordHash.
    const me = await gateway.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${tokens.accessToken}` }
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ id: users[0]!.id, displayName: 'Alice PG', about: '' });
    expect(me.json().passwordHash).toBeUndefined();
  });

  it('handles parallel refresh rotation atomically with SELECT FOR UPDATE and audits reuse', async () => {
    const password = 'Correct-Horse-PG-Race-2026';
    const { device, tokens: s1 } = await registerUser(gateway.app, {
      email: 'race.pg@example.invalid',
      password,
      displayName: 'Race PG',
      ip: '10.10.0.2'
    });

    // Open a sibling session S2 to prove reuse of S1 does not affect S2.
    const cLogin = await requestChallenge(gateway.app, 'login', '10.10.0.2');
    const s2Res = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      remoteAddress: '10.10.0.2',
      payload: {
        email: 'race.pg@example.invalid',
        password,
        deviceBundle: signedDeviceBundle(device),
        proof: signedAuthProof(device, cLogin, 'login')
      }
    });
    expect(s2Res.statusCode).toBe(200);
    const s2 = s2Res.json<{ accessToken: string }>();

    // Two concurrent refreshes with the same R1 (two valid challenges).
    const [chA, chB] = await Promise.all([
      requestChallenge(gateway.app, 'refresh', '10.10.0.3'),
      requestChallenge(gateway.app, 'refresh', '10.10.0.3')
    ]);
    const [resA, resB] = await Promise.all([
      gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        remoteAddress: '10.10.0.3',
        payload: { refreshToken: s1.refreshToken, proof: signedAuthProof(device, chA, 'refresh') }
      }),
      gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        remoteAddress: '10.10.0.3',
        payload: { refreshToken: s1.refreshToken, proof: signedAuthProof(device, chB, 'refresh') }
      })
    ]);

    // Exactly one rotated (200) and the second saw usedAt under FOR UPDATE -> 401 + family revoked.
    expect([resA.statusCode, resB.statusCode].sort()).toEqual([200, 401]);

    const sessRows = await db.$queryRawUnsafe<Array<{ active: boolean; revokeReason: string | null }>>(
      `SELECT "active", "revokeReason" FROM "Session" WHERE "id" = $1::uuid`,
      s1.sessionId
    );
    expect(sessRows[0]).toEqual({ active: false, revokeReason: 'refresh_reuse' });

    const audits = await db.$queryRawUnsafe<Array<{ action: string; outcome: string }>>(
      `SELECT "action", "outcome"::text AS "outcome" FROM "AuditEvent" WHERE "actorSessionId" = $1::uuid AND "action" = 'auth.refresh_reuse'`,
      s1.sessionId
    );
    expect(audits).toEqual([{ action: 'auth.refresh_reuse', outcome: 'DENIED' }]);

    // S1 access token is now rejected, while S2 stays usable.
    expect(
      (await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${s1.accessToken}` } }))
        .statusCode
    ).toBe(401);
    expect(
      (await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${s2.accessToken}` } }))
        .statusCode
    ).toBe(200);
  });

  it('returns 202 pending for unknown device login without issuing chat tokens', async () => {
    const password = 'Correct-Horse-PG-Pend-2026';
    await registerUser(gateway.app, {
      email: 'pending.pg@example.invalid',
      password,
      displayName: 'Pending PG',
      ip: '10.10.0.4'
    });

    const newDevice = makeTestDevice();
    const ch = await requestChallenge(gateway.app, 'login', '10.10.0.5');
    const res = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      remoteAddress: '10.10.0.5',
      payload: {
        email: 'pending.pg@example.invalid',
        password,
        deviceBundle: signedDeviceBundle(newDevice, 'New Device'),
        proof: signedAuthProof(newDevice, ch, 'login')
      }
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ deviceId: newDevice.deviceId, status: 'pending' });
    expect(res.json().accessToken).toBeUndefined();

    const devRows = await db.$queryRawUnsafe<Array<{ status: string }>>(
      `SELECT "status"::text AS "status" FROM "Device" WHERE "id" = $1::uuid`,
      newDevice.deviceId
    );
    expect(devRows[0]?.status).toBe('PENDING');
  });

  it('persists RateBucket in PostgreSQL across gateway restarts without storing plaintext IP or email', async () => {
    const ip = '10.20.30.40';
    // Exhaust challengeIp (20/min/IP) on gateway #1.
    for (let i = 0; i < 20; i += 1) {
      const res = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/challenge',
        remoteAddress: ip,
        payload: { purpose: 'login' }
      });
      expect(res.statusCode).toBe(201);
    }

    // Spin up a brand-new gateway instance against the same PostgreSQL DB (simulating restart).
    const restarted = createGateway({ db, jwtKeys, hmacKey, startJobs: false });
    await restarted.app.ready();
    try {
      const blocked = await restarted.app.inject({
        method: 'POST',
        url: '/v1/auth/challenge',
        remoteAddress: ip,
        payload: { purpose: 'login' }
      });
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    } finally {
      await closeGateway(restarted);
    }

    // RateBucket rows contain only 64-char HMAC hashes, never clear IP/email.
    const rows = await db.$queryRawUnsafe<Array<{ keyHash: string }>>(`SELECT "keyHash" FROM "RateBucket"`);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.keyHash).toMatch(/^[0-9a-f]{64}$/);
      expect(r.keyHash).not.toContain(ip);
    }
  });
});
