/*
 * Thin wrappers over @noble/* (audited, pure JS, works on Hermes and Node).
 * @noble v2 exposes only explicit ".js" subpaths in its package exports, hence the extensions.
 */
/* eslint-disable import/extensions */
import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { x25519, ed25519 } from '@noble/curves/ed25519.js';

import { formatFail } from './errors';
import { isAllZero, assertBytes, concatBytes } from './bytes';

export const KEY_BYTES = 32;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;
export const SALT_BYTES = 32;
export const SIGNATURE_BYTES = 64;

export const sha256Bytes = (data) => sha256(assertBytes(data));
export const sha512Bytes = (data) => sha512(assertBytes(data));

export function hkdfSha256(ikm, salt, info, length) {
  return hkdf(sha256, assertBytes(ikm), assertBytes(salt), assertBytes(info), length);
}

/** AES-256-GCM encrypt with a 16-byte tag. Returns { ciphertext, tag }. */
export function gcmSeal(key, nonce, plaintext, aad) {
  assertBytes(key, KEY_BYTES, 'key');
  assertBytes(nonce, NONCE_BYTES, 'nonce');
  const out = gcm(key, nonce, assertBytes(aad)).encrypt(assertBytes(plaintext));
  return {
    ciphertext: out.slice(0, out.length - TAG_BYTES),
    tag: out.slice(out.length - TAG_BYTES),
  };
}

/** AES-256-GCM decrypt; throws if the tag does not verify. */
export function gcmOpen(key, nonce, ciphertext, tag, aad) {
  assertBytes(key, KEY_BYTES, 'key');
  assertBytes(nonce, NONCE_BYTES, 'nonce');
  assertBytes(tag, TAG_BYTES, 'tag');
  return gcm(key, nonce, assertBytes(aad)).decrypt(concatBytes(assertBytes(ciphertext), tag));
}

export function x25519PublicKey(secretKey) {
  return x25519.getPublicKey(assertBytes(secretKey, KEY_BYTES, 'x25519 secret'));
}

/** X25519 shared secret; rejects an all-zero result (low-order / invalid public key). */
export function x25519SharedSecret(secretKey, publicKey) {
  assertBytes(secretKey, KEY_BYTES, 'x25519 secret');
  assertBytes(publicKey, KEY_BYTES, 'x25519 public');
  const shared = x25519.scalarMult(secretKey, publicKey);
  if (isAllZero(shared)) formatFail('x25519: all-zero shared secret');
  return shared;
}

export function ed25519PublicKey(seed) {
  return ed25519.getPublicKey(assertBytes(seed, KEY_BYTES, 'ed25519 seed'));
}

export function ed25519Sign(message, seed) {
  return ed25519.sign(assertBytes(message), assertBytes(seed, KEY_BYTES, 'ed25519 seed'));
}

/** Strict RFC 8032 verification (zip215 disabled). Never throws; returns boolean. */
export function ed25519Verify(signature, message, publicKey) {
  try {
    if (signature.length !== SIGNATURE_BYTES || publicKey.length !== KEY_BYTES) return false;
    return ed25519.verify(signature, message, publicKey, { zip215: false }) === true;
  } catch (e) {
    return false;
  }
}
