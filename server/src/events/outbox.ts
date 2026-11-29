/*
 * Transactional outbox (table OutboxJob). Jobs are inserted in the same transaction as the
 * message; this worker leases due jobs, runs the handler for their kind and retries with
 * backoff. Expired leases are picked up again, so work resumes after a restart.
 *
 * Handlers live with their owners (push notifications belong to the push module); a kind
 * without a registered handler is never leased by this worker.
 */
import { randomUUID } from 'node:crypto';

export interface OutboxJobRecord {
  id: string;
  kind: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  attempts: number;
}

export interface NewOutboxJob {
  kind: string;
  idempotencyKey: string;
  payload: Record<string, string>;
}

export interface OutboxStore {
  /** Atomically lease up to `limit` due jobs of the given kinds (PENDING, or PROCESSING with an expired lease). */
  leaseDueJobs(params: { kinds: string[]; owner: string; now: Date; leaseUntil: Date; limit: number }): Promise<OutboxJobRecord[]>;
  completeJob(id: string, owner: string, now: Date): Promise<void>;
  /** retryAt null marks the job FAILED for good. */
  failJob(id: string, owner: string, error: string, retryAt: Date | null): Promise<void>;
}

export type OutboxHandler = (job: OutboxJobRecord) => Promise<void>;

export interface OutboxWorkerOptions {
  store: OutboxStore;
  handlers: Record<string, OutboxHandler>;
  owner?: string;
  leaseMs?: number;
  intervalMs?: number;
  batchSize?: number;
  maxAttempts?: number;
  now?: () => Date;
  onError?: (error: unknown) => void;
}

/** Kind written for every committed message; consumed by the push module. */
export const PUSH_MESSAGE_JOB = 'push.message';

export class OutboxWorker {
  private readonly store: OutboxStore;
  private readonly handlers: Record<string, OutboxHandler>;
  private readonly owner: string;
  private readonly leaseMs: number;
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly maxAttempts: number;
  private readonly now: () => Date;
  private readonly onError: (error: unknown) => void;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<number> | null = null;

  constructor(options: OutboxWorkerOptions) {
    this.store = options.store;
    this.handlers = options.handlers;
    this.owner = options.owner ?? `outbox-${randomUUID()}`;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.intervalMs = options.intervalMs ?? 2_000;
    this.batchSize = options.batchSize ?? 20;
    this.maxAttempts = options.maxAttempts ?? 8;
    this.now = options.now ?? (() => new Date());
    this.onError = options.onError ?? (() => undefined);
  }

  /** Process one batch. Returns the number of jobs that completed. */
  async runOnce(): Promise<number> {
    const kinds = Object.keys(this.handlers);
    if (kinds.length === 0) return 0;
    const now = this.now();
    const jobs = await this.store.leaseDueJobs({
      kinds,
      owner: this.owner,
      now,
      leaseUntil: new Date(now.getTime() + this.leaseMs),
      limit: this.batchSize
    });
    let completed = 0;
    for (const job of jobs) {
      const handler = this.handlers[job.kind];
      try {
        if (!handler) throw new Error('no handler');
        await handler(job);
        await this.store.completeJob(job.id, this.owner, this.now());
        completed += 1;
      } catch (error) {
        // Store only the error class name: handler messages may contain tokens or identifiers.
        const reason = (error instanceof Error ? error.name : 'Error').slice(0, 100);
        const retryAt =
          job.attempts >= this.maxAttempts
            ? null
            : new Date(this.now().getTime() + Math.min(2 ** job.attempts * 1000, 5 * 60 * 1000));
        await this.store.failJob(job.id, this.owner, reason, retryAt);
      }
    }
    return completed;
  }

  start(): void {
    if (this.timer) return;
    const tick = (): void => {
      if (this.running) return;
      this.running = this.runOnce()
        .catch((error: unknown) => {
          this.onError(error);
          return 0;
        })
        .finally(() => {
          this.running = null;
        });
    };
    this.timer = setInterval(tick, this.intervalMs);
    this.timer.unref();
    tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.running) await this.running;
  }
}
