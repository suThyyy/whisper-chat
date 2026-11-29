/*
 * RateBucket rows: token buckets use tokens/capacity/refillPerSec; progressive-delay rows use
 * capacity = refillPerSec = 0, tokens = consecutive failures and blockedUntil. Each change runs in
 * one transaction holding the row lock, so concurrent requests cannot both spend the last token.
 */
import type { SqlClient } from '../messages/prisma-store.js';
import { bucketStep, delayFor, type RateLimitStore, type TakeResult } from './limiter.js';

const ts = (date: Date): string => date.toISOString();

interface Row {
  tokens: number;
  updatedAt: Date;
  blockedUntil: Date | null;
}

export class PrismaRateLimitStore implements RateLimitStore {
  constructor(private readonly db: SqlClient) {}

  async take(keyHash: string, capacity: number, refillPerSec: number, now: Date): Promise<TakeResult> {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO "RateBucket" ("keyHash","tokens","capacity","refillPerSec","updatedAt")
         VALUES ($1, $2::numeric, $2::numeric, $3::numeric, $4::timestamp(3))
         ON CONFLICT ("keyHash") DO NOTHING`,
        keyHash,
        capacity,
        refillPerSec,
        ts(now)
      );
      const rows = await tx.$queryRawUnsafe<Row[]>(
        `SELECT "tokens"::float8 AS "tokens", "updatedAt", "blockedUntil" FROM "RateBucket" WHERE "keyHash" = $1 FOR UPDATE`,
        keyHash
      );
      const row = rows[0];
      const step = bucketStep(row ? { tokens: Number(row.tokens), updatedAt: row.updatedAt } : null, capacity, refillPerSec, now);
      await tx.$executeRawUnsafe(
        `UPDATE "RateBucket" SET "tokens" = $2::numeric, "capacity" = $3::numeric, "refillPerSec" = $4::numeric, "updatedAt" = $5::timestamp(3)
          WHERE "keyHash" = $1`,
        keyHash,
        step.tokens,
        capacity,
        refillPerSec,
        ts(now)
      );
      return step.result;
    });
  }

  async delayRemaining(keyHash: string, now: Date): Promise<number> {
    const rows = await this.db.$queryRawUnsafe<Array<{ blockedUntil: Date | null }>>(
      `SELECT "blockedUntil" FROM "RateBucket" WHERE "keyHash" = $1`,
      keyHash
    );
    const until = rows[0]?.blockedUntil;
    return until && until > now ? Math.ceil((until.getTime() - now.getTime()) / 1000) : 0;
  }

  async recordFailure(keyHash: string, now: Date, delaysSeconds: readonly number[], resetAfterSeconds: number): Promise<number> {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO "RateBucket" ("keyHash","tokens","capacity","refillPerSec","updatedAt")
         VALUES ($1, 0, 0, 0, $2::timestamp(3)) ON CONFLICT ("keyHash") DO NOTHING`,
        keyHash,
        ts(now)
      );
      const rows = await tx.$queryRawUnsafe<Row[]>(
        `SELECT "tokens"::float8 AS "tokens", "updatedAt", "blockedUntil" FROM "RateBucket" WHERE "keyHash" = $1 FOR UPDATE`,
        keyHash
      );
      const row = rows[0];
      const stale = !row || now.getTime() - row.updatedAt.getTime() > resetAfterSeconds * 1000;
      const failures = (stale ? 0 : Number(row.tokens)) + 1;
      const delay = delayFor(failures, delaysSeconds);
      await tx.$executeRawUnsafe(
        `UPDATE "RateBucket" SET "tokens" = $2::numeric, "updatedAt" = $3::timestamp(3), "blockedUntil" = $4::timestamp(3)
          WHERE "keyHash" = $1`,
        keyHash,
        failures,
        ts(now),
        ts(new Date(now.getTime() + delay * 1000))
      );
      return delay;
    });
  }

  async clearFailures(keyHash: string): Promise<void> {
    await this.db.$executeRawUnsafe(`DELETE FROM "RateBucket" WHERE "keyHash" = $1`, keyHash);
  }
}
