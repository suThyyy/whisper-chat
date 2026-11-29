/*
 * Test double of the gateway auth endpoints. It verifies challenges and Ed25519 signatures on its
 * own (flat-object JCS built by hand), so a signing bug in the app cannot hide behind the app's own
 * helpers.
 */
const { randomBytes, randomUUID } = require('crypto');
// eslint-disable-next-line import/extensions
const { ed25519 } = require('@noble/curves/ed25519.js');

const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const unb64u = (text) => new Uint8Array(Buffer.from(text, 'base64url'));

const jcsFlat = (value) =>
  `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${JSON.stringify(value[key])}`)
    .join(',')}}`;

const signingBytes = (domain, value) =>
  Buffer.concat([Buffer.from(domain, 'utf8'), Buffer.from([0]), Buffer.from(jcsFlat(value), 'utf8')]);

const bundleBytes = (bundle) =>
  signingBytes('whisperchat/device-bundle/v1', {
    deviceId: bundle.deviceId,
    ed25519Public: bundle.ed25519Public,
    keyVersion: bundle.keyVersion,
    x25519Public: bundle.x25519Public,
  });

const proofBytes = ({ challengeId, challenge, purpose, deviceId }) =>
  signingBytes('whisperchat/auth-proof/v1', { challenge, challengeId, deviceId, purpose });

const verifySignature = (signature, bytes, publicKey) => {
  try {
    return ed25519.verify(unb64u(signature), bytes, unb64u(publicKey), { zip215: false });
  } catch (error) {
    return false;
  }
};

const errorBody = (code, message = 'Request failed') => ({
  code,
  message,
  requestId: 'req-test-0001',
});

const makeResponse = ({ status, body = null, headers = {} }) => ({
  headers: { get: (name) => headers[name] || headers[name.toLowerCase()] || null },
  ok: status >= 200 && status < 300,
  status,
  text: async () => (body === null ? '' : JSON.stringify(body)),
});

const createFakeGateway = ({ now = () => Date.now(), accessTtlMs = 15 * 60 * 1000 } = {}) => {
  const state = {
    accessTokens: new Map(),
    challenges: new Map(),
    issued: [],
    pendingEnrollments: [],
    refreshTokens: new Map(),
    users: new Map(),
  };
  const calls = [];
  const forced = new Map();
  let counter = 0;

  const issueTokens = (user, device, sessionId = randomUUID()) => {
    counter += 1;
    const accessToken = `access.${counter}.${b64u(randomBytes(12))}`;
    const refreshToken = b64u(randomBytes(32));

    state.accessTokens.set(accessToken, { expiresAt: now() + accessTtlMs, sessionId, user });
    state.refreshTokens.set(refreshToken, { device, sessionId, used: false, user });

    return {
      accessExpiresAt: now() + accessTtlMs,
      accessToken,
      deviceId: device.deviceId,
      refreshToken,
      sessionId,
    };
  };

  const consumeChallenge = ({ challengeId, signature }, purpose, deviceId, publicKey) => {
    const challenge = state.challenges.get(challengeId);

    if (!challenge || challenge.purpose !== purpose) {
      return false;
    }

    state.challenges.delete(challengeId);

    return verifySignature(
      signature,
      proofBytes({ challenge: challenge.challenge, challengeId, deviceId, purpose }),
      publicKey
    );
  };

  const validBundle = (bundle) =>
    Boolean(bundle) && verifySignature(bundle.bundleSignature, bundleBytes(bundle), bundle.ed25519Public);

  const bearerUser = (headers) => {
    const token = String(headers.Authorization || '').replace(/^Bearer /, '');
    const record = state.accessTokens.get(token);

    return record && record.expiresAt > now() ? record : null;
  };

  const unauthorized = () => ({ body: errorBody('UNAUTHORIZED'), status: 401 });

  const routes = {
    'POST /auth/challenge': ({ body }) => {
      if (!['login', 'refresh', 'enroll', 'approve_device', 'reauth'].includes(body.purpose)) {
        return { body: errorBody('BAD_REQUEST'), status: 400 };
      }

      const challenge = { challenge: b64u(randomBytes(32)), challengeId: randomUUID() };
      state.challenges.set(challenge.challengeId, { ...challenge, purpose: body.purpose });
      state.issued.push({ ...challenge, purpose: body.purpose });

      return { body: { ...challenge, expiresAt: now() + 60000 }, status: 201 };
    },

    'POST /auth/register': ({ body }) => {
      const { deviceBundle, displayName, email, password, proof } = body;

      if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
        return { body: errorBody('BAD_REQUEST'), status: 400 };
      }

      if (state.users.has(email)) {
        return { body: errorBody('CONFLICT'), status: 409 };
      }

      if (
        !validBundle(deviceBundle) ||
        !consumeChallenge(proof, 'enroll', deviceBundle.deviceId, deviceBundle.ed25519Public)
      ) {
        return { body: errorBody('BAD_REQUEST'), status: 400 };
      }

      const device = { approved: true, ...deviceBundle };
      const user = { devices: new Map([[device.deviceId, device]]), displayName, email, id: randomUUID(), password };
      state.users.set(email, user);

      return { body: issueTokens(user, device), status: 201 };
    },

    'POST /auth/login': ({ body }) => {
      const { deviceBundle, email, password, proof } = body;
      const user = state.users.get(email);

      if (!user || user.password !== password || !validBundle(deviceBundle)) {
        return unauthorized();
      }

      const known = user.devices.get(deviceBundle.deviceId);
      const publicKey = known ? known.ed25519Public : deviceBundle.ed25519Public;

      if (!consumeChallenge(proof, 'login', deviceBundle.deviceId, publicKey)) {
        return unauthorized();
      }

      if (known && known.approved) {
        return { body: issueTokens(user, known), status: 200 };
      }

      const device = known || { approved: false, ...deviceBundle };
      user.devices.set(device.deviceId, device);
      const enrollment = {
        deviceId: device.deviceId,
        enrollmentId: randomUUID(),
        expiresAt: now() + 24 * 3600 * 1000,
        status: 'pending',
      };
      state.pendingEnrollments.push(enrollment);

      return { body: enrollment, status: 202 };
    },

    'POST /auth/refresh': ({ body }) => {
      const record = state.refreshTokens.get(body.refreshToken);

      if (!record) {
        return unauthorized();
      }

      if (record.used) {
        state.refreshTokens.forEach((other) => {
          if (other.sessionId === record.sessionId) {
            other.used = true;
          }
        });

        return unauthorized();
      }

      if (!consumeChallenge(body.proof, 'refresh', record.device.deviceId, record.device.ed25519Public)) {
        return unauthorized();
      }

      record.used = true;

      return { body: issueTokens(record.user, record.device, record.sessionId), status: 200 };
    },

    'POST /auth/logout': ({ headers }) => {
      const record = bearerUser(headers);

      if (!record) {
        return unauthorized();
      }

      state.accessTokens.forEach((value, key) => {
        if (value.sessionId === record.sessionId) {
          state.accessTokens.delete(key);
        }
      });
      state.refreshTokens.forEach((value, key) => {
        if (value.sessionId === record.sessionId) {
          state.refreshTokens.delete(key);
        }
      });

      return { body: null, status: 204 };
    },

    'GET /me': ({ headers }) => {
      const record = bearerUser(headers);

      if (!record) {
        return unauthorized();
      }

      return {
        body: {
          about: '',
          createdAt: 1794864000000,
          displayName: record.user.displayName,
          id: record.user.id,
        },
        status: 200,
      };
    },
  };

  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname.replace(/^\/v1/, '');
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    const headers = init.headers || {};
    const key = `${method} ${path}`;

    calls.push({ body, headers, method, path });

    const queued = forced.get(key);

    if (queued && queued.length) {
      return makeResponse(queued.shift());
    }

    const handler = routes[key];

    return makeResponse(handler ? handler({ body, headers }) : { body: errorBody('NOT_FOUND'), status: 404 });
  };

  return {
    calls,
    callsTo: (method, path) => calls.filter((call) => call.method === method && call.path === path),
    expireAllAccessTokens: () => state.accessTokens.clear(),
    fetch: fetchImpl,
    /* Next request for `method path` gets this canned response instead of the route. */
    force: (method, path, response) => {
      const key = `${method} ${path}`;
      forced.set(key, [...(forced.get(key) || []), response]);
    },
    state,
  };
};

const createMemorySecureStore = () => {
  const data = new Map();
  const assertKey = (key) => {
    if (!/^[A-Za-z0-9._-]+$/.test(key)) {
      throw new Error(`Invalid SecureStore key: ${key}`);
    }
  };

  return {
    AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
    data,
    deleteItemAsync: async (key) => {
      assertKey(key);
      data.delete(key);
    },
    getItemAsync: async (key) => {
      assertKey(key);

      return data.has(key) ? data.get(key) : null;
    },
    setItemAsync: async (key, value) => {
      assertKey(key);
      data.set(key, String(value));
    },
  };
};

module.exports = {
  b64u,
  bundleBytes,
  createFakeGateway,
  createMemorySecureStore,
  proofBytes,
  unb64u,
  verifySignature,
};
