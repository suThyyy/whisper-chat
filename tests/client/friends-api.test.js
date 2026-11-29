const { ApiError } = require('../../src/api/messagesApi');
const { createFriendsApi, createSessionRequest } = require('../../src/api/friendsApi');
const { createGroupsApi } = require('../../src/api/groupsApi');
const {
  clearL2SessionProvider,
  setL2SessionProvider,
} = require('../../src/services/l2Session');

const BASE_URL = 'https://gateway.test:8443/v1';
const TOKEN = 'access-token-value';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const REQUEST_ID = '44444444-4444-4444-8444-444444444444';
const CHAT_ID = '22222222-2222-4222-8222-222222222222';
const INVITE_ID = '55555555-5555-4555-8555-555555555555';

const makeResponse = ({ status = 200, body = null } = {}) => ({
  arrayBuffer: async () => null,
  headers: { get: () => null },
  ok: status >= 200 && status < 300,
  status,
  text: async () => (body === null ? '' : JSON.stringify(body)),
});

const makeFetch = (response = makeResponse({ status: 204 })) =>
  jest.fn(async () => response);

const friends = (fetchImpl) =>
  createFriendsApi({ baseUrl: BASE_URL, fetchImpl, getAccessToken: async () => TOKEN });

const groups = (fetchImpl) =>
  createGroupsApi({ baseUrl: BASE_URL, fetchImpl, getAccessToken: async () => TOKEN });

const lastCall = (fetchImpl) => {
  const [url, init] = fetchImpl.mock.calls[fetchImpl.mock.calls.length - 1];

  return { init, url };
};

describe('friends REST client routes', () => {
  it('searches users with the encoded query and cursor', async () => {
    const fetchImpl = makeFetch(makeResponse({ body: { items: [], nextCursor: null } }));

    await friends(fetchImpl).searchUsers({ cursor: 'c1', query: 'Ann Lee' });

    const { init, url } = lastCall(fetchImpl);
    expect(url).toBe(`${BASE_URL}/users?cursor=c1&query=Ann%20Lee`);
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.body).toBeUndefined();
  });

  it('lists friends with GET /friends', async () => {
    const fetchImpl = makeFetch(makeResponse({ body: { items: [], nextCursor: null } }));

    await friends(fetchImpl).listFriends();

    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/friends`);
    expect(lastCall(fetchImpl).init.method).toBe('GET');
  });

  it('lists friend requests with GET /friend-requests and optional direction', async () => {
    const fetchImpl = makeFetch(makeResponse({ body: { items: [] } }));
    const api = friends(fetchImpl);

    await api.listFriendRequests();
    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/friend-requests`);
    expect(lastCall(fetchImpl).init.method).toBe('GET');

    await api.listFriendRequests({ direction: 'incoming' });
    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/friend-requests?direction=incoming`);

    await api.listFriendRequests({ direction: 'outgoing' });
    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/friend-requests?direction=outgoing`);
  });

  it('lists blocked users with GET /blocks', async () => {
    const fetchImpl = makeFetch(makeResponse({ body: { items: [] } }));

    await friends(fetchImpl).listBlocks();

    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/blocks`);
    expect(lastCall(fetchImpl).init.method).toBe('GET');
  });

  it('creates a friend request with a targetUserId body', async () => {
    const fetchImpl = makeFetch(makeResponse({ status: 201, body: { id: REQUEST_ID } }));

    await friends(fetchImpl).createFriendRequest({ targetUserId: USER_ID });

    const { init, url } = lastCall(fetchImpl);
    expect(url).toBe(`${BASE_URL}/friend-requests`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ targetUserId: USER_ID });
  });

  it('accepts and rejects a friend request by requestId', async () => {
    const fetchImpl = makeFetch(makeResponse({ body: { id: REQUEST_ID } }));
    const api = friends(fetchImpl);

    await api.acceptFriendRequest({ requestId: REQUEST_ID });
    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/friend-requests/${REQUEST_ID}/accept`);
    expect(lastCall(fetchImpl).init.method).toBe('POST');

    await api.rejectFriendRequest({ requestId: REQUEST_ID });
    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/friend-requests/${REQUEST_ID}/reject`);
    expect(lastCall(fetchImpl).init.method).toBe('POST');
  });

  it('blocks with PUT and unblocks with DELETE on /blocks/{userId}', async () => {
    const fetchImpl = makeFetch();
    const api = friends(fetchImpl);

    await api.blockUser({ userId: USER_ID });
    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/blocks/${USER_ID}`);
    expect(lastCall(fetchImpl).init.method).toBe('PUT');

    await api.unblockUser({ userId: USER_ID });
    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/blocks/${USER_ID}`);
    expect(lastCall(fetchImpl).init.method).toBe('DELETE');
  });

  it('creates a direct chat with otherUserId', async () => {
    const fetchImpl = makeFetch(makeResponse({ body: { id: CHAT_ID } }));

    await friends(fetchImpl).createDirectChat({ otherUserId: USER_ID });

    const { init, url } = lastCall(fetchImpl);
    expect(url).toBe(`${BASE_URL}/chats/direct`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ otherUserId: USER_ID });
  });
});

describe('groups REST client routes', () => {
  it('creates a group with a name body', async () => {
    const fetchImpl = makeFetch(makeResponse({ status: 201, body: { id: CHAT_ID } }));

    await groups(fetchImpl).createGroup({ name: 'Team' });

    const { init, url } = lastCall(fetchImpl);
    expect(url).toBe(`${BASE_URL}/groups`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ name: 'Team' });
  });

  it('invites a user to a group with a userId body', async () => {
    const fetchImpl = makeFetch(makeResponse({ status: 201, body: { id: INVITE_ID } }));

    await groups(fetchImpl).createGroupInvite({ chatId: CHAT_ID, userId: USER_ID });

    const { init, url } = lastCall(fetchImpl);
    expect(url).toBe(`${BASE_URL}/groups/${CHAT_ID}/invites`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ userId: USER_ID });
  });

  it('accepts and rejects a group invite by inviteId', async () => {
    const fetchImpl = makeFetch();
    const api = groups(fetchImpl);

    await api.acceptGroupInvite({ inviteId: INVITE_ID });
    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/group-invites/${INVITE_ID}/accept`);
    expect(lastCall(fetchImpl).init.method).toBe('POST');

    await api.rejectGroupInvite({ inviteId: INVITE_ID });
    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/group-invites/${INVITE_ID}/reject`);
    expect(lastCall(fetchImpl).init.method).toBe('POST');
  });

  it('lists pending group invites with GET /group-invites', async () => {
    const fetchImpl = makeFetch(makeResponse({ body: { items: [] } }));

    await groups(fetchImpl).listGroupInvites();

    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/group-invites`);
    expect(lastCall(fetchImpl).init.method).toBe('GET');
  });

  it('lists group members with GET /groups/{chatId}/members', async () => {
    const fetchImpl = makeFetch(
      makeResponse({ body: { chatId: CHAT_ID, members: [], myRole: 'member' } })
    );

    await groups(fetchImpl).listGroupMembers({ chatId: CHAT_ID });

    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/groups/${CHAT_ID}/members`);
    expect(lastCall(fetchImpl).init.method).toBe('GET');
  });

  it('removes a member with DELETE /groups/{chatId}/members/{userId}', async () => {
    const fetchImpl = makeFetch();

    await groups(fetchImpl).removeGroupMember({ chatId: CHAT_ID, userId: USER_ID });

    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/groups/${CHAT_ID}/members/${USER_ID}`);
    expect(lastCall(fetchImpl).init.method).toBe('DELETE');
  });

  it('leaves a group with POST /groups/{chatId}/leave', async () => {
    const fetchImpl = makeFetch();

    await groups(fetchImpl).leaveGroup({ chatId: CHAT_ID });

    expect(lastCall(fetchImpl).url).toBe(`${BASE_URL}/groups/${CHAT_ID}/leave`);
    expect(lastCall(fetchImpl).init.method).toBe('POST');
  });

  it('changes a role with PATCH and a {role} body', async () => {
    const fetchImpl = makeFetch(makeResponse({ body: { role: 'admin', userId: USER_ID } }));

    await groups(fetchImpl).changeGroupRole({ chatId: CHAT_ID, role: 'admin', userId: USER_ID });

    const { init, url } = lastCall(fetchImpl);
    expect(url).toBe(`${BASE_URL}/groups/${CHAT_ID}/members/${USER_ID}/role`);
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({ role: 'admin' });
    expect(url).not.toContain(TOKEN);
  });
});

describe('friends REST client errors', () => {
  it('rejects 403 and 404 as ApiError carrying the server code', async () => {
    const forbidden = makeFetch(
      makeResponse({
        body: { code: 'FORBIDDEN', message: 'not allowed', requestId: 'req-12345678' },
        status: 403,
      })
    );
    const missing = makeFetch(
      makeResponse({
        body: { code: 'NOT_FOUND', message: 'missing', requestId: 'req-87654321' },
        status: 404,
      })
    );

    await expect(friends(forbidden).createDirectChat({ otherUserId: USER_ID })).rejects.toMatchObject(
      { code: 'FORBIDDEN', status: 403 }
    );
    await expect(groups(missing).leaveGroup({ chatId: CHAT_ID })).rejects.toBeInstanceOf(ApiError);
    await expect(groups(missing).leaveGroup({ chatId: CHAT_ID })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
  });

  it('reports a missing session token without calling the gateway', async () => {
    const fetchImpl = makeFetch();
    const api = createFriendsApi({
      baseUrl: BASE_URL,
      fetchImpl,
      getAccessToken: async () => null,
    });

    await expect(api.listFriends()).rejects.toMatchObject({ code: 'UNAUTHENTICATED', status: 401 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('session-bound request', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    clearL2SessionProvider();
    globalThis.fetch = originalFetch;
  });

  it('uses the secure session base URL and access token for each call', async () => {
    const fetchImpl = makeFetch(makeResponse({ body: { items: [], nextCursor: null } }));
    globalThis.fetch = fetchImpl;
    setL2SessionProvider({
      getAccessToken: async () => TOKEN,
      getApiBaseUrl: async () => BASE_URL,
      getDeviceIdentity: async () => ({
        deviceId: USER_ID,
        keyVersion: 1,
        keys: {},
        userId: USER_ID,
      }),
      getLocalStorageKey: async () => new Uint8Array(32),
      getSocketUrl: async () => 'https://gateway.test:8443',
    });

    const request = createSessionRequest();
    await request({ method: 'GET', path: '/friends' });

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`${BASE_URL}/friends`);
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });
});
