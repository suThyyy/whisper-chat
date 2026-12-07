import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import { afterEach, describe, expect, it } from 'vitest';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import {
  deviceApprovalSigningBytes,
  verifyDeviceApprovalSignature,
  type AuthTokensWire,
  type PendingEnrollmentWire
} from '../src/auth/index.js';
import { toBase64Url } from '../src/crypto-verification/index.js';
import type { DeviceWire } from '../src/devices/index.js';
import {
  makeTestDevice,
  registerUser,
  requestChallenge,
  signedAuthProof,
  signedDeviceBundle,
  type TestDeviceKeys
} from './auth-helpers.js';

interface ApprovalVector {
  keys: { ed25519Seed: string; ed25519Public: string };
  input: {
    userId: string;
    approvingDeviceId: string;
    deviceId: string;
    keyVersion: number;
    x25519Public: string;
    ed25519Public: string;
  };
  signingBytesHex: string;
  signature: string;
}

describe('P3-2: Device approval vector, POST /devices/enroll, POST /devices/:id/approve & GET /devices bundle', () => {
  let gateway: Gateway | undefined;

  afterEach(async () => {
    if (gateway) await closeGateway(gateway);
    gateway = undefined;
  });

  const signApproval = (approver: TestDeviceKeys, params: ApprovalVector['input']): string => {
    const bytes = deviceApprovalSigningBytes(params);
    return toBase64Url(ed25519.sign(bytes, approver.ed25519Seed));
  };

  const obtainReauth = async (
    gw: Gateway,
    accessToken: string,
    password: string,
    device: TestDeviceKeys
  ): Promise<string> => {
    const ch = await requestChallenge(gw.app, 'reauth');
    const res = await gw.app.inject({
      method: 'POST',
      url: '/v1/auth/reauth',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { password, proof: signedAuthProof(device, ch, 'reauth') }
    });
    expect(res.statusCode).toBe(200);
    return res.json<{ reauthToken: string }>().reauthToken;
  };

  const loginDevice = async (gw: Gateway, email: string, password: string, device: TestDeviceKeys, name = 'Phone') => {
    const ch = await requestChallenge(gw.app, 'login');
    return gw.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email,
        password,
        deviceBundle: signedDeviceBundle(device, name),
        proof: signedAuthProof(device, ch, 'login')
      }
    });
  };

  it('matches server/test/fixtures/device-approval.vector.json byte-for-byte', () => {
    const raw = readFileSync(join(process.cwd(), 'test/fixtures/device-approval.vector.json'), 'utf8');
    const vector = JSON.parse(raw) as ApprovalVector;
    const bytes = deviceApprovalSigningBytes(vector.input);
    expect(Buffer.from(bytes).toString('hex')).toBe(vector.signingBytesHex);
    expect(verifyDeviceApprovalSignature(vector.keys.ed25519Public, vector.signature, vector.input)).toBe(true);
    expect(
      verifyDeviceApprovalSignature(vector.keys.ed25519Public, vector.signature, {
        ...vector.input,
        keyVersion: 2
      })
    ).toBe(false);
  });

  it('enrolls and approves a pending device using GET /devices bundle, bumps roster version, and enables login', async () => {
    gateway = createGateway();
    const email = 'approve-flow@example.invalid';
    const password = 'Approve-Flow-Password-2026!';

    const alice = await registerUser(gateway.app, { email, password, displayName: 'Alice Devices' });
    const bob = await registerUser(gateway.app, {
      email: 'bob-other@example.invalid',
      password,
      displayName: 'Bob Devices'
    });

    const userId = (
      await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${alice.tokens.accessToken}` } })
    ).json<{ id: string }>().id;

    // Device 2 logs in -> 202 pending, no access token issued.
    const d2 = makeTestDevice();
    const login2 = await loginDevice(gateway, email, password, d2, 'Alice Tablet');
    expect(login2.statusCode).toBe(202);
    const pending = login2.json<PendingEnrollmentWire>();
    expect(pending.status).toBe('pending');

    // Device 2 can use POST /devices/enroll with enrollmentToken (one-use).
    const cEnroll = await requestChallenge(gateway.app, 'enroll');
    const enrollRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/devices/enroll',
      payload: {
        enrollmentToken: pending.enrollmentId,
        deviceBundle: signedDeviceBundle(d2, 'Alice Tablet'),
        proof: signedAuthProof(d2, cEnroll, 'enroll')
      }
    });
    expect(enrollRes.statusCode).toBe(202);
    expect(enrollRes.json<PendingEnrollmentWire>().deviceId).toBe(d2.deviceId);

    // Replaying the same enrollmentToken is rejected -> 401.
    const cEnrollReplay = await requestChallenge(gateway.app, 'enroll');
    const enrollReplay = await gateway.app.inject({
      method: 'POST',
      url: '/v1/devices/enroll',
      payload: {
        enrollmentToken: pending.enrollmentId,
        deviceBundle: signedDeviceBundle(d2, 'Alice Tablet'),
        proof: signedAuthProof(d2, cEnrollReplay, 'enroll')
      }
    });
    expect(enrollReplay.statusCode).toBe(401);

    // GET /devices returns own devices WITH bundle so approver can inspect & sign.
    const devListRes = await gateway.app.inject({
      method: 'GET',
      url: '/v1/devices',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    expect(devListRes.statusCode).toBe(200);
    const devices = devListRes.json<DeviceWire[]>();
    const pendingEntry = devices.find((d) => d.id === d2.deviceId);
    expect(pendingEntry).toBeDefined();
    expect(pendingEntry?.status).toBe('pending');
    expect(pendingEntry?.bundle).toEqual({
      deviceId: d2.deviceId,
      keyVersion: 1,
      x25519Public: d2.x25519Public,
      ed25519Public: d2.ed25519Public,
      bundleSignature: expect.any(String)
    });

    const reauthToken = await obtainReauth(gateway, alice.tokens.accessToken, password, alice.device);
    const validSig = signApproval(alice.device, {
      userId,
      approvingDeviceId: alice.device.deviceId,
      deviceId: d2.deviceId,
      keyVersion: d2.keyVersion,
      x25519Public: d2.x25519Public,
      ed25519Public: d2.ed25519Public
    });

    // Attack: Bob cannot approve Alice's device -> 404.
    const bobReauth = await obtainReauth(gateway, bob.tokens.accessToken, password, bob.device);
    const bobApprove = await gateway.app.inject({
      method: 'POST',
      url: `/v1/devices/${d2.deviceId}/approve`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { approvalSignature: validSig, approvingDeviceId: bob.device.deviceId, reauthToken: bobReauth }
    });
    expect(bobApprove.statusCode).toBe(404);

    // Attack: wrong signature (signed by wrong key) -> 400.
    const attackerSig = signApproval(makeTestDevice(), {
      userId,
      approvingDeviceId: alice.device.deviceId,
      deviceId: d2.deviceId,
      keyVersion: d2.keyVersion,
      x25519Public: d2.x25519Public,
      ed25519Public: d2.ed25519Public
    });
    const badSigRes = await gateway.app.inject({
      method: 'POST',
      url: `/v1/devices/${d2.deviceId}/approve`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { approvalSignature: attackerSig, approvingDeviceId: alice.device.deviceId, reauthToken }
    });
    expect(badSigRes.statusCode).toBe(400);

    // Attack: key swap (approver signed different x25519Public than DB pending device) -> 400.
    const swappedSig = signApproval(alice.device, {
      userId,
      approvingDeviceId: alice.device.deviceId,
      deviceId: d2.deviceId,
      keyVersion: d2.keyVersion,
      x25519Public: alice.device.x25519Public,
      ed25519Public: d2.ed25519Public
    });
    const keySwapRes = await gateway.app.inject({
      method: 'POST',
      url: `/v1/devices/${d2.deviceId}/approve`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { approvalSignature: swappedSig, approvingDeviceId: alice.device.deviceId, reauthToken }
    });
    expect(keySwapRes.statusCode).toBe(400);

    // Attack: approvingDeviceId mismatch with token -> 403.
    const mismatchRes = await gateway.app.inject({
      method: 'POST',
      url: `/v1/devices/${d2.deviceId}/approve`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { approvalSignature: validSig, approvingDeviceId: d2.deviceId, reauthToken }
    });
    expect(mismatchRes.statusCode).toBe(403);

    // Valid approval -> 200.
    const approveRes = await gateway.app.inject({
      method: 'POST',
      url: `/v1/devices/${d2.deviceId}/approve`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { approvalSignature: validSig, approvingDeviceId: alice.device.deviceId, reauthToken }
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.json<DeviceWire>()).toMatchObject({ id: d2.deviceId, status: 'approved' });

    // Device 2 can now log in -> 200 AuthTokens!
    const login2After = await loginDevice(gateway, email, password, d2, 'Alice Tablet');
    expect(login2After.statusCode).toBe(200);
    const d2Tokens = login2After.json<AuthTokensWire>();
    expect(
      (await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${d2Tokens.accessToken}` } }))
        .statusCode
    ).toBe(200);
  });

  it('enforces max 3 approved devices and rejects approvals from a revoked device', async () => {
    let nowMs = 1_800_000_000_000;
    gateway = createGateway({ now: () => new Date(nowMs) });
    const email = 'max3@example.invalid';
    const password = 'Max3-Devices-Password-2026!';

    const alice = await registerUser(gateway.app, { email, password, displayName: 'Alice Max3' });
    const userId = (
      await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${alice.tokens.accessToken}` } })
    ).json<{ id: string }>().id;

    const d2 = makeTestDevice();
    const d3 = makeTestDevice();
    const d4 = makeTestDevice();

    expect((await loginDevice(gateway, email, password, d2)).statusCode).toBe(202);
    expect((await loginDevice(gateway, email, password, d3)).statusCode).toBe(202);
    expect((await loginDevice(gateway, email, password, d4)).statusCode).toBe(202);

    const reauth1 = await obtainReauth(gateway, alice.tokens.accessToken, password, alice.device);

    const approveWith = async (approver: TestDeviceKeys, accessToken: string, reauthToken: string, target: TestDeviceKeys) =>
      gateway!.app.inject({
        method: 'POST',
        url: `/v1/devices/${target.deviceId}/approve`,
        headers: { authorization: `Bearer ${accessToken}` },
        payload: {
          approvingDeviceId: approver.deviceId,
          reauthToken,
          approvalSignature: signApproval(approver, {
            userId,
            approvingDeviceId: approver.deviceId,
            deviceId: target.deviceId,
            keyVersion: target.keyVersion,
            x25519Public: target.x25519Public,
            ed25519Public: target.ed25519Public
          })
        }
      });

    expect((await approveWith(alice.device, alice.tokens.accessToken, reauth1, d2)).statusCode).toBe(200);
    expect((await approveWith(alice.device, alice.tokens.accessToken, reauth1, d3)).statusCode).toBe(200);

    // 4th device is rejected with 409 MAX_DEVICES_REACHED.
    const fourthRes = await approveWith(alice.device, alice.tokens.accessToken, reauth1, d4);
    expect(fourthRes.statusCode).toBe(409);
    expect(fourthRes.json<{ code: string }>().code).toBe('MAX_DEVICES_REACHED');

    // Device 2 logs in, then revokes Device 1.
    const d2Login = await loginDevice(gateway, email, password, d2);
    expect(d2Login.statusCode).toBe(200);
    const d2Tokens = d2Login.json<AuthTokensWire>();

    const revoke1 = await gateway.app.inject({
      method: 'DELETE',
      url: `/v1/devices/${alice.device.deviceId}`,
      headers: { authorization: `Bearer ${d2Tokens.accessToken}` }
    });
    expect(revoke1.statusCode).toBe(204);

    // Attack: revoked Device 1 tries to approve Device 4 -> rejected (401)!
    const revokedApproverRes = await approveWith(alice.device, alice.tokens.accessToken, reauth1, d4);
    expect(revokedApproverRes.statusCode).toBe(401);

    // Advance past 15m loginEmail window, refresh/re-login d2, then approve Device 4!
    nowMs += 16 * 60 * 1000;
    const d2LoginFresh = await loginDevice(gateway, email, password, d2);
    expect(d2LoginFresh.statusCode).toBe(200);
    const d2FreshTokens = d2LoginFresh.json<AuthTokensWire>();
    const reauth2 = await obtainReauth(gateway, d2FreshTokens.accessToken, password, d2);
    expect((await approveWith(d2, d2FreshTokens.accessToken, reauth2, d4)).statusCode).toBe(200);

    // Attack: Device 2 cannot approve already-revoked Device 1 -> 409 DEVICE_REVOKED.
    const approveRevoked = await approveWith(d2, d2FreshTokens.accessToken, reauth2, alice.device);
    expect(approveRevoked.statusCode).toBe(409);
  });
});
