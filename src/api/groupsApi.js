import { createHttpClient } from './messagesApi';
import { createSessionRequest } from './friendsApi';

const encodeSegment = (value) => encodeURIComponent(String(value));

export const createGroupsApi = ({ baseUrl, getAccessToken, fetchImpl, request } = {}) => {
  const client = request ? { request } : createHttpClient({ baseUrl, getAccessToken, fetchImpl });

  return {
    acceptGroupInvite: ({ inviteId } = {}) =>
      client.request({ method: 'POST', path: `/group-invites/${encodeSegment(inviteId)}/accept` }),
    changeGroupRole: ({ chatId, userId, role } = {}) =>
      client.request({
        method: 'PATCH',
        path: `/groups/${encodeSegment(chatId)}/members/${encodeSegment(userId)}/role`,
        body: { role },
      }),
    createGroup: ({ name } = {}) => client.request({ method: 'POST', path: '/groups', body: { name } }),
    createGroupInvite: ({ chatId, userId } = {}) =>
      client.request({
        method: 'POST',
        path: `/groups/${encodeSegment(chatId)}/invites`,
        body: { userId },
      }),
    dissolveGroup: ({ chatId, reauthToken } = {}) =>
      client.request({
        headers: reauthToken ? { 'X-Reauth-Token': reauthToken } : {},
        method: 'DELETE',
        path: `/groups/${encodeSegment(chatId)}`,
      }),
    leaveGroup: ({ chatId } = {}) =>
      client.request({ method: 'POST', path: `/groups/${encodeSegment(chatId)}/leave` }),
    listGroupInvites: () => client.request({ method: 'GET', path: '/group-invites' }),
    listGroupMembers: ({ chatId } = {}) =>
      client.request({ method: 'GET', path: `/groups/${encodeSegment(chatId)}/members` }),
    rejectGroupInvite: ({ inviteId } = {}) =>
      client.request({ method: 'POST', path: `/group-invites/${encodeSegment(inviteId)}/reject` }),
    removeGroupMember: ({ chatId, userId } = {}) =>
      client.request({
        method: 'DELETE',
        path: `/groups/${encodeSegment(chatId)}/members/${encodeSegment(userId)}`,
      }),
    transferGroupOwner: ({ chatId, newOwnerUserId, reauthToken } = {}) =>
      client.request({
        body: { newOwnerUserId, reauthToken },
        method: 'POST',
        path: `/groups/${encodeSegment(chatId)}/transfer-owner`,
      }),
  };
};

export const groupsApi = createGroupsApi({ request: createSessionRequest() });
