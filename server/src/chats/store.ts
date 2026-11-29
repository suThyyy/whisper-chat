/*
 * Persistence port of the access slice (friends, blocks, direct chats, groups, roster).
 *
 * Decisions (who may do what) are written once in the services, on top of the transactional
 * primitives of AccessTx; the in-memory and PostgreSQL stores only implement the primitives.
 * Inside `transaction` every read that guards a write takes the row lock the plan requires:
 * lock order is pair advisory lock -> Chat row -> User rows (ascending id) -> the rest.
 */
import type { GroupRole } from '../policy/index.js';

export type FriendStatus = 'pending' | 'accepted' | 'rejected';
export type InviteState = 'pending' | 'accepted' | 'rejected' | 'expired';
export type ChatKind = 'direct' | 'group';

export interface UserRecord {
  id: string;
  displayName: string;
  about: string;
  createdAt: Date;
  /** Not disabled and not deleted. */
  active: boolean;
}

export interface FriendshipRecord {
  id: string;
  requesterId: string;
  recipientId: string;
  status: FriendStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface ChatRecord {
  id: string;
  type: ChatKind;
  name: string | null;
  creatorId: string;
  membershipVersion: number;
  dissolvedAt: Date | null;
  createdAt: Date;
}

export interface MemberRecord {
  chatId: string;
  userId: string;
  role: GroupRole;
  joinedAt: Date;
  leftAt: Date | null;
}

export interface InviteRecord {
  id: string;
  chatId: string;
  inviterId: string;
  inviteeId: string;
  status: InviteState;
  expiresAt: Date;
  createdAt: Date;
}

export interface PendingInvite {
  invite: InviteRecord;
  chatName: string | null;
  inviterName: string;
}

export interface MemberView {
  userId: string;
  displayName: string;
  role: GroupRole;
  joinedAt: Date;
}

export interface RosterDeviceView {
  userId: string;
  deviceId: string;
  keyVersion: number;
  x25519Public: string;
  ed25519Public: string;
  bundleSignature: string;
  displayName: string;
}

/** One consistent read of a chat: membership, device-roster versions and approved devices. */
export interface RosterSnapshot {
  chatId: string;
  membershipVersion: number;
  activeMemberIds: string[];
  /** One entry per active member, ascending userId. */
  deviceVersions: Array<{ userId: string; version: number }>;
  devices: RosterDeviceView[];
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface AccessTx {
  /** Serializes friend/block/direct-chat changes of one user pair. */
  lockPair(a: string, b: string): Promise<void>;
  /** Row locks on the users' device-roster rows, ascending id (FOR SHARE). */
  lockUsers(ids: readonly string[]): Promise<void>;
  getUser(id: string): Promise<UserRecord | null>;

  hasBlock(ownerId: string, targetId: string): Promise<boolean>;
  putBlock(ownerId: string, targetId: string, now: Date): Promise<void>;
  deleteBlock(ownerId: string, targetId: string): Promise<void>;

  findFriendship(a: string, b: string): Promise<FriendshipRecord | null>;
  getFriendship(id: string): Promise<FriendshipRecord | null>;
  /** False when the pair already has a row (lost a race). */
  insertFriendship(input: { id: string; requesterId: string; recipientId: string; now: Date }): Promise<boolean>;
  setFriendship(id: string, patch: { status: FriendStatus; requesterId?: string; recipientId?: string }, now: Date): Promise<void>;
  deleteFriendship(id: string): Promise<void>;

  /** Chat row FOR UPDATE; null when missing. */
  lockChat(chatId: string): Promise<ChatRecord | null>;
  findDirectChat(pairKey: string): Promise<ChatRecord | null>;
  insertChat(input: { id: string; type: ChatKind; name: string | null; creatorId: string; directPairKey: string | null; now: Date }): Promise<ChatRecord>;
  setChatName(chatId: string, name: string, now: Date): Promise<ChatRecord>;
  /** membershipVersion + 1, optionally dissolving the chat. */
  bumpMembership(chatId: string, now: Date, dissolve?: boolean): Promise<ChatRecord>;

  getMember(chatId: string, userId: string): Promise<MemberRecord | null>;
  activeMemberCount(chatId: string): Promise<number>;
  /** Insert or reactivate (leftAt cleared, joinedAt reset). */
  upsertMember(chatId: string, userId: string, role: GroupRole, now: Date): Promise<void>;
  setMemberRole(chatId: string, userId: string, role: GroupRole): Promise<void>;
  endMember(chatId: string, userId: string, now: Date): Promise<void>;

  /** Plain read, takes no lock: used to find the chat to lock first. */
  peekInvite(id: string): Promise<InviteRecord | null>;
  getInvite(id: string): Promise<InviteRecord | null>;
  findPendingInvite(chatId: string, inviteeId: string): Promise<InviteRecord | null>;
  /** False when a pending invite for (chat, invitee) already exists. */
  insertInvite(input: { id: string; chatId: string; inviterId: string; inviteeId: string; expiresAt: Date; now: Date }): Promise<boolean>;
  setInviteStatus(id: string, status: InviteState, now: Date): Promise<void>;
  expirePendingInvites(chatId: string, now: Date): Promise<void>;
}

export interface AccessStore {
  transaction<T>(fn: (tx: AccessTx) => Promise<T>): Promise<T>;

  /** Case-insensitive display-name prefix; excludes the actor, inactive users and users who blocked the actor. */
  searchUsers(actorId: string, prefix: string, limit: number, cursor: string | null): Promise<Page<UserRecord>>;
  listFriends(actorId: string, limit: number, cursor: string | null): Promise<Page<UserRecord>>;
  /** Pending requests, newest first, each with the other party's profile. */
  listFriendRequests(actorId: string, direction: 'incoming' | 'outgoing'): Promise<Array<{ request: FriendshipRecord; user: UserRecord }>>;
  listBlocks(actorId: string): Promise<UserRecord[]>;

  /** Chats the user is an active member of, newest first. */
  listChats(actorId: string, limit: number, cursor: string | null): Promise<Page<ChatRecord>>;
  /** Live chat and active membership (false for direct chats if either party blocked the other). */
  isActiveMember(chatId: string, userId: string): Promise<boolean>;
  /** Null for a missing or dissolved chat. */
  snapshotRoster(chatId: string): Promise<RosterSnapshot | null>;

  /** Null unless the chat is live and the actor is an active member of it. */
  listMembers(chatId: string, actorId: string): Promise<{ chat: ChatRecord; members: MemberView[] } | null>;
  listPendingInvites(inviteeId: string, now: Date): Promise<PendingInvite[]>;

  /** Accepted friends and active co-members of live non-blocked chats. */
  listPresencePeers(userId: string): Promise<string[]>;
  /** Subset of `targetIds` that `viewerId` is allowed to observe presence for (peers plus self). */
  filterPresenceTargets(viewerId: string, targetIds: readonly string[]): Promise<string[]>;
}

const CHAT_CURSOR_RE = /^([0-9]{1,16}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** Chat list cursor: `<createdAt ms>:<chatId>`; null when malformed. */
export function parseChatCursor(cursor: string): { ms: number; id: string } | null {
  const match = CHAT_CURSOR_RE.exec(cursor);
  return match?.[1] && match[2] ? { ms: Number(match[1]), id: match[2] } : null;
}

/** Opaque keyset cursor over (lower(displayName), id). */
export function encodeNameCursor(name: string, id: string): string {
  return Buffer.from(JSON.stringify([name, id]), 'utf8').toString('base64url');
}

export function decodeNameCursor(cursor: string): { name: string; id: string } | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return { name: parsed[0], id: parsed[1] };
    }
  } catch {
    // fall through
  }
  return null;
}
