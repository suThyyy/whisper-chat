/* eslint-disable global-require */
jest.mock('expo-secure-store', () => require('./auth-gateway').createMemorySecureStore());
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

const SecureStore = require('expo-secure-store');
const AsyncStorage = require('@react-native-async-storage/async-storage');

const { importDeviceSecrets, toBase64Url } = require('../../src/security');
const { createAuthSession } = require('../../src/platform/security/authSession');
const { bundleBytes, createFakeGateway, proofBytes, verifySignature } = require('./auth-gateway');

const BASE_URL = 'https://gateway.test:8443/v1';
const SOCKET_URL = 'https://gateway.test:8443';
const EMAIL = 'ann@example.com';
const PASSWORD = 'correct horse battery';
const TTL_MS = 15 * 60 * 1000;

let clock;
let gateway;
let l2;

const makeSession = (overrides = {}) =>
  createAuthSession({
    baseUrl: BASE_URL,
    fetchImpl: gateway.fetch,
    l2,
    now: () => clock.t,
    socketUrl: SOCKET_URL,
    ...overrides,
  });

const registerAnn = (session) =>
  session.register({ displayName: 'Ann', email: ' Ann@Example.com ', password: PASSWORD });

const storedKeys = () => [...SecureStore.data.keys()];
const keysStartingWith = (prefix) => storedKeys().filter((key) => key.startsWith(prefix));
const refreshTokenInStore = () => SecureStore.data.get(keysStartingWith('wc.rt.')[0]);
const loginDeviceId = (n = 0) => gateway.callsTo('POST', '/auth/login')[n].body.deviceBundle.deviceId;

beforeEach(() => {
  clock = { t: 1794864000000 };
  gateway = createFakeGateway({ accessTtlMs: TTL_MS, now: () => clock.t });
  l2 = { clear: jest.fn(), set: jest.fn() };
  SecureStore.data.clear();
});

describe('register', () => {
  it('sends a verifiable device bundle and proof for purpose "enroll"', async () => {
    const session = makeSession();

    const result = await registerAnn(session);

    expect(result).toEqual({ status: 'authenticated' });

    const [{ body }] = gateway.callsTo('POST', '/auth/register');
    const { deviceBundle, proof } = body;
    const [challenge] = gateway.state.issued;

    expect(Object.keys(body).sort()).toEqual([
      'deviceBundle',
      'displayName',
      'email',
      'password',
      'proof',
    ]);
    expect(body.email).toBe(EMAIL);
    expect(challenge.purpose).toBe('enroll');
    expect(deviceBundle.keyVersion).toBe(1);
    expect(
      verifySignature(deviceBundle.bundleSignature, bundleBytes(deviceBundle), deviceBundle.ed25519Public)
    ).toBe(true);
    expect(proof.challengeId).toBe(challenge.challengeId);
    expect(
      verifySignature(
        proof.signature,
        proofBytes({
          challenge: challenge.challenge,
          challengeId: challenge.challengeId,
          deviceId: deviceBundle.deviceId,
          purpose: 'enroll',
        }),
        deviceBundle.ed25519Public
      )
    ).toBe(true);
  });

  it('stores device keys, refresh token and root key in SecureStore under uid/device, access token in RAM only', async () => {
    const session = makeSession();

    await registerAnn(session);

    const { user } = session.getSnapshot();
    const [{ body }] = gateway.callsTo('POST', '/auth/register');
    const { deviceId } = body.deviceBundle;
    const accessToken = await session.getAccessToken();

    expect(user).toEqual({ displayName: 'Ann', email: EMAIL, uid: expect.any(String) });
    expect(session.getSnapshot().status).toBe('authenticated');

    const deviceKey = `wc.dev.${user.uid}.${deviceId}.1`;

    expect(storedKeys()).toEqual(
      expect.arrayContaining([
        deviceKey,
        `wc.rt.${user.uid}.${deviceId}`,
        `wc.root.${user.uid}.${deviceId}`,
        'wc.current',
      ])
    );
    expect(keysStartingWith('wc.stage.')).toEqual([]);

    const keys = importDeviceSecrets(JSON.parse(SecureStore.data.get(deviceKey)));
    expect(toBase64Url(keys.ed25519PublicKey)).toBe(body.deviceBundle.ed25519Public);

    const everything = [...SecureStore.data.values()].join('\n');
    expect(everything).not.toContain(accessToken);
    expect(everything).not.toContain(PASSWORD);
    expect(await AsyncStorage.getAllKeys()).toEqual([]);
  });

  it('attaches the chat stack with identity, token getter, root key and URLs', async () => {
    const session = makeSession();

    await registerAnn(session);

    expect(l2.set).toHaveBeenCalledTimes(1);

    const [provider] = l2.set.mock.calls[0];
    const identity = await provider.getDeviceIdentity();
    const [{ body }] = gateway.callsTo('POST', '/auth/register');

    expect(identity).toMatchObject({
      deviceId: body.deviceBundle.deviceId,
      displayName: 'Ann',
      keyVersion: 1,
      userId: session.getSnapshot().user.uid,
    });
    expect(toBase64Url(identity.keys.ed25519PublicKey)).toBe(body.deviceBundle.ed25519Public);
    expect(await provider.getApiBaseUrl()).toBe(BASE_URL);
    expect(await provider.getSocketUrl()).toBe(SOCKET_URL);
    expect((await provider.getLocalStorageKey()).length).toBe(32);
    expect(await provider.getAccessToken()).toBe(await session.getAccessToken());
  });

  it('leaves no device material behind when the server refuses (409)', async () => {
    const session = makeSession();

    await registerAnn(session);
    await session.logout();
    SecureStore.data.clear();

    const other = makeSession();
    const error = await registerAnn(other).catch((caught) => caught);

    expect(error.status).toBe(409);
    expect(storedKeys()).toEqual([]);
    expect(other.getSnapshot().status).not.toBe('authenticated');
  });

  it('keeps staged keys when the response is lost (network error)', async () => {
    const session = makeSession({
      fetchImpl: async (url, init) => {
        if (url.endsWith('/auth/register')) {
          throw new Error('offline');
        }

        return gateway.fetch(url, init);
      },
    });

    const error = await registerAnn(session).catch((caught) => caught);

    expect(error.code).toBe('NETWORK_ERROR');
    expect(keysStartingWith('wc.stage.')).toHaveLength(1);
    expect(keysStartingWith('wc.idx.')).toHaveLength(1);
  });
});

describe('refresh', () => {
  it('runs one refresh for many concurrent callers and rotates the stored token', async () => {
    const session = makeSession();

    await registerAnn(session);

    const before = await session.getAccessToken();
    const refreshBefore = refreshTokenInStore();

    clock.t += TTL_MS + 60000;

    const tokens = await Promise.all(Array.from({ length: 6 }, () => session.getAccessToken()));

    expect(gateway.callsTo('POST', '/auth/refresh')).toHaveLength(1);
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).not.toBe(before);
    expect(refreshTokenInStore()).not.toBe(refreshBefore);
    expect(gateway.state.issued.filter((item) => item.purpose === 'refresh')).toHaveLength(1);
  });

  it('401 -> refresh -> retries the request exactly once', async () => {
    const session = makeSession();

    await registerAnn(session);
    gateway.expireAllAccessTokens();

    const meBefore = gateway.callsTo('GET', '/me').length;
    const response = await session.authorizedRequest({ method: 'GET', path: '/me' });

    expect(response.status).toBe(200);
    expect(gateway.callsTo('GET', '/me').length - meBefore).toBe(2);
    expect(gateway.callsTo('POST', '/auth/refresh')).toHaveLength(1);
  });

  it('does not retry a second time when the retry is also rejected', async () => {
    const session = makeSession();

    await registerAnn(session);

    const rejected = { body: { code: 'UNAUTHORIZED', message: 'no', requestId: 'req-00000009' }, status: 401 };
    gateway.force('GET', '/me', rejected);
    gateway.force('GET', '/me', rejected);

    const meBefore = gateway.callsTo('GET', '/me').length;
    const error = await session.authorizedRequest({ method: 'GET', path: '/me' }).catch((e) => e);

    expect(error.status).toBe(401);
    expect(gateway.callsTo('GET', '/me').length - meBefore).toBe(2);
    expect(gateway.callsTo('POST', '/auth/refresh')).toHaveLength(1);
  });

  it('several requests rejected at once share one refresh', async () => {
    const session = makeSession();

    await registerAnn(session);
    gateway.expireAllAccessTokens();

    const responses = await Promise.all(
      Array.from({ length: 4 }, () => session.authorizedRequest({ method: 'GET', path: '/me' }))
    );

    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200]);
    expect(gateway.callsTo('POST', '/auth/refresh')).toHaveLength(1);
  });

  it('a rejected refresh token ends the session and wipes the refresh token', async () => {
    const session = makeSession();

    await registerAnn(session);
    gateway.state.refreshTokens.clear();
    clock.t += TTL_MS + 60000;

    await expect(session.getAccessToken()).rejects.toMatchObject({ status: 401 });

    expect(session.getSnapshot()).toMatchObject({ status: 'signedOut', user: null });
    expect(keysStartingWith('wc.rt.')).toEqual([]);
    expect(storedKeys()).not.toContain('wc.current');
    expect(l2.clear).toHaveBeenCalledTimes(1);
    await expect(session.getAccessToken()).resolves.toBeNull();
  });
});

describe('logout', () => {
  it('revokes the session, deletes the refresh token, clears RAM and the chat stack, keeps device keys', async () => {
    const session = makeSession();

    await registerAnn(session);

    const { user } = session.getSnapshot();
    const accessToken = await session.getAccessToken();

    await session.logout();

    const [logoutCall] = gateway.callsTo('POST', '/auth/logout');

    expect(logoutCall.headers.Authorization).toBe(`Bearer ${accessToken}`);
    expect(keysStartingWith('wc.rt.')).toEqual([]);
    expect(storedKeys()).not.toContain('wc.current');
    expect(keysStartingWith(`wc.dev.${user.uid}.`)).toHaveLength(1);
    expect(keysStartingWith(`wc.root.${user.uid}.`)).toHaveLength(1);
    expect(session.getSnapshot()).toMatchObject({ pending: null, status: 'signedOut', user: null });
    expect(l2.clear).toHaveBeenCalledTimes(1);
    await expect(session.getAccessToken()).resolves.toBeNull();
    expect(await AsyncStorage.getAllKeys()).toEqual([]);
  });

  it('cleans up locally even when the server cannot be reached', async () => {
    const session = makeSession({
      fetchImpl: async (url, init) => {
        if (url.endsWith('/auth/logout')) {
          throw new Error('offline');
        }

        return gateway.fetch(url, init);
      },
    });

    await registerAnn(session);
    await session.logout();

    expect(keysStartingWith('wc.rt.')).toEqual([]);
    expect(session.getSnapshot().status).toBe('signedOut');
    expect(l2.clear).toHaveBeenCalledTimes(1);
  });

  it('logs in again on the same device without a new enrollment', async () => {
    const session = makeSession();

    await registerAnn(session);

    const [{ body: registered }] = gateway.callsTo('POST', '/auth/register');

    await session.logout();

    const result = await session.login({ email: EMAIL, password: PASSWORD });

    expect(result).toEqual({ status: 'authenticated' });
    expect(loginDeviceId()).toBe(registered.deviceBundle.deviceId);
    expect(l2.set).toHaveBeenCalledTimes(2);
    expect(keysStartingWith('wc.dev.')).toHaveLength(1);
  });
});

describe('login on a new device', () => {
  const enrollOnFirstPhone = async () => {
    const first = makeSession();

    await registerAnn(first);
    await first.logout();
    SecureStore.data.clear();
    l2.set.mockClear();
    l2.clear.mockClear();
  };

  it('returns pending (202) with no access, then reuses the same staged device', async () => {
    await enrollOnFirstPhone();

    const session = makeSession();
    const result = await session.login({ email: EMAIL, password: PASSWORD });

    expect(result).toMatchObject({ pending: { status: 'pending' }, status: 'pending' });
    expect(session.getSnapshot()).toMatchObject({ pending: { status: 'pending' }, status: 'pending', user: null });
    expect(l2.set).not.toHaveBeenCalled();
    expect(keysStartingWith('wc.rt.')).toEqual([]);
    expect(keysStartingWith('wc.stage.')).toHaveLength(1);
    await expect(session.getAccessToken()).resolves.toBeNull();

    await session.login({ email: EMAIL, password: PASSWORD });

    expect(loginDeviceId(1)).toBe(loginDeviceId(0));
    expect(gateway.state.pendingEnrollments.map((entry) => entry.deviceId)).toEqual([
      loginDeviceId(0),
      loginDeviceId(0),
    ]);
  });

  it('becomes authenticated on the next login once approved, moving keys to the uid slot', async () => {
    await enrollOnFirstPhone();

    const session = makeSession();

    await session.login({ email: EMAIL, password: PASSWORD });

    const deviceId = loginDeviceId(0);
    gateway.state.users.get(EMAIL).devices.get(deviceId).approved = true;

    const result = await session.login({ email: EMAIL, password: PASSWORD });

    expect(result).toEqual({ status: 'authenticated' });
    expect(session.getSnapshot()).toMatchObject({ pending: null, status: 'authenticated' });
    expect(keysStartingWith('wc.stage.')).toEqual([]);
    expect(keysStartingWith('wc.dev.')).toHaveLength(1);
    expect(l2.set).toHaveBeenCalledTimes(1);
  });

  it('dismissPending returns to signed out', async () => {
    await enrollOnFirstPhone();

    const session = makeSession();

    await session.login({ email: EMAIL, password: PASSWORD });
    session.dismissPending();

    expect(session.getSnapshot()).toMatchObject({ pending: null, status: 'signedOut' });
  });
});

describe('login failures', () => {
  it('wrong password on a new device: 401 and no key material is kept', async () => {
    const first = makeSession();

    await registerAnn(first);
    await first.logout();
    SecureStore.data.clear();

    const session = makeSession();
    const error = await session.login({ email: EMAIL, password: 'definitely the wrong one' }).catch((e) => e);

    expect(error.status).toBe(401);
    expect(storedKeys()).toEqual([]);
    expect(session.getSnapshot().status).not.toBe('authenticated');
    expect(l2.set).toHaveBeenCalledTimes(1);
  });

  it('unknown email gives the same 401 as a wrong password', async () => {
    const session = makeSession();
    const error = await session.login({ email: 'nobody@example.com', password: PASSWORD }).catch((e) => e);

    expect(error.status).toBe(401);
    expect(error.code).toBe('UNAUTHORIZED');
  });

  it('429 exposes Retry-After', async () => {
    gateway.force('POST', '/auth/login', {
      body: { code: 'RATE_LIMITED', message: 'Slow down', requestId: 'req-00000003' },
      headers: { 'Retry-After': '12' },
      status: 429,
    });

    const session = makeSession();
    const error = await session.login({ email: EMAIL, password: PASSWORD }).catch((e) => e);

    expect(error.status).toBe(429);
    expect(error.retryAfterSeconds).toBe(12);
  });
});

describe('restore (cold start)', () => {
  it('refreshes the stored session and attaches the chat stack', async () => {
    const first = makeSession();

    await registerAnn(first);

    const refreshBefore = refreshTokenInStore();
    const second = makeSession();

    expect(second.getSnapshot().status).toBe('restoring');

    const snapshot = await second.restore();

    expect(snapshot).toMatchObject({ status: 'authenticated', user: { displayName: 'Ann', email: EMAIL } });
    expect(gateway.callsTo('POST', '/auth/refresh')).toHaveLength(1);
    expect(refreshTokenInStore()).not.toBe(refreshBefore);
    expect(l2.set).toHaveBeenCalledTimes(2);
    await expect(second.getAccessToken()).resolves.toEqual(expect.any(String));
  });

  it('is signed out with nothing stored', async () => {
    const session = makeSession();

    await expect(session.restore()).resolves.toMatchObject({ status: 'signedOut', user: null });
    expect(l2.set).not.toHaveBeenCalled();
  });

  it('keeps the refresh token when offline, drops it when the server rejects it', async () => {
    const first = makeSession();

    await registerAnn(first);

    const offline = makeSession({
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });

    await expect(offline.restore()).resolves.toMatchObject({ status: 'signedOut' });
    expect(keysStartingWith('wc.rt.')).toHaveLength(1);

    gateway.state.refreshTokens.clear();

    const rejected = makeSession();

    await expect(rejected.restore()).resolves.toMatchObject({ status: 'signedOut' });
    expect(keysStartingWith('wc.rt.')).toEqual([]);
    expect(storedKeys()).not.toContain('wc.current');
  });
});
