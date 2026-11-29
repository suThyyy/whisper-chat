/*
 * Durable per-device inbox events (table InboxEvent). Payloads are ID-only: no ciphertext,
 * key material or text ever travels in an event (contracts/socket-events.schema.json).
 */

export type InboxEventKind = 'message' | 'recall' | 'group' | 'device' | 'session';

/** Events are kept 7 days; an older cursor gets RESYNC_REQUIRED (plan section 6). */
export const INBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_SYNC_LIMIT = 100;

export interface InboxEventRecord {
  id: string;
  deviceId: string;
  cursor: bigint;
  kind: InboxEventKind;
  chatId: string | null;
  objectId: string;
  revision: number;
  createdAt: Date;
  expiresAt: Date;
}

/** Wire shape of `inbox.changed` and of SyncPage items. */
export interface InboxEventWire {
  eventId: string;
  cursor: string;
  kind: InboxEventKind;
  chatId: string | null;
  objectId: string;
  revision: number;
}

export function toWire(event: InboxEventRecord): InboxEventWire {
  return {
    eventId: event.id,
    cursor: event.cursor.toString(),
    kind: event.kind,
    chatId: event.chatId,
    objectId: event.objectId,
    revision: event.revision
  };
}

export interface SyncPage {
  items: InboxEventWire[];
  cursor: string;
  hasMore: boolean;
}

export interface InboxEventStore {
  /** Events with cursor > after that have not expired, ascending, at most `limit`. */
  listInboxEvents(deviceId: string, after: bigint, limit: number, now: Date): Promise<InboxEventRecord[]>;
  /** True when an event after `after` is already past retention: the client must resync. */
  hasExpiredEventsAfter(deviceId: string, after: bigint, now: Date): Promise<boolean>;
}

/** Real-time hint after commit. Delivery is best effort; /sync is the durable path. */
export interface InboxNotifier {
  notify(events: readonly InboxEventRecord[]): void;
}

export const noopNotifier: InboxNotifier = { notify: () => undefined };

export class SyncCursorExpiredError extends Error {
  constructor() {
    super('Cursor expired; full resync required');
    this.name = 'SyncCursorExpiredError';
  }
}

const CURSOR_RE = /^(0|[1-9][0-9]{0,18})$/;

export function parseSyncCursor(value: unknown): bigint | null {
  if (value === undefined) return 0n;
  if (typeof value !== 'string' || !CURSOR_RE.test(value)) return null;
  const cursor = BigInt(value);
  return cursor <= 9223372036854775807n ? cursor : null;
}

export async function readSyncPage(
  store: InboxEventStore,
  deviceId: string,
  after: bigint,
  limit: number,
  now: Date
): Promise<SyncPage> {
  if (after > 0n && (await store.hasExpiredEventsAfter(deviceId, after, now))) {
    throw new SyncCursorExpiredError();
  }
  const rows = await store.listInboxEvents(deviceId, after, limit + 1, now);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toWire),
    cursor: last ? last.cursor.toString() : after.toString(),
    hasMore: rows.length > limit
  };
}
