import { randomUUID } from 'node:crypto';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import type { FastifyInstance } from 'fastify';
import { toBase64Url } from '../src/crypto-verification/index.js';
import {
  authProofSigningBytes,
  deviceBundleSigningBytes,
  type AuthPurpose,
  type AuthTokensWire,
  type ChallengeWire
} from '../src/auth/index.js';

export interface TestDeviceKeys {
  deviceId: string;
  keyVersion: number;
  ed25519Seed: Uint8Array;
  ed25519Public: string;
  x25519Private: Uint8Array;
  x25519Public: string;
}

export function makeTestDevice(deviceId: string = randomUUID(), keyVersion = 1): TestDeviceKeys {
  const ed25519Seed = ed25519.utils.randomSecretKey();
  const x25519Private = x25519.utils.randomSecretKey();
  return {
    deviceId,
    keyVersion,
    ed25519Seed,
    ed25519Public: toBase64Url(ed25519.getPublicKey(ed25519Seed)),
    x25519Private,
    x25519Public: toBase64Url(x25519.getPublicKey(x25519Private))
  };
}

export function signedDeviceBundle(device: TestDeviceKeys, displayName?: string) {
  const base = {
    deviceId: device.deviceId,
    keyVersion: device.keyVersion,
    x25519Public: device.x25519Public,
    ed25519Public: device.ed25519Public
  };
  const bundleSignature = toBase64Url(ed25519.sign(deviceBundleSigningBytes(base), device.ed25519Seed));
  return displayName !== undefined ? { ...base, bundleSignature, displayName } : { ...base, bundleSignature };
}

export function signedAuthProof(device: TestDeviceKeys, challenge: ChallengeWire, purpose: AuthPurpose) {
  const bytes = authProofSigningBytes({
    challengeId: challenge.challengeId,
    challenge: challenge.challenge,
    purpose,
    deviceId: device.deviceId
  });
  return {
    challengeId: challenge.challengeId,
    signature: toBase64Url(ed25519.sign(bytes, device.ed25519Seed))
  };
}

export async function requestChallenge(app: FastifyInstance, purpose: AuthPurpose, ip?: string): Promise<ChallengeWire> {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/auth/challenge',
    ...(ip ? { remoteAddress: ip } : {}),
    payload: { purpose }
  });
  if (res.statusCode !== 201) {
    throw new Error(`challenge failed (${res.statusCode}): ${res.body}`);
  }
  return res.json<ChallengeWire>();
}

export async function registerUser(
  app: FastifyInstance,
  params: { email: string; password: string; displayName: string; device?: TestDeviceKeys; ip?: string }
): Promise<{ device: TestDeviceKeys; tokens: AuthTokensWire }> {
  const device = params.device ?? makeTestDevice();
  const challenge = await requestChallenge(app, 'enroll', params.ip);
  const res = await app.inject({
    method: 'POST',
    url: '/v1/auth/register',
    ...(params.ip ? { remoteAddress: params.ip } : {}),
    payload: {
      email: params.email,
      password: params.password,
      displayName: params.displayName,
      deviceBundle: signedDeviceBundle(device, 'Test Phone'),
      proof: signedAuthProof(device, challenge, 'enroll')
    }
  });
  if (res.statusCode !== 201) {
    throw new Error(`register failed (${res.statusCode}): ${res.body}`);
  }
  return { device, tokens: res.json<AuthTokensWire>() };
}
