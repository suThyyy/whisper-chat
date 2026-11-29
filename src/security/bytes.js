/* eslint-disable no-bitwise */
/*
 * Byte helpers in pure JS (no Buffer, no TextEncoder/TextDecoder) so behaviour is identical on
 * Node (Jest) and Hermes.
 */
import { formatFail } from './errors';

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64URL.length; i += 1) table[B64URL.charCodeAt(i)] = i;
  return table;
})();

export const isBytes = (value) => value instanceof Uint8Array;

export function assertBytes(value, length, name = 'bytes') {
  if (!isBytes(value)) formatFail(`${name} must be a Uint8Array`);
  if (length !== undefined && value.length !== length) {
    formatFail(`${name} must be ${length} bytes`);
  }
  return value;
}

export function concatBytes(...parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i += 1) total += assertBytes(parts[i]).length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i += 1) {
    out.set(parts[i], offset);
    offset += parts[i].length;
  }
  return out;
}

/** Constant-time (for equal lengths) byte comparison. */
export function equalBytes(a, b) {
  if (!isBytes(a) || !isBytes(b) || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function isAllZero(bytes) {
  let acc = 0;
  for (let i = 0; i < bytes.length; i += 1) acc |= bytes[i];
  return acc === 0;
}

/** Best-effort wipe of secret material (JS cannot guarantee no copies remain). */
export function wipe(...arrays) {
  for (let i = 0; i < arrays.length; i += 1) {
    if (isBytes(arrays[i])) arrays[i].fill(0);
  }
}

// ------------------------------------------------------------------ base64url (no padding)

export function toBase64Url(bytes) {
  assertBytes(bytes);
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64URL[(n >> 18) & 63] + B64URL[(n >> 12) & 63] + B64URL[(n >> 6) & 63] + B64URL[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += B64URL[(n >> 18) & 63] + B64URL[(n >> 12) & 63];
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64URL[(n >> 18) & 63] + B64URL[(n >> 12) & 63] + B64URL[(n >> 6) & 63];
  }
  return out;
}

/**
 * Strict base64url decode: URL-safe alphabet only, no padding, no whitespace, canonical
 * (unused trailing bits must be zero), optional exact decoded length.
 */
export function fromBase64Url(text, expectedLength) {
  if (typeof text !== 'string') formatFail('base64url must be a string');
  const len = text.length;
  if (len % 4 === 1) formatFail('invalid base64url length');
  const values = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i);
    const v = c < 128 ? B64URL_LOOKUP[c] : -1;
    if (v < 0) formatFail('invalid base64url character');
    values[i] = v;
  }
  const outLen = Math.floor((len * 3) / 4);
  const out = new Uint8Array(outLen);
  let o = 0;
  let i = 0;
  for (; i + 3 < len; i += 4) {
    const n = (values[i] << 18) | (values[i + 1] << 12) | (values[i + 2] << 6) | values[i + 3];
    out[o] = (n >> 16) & 255;
    out[o + 1] = (n >> 8) & 255;
    out[o + 2] = n & 255;
    o += 3;
  }
  const rest = len - i;
  if (rest === 2) {
    if ((values[i + 1] & 15) !== 0) formatFail('non-canonical base64url');
    out[o] = (values[i] << 2) | (values[i + 1] >> 4);
  } else if (rest === 3) {
    if ((values[i + 2] & 3) !== 0) formatFail('non-canonical base64url');
    const n = (values[i] << 10) | (values[i + 1] << 4) | (values[i + 2] >> 2);
    out[o] = (n >> 8) & 255;
    out[o + 1] = n & 255;
  }
  if (expectedLength !== undefined && out.length !== expectedLength) {
    formatFail('unexpected decoded length');
  }
  return out;
}

// ------------------------------------------------------------------ hex (tests / display)

export function toHex(bytes) {
  assertBytes(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export function fromHex(text) {
  if (typeof text !== 'string' || text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) {
    formatFail('invalid hex');
  }
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(text.substr(i * 2, 2), 16);
  return out;
}

// ------------------------------------------------------------------ UTF-8 (strict)

/** UTF-8 encode; rejects lone surrogates instead of replacing them. */
export function utf8Encode(text) {
  if (typeof text !== 'string') formatFail('expected string');
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) formatFail('lone surrogate');
      cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
      i += 1;
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      formatFail('lone surrogate');
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 63),
        0x80 | ((cp >> 6) & 63),
        0x80 | (cp & 63)
      );
    }
  }
  return Uint8Array.from(out);
}

/** Strict UTF-8 decode: rejects overlong forms, surrogates, > U+10FFFF and truncation. */
export function utf8Decode(bytes) {
  assertBytes(bytes);
  let out = '';
  const chunk = [];
  const flush = () => {
    out += String.fromCharCode.apply(null, chunk);
    chunk.length = 0;
  };
  const cont = (idx) => {
    if (idx >= bytes.length || (bytes[idx] & 0xc0) !== 0x80) formatFail('invalid UTF-8');
    return bytes[idx] & 63;
  };
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    let cp;
    if (b < 0x80) {
      cp = b;
      i += 1;
    } else if (b >= 0xc2 && b <= 0xdf) {
      cp = ((b & 31) << 6) | cont(i + 1);
      i += 2;
    } else if (b >= 0xe0 && b <= 0xef) {
      cp = ((b & 15) << 12) | (cont(i + 1) << 6) | cont(i + 2);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) formatFail('invalid UTF-8');
      i += 3;
    } else if (b >= 0xf0 && b <= 0xf4) {
      cp = ((b & 7) << 18) | (cont(i + 1) << 12) | (cont(i + 2) << 6) | cont(i + 3);
      if (cp < 0x10000 || cp > 0x10ffff) formatFail('invalid UTF-8');
      i += 4;
    } else {
      formatFail('invalid UTF-8');
    }
    if (cp >= 0x10000) {
      const v = cp - 0x10000;
      chunk.push(0xd800 + (v >> 10), 0xdc00 + (v & 1023));
    } else {
      chunk.push(cp);
    }
    if (chunk.length >= 4096) flush();
  }
  flush();
  return out;
}
