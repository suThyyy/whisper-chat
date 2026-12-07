/*
 * Standalone Signal Double Ratchet PoC (pure JS + @noble/*).
 * NOT audited; NOT integrated into the WhisperChat app or server contract.
 * Reference: Signal Double Ratchet specification (Perrin & Marlinspike, 2016).
 */
import { randomBytes } from 'node:crypto';
import { gcm } from '@noble/ciphers/aes.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const DEFAULT_MAX_SKIP = 50;
export const DEFAULT_MAX_SKIPPED_KEYS = 200;

const KEY_LEN = 32;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const RK_INFO = new TextEncoder().encode('WhisperRatchet-PoC-RK-v1');
const MSG_INFO = new TextEncoder().encode('WhisperRatchet-PoC-Msg-v1');
const ZERO_SALT = new Uint8Array(KEY_LEN);
const CK_MK_CONST = new Uint8Array([0x01]);
const CK_NEXT_CONST = new Uint8Array([0x02]);

export class RatchetError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RatchetError';
    this.code = code;
  }
}

function zeroize(buf) {
  if (buf instanceof Uint8Array) {
    buf.fill(0);
  }
}

function cloneBytes(buf) {
  return buf ? new Uint8Array(buf) : null;
}

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

function isAllZero(buf) {
  let acc = 0;
  for (let i = 0; i < buf.length; i += 1) acc |= buf[i];
  return acc === 0;
}

function toHex(buf) {
  return Buffer.from(buf).toString('hex');
}

function concatBytes(...parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32be(n) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, false);
  return out;
}

function serializeHeader(header) {
  if (
    !header ||
    !(header.dh instanceof Uint8Array) ||
    header.dh.length !== KEY_LEN ||
    !Number.isInteger(header.pn) ||
    header.pn < 0 ||
    !Number.isInteger(header.n) ||
    header.n < 0
  ) {
    throw new RatchetError('INVALID_HEADER', 'Invalid Double Ratchet header');
  }
  return concatBytes(header.dh, u32be(header.pn), u32be(header.n));
}

function buildAssociatedData(ad, headerBytes) {
  const adBytes = ad instanceof Uint8Array ? ad : new TextEncoder().encode(String(ad ?? ''));
  return concatBytes(u32be(adBytes.length), adBytes, headerBytes);
}

export function generateDhKeyPair() {
  const privateKey = new Uint8Array(randomBytes(KEY_LEN));
  const publicKey = x25519.getPublicKey(privateKey);
  return { privateKey, publicKey };
}

function dh(keyPair, peerPublicKey) {
  if (!(peerPublicKey instanceof Uint8Array) || peerPublicKey.length !== KEY_LEN) {
    throw new RatchetError('INVALID_DH_KEY', 'DH public key must be 32 bytes');
  }
  const shared = x25519.scalarMult(keyPair.privateKey, peerPublicKey);
  if (isAllZero(shared)) {
    throw new RatchetError('INVALID_DH_KEY', 'Rejected low-order X25519 public key');
  }
  return shared;
}

function kdfRk(rk, dhOut) {
  const okm = hkdf(sha256, dhOut, rk, RK_INFO, 64);
  const nextRk = okm.slice(0, 32);
  const nextCk = okm.slice(32, 64);
  zeroize(okm);
  return [nextRk, nextCk];
}

function kdfCk(ck) {
  const nextCk = hmac(sha256, ck, CK_NEXT_CONST);
  const mk = hmac(sha256, ck, CK_MK_CONST);
  return [nextCk, mk];
}

function aeadEncrypt(mk, plaintext, aad) {
  const pt = plaintext instanceof Uint8Array ? plaintext : new TextEncoder().encode(String(plaintext));
  const okm = hkdf(sha256, mk, ZERO_SALT, MSG_INFO, KEY_LEN + NONCE_LEN);
  const key = okm.slice(0, KEY_LEN);
  const nonce = okm.slice(KEY_LEN, KEY_LEN + NONCE_LEN);
  try {
    const sealed = gcm(key, nonce, aad).encrypt(pt);
    return {
      ciphertext: sealed.slice(0, sealed.length - TAG_LEN),
      tag: sealed.slice(sealed.length - TAG_LEN),
    };
  } finally {
    zeroize(okm);
    zeroize(key);
    zeroize(nonce);
  }
}

function aeadDecrypt(mk, ciphertext, tag, aad) {
  if (!(ciphertext instanceof Uint8Array) || !(tag instanceof Uint8Array) || tag.length !== TAG_LEN) {
    throw new RatchetError('DECRYPT_FAILED', 'Invalid ciphertext or tag');
  }
  const okm = hkdf(sha256, mk, ZERO_SALT, MSG_INFO, KEY_LEN + NONCE_LEN);
  const key = okm.slice(0, KEY_LEN);
  const nonce = okm.slice(KEY_LEN, KEY_LEN + NONCE_LEN);
  try {
    return gcm(key, nonce, aad).decrypt(concatBytes(ciphertext, tag));
  } catch {
    throw new RatchetError('DECRYPT_FAILED', 'Message authentication failed');
  } finally {
    zeroize(okm);
    zeroize(key);
    zeroize(nonce);
  }
}

export function initAlice(sharedSecret, bobDhPublicKey, options = {}) {
  if (!(sharedSecret instanceof Uint8Array) || sharedSecret.length !== KEY_LEN) {
    throw new RatchetError('INVALID_INPUT', 'sharedSecret must be 32 bytes');
  }
  const dhs = generateDhKeyPair();
  const dhr = cloneBytes(bobDhPublicKey);
  const dhOut = dh(dhs, dhr);
  const [rk, cks] = kdfRk(sharedSecret, dhOut);
  zeroize(dhOut);

  return {
    DHs: dhs,
    DHr: dhr,
    RK: rk,
    CKs: cks,
    CKr: null,
    Ns: 0,
    Nr: 0,
    PN: 0,
    MKSKIPPED: new Map(),
    maxSkip: options.maxSkip ?? DEFAULT_MAX_SKIP,
    maxSkippedKeys: options.maxSkippedKeys ?? DEFAULT_MAX_SKIPPED_KEYS,
  };
}

export function initBob(sharedSecret, bobDhKeyPair, options = {}) {
  if (!(sharedSecret instanceof Uint8Array) || sharedSecret.length !== KEY_LEN) {
    throw new RatchetError('INVALID_INPUT', 'sharedSecret must be 32 bytes');
  }
  if (!bobDhKeyPair?.privateKey || !bobDhKeyPair?.publicKey) {
    throw new RatchetError('INVALID_INPUT', 'bobDhKeyPair is required');
  }
  return {
    DHs: {
      privateKey: cloneBytes(bobDhKeyPair.privateKey),
      publicKey: cloneBytes(bobDhKeyPair.publicKey),
    },
    DHr: null,
    RK: cloneBytes(sharedSecret),
    CKs: null,
    CKr: null,
    Ns: 0,
    Nr: 0,
    PN: 0,
    MKSKIPPED: new Map(),
    maxSkip: options.maxSkip ?? DEFAULT_MAX_SKIP,
    maxSkippedKeys: options.maxSkippedKeys ?? DEFAULT_MAX_SKIPPED_KEYS,
  };
}

export function exportStateSnapshot(state) {
  const skipped = new Map();
  for (const [k, v] of state.MKSKIPPED.entries()) {
    skipped.set(k, cloneBytes(v));
  }
  return {
    DHs: {
      privateKey: cloneBytes(state.DHs.privateKey),
      publicKey: cloneBytes(state.DHs.publicKey),
    },
    DHr: cloneBytes(state.DHr),
    RK: cloneBytes(state.RK),
    CKs: cloneBytes(state.CKs),
    CKr: cloneBytes(state.CKr),
    Ns: state.Ns,
    Nr: state.Nr,
    PN: state.PN,
    MKSKIPPED: skipped,
    maxSkip: state.maxSkip,
    maxSkippedKeys: state.maxSkippedKeys,
  };
}

function zeroizeState(state) {
  zeroize(state.DHs.privateKey);
  zeroize(state.RK);
  zeroize(state.CKs);
  zeroize(state.CKr);
  for (const mk of state.MKSKIPPED.values()) zeroize(mk);
  state.MKSKIPPED.clear();
}

function commitStaging(target, staging) {
  // Zeroize superseded secret bytes on the real state before swapping.
  if (target.DHs.privateKey !== staging.DHs.privateKey && !bytesEqual(target.DHs.privateKey, staging.DHs.privateKey)) {
    zeroize(target.DHs.privateKey);
  }
  if (target.RK && !bytesEqual(target.RK, staging.RK)) zeroize(target.RK);
  if (target.CKs && (!staging.CKs || !bytesEqual(target.CKs, staging.CKs))) zeroize(target.CKs);
  if (target.CKr && (!staging.CKr || !bytesEqual(target.CKr, staging.CKr))) zeroize(target.CKr);

  target.DHs = staging.DHs;
  target.DHr = staging.DHr;
  target.RK = staging.RK;
  target.CKs = staging.CKs;
  target.CKr = staging.CKr;
  target.Ns = staging.Ns;
  target.Nr = staging.Nr;
  target.PN = staging.PN;
  target.MKSKIPPED = staging.MKSKIPPED;
}

export function ratchetEncrypt(state, plaintext, ad = new Uint8Array(0)) {
  if (!state.CKs) {
    throw new RatchetError('NOT_INITIALIZED', 'Sending chain key is not initialized');
  }
  const [nextCk, mk] = kdfCk(state.CKs);
  zeroize(state.CKs);
  state.CKs = nextCk;

  const header = {
    dh: cloneBytes(state.DHs.publicKey),
    pn: state.PN,
    n: state.Ns,
  };
  state.Ns += 1;

  try {
    const aad = buildAssociatedData(ad, serializeHeader(header));
    const { ciphertext, tag } = aeadEncrypt(mk, plaintext, aad);
    return { header, ciphertext, tag };
  } finally {
    zeroize(mk);
  }
}

function skipMessageKeys(staging, until) {
  if (staging.Nr + staging.maxSkip < until) {
    throw new RatchetError('MAX_SKIP_EXCEEDED', `Skipped message count exceeds MAX_SKIP (${staging.maxSkip})`);
  }
  if (staging.CKr !== null) {
    while (staging.Nr < until) {
      if (staging.MKSKIPPED.size >= staging.maxSkippedKeys) {
        throw new RatchetError('MAX_SKIP_EXCEEDED', 'Skipped key storage limit reached');
      }
      const [nextCk, mk] = kdfCk(staging.CKr);
      zeroize(staging.CKr);
      staging.CKr = nextCk;
      const mapKey = `${toHex(staging.DHr)}:${staging.Nr}`;
      staging.MKSKIPPED.set(mapKey, mk);
      staging.Nr += 1;
    }
  }
}

function dhRatchetStep(staging, headerDh) {
  staging.PN = staging.Ns;
  staging.Ns = 0;
  staging.Nr = 0;
  staging.DHr = cloneBytes(headerDh);

  const dhIn1 = dh(staging.DHs, staging.DHr);
  const [rk1, ckr] = kdfRk(staging.RK, dhIn1);
  zeroize(dhIn1);
  zeroize(staging.RK);
  zeroize(staging.CKr);
  staging.RK = rk1;
  staging.CKr = ckr;

  const nextDhs = generateDhKeyPair();
  const dhIn2 = dh(nextDhs, staging.DHr);
  const [rk2, cks] = kdfRk(staging.RK, dhIn2);
  zeroize(dhIn2);
  zeroize(staging.RK);
  zeroize(staging.CKs);
  zeroize(staging.DHs.privateKey);
  staging.DHs = nextDhs;
  staging.RK = rk2;
  staging.CKs = cks;
}

/**
 * Atomic fail-closed decrypt: if authentication fails (or MAX_SKIP / header validation fails),
 * `state` is left completely untouched.
 */
export function ratchetDecrypt(state, message, ad = new Uint8Array(0)) {
  if (!message || !message.header) {
    throw new RatchetError('INVALID_MESSAGE', 'Missing message or header');
  }
  const { header, ciphertext, tag } = message;
  const headerBytes = serializeHeader(header);
  const aad = buildAssociatedData(ad, headerBytes);

  const skippedKeyId = `${toHex(header.dh)}:${header.n}`;
  const cachedMk = state.MKSKIPPED.get(skippedKeyId);
  if (cachedMk) {
    const plaintext = aeadDecrypt(cachedMk, ciphertext, tag, aad);
    state.MKSKIPPED.delete(skippedKeyId);
    zeroize(cachedMk);
    return plaintext;
  }

  // Work on an isolated copy so rejected messages never mutate or corrupt `state`.
  const staging = exportStateSnapshot(state);
  let mk = null;
  try {
    const isNewDh = !staging.DHr || !bytesEqual(header.dh, staging.DHr);
    if (isNewDh) {
      skipMessageKeys(staging, header.pn);
      dhRatchetStep(staging, header.dh);
    }
    skipMessageKeys(staging, header.n);

    if (!staging.CKr) {
      throw new RatchetError('DECRYPT_FAILED', 'Receiving chain is not initialized');
    }
    const [nextCk, derivedMk] = kdfCk(staging.CKr);
    zeroize(staging.CKr);
    staging.CKr = nextCk;
    staging.Nr += 1;
    mk = derivedMk;

    const plaintext = aeadDecrypt(mk, ciphertext, tag, aad);
    commitStaging(state, staging);
    return plaintext;
  } catch (err) {
    zeroizeState(staging);
    throw err;
  } finally {
    zeroize(mk);
  }
}
