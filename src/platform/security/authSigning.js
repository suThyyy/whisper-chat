import { concatBytes } from '../../security/bytes';
import { utf8Encode, toBase64Url, fromBase64Url, canonicalBytes } from '../../security';
import {
  KEY_BYTES,
  ed25519Sign,
  sha512Bytes,
  ed25519Verify,
  SIGNATURE_BYTES,
} from '../../security/primitives';

export const DOMAIN_DEVICE_BUNDLE = 'whisperchat/device-bundle/v1';
export const DOMAIN_AUTH_PROOF = 'whisperchat/auth-proof/v1';
export const DOMAIN_DEVICE_APPROVAL = 'whisperchat/device-approval/v1';
export const DOMAIN_DEVICE_COMPARE = 'whisperchat/device-compare/v1';

const COMPARE_GROUPS = 6;
const COMPARE_GROUP_BYTES = 5;
const COMPARE_MODULUS = 100000;
const NUL = new Uint8Array([0]);

const domainBytes = (domain, value) =>
  concatBytes(utf8Encode(domain), NUL, canonicalBytes(value));

export const deviceBundleSigningBytes = ({ deviceId, keyVersion, x25519Public, ed25519Public }) =>
  domainBytes(DOMAIN_DEVICE_BUNDLE, { deviceId, keyVersion, x25519Public, ed25519Public });

export const authProofSigningBytes = ({ challengeId, challenge, purpose, deviceId }) =>
  domainBytes(DOMAIN_AUTH_PROOF, { challengeId, challenge, purpose, deviceId });

export const deviceApprovalSigningBytes = ({
  userId,
  approvingDeviceId,
  deviceId,
  keyVersion,
  x25519Public,
  ed25519Public,
}) =>
  domainBytes(DOMAIN_DEVICE_APPROVAL, {
    approvingDeviceId,
    deviceId,
    ed25519Public,
    keyVersion,
    userId,
    x25519Public,
  });

/** Self-signed DeviceBundle for /auth/register and /auth/login. */
export const signDeviceBundle = ({ deviceId, keyVersion, keys, displayName }) => {
  const bundle = {
    deviceId,
    keyVersion,
    x25519Public: toBase64Url(keys.x25519PublicKey),
    ed25519Public: toBase64Url(keys.ed25519PublicKey),
  };
  const signature = ed25519Sign(deviceBundleSigningBytes(bundle), keys.ed25519Seed);

  return {
    ...bundle,
    bundleSignature: toBase64Url(signature),
    ...(displayName ? { displayName } : {}),
  };
};

/** Verify a DeviceBundle's self-signature (strict RFC 8032). Never throws. */
export const verifyDeviceBundleSignature = (bundle) => {
  try {
    if (
      !bundle ||
      typeof bundle !== 'object' ||
      typeof bundle.deviceId !== 'string' ||
      !bundle.deviceId ||
      !Number.isSafeInteger(bundle.keyVersion) ||
      bundle.keyVersion < 1 ||
      typeof bundle.x25519Public !== 'string' ||
      typeof bundle.ed25519Public !== 'string' ||
      typeof bundle.bundleSignature !== 'string'
    ) {
      return false;
    }

    fromBase64Url(bundle.x25519Public, KEY_BYTES);
    const edPub = fromBase64Url(bundle.ed25519Public, KEY_BYTES);
    const sig = fromBase64Url(bundle.bundleSignature, SIGNATURE_BYTES);

    return ed25519Verify(sig, deviceBundleSigningBytes(bundle), edPub);
  } catch (error) {
    return false;
  }
};

/**
 * 30-digit comparison code (6 groups of 5 digits) derived from the public bundle fields.
 * SHA-512(UTF8("whisperchat/device-compare/v1") || 0x00 || UTF8(JCS({deviceId, keyVersion, x25519Public, ed25519Public}))).
 */
export const deviceComparisonCode = (bundle) => {
  if (
    !bundle ||
    typeof bundle !== 'object' ||
    typeof bundle.deviceId !== 'string' ||
    !bundle.deviceId ||
    !Number.isSafeInteger(bundle.keyVersion) ||
    bundle.keyVersion < 1 ||
    typeof bundle.x25519Public !== 'string' ||
    typeof bundle.ed25519Public !== 'string'
  ) {
    throw new Error('Invalid device bundle for comparison code');
  }

  fromBase64Url(bundle.x25519Public, KEY_BYTES);
  fromBase64Url(bundle.ed25519Public, KEY_BYTES);

  const digest = sha512Bytes(
    domainBytes(DOMAIN_DEVICE_COMPARE, {
      deviceId: bundle.deviceId,
      ed25519Public: bundle.ed25519Public,
      keyVersion: bundle.keyVersion,
      x25519Public: bundle.x25519Public,
    })
  );
  const groups = [];

  for (let group = 0; group < COMPARE_GROUPS; group += 1) {
    let value = 0;

    for (let offset = 0; offset < COMPARE_GROUP_BYTES; offset += 1) {
      value = value * 256 + digest[group * COMPARE_GROUP_BYTES + offset];
    }

    groups.push(String(value % COMPARE_MODULUS).padStart(5, '0'));
  }

  return groups.join(' ');
};

/** Approval signature by an existing approved device over the pending device's bundle + userId. */
export const signDeviceApproval = ({ userId, approvingDeviceId, bundle, keys }) => {
  if (
    typeof userId !== 'string' ||
    !userId ||
    typeof approvingDeviceId !== 'string' ||
    !approvingDeviceId ||
    !bundle ||
    typeof bundle.deviceId !== 'string' ||
    !Number.isSafeInteger(bundle.keyVersion) ||
    typeof bundle.x25519Public !== 'string' ||
    typeof bundle.ed25519Public !== 'string' ||
    !keys ||
    !keys.ed25519Seed
  ) {
    throw new Error('Invalid device approval parameters');
  }

  const signature = ed25519Sign(
    deviceApprovalSigningBytes({
      approvingDeviceId,
      deviceId: bundle.deviceId,
      ed25519Public: bundle.ed25519Public,
      keyVersion: bundle.keyVersion,
      userId,
      x25519Public: bundle.x25519Public,
    }),
    keys.ed25519Seed
  );

  return toBase64Url(signature);
};

/** DeviceProof over a one-use challenge; `purpose` must be the one the challenge was requested for. */
export const signAuthProof = ({ challenge, purpose, deviceId, keys }) => {
  const signature = ed25519Sign(
    authProofSigningBytes({
      challengeId: challenge.challengeId,
      challenge: challenge.challenge,
      purpose,
      deviceId,
    }),
    keys.ed25519Seed
  );

  return { challengeId: challenge.challengeId, signature: toBase64Url(signature) };
};
