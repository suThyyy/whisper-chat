/*
 * Maintenance jobs (plan sections 4-5):
 *   expiry  every 30 s and once at start-up (catch-up after downtime): delete attachment
 *           ciphertext of expired or recalled messages from disk, then purge their envelopes.
 *   orphans: delete uploads still RESERVED/UPLOADED after 1 hour without a committed message,
 *           link uploaded objects to their committed message, sweep crash-left temp files.
 * Access control never depends on these jobs: reads check expiry/recall against the server
 * clock, so content is denied even while a job is stopped or behind.
 */
import { ORPHAN_AGE_MS } from '../files/constants.js';
import type { FileVolume } from '../files/volume.js';
import type { MaintenanceStore } from './store.js';

export const EXPIRY_INTERVAL_MS = 30_000;
export const ORPHAN_INTERVAL_MS = 5 * 60_000;
const BATCH = 200;
/** Upper bound of batches per run so one tick cannot run forever. */
const MAX_BATCHES = 50;

export interface MaintenanceOptions {
  store: MaintenanceStore;
  volume: FileVolume;
  now?: () => Date;
  expiryIntervalMs?: number;
  orphanIntervalMs?: number;
  onError?: (error: unknown) => void;
}

export interface ExpiryRunResult {
  filesDeleted: number;
  envelopesPurged: number;
}

export interface OrphanRunResult {
  orphansDeleted: number;
  linked: number;
  tmpSwept: number;
}

export class MaintenanceJobs {
  private readonly now: () => Date;
  private readonly onError: (error: unknown) => void;
  private timers: NodeJS.Timeout[] = [];
  private readonly running = new Set<Promise<unknown>>();
  private expiryBusy = false;
  private orphanBusy = false;

  constructor(private readonly options: MaintenanceOptions) {
    this.now = options.now ?? (() => new Date());
    this.onError = options.onError ?? (() => undefined);
  }

  async runExpiry(): Promise<ExpiryRunResult> {
    const { store, volume } = this.options;
    const now = this.now();
    let filesDeleted = 0;
    for (let i = 0; i < MAX_BATCHES; i += 1) {
      const dead = await store.listDeadAttachments(now, BATCH);
      for (const target of dead) {
        await volume.remove(target.objectKey);
        await store.markAttachmentDeleted(target.attachmentId, now);
        filesDeleted += 1;
      }
      if (dead.length < BATCH) break;
    }
    let envelopesPurged = 0;
    for (let i = 0; i < MAX_BATCHES; i += 1) {
      const purged = await store.purgeDeadEnvelopes(now, BATCH);
      envelopesPurged += purged;
      if (purged < BATCH) break;
    }
    return { filesDeleted, envelopesPurged };
  }

  async runOrphans(): Promise<OrphanRunResult> {
    const { store, volume } = this.options;
    const now = this.now();
    const linked = await store.commitLinkedAttachments(now);
    const cutoff = new Date(now.getTime() - ORPHAN_AGE_MS);
    let orphansDeleted = 0;
    for (let i = 0; i < MAX_BATCHES; i += 1) {
      const orphans = await store.listOrphanAttachments(cutoff, BATCH);
      for (const target of orphans) {
        await volume.remove(target.objectKey);
        await store.markAttachmentDeleted(target.attachmentId, now);
        orphansDeleted += 1;
      }
      if (orphans.length < BATCH) break;
    }
    const tmpSwept = await volume.sweepTmp(cutoff);
    return { orphansDeleted, linked, tmpSwept };
  }

  /** Runs both jobs immediately (catch-up after restart), then on their intervals. */
  start(): void {
    if (this.timers.length > 0) return;
    const expiry = (): void => {
      if (this.expiryBusy) return;
      this.expiryBusy = true;
      this.track(this.runExpiry().finally(() => (this.expiryBusy = false)));
    };
    const orphans = (): void => {
      if (this.orphanBusy) return;
      this.orphanBusy = true;
      this.track(this.runOrphans().finally(() => (this.orphanBusy = false)));
    };
    this.timers = [
      setInterval(expiry, this.options.expiryIntervalMs ?? EXPIRY_INTERVAL_MS),
      setInterval(orphans, this.options.orphanIntervalMs ?? ORPHAN_INTERVAL_MS)
    ];
    for (const timer of this.timers) timer.unref();
    expiry();
    orphans();
  }

  async stop(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    await Promise.all([...this.running]);
  }

  private track(run: Promise<unknown>): void {
    const tracked = run.catch((error: unknown) => this.onError(error)).finally(() => this.running.delete(tracked));
    this.running.add(tracked);
  }
}
