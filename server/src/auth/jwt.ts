import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { errors as joseErrors, jwtVerify, SignJWT, type JWTHeaderParameters } from 'jose';
import { isUuid } from '../crypto-verification/index.js';

export const JWT_ALG = 'ES256';
export const JWT_ISSUER = 'whisperchat-gateway';
export const JWT_AUDIENCE = 'whisperchat-api';
export const REAUTH_AUDIENCE = 'whisperchat-reauth';
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REAUTH_TOKEN_TTL_SECONDS = 5 * 60;

export interface AccessClaims {
  userId: string;
  sessionId: string;
  deviceId: string;
  jti: string;
  issuedAt: number;
  /** Seconds since epoch. */
  expiresAt: number;
}

export interface IssuedAccessToken {
  token: string;
  /** Milliseconds since epoch (contract integer timestamps). */
  expiresAtMs: number;
}

export interface JwtKeySet {
  kid: string;
  privateKey: KeyObject;
  /** kid allowlist: only these keys verify tokens. */
  verifyKeys: ReadonlyMap<string, KeyObject>;
}

function keyId(publicKey: KeyObject): string {
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(spki).digest('base64url').slice(0, 16);
}

export function jwtKeySetFromPrivateKey(privateKey: KeyObject): JwtKeySet {
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('JWT signing key must be an EC P-256 private key');
  }
  const publicKey = createPublicKey(privateKey);
  const kid = keyId(publicKey);
  return { kid, privateKey, verifyKeys: new Map([[kid, publicKey]]) };
}

/** PKCS#8 PEM, e.g. written by scripts/gen-jwt-key.mjs. */
export function loadJwtKeySet(path: string): JwtKeySet {
  return jwtKeySetFromPrivateKey(createPrivateKey(readFileSync(path, 'utf8')));
}

/** Fresh in-memory key (tests). */
export function generateJwtKeySet(): JwtKeySet {
  return jwtKeySetFromPrivateKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey);
}

export class AccessTokens {
  constructor(
    private readonly keys: JwtKeySet,
    private readonly now: () => Date = () => new Date()
  ) {}

  async issue(subject: { userId: string; sessionId: string; deviceId: string }): Promise<IssuedAccessToken> {
    const iat = Math.floor(this.now().getTime() / 1000);
    const exp = iat + ACCESS_TOKEN_TTL_SECONDS;
    const token = await new SignJWT({ sid: subject.sessionId, did: subject.deviceId })
      .setProtectedHeader({ alg: JWT_ALG, kid: this.keys.kid, typ: 'JWT' })
      .setIssuer(JWT_ISSUER)
      .setAudience(JWT_AUDIENCE)
      .setSubject(subject.userId)
      .setJti(randomUUID())
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(this.keys.privateKey);
    return { token, expiresAtMs: exp * 1000 };
  }

  /** Signature, alg, kid, iss, aud and exp only; session state is checked by the caller. Never throws. */
  async verify(token: string): Promise<AccessClaims | null> {
    return this.verifyWith(token, JWT_AUDIENCE, ACCESS_TOKEN_TTL_SECONDS);
  }

  async issueReauth(subject: { userId: string; sessionId: string; deviceId: string }): Promise<IssuedAccessToken> {
    const iat = Math.floor(this.now().getTime() / 1000);
    const exp = iat + REAUTH_TOKEN_TTL_SECONDS;
    const token = await new SignJWT({ sid: subject.sessionId, did: subject.deviceId })
      .setProtectedHeader({ alg: JWT_ALG, kid: this.keys.kid, typ: 'JWT' })
      .setIssuer(JWT_ISSUER)
      .setAudience(REAUTH_AUDIENCE)
      .setSubject(subject.userId)
      .setJti(randomUUID())
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(this.keys.privateKey);
    return { token, expiresAtMs: exp * 1000 };
  }

  /** Signature, alg, kid, iss, reauth aud and <=5m exp only; session state checked by caller. Never throws. */
  async verifyReauth(token: string): Promise<AccessClaims | null> {
    return this.verifyWith(token, REAUTH_AUDIENCE, REAUTH_TOKEN_TTL_SECONDS);
  }

  private async verifyWith(token: string, audience: string, maxTtlSeconds: number): Promise<AccessClaims | null> {
    try {
      const { payload } = await jwtVerify(
        token,
        (header: JWTHeaderParameters) => {
          const key = header.alg === JWT_ALG && typeof header.kid === 'string' ? this.keys.verifyKeys.get(header.kid) : undefined;
          if (!key) throw new joseErrors.JWKSNoMatchingKey();
          return key;
        },
        {
          algorithms: [JWT_ALG],
          issuer: JWT_ISSUER,
          audience,
          currentDate: this.now(),
          requiredClaims: ['sub', 'sid', 'did', 'jti', 'iat', 'exp']
        }
      );
      const { sub, sid, did, jti, iat, exp } = payload;
      if (!isUuid(sub) || !isUuid(sid) || !isUuid(did) || typeof jti !== 'string' || typeof iat !== 'number' || typeof exp !== 'number') {
        return null;
      }
      if (exp - iat > maxTtlSeconds) return null;
      return { userId: sub, sessionId: sid, deviceId: did, jti, issuedAt: iat, expiresAt: exp };
    } catch {
      return null;
    }
  }
}
