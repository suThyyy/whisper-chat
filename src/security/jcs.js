/*
 * RFC 8785 JSON Canonicalization Scheme + a strict JSON parser.
 *
 * canonicalize(): string escaping is implemented by hand (not JSON.stringify) so output is
 * byte-identical across engines. Numbers use ECMAScript Number::toString (as RFC 8785 requires);
 * the protocol itself only uses safe integers.
 *
 * parseStrictJson(): RFC 8259 grammar, rejects duplicate keys, lone surrogates, non-finite
 * numbers, BOM, trailing data and excessive nesting.
 */
import { formatFail } from './errors';
import { isBytes, utf8Encode, utf8Decode } from './bytes';

const MAX_DEPTH = 64;

const SHORT_ESCAPES = {
  8: '\\b',
  9: '\\t',
  10: '\\n',
  12: '\\f',
  13: '\\r',
  34: '\\"',
  92: '\\\\',
};

function serializeString(s) {
  let out = '"';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (SHORT_ESCAPES[c]) {
      out += SHORT_ESCAPES[c];
    } else if (c < 0x20) {
      out += `\\u${c.toString(16).padStart(4, '0')}`;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) formatFail('JCS: lone surrogate');
      out += s[i] + s[i + 1];
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      formatFail('JCS: lone surrogate');
    } else {
      out += s[i];
    }
  }
  return `${out}"`;
}

function serializeNumber(n) {
  if (!Number.isFinite(n)) formatFail('JCS: non-finite number');
  if (n === 0) return '0'; // also covers -0
  return String(n);
}

const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v) || isBytes(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

function serialize(value, depth) {
  if (depth > MAX_DEPTH) formatFail('JCS: nesting too deep');
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') return serializeNumber(value);
  if (typeof value === 'string') return serializeString(value);
  if (Array.isArray(value)) {
    const parts = [];
    for (let i = 0; i < value.length; i += 1) parts.push(serialize(value[i], depth + 1));
    return `[${parts.join(',')}]`;
  }
  if (isPlainObject(value)) {
    // Default sort compares UTF-16 code units, exactly as RFC 8785 section 3.2.3 requires.
    const keys = Object.keys(value).sort();
    const parts = [];
    for (let i = 0; i < keys.length; i += 1) {
      const v = value[keys[i]];
      if (v === undefined) formatFail('JCS: undefined value');
      parts.push(`${serializeString(keys[i])}:${serialize(v, depth + 1)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return formatFail(`JCS: unsupported type ${typeof value}`);
}

/** RFC 8785 canonical JSON text. */
export function canonicalize(value) {
  return serialize(value, 0);
}

/** UTF-8 bytes of the canonical JSON text. */
export function canonicalBytes(value) {
  return utf8Encode(canonicalize(value));
}

// ------------------------------------------------------------------ strict parser

const NUMBER_RE = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/;
const MAX_NUMBER_TEXT = 512;

/**
 * Strict JSON parse. `input` is a string or UTF-8 bytes.
 * options.maxLength: maximum input length in UTF-16 units (strings) or bytes.
 */
export function parseStrictJson(input, options = {}) {
  const { maxLength } = options;
  let text = input;
  if (isBytes(input)) {
    if (maxLength !== undefined && input.length > maxLength) formatFail('JSON: input too large');
    text = utf8Decode(input);
  } else if (typeof input !== 'string') {
    formatFail('JSON: expected string');
  } else if (maxLength !== undefined && input.length > maxLength) {
    formatFail('JSON: input too large');
  }

  let pos = 0;
  const n = text.length;

  const skipWs = () => {
    while (pos < n) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos += 1;
      else break;
    }
  };

  const parseString = () => {
    // assumes text[pos] === '"'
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
        const e = text[pos + 1];
        pos += 2;
        if (e === '"') out += '"';
        else if (e === '\\') out += '\\';
        else if (e === '/') out += '/';
        else if (e === 'b') out += '\b';
        else if (e === 'f') out += '\f';
        else if (e === 'n') out += '\n';
        else if (e === 'r') out += '\r';
        else if (e === 't') out += '\t';
        else if (e === 'u') {
          const hex = text.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) formatFail('JSON: bad unicode escape');
          out += String.fromCharCode(parseInt(hex, 16));
          pos += 4;
        } else {
          formatFail('JSON: bad escape');
        }
        start = pos;
      } else {
        pos += 1;
      }
    }
    // Reject lone surrogates (raw or escaped): they cannot be canonicalized or UTF-8 encoded.
    for (let i = 0; i < out.length; i += 1) {
      const c = out.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = i + 1 < out.length ? out.charCodeAt(i + 1) : 0;
        if (d < 0xdc00 || d > 0xdfff) formatFail('JSON: lone surrogate');
        i += 1;
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        formatFail('JSON: lone surrogate');
      }
    }
    return out;
  };

  const parseValue = (depth) => {
    if (depth > MAX_DEPTH) formatFail('JSON: nesting too deep');
    skipWs();
    if (pos >= n) formatFail('JSON: unexpected end');
    const ch = text[pos];
    if (ch === '{') {
      pos += 1;
      const obj = {};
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
        const v = parseValue(depth + 1);
        // defineProperty: a "__proto__" key becomes an own data property, never a prototype.
        Object.defineProperty(obj, key, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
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
      const arr = [];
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
    const m = NUMBER_RE.exec(text.slice(pos, pos + MAX_NUMBER_TEXT));
    if (!m) formatFail('JSON: unexpected token');
    pos += m[0].length;
    const num = Number(m[0]);
    if (!Number.isFinite(num)) formatFail('JSON: non-finite number');
    return num;
  };

  const value = parseValue(0);
  skipWs();
  if (pos !== n) formatFail('JSON: trailing data');
  return value;
}
