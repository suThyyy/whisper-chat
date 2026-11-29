import { bucketStep, delayFor, type RateLimitStore, type TakeResult } from './limiter.js';

interface Row {
  tokens: number;
  updatedAt: Date;
  blockedUntil: Date | null;
}

/** TEST-ONLY RateLimitStore (process memory). */
export class InMemoryRateLimitStore implements RateLimitStore {
  readonly rows = new Map<string, Row>();

  async take(keyHash: string, capacity: number, refillPerSec: number, now: Date): Promise<TakeResult> {
    const row = this.rows.get(keyHash);
    const step = bucketStep(row ?? null, capacity, refillPerSec, now);
    this.rows.set(keyHash, { tokens: step.tokens, updatedAt: now, blockedUntil: null });
    return step.result;
  }

  async delayRemaining(keyHash: string, now: Date): Promise<number> {
    const until = this.rows.get(keyHash)?.blockedUntil;
    return until && until > now ? Math.ceil((until.getTime() - now.getTime()) / 1000) : 0;
  }

  async recordFailure(keyHash: string, now: Date, delaysSeconds: readonly number[], resetAfterSeconds: number): Promise<number> {
    const row = this.rows.get(keyHash);
    const stale = !row || now.getTime() - row.updatedAt.getTime() > resetAfterSeconds * 1000;
    const failures = (stale ? 0 : row.tokens) + 1;
    const delay = delayFor(failures, delaysSeconds);
    this.rows.set(keyHash, { tokens: failures, updatedAt: now, blockedUntil: new Date(now.getTime() + delay * 1000) });
    return delay;
  }

  async clearFailures(keyHash: string): Promise<void> {
    this.rows.delete(keyHash);
  }
}
