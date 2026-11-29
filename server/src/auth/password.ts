import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';

export const PASSWORD_MIN_CHARS = 12;
export const PASSWORD_MAX_CHARS = 128;

/** Plan section 3 baseline (OWASP floor is 19 MiB / t=2 / p=1; lower only with recorded measurements). */
export const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 1,
  hashLength: 32
} as const;

const SALT_BYTES = 16;

/** Length in Unicode code points; the password is hashed as given, never truncated. */
export function passwordLength(password: string): number {
  return [...password].length;
}

export class PasswordHasher {
  private dummy: Promise<string> | null = null;

  hash(password: string): Promise<string> {
    return argon2.hash(password, { ...ARGON2_OPTIONS, salt: randomBytes(SALT_BYTES) });
  }

  async verify(passwordHash: string, password: string): Promise<boolean> {
    try {
      return await argon2.verify(passwordHash, password);
    } catch {
      return false;
    }
  }

  /** Same cost as a real check, for unknown accounts. */
  async verifyDummy(password: string): Promise<false> {
    this.dummy ??= this.hash(randomBytes(24).toString('base64url'));
    await this.verify(await this.dummy, password);
    return false;
  }
}
