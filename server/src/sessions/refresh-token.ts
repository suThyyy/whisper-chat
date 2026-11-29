import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Absolute family lifetime and idle lifetime of one refresh token (plan section 3). */
export const SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000;
export const REFRESH_IDLE_MS = 7 * 24 * 60 * 60 * 1000;

const SELECTOR_BYTES = 16;
const SECRET_BYTES = 32;
const TOKEN_RE = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

export interface IssuedRefreshToken {
  /** `<selector>.<secret>`, both base64url; returned to the client once. */
  token: string;
  selector: string;
  /** Hex SHA-256 of the 32-byte secret: the only part stored. */
  tokenHash: string;
}

export interface ParsedRefreshToken {
  selector: string;
  tokenHash: string;
}

const hashSecret = (secret: Buffer): string => createHash('sha256').update(secret).digest('hex');

export function newRefreshToken(): IssuedRefreshToken {
  const selector = randomBytes(SELECTOR_BYTES).toString('base64url');
  const secret = randomBytes(SECRET_BYTES);
  return { token: `${selector}.${secret.toString('base64url')}`, selector, tokenHash: hashSecret(secret) };
}

export function parseRefreshToken(token: string): ParsedRefreshToken | null {
  const match = TOKEN_RE.exec(token);
  if (!match?.[1] || !match[2]) return null;
  const secret = Buffer.from(match[2], 'base64url');
  if (secret.length !== SECRET_BYTES || secret.toString('base64url') !== match[2]) return null;
  return { selector: match[1], tokenHash: hashSecret(secret) };
}

export function sameTokenHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === 32 && right.length === 32 && timingSafeEqual(left, right);
}
