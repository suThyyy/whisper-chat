/* Response shapes of contracts/openapi.yaml (closed objects, timestamps in epoch ms). */
import type { ChatRecord, FriendshipRecord, InviteRecord, UserRecord } from './store.js';

export const userProfile = (user: UserRecord) => ({
  id: user.id,
  displayName: user.displayName,
  about: user.about,
  createdAt: user.createdAt.getTime()
});

export const chatDto = (chat: ChatRecord) => ({
  id: chat.id,
  type: chat.type,
  name: chat.name,
  membershipRevision: chat.membershipVersion,
  createdAt: chat.createdAt.getTime()
});

export const friendRequestDto = (row: FriendshipRecord) => ({
  id: row.id,
  requesterId: row.requesterId,
  recipientId: row.recipientId,
  status: row.status,
  createdAt: row.createdAt.getTime()
});

export const groupInviteDto = (invite: InviteRecord) => ({
  id: invite.id,
  chatId: invite.chatId,
  inviterId: invite.inviterId,
  inviteeId: invite.inviteeId,
  status: invite.status,
  expiresAt: invite.expiresAt.getTime()
});

export const friendRequestEntry = (request: FriendshipRecord, user: UserRecord) => ({
  ...friendRequestDto(request),
  user: userProfile(user)
});

export const groupInviteEntry = (invite: InviteRecord, chatName: string | null, inviterName: string) => ({
  ...groupInviteDto(invite),
  chatName,
  inviterName
});
