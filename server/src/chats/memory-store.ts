/*
 * In-memory AccessStore for tests and local runs. Transactions are serialized by a queue and
 * rolled back by restoring a structured clone, which gives the services the same
 * all-or-nothing behaviour the PostgreSQL store gets from row locks.
 */
import { canonicalPair } from '../policy/index.js';
import {
  decodeNameCursor,
  encodeNameCursor,
  parseChatCursor,
  type AccessStore,
  type AccessTx,
  type ChatKind,
  type ChatRecord,
  type FriendshipRecord,
  type InviteRecord,
  type InviteState,
  type MemberRecord,
  type MemberView,
  type PendingInvite,
  type Page,
  type RosterDeviceView,
  type RosterSnapshot,
  type UserRecord
} from './store.js';

interface State {
  users: Map<string, UserRecord & { deviceRosterVersion: number }>;
  devices: RosterDeviceView[];
  blocks: Set<string>;
  friendships: Map<string, FriendshipRecord>;
  chats: Map<string, ChatRecord & { directPairKey: string | null }>;
  members: Map<string, MemberRecord>;
  invites: Map<string, InviteRecord>;
}

const emptyState = (): State => ({
  users: new Map(),
  devices: [],
  blocks: new Set(),
  friendships: new Map(),
  chats: new Map(),
  members: new Map(),
  invites: new Map()
});

const blockKey = (owner: string, target: string): string => `${owner}>${target}`;
const memberKey = (chatId: string, userId: string): string => `${chatId}|${userId}`;
const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function pageOf<T>(rows: T[], limit: number, cursorOf: (row: T) => string): Page<T> {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit && items.length > 0 ? cursorOf(items[items.length - 1] as T) : null };
}

export interface SeedUser {
  id: string;
  displayName: string;
  about?: string;
  active?: boolean;
  createdAt?: Date;
}

export class InMemoryAccessStore implements AccessStore {
  private state: State = emptyState();
  private queue: Promise<unknown> = Promise.resolve();

  addUser(user: SeedUser): void {
    this.state.users.set(user.id, {
      id: user.id,
      displayName: user.displayName,
      about: user.about ?? '',
      createdAt: user.createdAt ?? new Date(),
      active: user.active ?? true,
      deviceRosterVersion: 1
    });
  }

  setUserActive(id: string, active: boolean): void {
    const user = this.state.users.get(id);
    if (user) user.active = active;
  }

  addDevice(device: RosterDeviceView): void {
    this.state.devices.push({ ...device });
  }

  /** Device approve/revoke bumps User.deviceRosterVersion in the devices module. */
  bumpDeviceVersion(userId: string): void {
    const user = this.state.users.get(userId);
    if (user) user.deviceRosterVersion += 1;
  }

  removeDevice(deviceId: string): void {
    this.state.devices = this.state.devices.filter((d) => d.deviceId !== deviceId);
  }

  updateUserProfile(id: string, patch: { displayName?: string; about?: string }): void {
    const user = this.state.users.get(id);
    if (!user) return;
    if (patch.displayName !== undefined) user.displayName = patch.displayName;
    if (patch.about !== undefined) user.about = patch.about;
  }

  hasOwnedActiveGroup(userId: string): boolean {
    for (const member of this.state.members.values()) {
      if (member.userId === userId && member.role === 'owner' && member.leftAt === null) {
        const chat = this.state.chats.get(member.chatId);
        if (chat && chat.type === 'group' && chat.dissolvedAt === null) return true;
      }
    }
    return false;
  }

  anonymizeDeletedUser(userId: string): void {
    const user = this.state.users.get(userId);
    if (user) {
      user.displayName = 'Deleted User';
      user.about = '';
      user.active = false;
      user.deviceRosterVersion += 1;
    }
    this.state.devices = this.state.devices.filter((d) => d.userId !== userId);
  }

  /**
   * Executes inside `transaction(...)`: rejects if user owns any active group, otherwise leaves
   * all active groups (bumping membershipVersion), deletes pending group invites, friendships
   * and blocks, anonymizes the user and returns device targets for group inbox events.
   */
  deleteUserSocialAndGroups(
    userId: string,
    now: Date
  ): {
    ownsGroup: boolean;
    groupUpdates: Array<{ chatId: string; membershipVersion: number; deviceIds: string[] }>;
  } {
    if (this.hasOwnedActiveGroup(userId)) {
      return { ownsGroup: true, groupUpdates: [] };
    }

    const activeGroupMemberships = [...this.state.members.values()]
      .filter((m) => {
        if (m.userId !== userId || m.leftAt !== null) return false;
        const chat = this.state.chats.get(m.chatId);
        return Boolean(chat && chat.type === 'group' && chat.dissolvedAt === null);
      })
      .sort((a, b) => (a.chatId < b.chatId ? -1 : a.chatId > b.chatId ? 1 : 0));

    const groupUpdates: Array<{ chatId: string; membershipVersion: number; deviceIds: string[] }> = [];
    for (const membership of activeGroupMemberships) {
      membership.leftAt = now;
      const chat = this.state.chats.get(membership.chatId);
      if (!chat) continue;
      chat.membershipVersion += 1;

      const remainingUserIds = new Set<string>();
      for (const other of this.state.members.values()) {
        if (other.chatId === chat.id && other.leftAt === null) {
          remainingUserIds.add(other.userId);
        }
      }
      const deviceIds = this.state.devices
        .filter((d) => remainingUserIds.has(d.userId))
        .map((d) => d.deviceId);
      groupUpdates.push({ chatId: chat.id, membershipVersion: chat.membershipVersion, deviceIds });
    }

    for (const [inviteId, invite] of this.state.invites.entries()) {
      if (invite.status === 'pending' && (invite.inviteeId === userId || invite.inviterId === userId)) {
        this.state.invites.delete(inviteId);
      }
    }
    for (const [friendshipId, friendship] of this.state.friendships.entries()) {
      if (friendship.requesterId === userId || friendship.recipientId === userId) {
        this.state.friendships.delete(friendshipId);
      }
    }
    for (const key of [...this.state.blocks]) {
      const [owner, target] = key.split('>');
      if (owner === userId || target === userId) {
        this.state.blocks.delete(key);
      }
    }

    this.anonymizeDeletedUser(userId);
    return { ownsGroup: false, groupUpdates };
  }

  async transaction<T>(fn: (tx: AccessTx) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const backup = structuredClone(this.state);
      try {
        return await fn(this.tx());
      } catch (error) {
        this.state = backup;
        throw error;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private tx(): AccessTx {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the tx object's methods need the store state
    const store = this;
    return {
      async lockPair() {},
      async lockUsers() {},
      async getUser(id) {
        const user = store.state.users.get(id);
        return user ? { ...user } : null;
      },
      async hasBlock(ownerId, targetId) {
        return store.state.blocks.has(blockKey(ownerId, targetId));
      },
      async putBlock(ownerId, targetId) {
        store.state.blocks.add(blockKey(ownerId, targetId));
      },
      async deleteBlock(ownerId, targetId) {
        store.state.blocks.delete(blockKey(ownerId, targetId));
      },
      async findFriendship(a, b) {
        const { low, high } = canonicalPair(a, b);
        for (const row of store.state.friendships.values()) {
          const pair = canonicalPair(row.requesterId, row.recipientId);
          if (pair.low === low && pair.high === high) return { ...row };
        }
        return null;
      },
      async getFriendship(id) {
        const row = store.state.friendships.get(id);
        return row ? { ...row } : null;
      },
      async insertFriendship({ id, requesterId, recipientId, now }) {
        const { low, high } = canonicalPair(requesterId, recipientId);
        for (const row of store.state.friendships.values()) {
          const pair = canonicalPair(row.requesterId, row.recipientId);
          if (pair.low === low && pair.high === high) return false;
        }
        store.state.friendships.set(id, { id, requesterId, recipientId, status: 'pending', createdAt: now, updatedAt: now });
        return true;
      },
      async setFriendship(id, patch, now) {
        const row = store.state.friendships.get(id);
        if (!row) return;
        row.status = patch.status;
        if (patch.requesterId !== undefined) row.requesterId = patch.requesterId;
        if (patch.recipientId !== undefined) row.recipientId = patch.recipientId;
        row.updatedAt = now;
      },
      async deleteFriendship(id) {
        store.state.friendships.delete(id);
      },
      async lockChat(chatId) {
        const chat = store.state.chats.get(chatId);
        return chat ? store.chatRecord(chat) : null;
      },
      async findDirectChat(pairKey) {
        for (const chat of store.state.chats.values()) if (chat.directPairKey === pairKey) return store.chatRecord(chat);
        return null;
      },
      async insertChat({ id, type, name, creatorId, directPairKey, now }) {
        const chat = { id, type, name, creatorId, membershipVersion: 1, dissolvedAt: null, createdAt: now, directPairKey };
        store.state.chats.set(id, chat);
        return store.chatRecord(chat);
      },
      async setChatName(chatId, name) {
        const chat = store.mustChat(chatId);
        chat.name = name;
        return store.chatRecord(chat);
      },
      async bumpMembership(chatId, now, dissolve = false) {
        const chat = store.mustChat(chatId);
        chat.membershipVersion += 1;
        if (dissolve) chat.dissolvedAt = now;
        return store.chatRecord(chat);
      },
      async getMember(chatId, userId) {
        const member = store.state.members.get(memberKey(chatId, userId));
        return member ? { ...member } : null;
      },
      async activeMemberCount(chatId) {
        let count = 0;
        for (const member of store.state.members.values()) if (member.chatId === chatId && member.leftAt === null) count += 1;
        return count;
      },
      async upsertMember(chatId, userId, role, now) {
        store.state.members.set(memberKey(chatId, userId), { chatId, userId, role, joinedAt: now, leftAt: null });
      },
      async setMemberRole(chatId, userId, role) {
        const member = store.state.members.get(memberKey(chatId, userId));
        if (member) member.role = role;
      },
      async endMember(chatId, userId, now) {
        const member = store.state.members.get(memberKey(chatId, userId));
        if (member) member.leftAt = now;
      },
      async peekInvite(id) {
        const invite = store.state.invites.get(id);
        return invite ? { ...invite } : null;
      },
      async getInvite(id) {
        const invite = store.state.invites.get(id);
        return invite ? { ...invite } : null;
      },
      async findPendingInvite(chatId, inviteeId) {
        for (const invite of store.state.invites.values()) {
          if (invite.chatId === chatId && invite.inviteeId === inviteeId && invite.status === 'pending') return { ...invite };
        }
        return null;
      },
      async insertInvite({ id, chatId, inviterId, inviteeId, expiresAt, now }) {
        for (const invite of store.state.invites.values()) {
          if (invite.chatId === chatId && invite.inviteeId === inviteeId && invite.status === 'pending') return false;
        }
        store.state.invites.set(id, { id, chatId, inviterId, inviteeId, status: 'pending', expiresAt, createdAt: now });
        return true;
      },
      async setInviteStatus(id, status: InviteState) {
        const invite = store.state.invites.get(id);
        if (invite) invite.status = status;
      },
      async expirePendingInvites(chatId) {
        for (const invite of store.state.invites.values()) {
          if (invite.chatId === chatId && invite.status === 'pending') invite.status = 'expired';
        }
      }
    };
  }

  private mustChat(chatId: string): ChatRecord & { directPairKey: string | null } {
    const chat = this.state.chats.get(chatId);
    if (!chat) throw new Error('unknown chat');
    return chat;
  }

  private chatRecord(chat: ChatRecord): ChatRecord {
    return {
      id: chat.id,
      type: chat.type as ChatKind,
      name: chat.name,
      creatorId: chat.creatorId,
      membershipVersion: chat.membershipVersion,
      dissolvedAt: chat.dissolvedAt,
      createdAt: chat.createdAt
    };
  }

  async searchUsers(actorId: string, prefix: string, limit: number, cursor: string | null): Promise<Page<UserRecord>> {
    const needle = prefix.toLowerCase();
    const rows = [...this.state.users.values()]
      .filter(
        (u) =>
          u.id !== actorId &&
          u.active &&
          u.displayName.toLowerCase().startsWith(needle) &&
          !this.state.blocks.has(blockKey(u.id, actorId))
      )
      .map((u) => ({ id: u.id, displayName: u.displayName, about: u.about, createdAt: u.createdAt, active: u.active }))
      .sort((a, b) => {
        const an = a.displayName.toLowerCase();
        const bn = b.displayName.toLowerCase();
        return an < bn ? -1 : an > bn ? 1 : byId(a, b);
      });
    return this.nameKeyset(rows, limit, cursor);
  }

  private nameKeyset(rows: UserRecord[], limit: number, cursor: string | null): Page<UserRecord> {
    const at = cursor === null ? null : decodeNameCursor(cursor);
    const after =
      at === null
        ? rows
        : rows.filter((u) => {
            const name = u.displayName.toLowerCase();
            return name > at.name || (name === at.name && u.id > at.id);
          });
    return pageOf(after.slice(0, limit + 1), limit, (u) => encodeNameCursor(u.displayName.toLowerCase(), u.id));
  }

  async listFriends(actorId: string, limit: number, cursor: string | null): Promise<Page<UserRecord>> {
    const rows: UserRecord[] = [];
    for (const f of this.state.friendships.values()) {
      if (f.status !== 'accepted') continue;
      const other = f.requesterId === actorId ? f.recipientId : f.recipientId === actorId ? f.requesterId : null;
      const user = other ? this.state.users.get(other) : undefined;
      if (user?.active) rows.push({ id: user.id, displayName: user.displayName, about: user.about, createdAt: user.createdAt, active: true });
    }
    rows.sort((a, b) => {
      const an = a.displayName.toLowerCase();
      const bn = b.displayName.toLowerCase();
      return an < bn ? -1 : an > bn ? 1 : byId(a, b);
    });
    return this.nameKeyset(rows, limit, cursor);
  }

  async listFriendRequests(actorId: string, direction: 'incoming' | 'outgoing'): Promise<Array<{ request: FriendshipRecord; user: UserRecord }>> {
    const rows: Array<{ request: FriendshipRecord; user: UserRecord }> = [];
    for (const f of this.state.friendships.values()) {
      if (f.status !== 'pending' || (direction === 'incoming' ? f.recipientId : f.requesterId) !== actorId) continue;
      const user = this.state.users.get(direction === 'incoming' ? f.requesterId : f.recipientId);
      if (user?.active) {
        rows.push({ request: { ...f }, user: { id: user.id, displayName: user.displayName, about: user.about, createdAt: user.createdAt, active: true } });
      }
    }
    return rows.sort((a, b) => b.request.createdAt.getTime() - a.request.createdAt.getTime() || byId(a.request, b.request));
  }

  async listBlocks(actorId: string): Promise<UserRecord[]> {
    const rows: UserRecord[] = [];
    for (const key of this.state.blocks) {
      const [owner, target] = key.split('>');
      const user = owner === actorId && target ? this.state.users.get(target) : undefined;
      if (user) rows.push({ id: user.id, displayName: user.displayName, about: user.about, createdAt: user.createdAt, active: user.active });
    }
    return rows.sort(byId);
  }

  async listChats(actorId: string, limit: number, cursor: string | null): Promise<Page<ChatRecord>> {
    const rows: ChatRecord[] = [];
    for (const member of this.state.members.values()) {
      if (member.userId !== actorId || member.leftAt !== null) continue;
      const chat = this.state.chats.get(member.chatId);
      if (chat && chat.dissolvedAt === null) rows.push(this.chatRecord(chat));
    }
    rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
    const key = (c: ChatRecord): string => `${c.createdAt.getTime()}:${c.id}`;
    const at = cursor === null ? null : parseChatCursor(cursor);
    const after = at === null ? rows : rows.filter((c) => c.createdAt.getTime() < at.ms || (c.createdAt.getTime() === at.ms && c.id < at.id));
    return pageOf(after.slice(0, limit + 1), limit, key);
  }

  async isActiveMember(chatId: string, userId: string): Promise<boolean> {
    const chat = this.state.chats.get(chatId);
    const member = this.state.members.get(memberKey(chatId, userId));
    if (!chat || chat.dissolvedAt !== null || !member || member.leftAt !== null) return false;
    if (chat.type === 'direct') {
      for (const other of this.state.members.values()) {
        if (other.chatId === chatId && other.leftAt === null && other.userId !== userId) {
          if (this.state.blocks.has(blockKey(userId, other.userId)) || this.state.blocks.has(blockKey(other.userId, userId))) {
            return false;
          }
        }
      }
    }
    return true;
  }

  async snapshotRoster(chatId: string): Promise<RosterSnapshot | null> {
    const chat = this.state.chats.get(chatId);
    if (!chat || chat.dissolvedAt !== null) return null;
    const activeMemberIds = [...this.state.members.values()]
      .filter((m) => m.chatId === chatId && m.leftAt === null)
      .map((m) => m.userId)
      .sort();
    const deviceVersions = activeMemberIds.map((userId) => ({ userId, version: this.state.users.get(userId)?.deviceRosterVersion ?? 1 }));
    const devices = this.state.devices.filter((d) => activeMemberIds.includes(d.userId)).map((d) => ({ ...d }));
    return { chatId, membershipVersion: chat.membershipVersion, activeMemberIds, deviceVersions, devices };
  }

  async listMembers(chatId: string, actorId: string): Promise<{ chat: ChatRecord; members: MemberView[] } | null> {
    const chat = this.state.chats.get(chatId);
    if (!chat || chat.dissolvedAt !== null) return null;
    const active = [...this.state.members.values()].filter((m) => m.chatId === chatId && m.leftAt === null);
    if (!active.some((m) => m.userId === actorId)) return null;
    const members = active
      .map((m) => ({ userId: m.userId, displayName: this.state.users.get(m.userId)?.displayName ?? '', role: m.role, joinedAt: m.joinedAt }))
      .sort((a, b) => a.joinedAt.getTime() - b.joinedAt.getTime() || (a.userId < b.userId ? -1 : 1));
    return { chat: this.chatRecord(chat), members };
  }

  async listPendingInvites(inviteeId: string, now: Date): Promise<PendingInvite[]> {
    return [...this.state.invites.values()]
      .filter((i) => i.inviteeId === inviteeId && i.status === 'pending' && i.expiresAt > now && this.state.chats.get(i.chatId)?.dissolvedAt === null)
      .map((i) => ({
        invite: { ...i },
        chatName: this.state.chats.get(i.chatId)?.name ?? null,
        inviterName: this.state.users.get(i.inviterId)?.displayName ?? ''
      }))
      .sort((a, b) => b.invite.createdAt.getTime() - a.invite.createdAt.getTime() || byId(a.invite, b.invite));
  }

  async listPresencePeers(userId: string): Promise<string[]> {
    const peers = new Set<string>();
    const isBlockedEitherWay = (a: string, b: string): boolean =>
      this.state.blocks.has(blockKey(a, b)) || this.state.blocks.has(blockKey(b, a));

    for (const f of this.state.friendships.values()) {
      if (f.status !== 'accepted') continue;
      const other = f.requesterId === userId ? f.recipientId : f.recipientId === userId ? f.requesterId : null;
      if (other && this.state.users.get(other)?.active && !isBlockedEitherWay(userId, other)) {
        peers.add(other);
      }
    }

    const myChats = new Set<string>();
    for (const m of this.state.members.values()) {
      if (m.userId === userId && m.leftAt === null) {
        const chat = this.state.chats.get(m.chatId);
        if (chat && chat.dissolvedAt === null) myChats.add(m.chatId);
      }
    }
    for (const m of this.state.members.values()) {
      if (!myChats.has(m.chatId) || m.leftAt !== null || m.userId === userId) continue;
      const chat = this.state.chats.get(m.chatId);
      if (!chat || !this.state.users.get(m.userId)?.active) continue;
      if (chat.type === 'direct' && isBlockedEitherWay(userId, m.userId)) continue;
      peers.add(m.userId);
    }
    return [...peers];
  }

  async filterPresenceTargets(viewerId: string, targetIds: readonly string[]): Promise<string[]> {
    const allowed = new Set(await this.listPresencePeers(viewerId));
    allowed.add(viewerId);
    return targetIds.filter((id) => allowed.has(id));
  }
}
