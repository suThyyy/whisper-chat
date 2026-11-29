/*
 * Shared authorization rules for friends, direct chats and groups (plan section 3 matrix).
 *
 * Status convention: an id that is unknown, or an object the caller may not even see (not an
 * active member), is 404; an action the matrix forbids on an object the caller may legitimately
 * read is 403. Every rule here is pure: callers evaluate it on rows read under the chat lock.
 */
import { ApiError, badRequest, conflict, notFound, unauthorized } from '../messages/errors.js';

export { ApiError, badRequest, conflict, notFound, unauthorized };

export type GroupRole = 'owner' | 'admin' | 'member';

export const MAX_GROUP_MEMBERS = 10;
export const GROUP_NAME_MAX = 100;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SEARCH_MIN_CHARS = 3;
export const SEARCH_MAX_CHARS = 100;
export const SEARCH_PAGE_SIZE = 20;

export const forbidden = (code = 'FORBIDDEN', message = 'Action not permitted'): ApiError =>
  new ApiError(403, code, message);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Canonical lowercase UUID, or null for anything that cannot name an object. */
export function normalizeUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lower = value.toLowerCase();
  return UUID_RE.test(lower) ? lower : null;
}

/** Path ids that are not UUIDs cannot exist: same answer as a foreign object. */
export function pathUuid(value: unknown): string {
  const id = normalizeUuid(value);
  if (!id) throw notFound();
  return id;
}

export function bodyUuid(value: unknown, field: string): string {
  const id = normalizeUuid(value);
  if (!id) throw badRequest('BAD_REQUEST', `${field} must be a UUID`);
  return id;
}

/** Contract bodies are closed objects: unknown fields are rejected. */
export function exactBody(body: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw badRequest('BAD_REQUEST', 'Invalid request body');
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  const allowed = new Set([...required, ...optional]);
  if (keys.some((key) => !allowed.has(key)) || required.some((key) => !Object.prototype.hasOwnProperty.call(record, key))) {
    throw badRequest('BAD_REQUEST', 'Invalid request body');
  }
  return record;
}

export function groupName(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('INVALID_NAME', 'Name must be a string');
  const name = value.normalize('NFC').trim();
  // eslint-disable-next-line no-control-regex
  if (name.length < 1 || name.length > GROUP_NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) {
    throw badRequest('INVALID_NAME', `Name must be 1..${GROUP_NAME_MAX} characters`);
  }
  return name;
}

export const canRename = (role: GroupRole): boolean => role === 'owner' || role === 'admin';

export const canInvite = (role: GroupRole): boolean => role === 'owner' || role === 'admin';

/** Owner removes anyone but themselves, an admin only plain members, a member nobody. */
export function canRemoveMember(actor: { userId: string; role: GroupRole }, target: { userId: string; role: GroupRole }): boolean {
  if (actor.userId === target.userId) return false;
  if (actor.role === 'owner') return true;
  if (actor.role === 'admin') return target.role === 'member';
  return false;
}

/** Role changes are owner-only and never touch the owner's own seat (use transfer-owner). */
export function canChangeRole(actor: { userId: string; role: GroupRole }, target: { userId: string; role: GroupRole }): boolean {
  return actor.role === 'owner' && actor.userId !== target.userId && target.role !== 'owner';
}

export const canTransferOwner = (role: GroupRole): boolean => role === 'owner';

export const canDissolve = (role: GroupRole): boolean => role === 'owner';

/** The owner has to transfer or dissolve first (409, not 403: the state blocks it). */
export const mustTransferBeforeLeave = (role: GroupRole): boolean => role === 'owner';

export function canonicalPair(a: string, b: string): { low: string; high: string } {
  return a < b ? { low: a, high: b } : { low: b, high: a };
}

export const directPairKey = (a: string, b: string): string => {
  const { low, high } = canonicalPair(a, b);
  return `${low}:${high}`;
};
