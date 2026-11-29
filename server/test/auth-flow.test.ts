import { decodeJwt, decodeProtectedHeader } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import {
  GENERIC_LOGIN_ERROR,
  InMemoryAuthStore,
  JWT_ALG,
  JWT_AUDIENCE,
  JWT_ISSUER
} from '../src/auth/index.js';
import { InMemoryRateLimitStore } from '../src/rate-limit/index.js';
import {
  makeTestDevice,
  registerUser,
  requestChallenge,
  signedAuthProof,
  signedDeviceBundle
} from './auth-helpers.js';

describe('Auth endpoints, sessions, refresh rotation and /me', () => {
  let gateway: Gateway | undefined;

  afterEach(async () => {
    if (gateway) await closeGateway(gateway);
    gateway = undefined;
  });

  it('registers two users with the same password into distinct Argon2id hashes, rejects extra fields and oversized bodies', async () => {
    const authStore = new InMemoryAuthStore();
    gateway = createGateway({ authStore });

    const password = 'Correct-Horse-Demo-Only-2026';
    const d1 = makeTestDevice();
    const d2 = makeTestDevice();

    // Extra field `role: admin` rejected before creating account.
    const badChallenge = await requestChallenge(gateway.app, 'enroll', '10.0.0.10');
    const extraField = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      remoteAddress: '10.0.0.10',
      payload: {
        email: 'mallory@example.invalid',
        password,
        displayName: 'Mallory',
        role: 'admin',
        deviceBundle: signedDeviceBundle(d1),
        proof: signedAuthProof(d1, badChallenge, 'enroll')
      }
    });
    expect(extraField.statusCode).toBe(400);

    // Oversized body (> 16 KiB) rejected with 413 before hashing.
    const huge = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      remoteAddress: '10.0.0.11',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ email: 'big@example.invalid', padding: 'x'.repeat(20_000) })
    });
    expect(huge.statusCode).toBe(413);
    expect(huge.json().code).toBe('PAYLOAD_TOO_LARGE');

    // Password too short (< 12) rejected.
    const shortRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      remoteAddress: '10.0.0.12',
      payload: {
        email: 'short@example.invalid',
        password: 'short-pass',
        displayName: 'Short',
        deviceBundle: signedDeviceBundle(d1),
        proof: signedAuthProof(d1, badChallenge, 'enroll')
      }
    });
    expect(shortRes.statusCode).toBe(400);

    // Two valid registrations with identical password produce distinct Argon2id hashes.
    const u1 = await registerUser(gateway.app, {
      email: '  Alice@Example.Invalid ',
      password,
      displayName: 'Alice',
      device: d1,
      ip: '10.0.0.13'
    });
    const u2 = await registerUser(gateway.app, {
      email: 'bob@example.invalid',
      password,
      displayName: 'Bob',
      device: d2,
      ip: '10.0.0.14'
    });

    const user1 = await authStore.findUserByEmail('alice@example.invalid');
    const user2 = await authStore.findUserByEmail('bob@example.invalid');
    expect(user1).not.toBeNull();
    expect(user2).not.toBeNull();
    expect(user1!.passwordHash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
    expect(user2!.passwordHash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
    expect(user1!.passwordHash).not.toBe(user2!.passwordHash);

    // JWT header and claims match contract.
    const header = decodeProtectedHeader(u1.tokens.accessToken);
    const payload = decodeJwt(u1.tokens.accessToken);
    expect(header.alg).toBe(JWT_ALG);
    expect(payload).toMatchObject({
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      sub: user1!.id,
      sid: u1.tokens.sessionId,
      did: d1.deviceId
    });
    expect((payload.exp as number) - (payload.iat as number)).toBe(900);

    // Duplicate email (different casing) returns 409.
    const dupDevice = makeTestDevice();
    const dupChallenge = await requestChallenge(gateway.app, 'enroll');
    const dupRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: {
        email: 'ALICE@example.invalid',
        password,
        displayName: 'Alice Clone',
        deviceBundle: signedDeviceBundle(dupDevice),
        proof: signedAuthProof(dupDevice, dupChallenge, 'enroll')
      }
    });
    expect(dupRes.statusCode).toBe(409);

    // GET /v1/me returns MeProfile without passwordHash or email.
    const me = await gateway.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${u1.tokens.accessToken}` }
    });
    expect(me.statusCode).toBe(200);
    const meBody = me.json<Record<string, unknown>>();
    expect(Object.keys(meBody).sort()).toEqual(['about', 'createdAt', 'displayName', 'globalRole', 'id']);
    expect(meBody.id).toBe(user1!.id);
    expect(meBody.displayName).toBe('Alice');
    expect(meBody.globalRole).toBe('user');
    expect(meBody.passwordHash).toBeUndefined();
    expect(meBody.email).toBeUndefined();
    expect(meBody.normalizedEmail).toBeUndefined();
    expect(u2.tokens.deviceId).toBe(d2.deviceId);
  });

  it('rejects bad bundleSignature, bad proof, wrong purpose, expired and reused challenges', async () => {
    let nowMs = 1_800_000_000_000;
    gateway = createGateway({ now: () => new Date(nowMs) });
    const device = makeTestDevice();
    const otherDevice = makeTestDevice();

    // Tampered bundleSignature.
    const c1 = await requestChallenge(gateway.app, 'enroll', '10.0.1.1');
    const bundle = signedDeviceBundle(device);
    const tamperedSig = `${bundle.bundleSignature.slice(0, -1)}${bundle.bundleSignature.endsWith('A') ? 'B' : 'A'}`;
    const badBundleRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      remoteAddress: '10.0.1.1',
      payload: {
        email: 'sig1@example.invalid',
        password: 'Correct-Horse-Demo-Only-2026',
        displayName: 'Sig1',
        deviceBundle: { ...bundle, bundleSignature: tamperedSig },
        proof: signedAuthProof(device, c1, 'enroll')
      }
    });
    expect(badBundleRes.statusCode).toBe(400);

    // Wrong proof signer (signed by another device's key).
    const c2 = await requestChallenge(gateway.app, 'enroll', '10.0.1.2');
    const badProofRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      remoteAddress: '10.0.1.2',
      payload: {
        email: 'sig2@example.invalid',
        password: 'Correct-Horse-Demo-Only-2026',
        displayName: 'Sig2',
        deviceBundle: bundle,
        proof: signedAuthProof(otherDevice, c2, 'enroll')
      }
    });
    expect(badProofRes.statusCode).toBe(400);

    // Wrong challenge purpose ('login' instead of 'enroll').
    const cLogin = await requestChallenge(gateway.app, 'login', '10.0.1.3');
    const wrongPurposeRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      remoteAddress: '10.0.1.3',
      payload: {
        email: 'sig3@example.invalid',
        password: 'Correct-Horse-Demo-Only-2026',
        displayName: 'Sig3',
        deviceBundle: bundle,
        proof: signedAuthProof(device, cLogin, 'login')
      }
    });
    expect(wrongPurposeRes.statusCode).toBe(400);

    // Expired challenge (>60s).
    const cExp = await requestChallenge(gateway.app, 'enroll', '10.0.1.4');
    nowMs += 61_000;
    const expRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      remoteAddress: '10.0.1.4',
      payload: {
        email: 'sig4@example.invalid',
        password: 'Correct-Horse-Demo-Only-2026',
        displayName: 'Sig4',
        deviceBundle: bundle,
        proof: signedAuthProof(device, cExp, 'enroll')
      }
    });
    expect(expRes.statusCode).toBe(400);

    // Challenge cannot be used twice.
    const cOnce = await requestChallenge(gateway.app, 'enroll', '10.0.1.5');
    const proofOnce = signedAuthProof(device, cOnce, 'enroll');
    const first = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      remoteAddress: '10.0.1.5',
      payload: {
        email: 'once@example.invalid',
        password: 'Correct-Horse-Demo-Only-2026',
        displayName: 'Once',
        deviceBundle: bundle,
        proof: proofOnce
      }
    });
    expect(first.statusCode).toBe(201);

    const second = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      remoteAddress: '10.0.1.6',
      payload: {
        email: 'twice@example.invalid',
        password: 'Correct-Horse-Demo-Only-2026',
        displayName: 'Twice',
        deviceBundle: signedDeviceBundle(otherDevice),
        proof: proofOnce
      }
    });
    expect(second.statusCode).toBe(400);
  });

  it('login returns identical generic 401 for wrong password and unknown email, 200 for approved device, 202 pending for unknown device', async () => {
    let nowMs = 1_800_000_000_000;
    const authStore = new InMemoryAuthStore();
    gateway = createGateway({ authStore, now: () => new Date(nowMs) });

    const password = 'Correct-Horse-Login-2026';
    const { device } = await registerUser(gateway.app, {
      email: 'alice@example.invalid',
      password,
      displayName: 'Alice'
    });

    // Wrong password on existing email.
    const cWrong = await requestChallenge(gateway.app, 'login');
    const wrongPass = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email: 'alice@example.invalid',
        password: 'Wrong-Password-Here-2026',
        deviceBundle: signedDeviceBundle(device),
        proof: signedAuthProof(device, cWrong, 'login')
      }
    });

    // Unknown email.
    const cUnknown = await requestChallenge(gateway.app, 'login');
    const unknownEmail = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email: 'nobody@example.invalid',
        password: 'Wrong-Password-Here-2026',
        deviceBundle: signedDeviceBundle(device),
        proof: signedAuthProof(device, cUnknown, 'login')
      }
    });

    expect(wrongPass.statusCode).toBe(401);
    expect(unknownEmail.statusCode).toBe(401);
    expect(wrongPass.json().code).toBe('UNAUTHORIZED');
    expect(unknownEmail.json().code).toBe('UNAUTHORIZED');
    expect(wrongPass.json().message).toBe(GENERIC_LOGIN_ERROR);
    expect(unknownEmail.json().message).toBe(GENERIC_LOGIN_ERROR);

    // Advance past 1s delay from the single wrong-password failure.
    nowMs += 2_000;

    // Approved device logs in -> 200 tokens.
    const cOk = await requestChallenge(gateway.app, 'login');
    const okRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email: 'alice@example.invalid',
        password,
        deviceBundle: signedDeviceBundle(device),
        proof: signedAuthProof(device, cOk, 'login')
      }
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().accessToken).toBeTypeOf('string');
    expect(okRes.json().refreshToken).toBeTypeOf('string');

    // Unknown second device -> 202 PendingEnrollmentResponse (no tokens, no chat access).
    const newDevice = makeTestDevice();
    const cNew = await requestChallenge(gateway.app, 'login');
    const pendingRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email: 'alice@example.invalid',
        password,
        deviceBundle: signedDeviceBundle(newDevice, 'Second Phone'),
        proof: signedAuthProof(newDevice, cNew, 'login')
      }
    });
    expect(pendingRes.statusCode).toBe(202);
    const pending = pendingRes.json<Record<string, unknown>>();
    expect(Object.keys(pending).sort()).toEqual(['deviceId', 'enrollmentId', 'expiresAt', 'status']);
    expect(pending.status).toBe('pending');
    expect(pending.deviceId).toBe(newDevice.deviceId);
    expect(pending.accessToken).toBeUndefined();
    expect(pending.refreshToken).toBeUndefined();
    expect((await authStore.getDevice(newDevice.deviceId))?.status).toBe('PENDING');
  });

  it('rotates refresh tokens, revokes family+session on R1 reuse with audit while keeping other sessions alive, and supports logout', async () => {
    const authStore = new InMemoryAuthStore();
    gateway = createGateway({ authStore, rateLimitStore: new InMemoryRateLimitStore() });

    const password = 'Correct-Horse-Refresh-2026';
    const { device, tokens: s1 } = await registerUser(gateway.app, {
      email: 'rot@example.invalid',
      password,
      displayName: 'Rotator'
    });

    // Open a second independent session S2 on the same approved device.
    const cLogin = await requestChallenge(gateway.app, 'login');
    const s2Res = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email: 'rot@example.invalid',
        password,
        deviceBundle: signedDeviceBundle(device),
        proof: signedAuthProof(device, cLogin, 'login')
      }
    });
    expect(s2Res.statusCode).toBe(200);
    const s2 = s2Res.json<{ accessToken: string; refreshToken: string; sessionId: string }>();

    // Rotate S1: R1 -> R2.
    const c1 = await requestChallenge(gateway.app, 'refresh');
    const rot1 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: s1.refreshToken, proof: signedAuthProof(device, c1, 'refresh') }
    });
    expect(rot1.statusCode).toBe(200);
    const r2 = rot1.json<{ accessToken: string; refreshToken: string; sessionId: string }>();
    expect(r2.refreshToken).not.toBe(s1.refreshToken);
    expect(r2.sessionId).toBe(s1.sessionId);

    // Invalid proof against unused R2 is rejected (401) and does NOT revoke S1.
    const cBad = await requestChallenge(gateway.app, 'refresh');
    const badProof = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: r2.refreshToken, proof: signedAuthProof(makeTestDevice(), cBad, 'refresh') }
    });
    expect(badProof.statusCode).toBe(401);
    expect(
      (await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${r2.accessToken}` } }))
        .statusCode
    ).toBe(200);

    // Replay R1 -> 401, whole S1 family + session revoked, AuditEvent logged.
    const cReuse = await requestChallenge(gateway.app, 'refresh');
    const replay = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: s1.refreshToken, proof: signedAuthProof(device, cReuse, 'refresh') }
    });
    expect(replay.statusCode).toBe(401);

    expect(
      authStore.auditEvents.some((e) => e.action === 'auth.refresh_reuse' && e.outcome === 'DENIED' && e.actorSessionId === s1.sessionId)
    ).toBe(true);

    // Both old S1 access tokens AND R2 are now rejected.
    for (const staleAccess of [s1.accessToken, r2.accessToken]) {
      const meStale = await gateway.app.inject({
        method: 'GET',
        url: '/v1/me',
        headers: { authorization: `Bearer ${staleAccess}` }
      });
      expect(meStale.statusCode).toBe(401);
    }
    const cAfter = await requestChallenge(gateway.app, 'refresh');
    const useR2 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: r2.refreshToken, proof: signedAuthProof(device, cAfter, 'refresh') }
    });
    expect(useR2.statusCode).toBe(401);

    // Independent session S2 is unaffected and still works until explicit logout.
    const meS2 = await gateway.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${s2.accessToken}` }
    });
    expect(meS2.statusCode).toBe(200);

    const logoutRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { authorization: `Bearer ${s2.accessToken}` }
    });
    expect(logoutRes.statusCode).toBe(204);

    const meAfterLogout = await gateway.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${s2.accessToken}` }
    });
    expect(meAfterLogout.statusCode).toBe(401);
  });

  it('wires AccessTokenVerifier and DeviceKeyDirectory (including key history) into gateway ports', async () => {
    const authStore = new InMemoryAuthStore();
    gateway = createGateway({ authStore });

    const { device, tokens } = await registerUser(gateway.app, {
      email: 'ports@example.invalid',
      password: 'Correct-Horse-Ports-2026',
      displayName: 'Ports User'
    });
    const user = (await authStore.findUserByEmail('ports@example.invalid'))!;

    // DeviceKeyDirectory returns current and historical key versions accurately.
    const v1 = await gateway.auth.deviceKeys.getSigningKey(user.id, device.deviceId, 1);
    expect(v1).toEqual({ ed25519Public: device.ed25519Public, approved: true, current: true });

    // Simulate a rotated key version 2 while keeping version 1 in history.
    const v2Device = makeTestDevice(device.deviceId, 2);
    authStore.keys.set(`${device.deviceId}#2`, {
      deviceId: device.deviceId,
      keyVersion: 2,
      x25519Public: v2Device.x25519Public,
      ed25519Public: v2Device.ed25519Public,
      bundleSignature: signedDeviceBundle(v2Device).bundleSignature
    });
    authStore.devices.get(device.deviceId)!.currentKeyVersion = 2;

    expect(await gateway.auth.deviceKeys.getSigningKey(user.id, device.deviceId, 1)).toEqual({
      ed25519Public: device.ed25519Public,
      approved: true,
      current: false
    });
    expect(await gateway.auth.deviceKeys.getSigningKey(user.id, device.deviceId, 2)).toEqual({
      ed25519Public: v2Device.ed25519Public,
      approved: true,
      current: true
    });

    // Messaging route accepts real JWT (then hits fail-closed ChatDirectory -> 404, not 401).
    const chatId = '11111111-1111-4111-8111-111111111111';
    const authedMsg = await gateway.app.inject({
      method: 'GET',
      url: `/v1/chats/${chatId}/messages`,
      headers: { authorization: `Bearer ${tokens.accessToken}` }
    });
    expect(authedMsg.statusCode).toBe(404);

    // Without token -> 401.
    const anonMsg = await gateway.app.inject({ method: 'GET', url: `/v1/chats/${chatId}/messages` });
    expect(anonMsg.statusCode).toBe(401);
  });
});
