/*
 * Lát 2 session adapter: the ONLY place the chat stack gets the access token, the device
 * identity (uid, deviceId, keyVersion, device keys) and the 32-byte local storage key.
 *
 * Auth, enrollment and the secure store belong to the auth/devices module. That module plugs in
 * here with `setL2SessionProvider(provider)` once the user is signed in and the device is
 * enrolled, and calls `clearL2SessionProvider()` on logout. Until then a dev fixture provider
 * (in-memory keys, token from EXPO_PUBLIC_WC_DEV_ACCESS_TOKEN) can be enabled explicitly with
 * `enableDevL2Session()`; it is never picked silently.
 *
 * Provider interface (all may be async):
 *   getApiBaseUrl()      -> 'https://host:8443/v1'
 *   getSocketUrl()       -> 'https://host:8443'
 *   getAccessToken()     -> string | null
 *   getDeviceIdentity()  -> {userId, deviceId, keyVersion, keys, displayName?}
 *   getLocalStorageKey() -> Uint8Array(32), the at-rest key for the outbox/cache
 *
 * Nothing here logs tokens, keys or identities.
 */
import { secureRandomBytes, generateDeviceKeys } from '../security';

const listeners = new Set();
let provider = null;
let generation = 0;

const notify = () => {
  listeners.forEach((listener) => {
    try {
      listener({ generation, ready: Boolean(provider) });
    } catch (error) {
      // a listener failure must not break the others
    }
  });
};

const requireFunction = (candidate, name) => {
  if (!candidate || typeof candidate[name] !== 'function') {
    throw new Error(`L2 session provider requires ${name}()`);
  }
};

export const setL2SessionProvider = (next) => {
  [
    'getApiBaseUrl',
    'getSocketUrl',
    'getAccessToken',
    'getDeviceIdentity',
    'getLocalStorageKey',
  ].forEach((name) => requireFunction(next, name));
  provider = next;
  generation += 1;
  notify();
};

export const clearL2SessionProvider = () => {
  provider = null;
  generation += 1;
  notify();
};

export const hasL2Session = () => Boolean(provider);

/** Bumped on every provider change; runtimes built for an older generation must be dropped. */
export const getL2SessionGeneration = () => generation;

export const subscribeL2Session = (listener) => {
  listeners.add(listener);

  return () => listeners.delete(listener);
};

const requireProvider = () => {
  if (!provider) {
    const error = new Error('Secure session is not ready');
    error.code = 'L2_SESSION_UNAVAILABLE';
    throw error;
  }

  return provider;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const validateIdentity = (identity) => {
  if (
    !identity ||
    !UUID_PATTERN.test(identity.userId) ||
    !UUID_PATTERN.test(identity.deviceId) ||
    !Number.isSafeInteger(identity.keyVersion) ||
    identity.keyVersion < 1 ||
    !identity.keys
  ) {
    const error = new Error('Device identity is incomplete');
    error.code = 'L2_SESSION_UNAVAILABLE';
    throw error;
  }

  return identity;
};

export const l2Session = {
  getAccessToken: async () => requireProvider().getAccessToken(),
  getApiBaseUrl: async () => requireProvider().getApiBaseUrl(),
  getDeviceIdentity: async () => validateIdentity(await requireProvider().getDeviceIdentity()),
  getLocalStorageKey: async () => requireProvider().getLocalStorageKey(),
  getSocketUrl: async () => requireProvider().getSocketUrl(),
};

/** Lowercase RFC 4122 v4 UUID from the CSPRNG (used for messageId). */
export const randomUuid = () => {
  const bytes = secureRandomBytes(16);
  /* eslint-disable no-bitwise */
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  /* eslint-enable no-bitwise */
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/**
 * DEV ONLY fixture: random in-memory device keys and ids, token from
 * EXPO_PUBLIC_WC_DEV_ACCESS_TOKEN. It cannot talk to a real gateway unless that token belongs to
 * a device enrolled with these keys, so it is only useful for UI work and tests.
 */
export const createDevL2SessionProvider = ({
  host = process.env.EXPO_PUBLIC_GATEWAY_HOST || '10.0.2.2',
  accessToken = process.env.EXPO_PUBLIC_WC_DEV_ACCESS_TOKEN || null,
  identity,
} = {}) => {
  const devIdentity = identity || {
    deviceId: randomUuid(),
    displayName: 'Dev device',
    keyVersion: 1,
    keys: generateDeviceKeys(),
    userId: randomUuid(),
  };
  const storageKey = secureRandomBytes(32);

  return {
    getAccessToken: async () => accessToken,
    getApiBaseUrl: async () => `https://${host}:8443/v1`,
    getDeviceIdentity: async () => devIdentity,
    getLocalStorageKey: async () => storageKey,
    getSocketUrl: async () => `https://${host}:8443`,
  };
};

export const enableDevL2Session = (options) => {
  setL2SessionProvider(createDevL2SessionProvider(options));
};
