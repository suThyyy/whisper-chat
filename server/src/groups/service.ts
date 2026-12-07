/*
 * Group lifecycle and permissions (plan section 3 matrix, section 4 lock order).
 *
 * Every mutation runs in one store transaction: Chat row FOR UPDATE first, then the involved User
 * rows, then the checks and writes. Membership and role changes bump membershipVersion in the same
 * transaction, so a send that built its envelope on the old revision fails with ROSTER_CHANGED.
 * Permission is decided on rows read under that lock, never on state read before it.
 */
import { randomUUID } from 'node:crypto';
import type { AuthContext } from '../messages/ports.js';
import { chatDto, groupInviteDto, groupInviteEntry } from '../chats/dto.js';
import type { AccessStore, AccessTx, ChatRecord, InviteRecord, MemberRecord } from '../chats/store.js';
import {
  type ApiError,
  badRequest,
  bodyUuid,
  canChangeRole,
  canDissolve,
  canInvite,
  canRemoveMember,
  canRename,
  canTransferOwner,
  conflict,
  exactBody,
  forbidden,
  groupName,
  INVITE_TTL_MS,
  MAX_GROUP_MEMBERS,
  mustTransferBeforeLeave,
  notFound,
  pathUuid,
  unauthorized
} from '../policy/index.js';

/** Recent-reauth proof (auth module); absent means transfer/dissolve stay closed. */
export interface ReauthVerifier {
  verify(auth: AuthContext, reauthToken: string): Promise<boolean>;
}

export interface GroupServiceDeps {
  store: AccessStore;
  reauth?: ReauthVerifier;
  now?: () => Date;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: ApiError };

export class GroupService {
  private readonly now: () => Date;

  constructor(private readonly deps: GroupServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async create(auth: AuthContext, body: unknown) {
    const name = groupName(exactBody(body, ['name']).name);
    const now = this.now();
    return this.deps.store.transaction(async (tx) => {
      const chat = await tx.insertChat({ id: randomUUID(), type: 'group', name, creatorId: auth.userId, directPairKey: null, now });
      await tx.upsertMember(chat.id, auth.userId, 'owner', now);
      return chatDto(chat);
    });
  }

  async rename(auth: AuthContext, chatIdParam: string, body: unknown) {
    const chatId = pathUuid(chatIdParam);
    const name = groupName(exactBody(body, ['name']).name);
    const now = this.now();
    return this.deps.store.transaction(async (tx) => {
      const { actor } = await this.lockedGroup(tx, chatId, auth.userId);
      if (!canRename(actor.role)) throw forbidden('FORBIDDEN', 'Only owner or admin can rename the group');
      return chatDto(await tx.setChatName(chatId, name, now));
    });
  }

  async invite(auth: AuthContext, chatIdParam: string, body: unknown) {
    const chatId = pathUuid(chatIdParam);
    const inviteeId = bodyUuid(exactBody(body, ['userId']).userId, 'userId');
    const now = this.now();
    return this.deps.store.transaction(async (tx) => {
      const { actor } = await this.lockedGroup(tx, chatId, auth.userId, [inviteeId]);
      if (!canInvite(actor.role)) throw forbidden('FORBIDDEN', 'Only owner or admin can invite');
      if (inviteeId === auth.userId) throw conflict('ALREADY_MEMBER', 'Already a member');
      const invitee = await tx.getUser(inviteeId);
      if (!invitee?.active) throw notFound();

      await tx.lockPair(auth.userId, inviteeId);
      const blocked = (await tx.hasBlock(auth.userId, inviteeId)) || (await tx.hasBlock(inviteeId, auth.userId));
      const friendship = await tx.findFriendship(auth.userId, inviteeId);
      if (blocked || friendship?.status !== 'accepted') throw forbidden('NOT_FRIENDS', 'Only accepted friends can be invited');

      const member = await tx.getMember(chatId, inviteeId);
      if (member && member.leftAt === null) throw conflict('ALREADY_MEMBER', 'Already a member');
      if (await tx.findPendingInvite(chatId, inviteeId)) throw conflict('INVITE_EXISTS', 'An invite is already pending');
      if ((await tx.activeMemberCount(chatId)) >= MAX_GROUP_MEMBERS) throw conflict('GROUP_FULL', 'Group is full');

      const invite: InviteRecord = {
        id: randomUUID(),
        chatId,
        inviterId: auth.userId,
        inviteeId,
        status: 'pending',
        expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
        createdAt: now
      };
      if (!(await tx.insertInvite({ id: invite.id, chatId, inviterId: auth.userId, inviteeId, expiresAt: invite.expiresAt, now }))) {
        throw conflict('INVITE_EXISTS', 'An invite is already pending');
      }
      return groupInviteDto(invite);
    });
  }

  async respondInvite(auth: AuthContext, inviteIdParam: string, decision: 'accept' | 'reject') {
    const inviteId = pathUuid(inviteIdParam);
    const now = this.now();
    const outcome = await this.deps.store.transaction<Outcome<ReturnType<typeof chatDto> | null>>(async (tx) => {
      const peek = await tx.peekInvite(inviteId);
      if (!peek || peek.inviteeId !== auth.userId) throw notFound();
      // Chat first (lock order), then the invite row.
      const chat = await tx.lockChat(peek.chatId);
      await tx.lockUsers([auth.userId, peek.inviterId]);
      const invite = await tx.getInvite(inviteId);
      if (!chat || chat.dissolvedAt !== null || !invite) throw notFound();
      const actorUser = await tx.getUser(auth.userId);
      if (!actorUser?.active) return fail(unauthorized());
      if (invite.status !== 'pending') return fail(conflict('INVITE_NOT_PENDING', 'Invite is no longer pending'));
      if (decision === 'reject') {
        await tx.setInviteStatus(inviteId, 'rejected', now);
        return { ok: true, value: null };
      }
      if (invite.expiresAt <= now) {
        await tx.setInviteStatus(inviteId, 'expired', now);
        return fail(conflict('INVITE_EXPIRED', 'Invite has expired'));
      }
      const inviterUser = await tx.getUser(invite.inviterId);
      const inviter = await tx.getMember(chat.id, invite.inviterId);
      const blocked =
        (await tx.hasBlock(invite.inviterId, auth.userId)) || (await tx.hasBlock(auth.userId, invite.inviterId));
      if (!inviterUser?.active || !inviter || inviter.leftAt !== null || !canInvite(inviter.role) || blocked) {
        await tx.setInviteStatus(inviteId, 'expired', now);
        return fail(conflict('INVITE_INVALID', 'Invite is no longer valid'));
      }
      const existing = await tx.getMember(chat.id, auth.userId);
      if (existing && existing.leftAt === null) {
        await tx.setInviteStatus(inviteId, 'accepted', now);
        return { ok: true, value: chatDto(chat) };
      }
      if ((await tx.activeMemberCount(chat.id)) >= MAX_GROUP_MEMBERS) return fail(conflict('GROUP_FULL', 'Group is full'));
      await tx.upsertMember(chat.id, auth.userId, 'member', now);
      const bumped = await tx.bumpMembership(chat.id, now);
      await tx.setInviteStatus(inviteId, 'accepted', now);
      return { ok: true, value: chatDto(bumped) };
    });
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  async removeMember(auth: AuthContext, chatIdParam: string, userIdParam: string): Promise<void> {
    const chatId = pathUuid(chatIdParam);
    const targetId = pathUuid(userIdParam);
    const now = this.now();
    await this.deps.store.transaction(async (tx) => {
      const { actor } = await this.lockedGroup(tx, chatId, auth.userId, [targetId]);
      const target = await this.activeMember(tx, chatId, targetId);
      if (!target) throw notFound();
      if (!canRemoveMember(actor, target)) throw forbidden('FORBIDDEN', 'Not allowed to remove this member');
      await tx.endMember(chatId, targetId, now);
      await tx.bumpMembership(chatId, now);
    });
  }

  async leave(auth: AuthContext, chatIdParam: string): Promise<void> {
    const chatId = pathUuid(chatIdParam);
    const now = this.now();
    await this.deps.store.transaction(async (tx) => {
      const { actor } = await this.lockedGroup(tx, chatId, auth.userId);
      if (mustTransferBeforeLeave(actor.role)) {
        throw conflict('OWNER_MUST_TRANSFER', 'Transfer ownership or dissolve the group first');
      }
      await tx.endMember(chatId, auth.userId, now);
      await tx.bumpMembership(chatId, now);
    });
  }

  async changeRole(auth: AuthContext, chatIdParam: string, userIdParam: string, body: unknown) {
    const chatId = pathUuid(chatIdParam);
    const targetId = pathUuid(userIdParam);
    const role = exactBody(body, ['role']).role;
    if (role !== 'admin' && role !== 'member') throw badRequest('INVALID_ROLE', 'role must be admin or member');
    const now = this.now();
    return this.deps.store.transaction(async (tx) => {
      const { actor } = await this.lockedGroup(tx, chatId, auth.userId, [targetId]);
      const target = await this.activeMember(tx, chatId, targetId);
      if (!target) throw notFound();
      if (!canChangeRole(actor, target)) throw forbidden('FORBIDDEN', 'Only the owner can change roles');
      if (target.role !== role) {
        await tx.setMemberRole(chatId, targetId, role);
        await tx.bumpMembership(chatId, now);
      }
      return { userId: targetId, role, joinedAt: target.joinedAt.getTime() };
    });
  }

  async transferOwner(auth: AuthContext, chatIdParam: string, body: unknown, reauthToken?: string): Promise<void> {
    const chatId = pathUuid(chatIdParam);
    const fields = exactBody(body, ['newOwnerUserId', 'reauthToken']);
    const newOwnerId = bodyUuid(fields.newOwnerUserId, 'newOwnerUserId');
    const token = typeof fields.reauthToken === 'string' ? fields.reauthToken : reauthToken;
    const now = this.now();
    await this.deps.store.transaction(async (tx) => {
      const { actor } = await this.lockedGroup(tx, chatId, auth.userId, [newOwnerId]);
      const actorUser = await tx.getUser(auth.userId);
      if (!actorUser?.active) throw unauthorized();
      if (!canTransferOwner(actor.role)) throw forbidden('FORBIDDEN', 'Only the owner can transfer ownership');
      await this.requireReauth(auth, token);
      const targetUser = await tx.getUser(newOwnerId);
      const next = await this.activeMember(tx, chatId, newOwnerId);
      if (!targetUser?.active || !next || newOwnerId === auth.userId) {
        throw conflict('INVALID_NEW_OWNER', 'New owner must be another active member');
      }
      await tx.setMemberRole(chatId, auth.userId, 'admin');
      await tx.setMemberRole(chatId, newOwnerId, 'owner');
      await tx.bumpMembership(chatId, now);
    });
  }

  async dissolve(auth: AuthContext, chatIdParam: string, reauthToken: string | undefined): Promise<void> {
    const chatId = pathUuid(chatIdParam);
    const now = this.now();
    await this.deps.store.transaction(async (tx) => {
      const { actor } = await this.lockedGroup(tx, chatId, auth.userId);
      if (!canDissolve(actor.role)) throw forbidden('FORBIDDEN', 'Only the owner can dissolve the group');
      await this.requireReauth(auth, reauthToken);
      await tx.expirePendingInvites(chatId, now);
      await tx.bumpMembership(chatId, now, true);
    });
  }

  async listMembers(auth: AuthContext, chatIdParam: string) {
    const chatId = pathUuid(chatIdParam);
    const found = await this.deps.store.listMembers(chatId, auth.userId);
    if (!found || found.chat.type !== 'group') throw notFound();
    const mine = found.members.find((m) => m.userId === auth.userId);
    if (!mine) throw notFound();
    return {
      chatId,
      myRole: mine.role,
      members: found.members.map((m) => ({ userId: m.userId, displayName: m.displayName, role: m.role, joinedAt: m.joinedAt.getTime() }))
    };
  }

  async listInvites(auth: AuthContext) {
    const invites = await this.deps.store.listPendingInvites(auth.userId, this.now());
    return { items: invites.map((row) => groupInviteEntry(row.invite, row.chatName, row.inviterName)) };
  }

  private async requireReauth(auth: AuthContext, token: string | undefined): Promise<void> {
    if (!token || !this.deps.reauth || !(await this.deps.reauth.verify(auth, token))) {
      throw forbidden('REAUTH_REQUIRED', 'Recent re-authentication required');
    }
  }

  private async activeMember(tx: AccessTx, chatId: string, userId: string): Promise<MemberRecord | null> {
    const member = await tx.getMember(chatId, userId);
    return member && member.leftAt === null ? member : null;
  }

  /** Lock order: Chat row, then User rows ascending; the actor must be an active member of a live group. */
  private async lockedGroup(
    tx: AccessTx,
    chatId: string,
    actorId: string,
    others: readonly string[] = []
  ): Promise<{ chat: ChatRecord; actor: MemberRecord }> {
    const chat = await tx.lockChat(chatId);
    if (!chat || chat.type !== 'group' || chat.dissolvedAt !== null) throw notFound();
    await tx.lockUsers([actorId, ...others]);
    const actor = await this.activeMember(tx, chatId, actorId);
    if (!actor) throw notFound();
    return { chat, actor };
  }
}

const fail = <T>(error: ApiError): Outcome<T> => ({ ok: false, error });
