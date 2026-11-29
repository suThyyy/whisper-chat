import { createHttpClient } from './messagesApi';
import { l2Session } from '../services/l2Session';

export const ACTION_FAILED_MESSAGE = 'Không thể thực hiện thao tác. Vui lòng thử lại sau.';

const encodeSegment = (value) => encodeURIComponent(String(value));

const buildQuery = (parameters) => {
  const parts = Object.keys(parameters)
    .filter((name) => parameters[name] !== undefined && parameters[name] !== null)
    .map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(String(parameters[name]))}`);

  return parts.length ? `?${parts.join('&')}` : '';
};

/** Request function that reads the base URL and access token of the current secure session on each call. */
export const createSessionRequest = () => async (options) => {
  const baseUrl = await l2Session.getApiBaseUrl();
  const client = createHttpClient({ baseUrl, getAccessToken: () => l2Session.getAccessToken() });

  return client.request(options);
};

export const createFriendsApi = ({ baseUrl, getAccessToken, fetchImpl, request } = {}) => {
  const client = request ? { request } : createHttpClient({ baseUrl, getAccessToken, fetchImpl });

  return {
    acceptFriendRequest: ({ requestId } = {}) =>
      client.request({
        method: 'POST',
        path: `/friend-requests/${encodeSegment(requestId)}/accept`,
      }),
    blockUser: ({ userId } = {}) =>
      client.request({ method: 'PUT', path: `/blocks/${encodeSegment(userId)}` }),
    createDirectChat: ({ otherUserId } = {}) =>
      client.request({ method: 'POST', path: '/chats/direct', body: { otherUserId } }),
    createFriendRequest: ({ targetUserId } = {}) =>
      client.request({ method: 'POST', path: '/friend-requests', body: { targetUserId } }),
    listBlocks: () => client.request({ method: 'GET', path: '/blocks' }),
    listFriendRequests: ({ direction } = {}) =>
      client.request({
        method: 'GET',
        path: `/friend-requests${buildQuery({ direction })}`,
      }),
    listFriends: () => client.request({ method: 'GET', path: '/friends' }),
    rejectFriendRequest: ({ requestId } = {}) =>
      client.request({
        method: 'POST',
        path: `/friend-requests/${encodeSegment(requestId)}/reject`,
      }),
    searchUsers: ({ query, cursor } = {}) =>
      client.request({ method: 'GET', path: `/users${buildQuery({ cursor, query })}` }),
    unblockUser: ({ userId } = {}) =>
      client.request({ method: 'DELETE', path: `/blocks/${encodeSegment(userId)}` }),
  };
};

export const friendsApi = createFriendsApi({ request: createSessionRequest() });
