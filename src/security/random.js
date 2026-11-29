/*
 * Secure randomness. Uses globalThis.crypto.getRandomValues only:
 *   - Hermes/React Native: provided by `react-native-get-random-values` (imported first in
 *     src/App.js).
 *   - Node/Jest: WebCrypto global.
 * Never falls back to Math.random.
 */
import { E2EEInputError } from './errors';

const MAX_CHUNK = 65536; // WebCrypto quota per call

export function secureRandomBytes(length) {
  if (!Number.isSafeInteger(length) || length < 0) throw new E2EEInputError('invalid length');
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== 'function') {
    throw new Error('Secure random number generator unavailable');
  }
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += MAX_CHUNK) {
    c.getRandomValues(out.subarray(i, Math.min(length, i + MAX_CHUNK)));
  }
  return out;
}

/**
 * Resolve the randomness source. `options.randomBytes` exists only so tests can produce fixed
 * golden vectors; production callers must not pass it.
 */
export function resolveRandom(options) {
  const fn = options && options.randomBytes;
  if (!fn) return secureRandomBytes;
  if (typeof fn !== 'function') throw new E2EEInputError('randomBytes must be a function');
  return (length) => {
    const out = fn(length);
    if (!(out instanceof Uint8Array) || out.length !== length) {
      throw new E2EEInputError('randomBytes returned wrong length');
    }
    return out;
  };
}
