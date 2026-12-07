const authVector = require('../../server/test/fixtures/auth-signing.vector.json');
const deviceApprovalVector = require('../../server/test/fixtures/device-approval.vector.json');
const { generateDeviceKeys, fromBase64Url, toBase64Url } = require('../../src/security');
const {
  authProofSigningBytes,
  deviceApprovalSigningBytes,
  deviceBundleSigningBytes,
  deviceComparisonCode,
  signAuthProof,
  signDeviceApproval,
  signDeviceBundle,
  verifyDeviceBundleSignature,
} = require('../../src/platform/security/authSigning');
const { bundleBytes, proofBytes, verifySignature } = require('./auth-gateway');

const DEVICE_ID = '33333333-3333-4333-8333-333333333333';
const CHALLENGE = {
  challenge: 'Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4',
  challengeId: '44444444-4444-4444-8444-444444444444',
};

const text = (bytes) => Buffer.from(bytes).toString('utf8');

describe('device bundle and auth proof signing bytes', () => {
  it('builds domain || 0x00 || JCS for the bundle (sorted keys, no extra fields)', () => {
    const bytes = deviceBundleSigningBytes({
      bundleSignature: 'ignored',
      deviceId: DEVICE_ID,
      ed25519Public: 'ED',
      keyVersion: 1,
      userId: 'ignored',
      x25519Public: 'X2',
    });

    expect(text(bytes)).toBe(
      `whisperchat/device-bundle/v1\u0000{"deviceId":"${DEVICE_ID}","ed25519Public":"ED","keyVersion":1,"x25519Public":"X2"}`
    );
  });

  it('builds domain || 0x00 || JCS for the proof (sorted keys)', () => {
    const bytes = authProofSigningBytes({
      ...CHALLENGE,
      deviceId: DEVICE_ID,
      expiresAt: 5,
      purpose: 'login',
    });

    expect(text(bytes)).toBe(
      `whisperchat/auth-proof/v1\u0000{"challenge":"${CHALLENGE.challenge}","challengeId":"${CHALLENGE.challengeId}","deviceId":"${DEVICE_ID}","purpose":"login"}`
    );
  });

  it('signs a bundle that an independent verifier accepts, and does not sign displayName', () => {
    const keys = generateDeviceKeys();
    const bundle = signDeviceBundle({
      deviceId: DEVICE_ID,
      displayName: 'Pixel',
      keyVersion: 1,
      keys,
    });

    expect(Object.keys(bundle).sort()).toEqual([
      'bundleSignature',
      'deviceId',
      'displayName',
      'ed25519Public',
      'keyVersion',
      'x25519Public',
    ]);
    expect(bundle.x25519Public).toBe(toBase64Url(keys.x25519PublicKey));
    expect(bundle.ed25519Public).toBe(toBase64Url(keys.ed25519PublicKey));
    expect(verifySignature(bundle.bundleSignature, bundleBytes(bundle), bundle.ed25519Public)).toBe(
      true
    );
  });

  it('signs a proof bound to challenge, purpose and device', () => {
    const keys = generateDeviceKeys();
    const proof = signAuthProof({ challenge: CHALLENGE, deviceId: DEVICE_ID, keys, purpose: 'refresh' });
    const publicKey = toBase64Url(keys.ed25519PublicKey);
    const signed = { ...CHALLENGE, deviceId: DEVICE_ID, purpose: 'refresh' };

    expect(Object.keys(proof).sort()).toEqual(['challengeId', 'signature']);
    expect(verifySignature(proof.signature, proofBytes(signed), publicKey)).toBe(true);
    expect(verifySignature(proof.signature, proofBytes({ ...signed, purpose: 'login' }), publicKey)).toBe(
      false
    );
    expect(
      verifySignature(proof.signature, proofBytes({ ...signed, deviceId: CHALLENGE.challengeId }), publicKey)
    ).toBe(false);
  });
});

it('matches server/test/fixtures/auth-signing.vector.json', () => {
  const keys = {
    ed25519PublicKey: fromBase64Url(authVector.keys.ed25519Public, 32),
    ed25519Seed: fromBase64Url(authVector.keys.ed25519Seed, 32),
    x25519PublicKey: fromBase64Url(authVector.keys.x25519Public, 32),
  };

  const bundleBytesActual = deviceBundleSigningBytes(authVector.deviceBundle.input);
  expect(Buffer.from(bundleBytesActual).toString('hex')).toBe(
    authVector.deviceBundle.signingBytesHex
  );

  const signedBundle = signDeviceBundle({
    deviceId: authVector.deviceBundle.input.deviceId,
    keyVersion: authVector.deviceBundle.input.keyVersion,
    keys,
  });
  expect(signedBundle.bundleSignature).toBe(authVector.deviceBundle.bundleSignature);
  expect(verifyDeviceBundleSignature(signedBundle)).toBe(true);

  const proofBytesActual = authProofSigningBytes(authVector.authProof.input);
  expect(Buffer.from(proofBytesActual).toString('hex')).toBe(authVector.authProof.signingBytesHex);

  const signedProof = signAuthProof({
    challenge: {
      challenge: authVector.authProof.input.challenge,
      challengeId: authVector.authProof.input.challengeId,
    },
    deviceId: authVector.authProof.input.deviceId,
    keys,
    purpose: authVector.authProof.input.purpose,
  });
  expect(signedProof.signature).toBe(authVector.authProof.signature);
});

it('matches server/test/fixtures/device-approval.vector.json and formats 30-digit comparison codes', () => {
  const keys = {
    ed25519PublicKey: fromBase64Url(deviceApprovalVector.keys.ed25519Public, 32),
    ed25519Seed: fromBase64Url(deviceApprovalVector.keys.ed25519Seed, 32),
  };

  const actualBytes = deviceApprovalSigningBytes(deviceApprovalVector.input);
  expect(Buffer.from(actualBytes).toString('hex')).toBe(deviceApprovalVector.signingBytesHex);

  const signature = signDeviceApproval({
    approvingDeviceId: deviceApprovalVector.input.approvingDeviceId,
    bundle: {
      deviceId: deviceApprovalVector.input.deviceId,
      ed25519Public: deviceApprovalVector.input.ed25519Public,
      keyVersion: deviceApprovalVector.input.keyVersion,
      x25519Public: deviceApprovalVector.input.x25519Public,
    },
    keys,
    userId: deviceApprovalVector.input.userId,
  });
  expect(signature).toBe(deviceApprovalVector.signature);
  expect(
    verifySignature(
      signature,
      Buffer.from(deviceApprovalVector.signingBytesHex, 'hex'),
      deviceApprovalVector.keys.ed25519Public
    )
  ).toBe(true);

  const code = deviceComparisonCode(deviceApprovalVector.input);
  expect(code).toMatch(/^\d{5}( \d{5}){5}$/);
});
