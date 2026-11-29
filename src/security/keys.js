/*
 * Device identity keys: one X25519 key (key agreement) and one INDEPENDENT Ed25519 seed
 * (signatures). The two are generated from separate random draws; no key-type conversion.
 */
import { resolveRandom } from './random';
import { E2EEInputError } from './errors';
import { toBase64Url, assertBytes, fromBase64Url } from './bytes';
import { expectInt, expectUuid, expectExactKeys } from './validate';
import { KEY_BYTES, x25519PublicKey, ed25519PublicKey } from './primitives';

const SECRETS_FORMAT = 'wc-device-secrets-v1';

function fromSecrets(x25519SecretKey, ed25519Seed) {
  return {
    x25519SecretKey,
    x25519PublicKey: x25519PublicKey(x25519SecretKey),
    ed25519Seed,
    ed25519PublicKey: ed25519PublicKey(ed25519Seed),
  };
}

/**
 * Generate a new device key set.
 * @returns {{x25519SecretKey:Uint8Array,x25519PublicKey:Uint8Array,ed25519Seed:Uint8Array,ed25519PublicKey:Uint8Array}}
 */
export function generateDeviceKeys(options) {
  const random = resolveRandom(options);
  return fromSecrets(random(KEY_BYTES), random(KEY_BYTES));
}

/** Rebuild a key set (incl. public keys) from its two secrets. */
export function deviceKeysFromSecrets({ x25519SecretKey, ed25519Seed }) {
  try {
    assertBytes(x25519SecretKey, KEY_BYTES);
    assertBytes(ed25519Seed, KEY_BYTES);
  } catch (e) {
    throw new E2EEInputError('device secrets must be two 32-byte Uint8Arrays');
  }
  return fromSecrets(Uint8Array.from(x25519SecretKey), Uint8Array.from(ed25519Seed));
}

/** Serialize secrets for the platform secure store (Keystore-backed storage is caller's job). */
export function exportDeviceSecrets(keys) {
  return {
    format: SECRETS_FORMAT,
    x25519SecretKey: toBase64Url(keys.x25519SecretKey),
    ed25519Seed: toBase64Url(keys.ed25519Seed),
  };
}

export function importDeviceSecrets(obj) {
  try {
    expectExactKeys(obj, ['format', 'x25519SecretKey', 'ed25519Seed'], 'secrets');
    if (obj.format !== SECRETS_FORMAT) throw new Error('format');
    return deviceKeysFromSecrets({
      x25519SecretKey: fromBase64Url(obj.x25519SecretKey, KEY_BYTES),
      ed25519Seed: fromBase64Url(obj.ed25519Seed, KEY_BYTES),
    });
  } catch (e) {
    throw new E2EEInputError('invalid device secrets');
  }
}

/**
 * Public device bundle == roster entry shape:
 * {userId, deviceId, keyVersion, x25519Public, ed25519Public} (keys base64url).
 */
export function makePublicBundle({ userId, deviceId, keyVersion, keys }) {
  try {
    expectUuid(userId, 'userId');
    expectUuid(deviceId, 'deviceId');
    expectInt(keyVersion, 1, 'keyVersion');
  } catch (e) {
    throw new E2EEInputError(e.message);
  }
  return {
    userId,
    deviceId,
    keyVersion,
    x25519Public: toBase64Url(keys.x25519PublicKey),
    ed25519Public: toBase64Url(keys.ed25519PublicKey),
  };
}
