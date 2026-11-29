/*
 * Server-side encoding helpers for wc-e2ee-v1 (plan section 5):
 * RFC 8785 JCS, a strict JSON parser and strict base64url without padding.
 *
 * This is an independent server implementation. It must stay byte-compatible with the
 * client core; tests/security/vectors.json is the shared reference.
 */

export class FormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FormatError';
  }
}

export function formatFail(message: string): never {
  throw new FormatError(message);
}

const MAX_DEPTH = 64;

// ------------------------------------------------------------------ base64url

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

/** Base64url without padding. */
export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

/**
 * Strict base64url decode: URL-safe alphabet, no padding or whitespace, canonical trailing
 * bits, optional exact decoded length.
 */
export function fromBase64Url(text: unknown, expectedLength?: number): Uint8Array {
  if (typeof text !== 'string' || !B64URL_RE.test(text) || text.length % 4 === 1) {
    formatFail('invalid base64url');
  }
  const buf = Buffer.from(text, 'base64url');
  if (buf.toString('base64url') !== text) formatFail('non-canonical base64url');
  if (expectedLength !== undefined && buf.length !== expectedLength) {
    formatFail('unexpected decoded length');
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function utf8Encode(text: string): Uint8Array {
  // Lone surrogates are rejected by canonicalize/parseStrictJson before reaching here.
  return new Uint8Array(Buffer.from(text, 'utf8'));
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// ------------------------------------------------------------------ JCS (RFC 8785)

const SHORT_ESCAPES: Record<number, string> = {
  8: '\\b',
  9: '\\t',
  10: '\\n',
  12: '\\f',
  13: '\\r',
  34: '\\"',
  92: '\\\\'
};

function serializeString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    const short = SHORT_ESCAPES[c];
    if (short) {
      out += short;
    } else if (c < 0x20) {
      out += `\\u${c.toString(16).padStart(4, '0')}`;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) formatFail('JCS: lone surrogate');
      out += s.slice(i, i + 2);
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      formatFail('JCS: lone surrogate');
    } else {
      out += s[i];
    }
  }
  return `${out}"`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function serialize(value: unknown, depth: number): string {
  if (depth > MAX_DEPTH) formatFail('JCS: nesting too deep');
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) formatFail('JCS: non-finite number');
    return value === 0 ? '0' : String(value);
  }
  if (typeof value === 'string') return serializeString(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => serialize(item, depth + 1)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    // Default sort compares UTF-16 code units, as RFC 8785 section 3.2.3 requires.
    const keys = Object.keys(value).sort();
    const parts = keys.map((key) => {
      const item = value[key];
      if (item === undefined) formatFail('JCS: undefined value');
      return `${serializeString(key)}:${serialize(item, depth + 1)}`;
    });
    return `{${parts.join(',')}}`;
  }
  return formatFail(`JCS: unsupported type ${typeof value}`);
}

export function canonicalize(value: unknown): string {
  return serialize(value, 0);
}

export function canonicalBytes(value: unknown): Uint8Array {
  return utf8Encode(canonicalize(value));
}

// ------------------------------------------------------------------ strict JSON parser

const NUMBER_RE = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/;
const HEX4_RE = /^[0-9a-fA-F]{4}$/;
const SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t'
};

/**
 * RFC 8259 parser that rejects duplicate keys, lone surrogates, non-finite numbers, a BOM,
 * trailing data and nesting deeper than 64 levels.
 */
export function parseStrictJson(text: string, maxLength = 256 * 1024): unknown {
  if (typeof text !== 'string') formatFail('JSON: expected string');
  if (text.length > maxLength) formatFail('JSON: input too large');
  let pos = 0;
  const n = text.length;

  const skipWs = (): void => {
    while (pos < n) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos += 1;
      else break;
    }
  };

  const checkSurrogates = (s: string): void => {
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (d < 0xdc00 || d > 0xdfff) formatFail('JSON: lone surrogate');
        i += 1;
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        formatFail('JSON: lone surrogate');
      }
    }
  };

  const parseString = (): string => {
    pos += 1;
    let out = '';
    let start = pos;
    for (;;) {
      if (pos >= n) formatFail('JSON: unterminated string');
      const c = text.charCodeAt(pos);
      if (c === 0x22) {
        out += text.slice(start, pos);
        pos += 1;
        break;
      }
      if (c < 0x20) formatFail('JSON: control character in string');
      if (c === 0x5c) {
        out += text.slice(start, pos);
        const e = text[pos + 1] ?? '';
        pos += 2;
        const simple = SIMPLE_ESCAPES[e];
        if (simple !== undefined) {
          out += simple;
        } else if (e === 'u') {
          const hex = text.slice(pos, pos + 4);
          if (!HEX4_RE.test(hex)) formatFail('JSON: bad unicode escape');
          out += String.fromCharCode(Number.parseInt(hex, 16));
          pos += 4;
        } else {
          formatFail('JSON: bad escape');
        }
        start = pos;
      } else {
        pos += 1;
      }
    }
    checkSurrogates(out);
    return out;
  };

  const parseValue = (depth: number): unknown => {
    if (depth > MAX_DEPTH) formatFail('JSON: nesting too deep');
    skipWs();
    if (pos >= n) formatFail('JSON: unexpected end');
    const ch = text[pos];
    if (ch === '{') {
      pos += 1;
      const obj: Record<string, unknown> = {};
      skipWs();
      if (text[pos] === '}') {
        pos += 1;
        return obj;
      }
      for (;;) {
        skipWs();
        if (text[pos] !== '"') formatFail('JSON: expected key');
        const key = parseString();
        if (Object.prototype.hasOwnProperty.call(obj, key)) formatFail('JSON: duplicate key');
        skipWs();
        if (text[pos] !== ':') formatFail('JSON: expected colon');
        pos += 1;
        const item = parseValue(depth + 1);
        // defineProperty: a "__proto__" key becomes an own data property, never a prototype.
        Object.defineProperty(obj, key, { value: item, enumerable: true, writable: true, configurable: true });
        skipWs();
        if (text[pos] === ',') {
          pos += 1;
        } else if (text[pos] === '}') {
          pos += 1;
          return obj;
        } else {
          formatFail('JSON: expected , or }');
        }
      }
    }
    if (ch === '[') {
      pos += 1;
      const arr: unknown[] = [];
      skipWs();
      if (text[pos] === ']') {
        pos += 1;
        return arr;
      }
      for (;;) {
        arr.push(parseValue(depth + 1));
        skipWs();
        if (text[pos] === ',') {
          pos += 1;
        } else if (text[pos] === ']') {
          pos += 1;
          return arr;
        } else {
          formatFail('JSON: expected , or ]');
        }
      }
    }
    if (ch === '"') return parseString();
    if (text.startsWith('true', pos)) {
      pos += 4;
      return true;
    }
    if (text.startsWith('false', pos)) {
      pos += 5;
      return false;
    }
    if (text.startsWith('null', pos)) {
      pos += 4;
      return null;
    }
    const match = NUMBER_RE.exec(text.slice(pos, pos + 512));
    if (!match) formatFail('JSON: unexpected token');
    pos += match[0].length;
    const num = Number(match[0]);
    if (!Number.isFinite(num)) formatFail('JSON: non-finite number');
    return num;
  };

  const value = parseValue(0);
  skipWs();
  if (pos !== n) formatFail('JSON: trailing data');
  return value;
}
