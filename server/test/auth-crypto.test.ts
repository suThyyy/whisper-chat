import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodeJwt, decodeProtectedHeader, SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AccessTokens,
  authProofSigningBytes,
  deviceBundleSigningBytes,
  generateJwtKeySet,
  JWT_ALG,
  JWT_AUDIENCE,
  JWT_ISSUER,
  loadJwtKeySet,
  PasswordHasher,
  verifyAuthProof,
  verifyBundleSignature,
  type AuthPurpose
} from '../src/auth/index.js';

interface SigningVector {
  keys: {
    ed25519Seed: string;
    ed25519Public: string;
    x25519Private: string;
    x25519Public: string;
  };
  deviceBundle: {
    domain: string;
    input: {
      deviceId: string;
      keyVersion: number;
      x25519Public: string;
      ed25519Public: string;
    };
    signingBytesHex: string;
    bundleSignature: string;
  };
  authProof: {
    domain: string;
    input: {
      challengeId: string;
      challenge: string;
      purpose: AuthPurpose;
      deviceId: string;
    };
    signingBytesHex: string;
    signature: string;
  };
}

const vectorPath = resolve(process.cwd(), 'test', 'fixtures', 'auth-signing.vector.json');
const vector = JSON.parse(readFileSync(vectorPath, 'utf8')) as SigningVector;

describe('Argon2id password hashing', () => {
  it('produces $argon2id$v=19$m=65536,t=3,p=1 hashes with unique salts and no truncation', async () => {
    const hasher = new PasswordHasher();
    const h1 = await hasher.hash('Correct-Horse-Battery-2026');
    const h2 = await hasher.hash('Correct-Horse-Battery-2026');

    expect(h1).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    expect(h2).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    expect(h1).not.toBe(h2);

    const longA = `${'a'.repeat(127)}X`;
    const longB = `${'a'.repeat(127)}Y`;
    const longHash = await hasher.hash(longA);
    expect(await hasher.verify(longHash, longA)).toBe(true);
    expect(await hasher.verify(longHash, longB)).toBe(false);
  });
});

describe('ES256 JWT tokens and key generation script', () => {
  it('issues ES256 tokens with required claims, 15m TTL, kid allowlist and fixed alg', async () => {
    const now = new Date('2026-11-29T12:00:00.000Z');
    const keys = generateJwtKeySet();
    const tokens = new AccessTokens(keys, () => now);

    const subject = {
      userId: '11111111-1111-4111-8111-111111111111',
      sessionId: '22222222-2222-4222-8222-222222222222',
      deviceId: '33333333-3333-4333-8333-333333333333'
    };
    const issued = await tokens.issue(subject);
    const header = decodeProtectedHeader(issued.token);
    const payload = decodeJwt(issued.token);

    expect(header.alg).toBe(JWT_ALG);
    expect(header.kid).toBe(keys.kid);
    expect(payload.iss).toBe(JWT_ISSUER);
    expect(payload.aud).toBe(JWT_AUDIENCE);
    expect(payload.sub).toBe(subject.userId);
    expect(payload.sid).toBe(subject.sessionId);
    expect(payload.did).toBe(subject.deviceId);
    expect(typeof payload.jti).toBe('string');
    expect(typeof payload.iat).toBe('number');
    expect(payload.exp).toBe((payload.iat as number) + ACCESS_TOKEN_TTL_SECONDS);
    expect(issued.expiresAtMs).toBe((payload.exp as number) * 1000);

    const verified = await tokens.verify(issued.token);
    expect(verified).toMatchObject(subject);

    // Token signed with another ES256 key (different kid) is rejected.
    const otherTokens = new AccessTokens(generateJwtKeySet(), () => now);
    const foreign = await otherTokens.issue(subject);
    expect(await tokens.verify(foreign.token)).toBeNull();

    // HS256 token with the same kid is rejected (alg pinned to ES256).
    const hsToken = await new SignJWT({ sid: subject.sessionId, did: subject.deviceId })
      .setProtectedHeader({ alg: 'HS256', kid: keys.kid })
      .setIssuer(JWT_ISSUER)
      .setAudience(JWT_AUDIENCE)
      .setSubject(subject.userId)
      .setJti('44444444-4444-4444-8444-444444444444')
      .setIssuedAt(Math.floor(now.getTime() / 1000))
      .setExpirationTime(Math.floor(now.getTime() / 1000) + 60)
      .sign(new Uint8Array(32).fill(7));
    expect(await tokens.verify(hsToken)).toBeNull();
  });

  it('gen-jwt-key.mjs writes a loadable P-256 PEM and refuses overwrite without --force', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wc-jwt-key-test-'));
    const keyPath = join(dir, 'jwt-signing.key');
    const scriptPath = resolve(process.cwd(), 'scripts', 'gen-jwt-key.mjs');
    try {
      const out = execFileSync(process.execPath, [scriptPath, '--out', keyPath], { encoding: 'utf8' });
      expect(out).toContain('kid:');
      expect(out).not.toContain('BEGIN PRIVATE KEY');

      const loaded = loadJwtKeySet(keyPath);
      const issued = await new AccessTokens(loaded).issue({
        userId: '11111111-1111-4111-8111-111111111111',
        sessionId: '22222222-2222-4222-8222-222222222222',
        deviceId: '33333333-3333-4333-8333-333333333333'
      });
      expect(await new AccessTokens(loaded).verify(issued.token)).not.toBeNull();

      expect(() => execFileSync(process.execPath, [scriptPath, '--out', keyPath], { stdio: 'pipe' })).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Auth signing fixture vector', () => {
  it('matches server/test/fixtures/auth-signing.vector.json byte-for-byte', () => {
    const bundleBytes = deviceBundleSigningBytes(vector.deviceBundle.input);
    expect(Buffer.from(bundleBytes).toString('hex')).toBe(vector.deviceBundle.signingBytesHex);
    expect(
      verifyBundleSignature({
        ...vector.deviceBundle.input,
        bundleSignature: vector.deviceBundle.bundleSignature
      })
    ).toBe(true);

    // Flipping any field breaks bundleSignature.
    expect(
      verifyBundleSignature({
        ...vector.deviceBundle.input,
        keyVersion: 2,
        bundleSignature: vector.deviceBundle.bundleSignature
      })
    ).toBe(false);

    const proofBytes = authProofSigningBytes(vector.authProof.input);
    expect(Buffer.from(proofBytes).toString('hex')).toBe(vector.authProof.signingBytesHex);
    expect(verifyAuthProof(vector.keys.ed25519Public, vector.authProof.signature, vector.authProof.input)).toBe(true);

    // Wrong purpose or deviceId breaks proof signature.
    expect(
      verifyAuthProof(vector.keys.ed25519Public, vector.authProof.signature, {
        ...vector.authProof.input,
        purpose: 'refresh'
      })
    ).toBe(false);
    expect(
      verifyAuthProof(vector.keys.ed25519Public, vector.authProof.signature, {
        ...vector.authProof.input,
        deviceId: '99999999-9999-4999-8999-999999999999'
      })
    ).toBe(false);
  });
});
