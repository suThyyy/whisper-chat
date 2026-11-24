import { describe, expect, it } from 'vitest';
import {
  canonicalize,
  checkExactRoster,
  computeEnvelopeHash,
  computeRosterHash,
  envelopeSigningBytes,
  FormatError,
  fromBase64Url,
  isExpiryAcceptable,
  parseStrictJson,
  validateEnvelope,
  verifyEnvelopeSignature,
  type Envelope
} from '../src/crypto-verification/index.js';
import { A1, A2, B, vectors } from './message-helpers.js';

const direct = vectors.messages[0];
const group = vectors.messages[1];
if (!direct || !group) throw new Error('golden vectors missing');

const senderKey = (env: Envelope): string => {
  const d = vectors.devices.find((x) => x.deviceId === env.header.senderDeviceId);
  if (!d) throw new Error('sender not in vectors');
  return d.bundle.ed25519Public;
};

describe('crypto-verification against tests/security/vectors.json', () => {
  it.each([direct, group])('reproduces JCS, hash, signing input and roster hash for $id', (vector) => {
    const env = validateEnvelope(parseStrictJson(vector.envelopeJcs));
    expect(canonicalize(env)).toBe(vector.envelopeJcs);
    expect(computeEnvelopeHash(env)).toBe(vector.envelopeHash);
    expect(Buffer.from(envelopeSigningBytes(env)).toString('hex')).toBe(vector.signingInputHex);
    expect(computeRosterHash(vector.input.roster)).toBe(vector.rosterHash);
    expect(verifyEnvelopeSignature(env, senderKey(env))).toBe(true);
  });

  it('rejects the signature under another device key', () => {
    const env = validateEnvelope(parseStrictJson(direct.envelopeJcs));
    expect(verifyEnvelopeSignature(env, A2.bundle.ed25519Public)).toBe(false);
  });

  it.each(vectors.negative.filter((n) => n.rejectedAt !== 'decrypt'))(
    'negative vector $id is rejected at $rejectedAt',
    (vector) => {
      if (vector.rejectedAt === 'schema') {
        expect(() => validateEnvelope(parseStrictJson(vector.envelopeJcs))).toThrow(FormatError);
        return;
      }
      const env = validateEnvelope(parseStrictJson(vector.envelopeJcs));
      expect(verifyEnvelopeSignature(env, A1.bundle.ed25519Public)).toBe(false);
    }
  );

  it('rejects the re-signed "recipient removed" vector by the exact recipient set', () => {
    const vector = vectors.negative.find((n) => n.id === 'recipient-removed-resigned');
    if (!vector) throw new Error('vector missing');
    const env = validateEnvelope(parseStrictJson(vector.envelopeJcs));
    expect(verifyEnvelopeSignature(env, A1.bundle.ed25519Public)).toBe(true);
    const roster = {
      membershipVersion: 1,
      deviceVersions: env.header.rosterRevision.deviceVersions,
      devices: direct.input.roster
    };
    expect(checkExactRoster(env, roster)).toBe('recipients');
    expect(checkExactRoster(validateEnvelope(parseStrictJson(direct.envelopeJcs)), roster)).toBe('ok');
  });

  it('detects a stale roster revision and a roster with a changed key', () => {
    const env = validateEnvelope(parseStrictJson(direct.envelopeJcs));
    const devices = direct.input.roster;
    expect(
      checkExactRoster(env, { membershipVersion: 2, deviceVersions: env.header.rosterRevision.deviceVersions, devices })
    ).toBe('revision');
    const swapped = devices.map((d) => (d.deviceId === B.deviceId ? { ...d, x25519Public: A1.bundle.x25519Public } : d));
    expect(
      checkExactRoster(env, { membershipVersion: 1, deviceVersions: env.header.rosterRevision.deviceVersions, devices: swapped })
    ).toBe('hash');
  });

  it('strict JSON rejects duplicate keys, trailing data and lone surrogates', () => {
    expect(() => parseStrictJson('{"a":1,"a":2}')).toThrow(FormatError);
    expect(() => parseStrictJson('{"a":1} x')).toThrow(FormatError);
    expect(() => parseStrictJson('"\\ud800"')).toThrow(FormatError);
    expect(parseStrictJson('{"__proto__":{"x":1}}')).toEqual(JSON.parse('{"__proto__":{"x":1}}'));
  });

  it('strict base64url rejects padding, bad alphabet and non-canonical trailing bits', () => {
    expect(() => fromBase64Url('AA==')).toThrow(FormatError);
    expect(() => fromBase64Url('A+B/')).toThrow(FormatError);
    expect(() => fromBase64Url('AB')).toThrow(FormatError);
    expect(fromBase64Url('AA')).toEqual(new Uint8Array([0]));
  });

  it('accepts expiry only in [now+60s, now+24h]', () => {
    const now = 1_800_000_000_000;
    expect(isExpiryAcceptable(null, now)).toBe(true);
    expect(isExpiryAcceptable(now + 59_999, now)).toBe(false);
    expect(isExpiryAcceptable(now + 60_000, now)).toBe(true);
    expect(isExpiryAcceptable(now + 24 * 3600_000, now)).toBe(true);
    expect(isExpiryAcceptable(now + 24 * 3600_000 + 1, now)).toBe(false);
  });
});
