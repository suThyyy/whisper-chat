/**
 * @jest-environment node
 */
/*
 * Product JCS (RFC 8785), strict JSON parser, base64url and UTF-8 helpers.
 */
const fs = require('fs');
const path = require('path');

const { sec } = require('./e2ee-helpers');
const { canonicalize: oracle } = require('./vectors/jcs-reference');

const JCS = JSON.parse(fs.readFileSync(path.join(__dirname, 'vectors/jcs.rfc8785.json'), 'utf8'));
const hexToDouble = (h) => Buffer.from(h, 'hex').readDoubleBE(0);

describe('product JCS vs RFC 8785 vectors', () => {
  test.each(JCS.canonicalization)('$id', (v) => {
    const out = sec.canonicalize(sec.parseStrictJson(v.inputJson));
    expect(out).toBe(v.expectedText);
    expect(Buffer.from(sec.canonicalBytes(sec.parseStrictJson(v.inputJson))).toString('hex')).toBe(
      v.expectedUtf8Hex
    );
  });

  test.each(JCS.propertySorting)('$id', (v) => {
    const out = sec.canonicalize(sec.parseStrictJson(v.inputJson));
    const order = [...out.matchAll(/":"([^"]*)"/g)].map((m) => m[1]);
    expect(order).toEqual(v.expectedValueOrder);
  });

  test.each(JCS.numberSamples)('number $ieee754 -> $json', (s) => {
    expect(sec.canonicalize(hexToDouble(s.ieee754))).toBe(s.json);
  });

  test.each(JCS.mustReject)('$id', (r) => {
    const value = r.ieee754 ? hexToDouble(r.ieee754) : JSON.parse(r.inputJson);
    expect(() => sec.canonicalize(value)).toThrow();
  });

  it('matches the reference oracle on control characters and unicode', () => {
    const s = { a: '\u0000\u0001\u001f\u007f  "\\/', b: [1, -0, 1e21, 0.1], c: '😀é' };
    expect(sec.canonicalize(s)).toBe(oracle(s));
  });

  test.each([
    ['undefined value', { a: undefined }],
    ['function', { a: () => 1 }],
    ['bigint', { a: 1n }],
    ['Uint8Array', { a: new Uint8Array(1) }],
    ['Date', { a: new Date(0) }],
    ['lone surrogate key', { '\ud800': 1 }],
    ['Infinity', [Infinity]],
  ])('rejects %s', (_n, v) => {
    expect(() => sec.canonicalize(v)).toThrow();
  });
});

describe('strict JSON parser', () => {
  test.each([
    ['duplicate key', '{"a":1,"a":2}'],
    ['duplicate key nested', '{"x":{"b":1,"b":1}}'],
    ['duplicate key via escape', '{"a":1,"\\u0061":2}'],
    ['trailing comma object', '{"a":1,}'],
    ['trailing comma array', '[1,]'],
    ['single quotes', "{'a':1}"],
    ['NaN', '[NaN]'],
    ['Infinity', '[Infinity]'],
    ['1e400 overflow', '[1e400]'],
    ['leading zero', '[01]'],
    ['plus sign', '[+1]'],
    ['hex', '[0x10]'],
    ['raw control char', '["a\u0001"]'],
    ['bad escape', '["\\x41"]'],
    ['lone high surrogate', '["\\ud800"]'],
    ['lone low surrogate', '["\\udc00x"]'],
    ['BOM', '﻿{}'],
    ['trailing data', '{} {}'],
    ['comment', '{/*x*/}'],
    ['empty', ''],
    ['too deep', `${'['.repeat(100)}${']'.repeat(100)}`],
  ])('rejects %s', (_n, text) => {
    expect(() => sec.parseStrictJson(text)).toThrow();
  });

  it('accepts valid JSON, surrogate pairs and __proto__ as plain own key', () => {
    const v = sec.parseStrictJson(
      '{"__proto__":{"x":1},"e":"\\ud83d\\ude00","n":[0,-1.5e3,true,null]}'
    );
    expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
    expect(Object.keys(v)).toEqual(['__proto__', 'e', 'n']);
    expect(v.e).toBe('😀');
    expect(v.n).toEqual([0, -1500, true, null]);
    expect({}.x).toBeUndefined();
  });

  it('enforces maxLength', () => {
    expect(() => sec.parseStrictJson('[1,2,3]', { maxLength: 3 })).toThrow();
  });

  it('rejects invalid UTF-8 byte input', () => {
    expect(() => sec.parseStrictJson(Uint8Array.of(0x22, 0xc0, 0xaf, 0x22))).toThrow();
  });
});

describe('base64url', () => {
  it('round trips every length 0..70 and matches Node base64url', () => {
    for (let n = 0; n <= 70; n += 1) {
      const b = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
      const enc = sec.toBase64Url(b);
      expect(enc).toBe(Buffer.from(b).toString('base64url'));
      expect(Buffer.from(sec.fromBase64Url(enc))).toEqual(Buffer.from(b));
    }
  });

  test.each([
    ['padding', 'AA=='],
    ['standard +', 'A+A'],
    ['standard /', 'A/A'],
    ['whitespace', 'AA A'],
    ['length % 4 == 1', 'AAAAA'],
    ['non-canonical 2-char tail', 'AB'],
    ['non-canonical 3-char tail', 'AAB'],
    ['non-ascii', 'AAé'],
  ])('rejects %s', (_n, t) => {
    expect(() => sec.fromBase64Url(t)).toThrow();
  });

  it('enforces expected length', () => {
    expect(() => sec.fromBase64Url(sec.toBase64Url(new Uint8Array(31)), 32)).toThrow();
  });
});

describe('UTF-8', () => {
  it('matches Node encoding for BMP, astral and Vietnamese text', () => {
    const s = 'Tiếng Việt có dấu — 😀 𝄞 \u0000 ߿ ࠀ ￿';
    expect(Buffer.from(sec.utf8Encode(s))).toEqual(Buffer.from(s, 'utf8'));
    expect(sec.utf8Decode(Buffer.from(s, 'utf8'))).toBe(s);
  });

  test.each([
    ['overlong /', [0xc0, 0xaf]],
    ['overlong 3-byte', [0xe0, 0x80, 0x80]],
    ['surrogate', [0xed, 0xa0, 0x80]],
    ['> U+10FFFF', [0xf4, 0x90, 0x80, 0x80]],
    ['truncated', [0xe2, 0x82]],
    ['lone continuation', [0x80]],
  ])('decode rejects %s', (_n, bytes) => {
    expect(() => sec.utf8Decode(Uint8Array.from(bytes))).toThrow();
  });

  it('encode rejects lone surrogates', () => {
    expect(() => sec.utf8Encode('\ud800')).toThrow();
    expect(() => sec.utf8Encode('a\udc00')).toThrow();
  });
});
