const { ApiError } = require('../../src/api/messagesApi');
const { createAuthApi } = require('../../src/api/authApi');

const BASE_URL = 'https://gateway.test:8443/v1';
const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const ACCESS = 'access.token.value.0123456789';
const REFRESH = 'r'.repeat(43);

const TOKENS = {
  accessExpiresAt: 1794864900000,
  accessToken: ACCESS,
  deviceId: UUID_A,
  refreshToken: REFRESH,
  sessionId: UUID_B,
};

const makeResponse = ({ status = 200, body = null, headers = {} } = {}) => ({
  headers: { get: (name) => headers[name] || headers[name.toLowerCase()] || null },
  ok: status >= 200 && status < 300,
  status,
  text: async () => (body === null ? '' : JSON.stringify(body)),
});

const makeApi = (response, token = ACCESS) => {
  const fetchImpl = jest.fn(async () => makeResponse(response));
  const api = createAuthApi({ baseUrl: BASE_URL, fetchImpl, getAccessToken: async () => token });

  return { api, fetchImpl };
};

const lastCall = (fetchImpl) => {
  const [url, init] = fetchImpl.mock.calls[fetchImpl.mock.calls.length - 1];

  return { body: init.body ? JSON.parse(init.body) : undefined, init, url };
};

const credentials = {
  deviceBundle: { bundleSignature: 'sig', deviceId: UUID_A },
  email: 'a@example.com',
  password: 'correct horse battery',
  proof: { challengeId: UUID_B, signature: 'sig' },
};

describe('auth REST client', () => {
  it('requests a challenge without a bearer token', async () => {
    const challenge = { challenge: 'abc', challengeId: UUID_A, expiresAt: 1794864060000 };
    const { api, fetchImpl } = makeApi({ body: challenge, status: 201 });

    await expect(api.createChallenge('login')).resolves.toEqual(challenge);

    const call = lastCall(fetchImpl);
    expect(call.url).toBe(`${BASE_URL}/auth/challenge`);
    expect(call.body).toEqual({ purpose: 'login' });
    expect(call.init.headers.Authorization).toBeUndefined();
  });

  it('registers with exactly the contract fields and returns the tokens', async () => {
    const { api, fetchImpl } = makeApi({ body: TOKENS, status: 201 });

    await expect(api.register({ ...credentials, displayName: 'Ann' })).resolves.toEqual(TOKENS);

    const call = lastCall(fetchImpl);
    expect(call.url).toBe(`${BASE_URL}/auth/register`);
    expect(Object.keys(call.body).sort()).toEqual([
      'deviceBundle',
      'displayName',
      'email',
      'password',
      'proof',
    ]);
    expect(call.init.headers.Authorization).toBeUndefined();
  });

  it('login: 200 yields tokens', async () => {
    const { api } = makeApi({ body: TOKENS, status: 200 });

    await expect(api.login(credentials)).resolves.toEqual({ kind: 'tokens', tokens: TOKENS });
  });

  it('login: 202 yields the pending enrollment', async () => {
    const pending = { deviceId: UUID_A, enrollmentId: UUID_B, expiresAt: 1794950400000, status: 'pending' };
    const { api, fetchImpl } = makeApi({ body: pending, status: 202 });

    await expect(api.login(credentials)).resolves.toEqual({ kind: 'pending', pending });
    expect(Object.keys(lastCall(fetchImpl).body).sort()).toEqual([
      'deviceBundle',
      'email',
      'password',
      'proof',
    ]);
  });

  it('login: 401 surfaces as ApiError status 401', async () => {
    const { api } = makeApi({
      body: { code: 'UNAUTHORIZED', message: 'Invalid credentials', requestId: 'req-00000001' },
      status: 401,
    });

    await expect(api.login(credentials)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      name: 'ApiError',
      status: 401,
    });
  });

  it('login: 429 carries retryAfterSeconds from Retry-After', async () => {
    const { api } = makeApi({
      body: { code: 'RATE_LIMITED', message: 'Slow down', requestId: 'req-00000002' },
      headers: { 'Retry-After': '30' },
      status: 429,
    });

    const error = await api.login(credentials).catch((caught) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(429);
    expect(error.retryAfterSeconds).toBe(30);
    expect(error.retryable).toBe(true);
  });

  it('refresh posts refreshToken + proof and returns new tokens', async () => {
    const { api, fetchImpl } = makeApi({ body: TOKENS, status: 200 });

    await expect(
      api.refresh({ proof: credentials.proof, refreshToken: REFRESH })
    ).resolves.toEqual(TOKENS);
    expect(lastCall(fetchImpl).body).toEqual({ proof: credentials.proof, refreshToken: REFRESH });
  });

  it('logout and me send the bearer token', async () => {
    const logout = makeApi({ status: 204 });

    await expect(logout.api.logout()).resolves.toBeUndefined();
    expect(lastCall(logout.fetchImpl).init.headers.Authorization).toBe(`Bearer ${ACCESS}`);

    const profile = { about: '', createdAt: 1, displayName: 'Ann', id: UUID_A };
    const me = makeApi({ body: profile, status: 200 });

    await expect(me.api.me()).resolves.toEqual(profile);
    expect(lastCall(me.fetchImpl).init.headers.Authorization).toBe(`Bearer ${ACCESS}`);
  });

  it('rejects token responses that do not match the contract', async () => {
    const { api } = makeApi({ body: { accessToken: ACCESS }, status: 200 });

    await expect(api.login(credentials)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('rejects a 202 that is not a pending enrollment', async () => {
    const { api } = makeApi({ body: { status: 'approved' }, status: 202 });

    await expect(api.login(credentials)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});
