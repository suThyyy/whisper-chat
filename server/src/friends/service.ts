/*
 * User search, friend requests and blocks (plan sections 3 and 6).
 *
 * The search never returns e-mail. A block removes any friendship or pending request between the
 * pair, and a blocked user's request, search and direct-chat attempts answer like "no such user"
 * so the block itself is not revealed.
 */
import { randomUUID } from 'node:crypto';
import type { AuthContext } from '../messages/ports.js';
import { friendRequestDto, friendRequestEntry, userProfile } from '../chats/dto.js';
import { decodeNameCursor, type AccessStore } from '../chats/store.js';
import {
  badRequest,
  bodyUuid,
  conflict,
  directPairKey,
  exactBody,
  forbidden,
  notFound,
  pathUuid,
  SEARCH_MAX_CHARS,
  SEARCH_MIN_CHARS,
  SEARCH_PAGE_SIZE
} from '../policy/index.js';
import { RULES, type RateLimiter } from '../rate-limit/limiter.js';

export const FRIEND_PAGE_SIZE = 50;

export interface FriendServiceDeps {
  store: AccessStore;
  limiter?: RateLimiter;
  now?: () => Date;
}

type UserJson = ReturnType<typeof userProfile>;

function validCursor(cursor: string | undefined): string | null {
  if (cursor === undefined) return null;
  if (cursor.length > 512 || decodeNameCursor(cursor) === null) throw badRequest('INVALID_CURSOR', 'Invalid cursor');
  return cursor;
}

export class FriendService {
  private readonly now: () => Date;

  constructor(private readonly deps: FriendServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async search(auth: AuthContext, query: unknown, cursor: string | undefined): Promise<{ items: UserJson[]; nextCursor: string | null }> {
    if (typeof query !== 'string') throw badRequest('INVALID_QUERY', 'query is required');
    const prefix = query.normalize('NFC').trim();
    const chars = [...prefix].length;
    if (chars < SEARCH_MIN_CHARS || chars > SEARCH_MAX_CHARS) {
      throw badRequest('INVALID_QUERY', `query must be ${SEARCH_MIN_CHARS}..${SEARCH_MAX_CHARS} characters`);
    }
    const page = await this.deps.store.searchUsers(auth.userId, prefix, SEARCH_PAGE_SIZE, validCursor(cursor));
    return { items: page.items.map(userProfile), nextCursor: page.nextCursor };
  }

  async listFriends(auth: AuthContext, cursor: string | undefined): Promise<{ items: UserJson[]; nextCursor: string | null }> {
    const page = await this.deps.store.listFriends(auth.userId, FRIEND_PAGE_SIZE, validCursor(cursor));
    return { items: page.items.map(userProfile), nextCursor: page.nextCursor };
  }

  async listRequests(auth: AuthContext, direction: unknown) {
    if (direction !== undefined && direction !== 'incoming' && direction !== 'outgoing') {
      throw badRequest('BAD_REQUEST', 'direction must be incoming or outgoing');
    }
    const rows = await this.deps.store.listFriendRequests(auth.userId, direction ?? 'incoming');
    return { items: rows.map((row) => friendRequestEntry(row.request, row.user)) };
  }

  async createRequest(auth: AuthContext, body: unknown) {
    const targetId = bodyUuid(exactBody(body, ['targetUserId']).targetUserId, 'targetUserId');
    if (targetId === auth.userId) throw badRequest('INVALID_TARGET', 'Cannot send a request to yourself');
    if (this.deps.limiter) {
      await this.deps.limiter.consume([RULES.friendRequestPair, directPairKey(auth.userId, targetId)]);
    }
    const now = this.now();
    const row = await this.deps.store.transaction(async (tx) => {
      await tx.lockPair(auth.userId, targetId);
      const target = await tx.getUser(targetId);
      if (!target?.active) throw notFound();
      if (await tx.hasBlock(targetId, auth.userId)) throw notFound();
      if (await tx.hasBlock(auth.userId, targetId)) throw forbidden('USER_BLOCKED', 'Unblock this user first');

      const existing = await tx.findFriendship(auth.userId, targetId);
      if (existing) {
        if (existing.status === 'accepted') throw conflict('ALREADY_FRIENDS', 'Already friends');
        if (existing.status === 'pending') throw conflict('REQUEST_PENDING', 'A friend request is already pending');
        await tx.setFriendship(existing.id, { status: 'pending', requesterId: auth.userId, recipientId: targetId }, now);
        return { ...existing, requesterId: auth.userId, recipientId: targetId, status: 'pending' as const, updatedAt: now };
      }
      const id = randomUUID();
      if (!(await tx.insertFriendship({ id, requesterId: auth.userId, recipientId: targetId, now }))) {
        throw conflict('REQUEST_PENDING', 'A friend request is already pending');
      }
      return { id, requesterId: auth.userId, recipientId: targetId, status: 'pending' as const, createdAt: now, updatedAt: now };
    });
    return friendRequestDto(row);
  }

  async respond(auth: AuthContext, requestId: string, decision: 'accept' | 'reject') {
    const id = pathUuid(requestId);
    const now = this.now();
    return this.deps.store.transaction(async (tx) => {
      const row = await tx.getFriendship(id);
      if (!row || (row.requesterId !== auth.userId && row.recipientId !== auth.userId)) throw notFound();
      if (row.recipientId !== auth.userId) throw forbidden('NOT_RECIPIENT', 'Only the recipient can answer a friend request');
      if (row.status !== 'pending') throw conflict('REQUEST_NOT_PENDING', 'Friend request is no longer pending');
      if (decision === 'reject') {
        await tx.setFriendship(id, { status: 'rejected' }, now);
        return null;
      }
      if ((await tx.hasBlock(row.requesterId, auth.userId)) || (await tx.hasBlock(auth.userId, row.requesterId))) {
        throw conflict('REQUEST_NOT_PENDING', 'Friend request is no longer pending');
      }
      await tx.setFriendship(id, { status: 'accepted' }, now);
      return { id, userId: auth.userId, friendUserId: row.requesterId, since: now.getTime() };
    });
  }

  async removeFriend(auth: AuthContext, userId: string): Promise<void> {
    const otherId = pathUuid(userId);
    await this.deps.store.transaction(async (tx) => {
      await tx.lockPair(auth.userId, otherId);
      const row = await tx.findFriendship(auth.userId, otherId);
      if (row?.status !== 'accepted') throw notFound();
      await tx.deleteFriendship(row.id);
    });
  }

  async block(auth: AuthContext, userId: string): Promise<void> {
    const targetId = pathUuid(userId);
    if (targetId === auth.userId) throw badRequest('INVALID_TARGET', 'Cannot block yourself');
    const now = this.now();
    await this.deps.store.transaction(async (tx) => {
      await tx.lockPair(auth.userId, targetId);
      if (!(await tx.getUser(targetId))) throw notFound();
      await tx.putBlock(auth.userId, targetId, now);
      const row = await tx.findFriendship(auth.userId, targetId);
      if (row) await tx.deleteFriendship(row.id);
    });
  }

  async unblock(auth: AuthContext, userId: string): Promise<void> {
    const targetId = pathUuid(userId);
    await this.deps.store.transaction(async (tx) => {
      await tx.lockPair(auth.userId, targetId);
      await tx.deleteBlock(auth.userId, targetId);
    });
  }

  async listBlocks(auth: AuthContext) {
    return { items: (await this.deps.store.listBlocks(auth.userId)).map(userProfile) };
  }
}
