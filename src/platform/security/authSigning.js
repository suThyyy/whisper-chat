import { concatBytes } from '../../security/bytes';
import { ed25519Sign } from '../../security/primitives';
import { utf8Encode, toBase64Url, canonicalBytes } from '../../security';

export const DOMAIN_DEVICE_BUNDLE = 'whisperchat/device-bundle/v1';
export const DOMAIN_AUTH_PROOF = 'whisperchat/auth-proof/v1';

const NUL = new Uint8Array([0]);

const domainBytes = (domain, value) =>
  concatBytes(utf8Encode(domain), NUL, canonicalBytes(value));

export const deviceBundleSigningBytes = ({ deviceId, keyVersion, x25519Public, ed25519Public }) =>
  domainBytes(DOMAIN_DEVICE_BUNDLE, { deviceId, keyVersion, x25519Public, ed25519Public });

export const authProofSigningBytes = ({ challengeId, challenge, purpose, deviceId }) =>
  domainBytes(DOMAIN_AUTH_PROOF, { challengeId, challenge, purpose, deviceId });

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
