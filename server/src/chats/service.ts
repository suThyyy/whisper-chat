/*
 * Direct chats, chat list and roster (plan sections 3, 4 and 6).
 *
 * Unknown chat ids and chats the caller is not an active member of are indistinguishable (404).
 * The roster is built from one store snapshot: membershipRevision, rosterRevision, devices and
 * rosterHash (computeRosterHash, the same function the send path checks) always agree.
 */
import { randomUUID } from 'node:crypto';
import { computeRosterHash, FormatError, type CurrentRoster, type RosterDevice } from '../crypto-verification/index.js';
import type { AuthContext, ChatDirectory, RosterResponse } from '../messages/ports.js';
import {
  badRequest,
  bodyUuid,
  conflict,
  directPairKey,
  exactBody,
  forbidden,
  normalizeUuid,
  notFound
} from '../policy/index.js';
import { chatDto } from './dto.js';
import { parseChatCursor, type AccessStore, type RosterSnapshot } from './store.js';

export const CHAT_PAGE_SIZE = 50;

export interface ChatServiceDeps {
  store: AccessStore;
  now?: () => Date;
}

type ChatJson = ReturnType<typeof chatDto>;

export class ChatService {
  private readonly now: () => Date;

  constructor(private readonly deps: ChatServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async createDirect(auth: AuthContext, body: unknown): Promise<ChatJson> {
    const otherId = bodyUuid(exactBody(body, ['otherUserId']).otherUserId, 'otherUserId');
    if (otherId === auth.userId) throw badRequest('INVALID_TARGET', 'Cannot chat with yourself');
    const now = this.now();
    return this.deps.store.transaction(async (tx) => {
      await tx.lockPair(auth.userId, otherId);
      const other = await tx.getUser(otherId);
      if (!other?.active) throw notFound();
      // Blocked either way looks like "not friends": the blocked side learns nothing.
      if ((await tx.hasBlock(otherId, auth.userId)) || (await tx.hasBlock(auth.userId, otherId))) {
        throw forbidden('NOT_FRIENDS', 'Direct chat requires an accepted friendship');
      }
      const friendship = await tx.findFriendship(auth.userId, otherId);
      if (friendship?.status !== 'accepted') throw forbidden('NOT_FRIENDS', 'Direct chat requires an accepted friendship');

      const pairKey = directPairKey(auth.userId, otherId);
      const existing = await tx.findDirectChat(pairKey);
      if (existing) return chatDto(existing);
      const chat = await tx.insertChat({
        id: randomUUID(),
        type: 'direct',
        name: null,
        creatorId: auth.userId,
        directPairKey: pairKey,
        now
      });
      await tx.upsertMember(chat.id, auth.userId, 'member', now);
      await tx.upsertMember(chat.id, otherId, 'member', now);
      return chatDto(chat);
    });
  }

  async list(auth: AuthContext, cursor: string | undefined): Promise<{ items: ChatJson[]; nextCursor: string | null }> {
    if (cursor !== undefined && (cursor.length > 512 || parseChatCursor(cursor) === null)) {
      throw badRequest('INVALID_CURSOR', 'Invalid cursor');
    }
    const page = await this.deps.store.listChats(auth.userId, CHAT_PAGE_SIZE, cursor ?? null);
    return { items: page.items.map(chatDto), nextCursor: page.nextCursor };
  }

  async roster(auth: AuthContext, chatId: string): Promise<RosterResponse> {
    const snapshot = await this.deps.store.snapshotRoster(chatId);
    if (!snapshot || !snapshot.activeMemberIds.includes(auth.userId)) throw notFound();
    return buildRosterResponse(snapshot);
  }
}

export function buildRosterResponse(snapshot: RosterSnapshot): RosterResponse {
  const devices = [...snapshot.devices].sort((a, b) =>
    a.userId !== b.userId ? (a.userId < b.userId ? -1 : 1) : a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0
  );
  let rosterHash: string;
  try {
    rosterHash = computeRosterHash(devices as RosterDevice[]);
  } catch (error) {
    if (error instanceof FormatError) throw conflict('ROSTER_UNAVAILABLE', 'No approved devices in this chat');
    throw error;
  }
  const deviceVersions = [...snapshot.deviceVersions].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
  return {
    chatId: snapshot.chatId,
    membershipRevision: snapshot.membershipVersion,
    rosterRevision: { membershipVersion: snapshot.membershipVersion, deviceVersions },
    rosterHash,
    devices: devices.map((d) => ({
      userId: d.userId,
      deviceId: d.deviceId,
      keyVersion: d.keyVersion,
      x25519Public: d.x25519Public,
      ed25519Public: d.ed25519Public,
      bundleSignature: d.bundleSignature,
      ...(d.displayName.length >= 1 && d.displayName.length <= 100 ? { displayName: d.displayName } : {})
    }))
  };
}

/** ChatDirectory (messages port) over the access store: same snapshot source as the roster route. */
export class StoreChatDirectory implements ChatDirectory {
  constructor(private readonly store: AccessStore) {}

  async isActiveMember(chatId: string, userId: string): Promise<boolean> {
    const chat = normalizeUuid(chatId);
    const user = normalizeUuid(userId);
    return chat !== null && user !== null && this.store.isActiveMember(chat, user);
  }

  async getRoster(chatId: string): Promise<CurrentRoster | null> {
    const id = normalizeUuid(chatId);
    if (id === null) return null;
    const snapshot = await this.store.snapshotRoster(id);
    if (!snapshot) return null;
    return {
      membershipVersion: snapshot.membershipVersion,
      deviceVersions: snapshot.deviceVersions,
      devices: snapshot.devices.map((d) => ({
        userId: d.userId,
        deviceId: d.deviceId,
        keyVersion: d.keyVersion,
        x25519Public: d.x25519Public,
        ed25519Public: d.ed25519Public
      }))
    };
  }
}
