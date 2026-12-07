/*
 * In-memory stand-in for the gateway routes the chat runtime uses (contracts v1.1.0 shapes):
 * GET /chats, GET /chats/{c}/roster, POST|GET /chats/{c}/messages, GET /chats/{c}/messages/{m},
 * POST /chats/{c}/read. Each device authenticates with its own bearer token.
 * It does NOT re-implement server authorization; it only returns contract-shaped data.
 */
const { sec } = require('./fixtures');
const { signDeviceBundle } = require('../../../src/platform/security/authSigning');

const BASE_URL = 'https://gateway.test:8443/v1';

const signRosterDevice = (device) => {
  const signed = signDeviceBundle({
    deviceId: device.deviceId,
    keyVersion: device.keyVersion,
    keys: device.keys,
  });

  return {
    ...device.bundle,
    bundleSignature: signed.bundleSignature,
  };
};

const jsonResponse = (status, body) => ({
  headers: { get: () => null },
  ok: status >= 200 && status < 300,
  status,
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});

const createFakeGateway = ({ chatId, devices, chat }) => {
  const tokens = new Map(devices.map((device) => [`token-${device.deviceId}`, device]));
  const users = [...new Set(devices.map((device) => device.userId))].sort();
  const state = {
    deviceVersions: users.map((userId) => ({ userId, version: 1 })),
    rosterRevisionOverride: undefined, // set to replace (or delete with null) Roster.rosterRevision
    membershipRevision: 1,
    messages: [], // {seq, createdAt, envelope, recallControl?, recalledAt?}
    beforeSend: null,
    nextSendError: null,
    reads: [],
    requests: [],
    tokens,
    rosterDevices: devices.map(signRosterDevice),
  };

  const rosterBody = () => {
    const body = {
      chatId,
      devices: state.rosterDevices,
      membershipRevision: state.membershipRevision,
      rosterHash: sec.computeRosterHash(
        state.rosterDevices.map(({ bundleSignature, displayName, ...rest }) => rest)
      ),
      // contracts v1.2.0: the exact value for envelope header.rosterRevision
      rosterRevision: {
        deviceVersions: state.deviceVersions,
        membershipVersion: state.membershipRevision,
      },
    };

    if (state.rosterRevisionOverride === null) {
      delete body.rosterRevision;
    } else if (state.rosterRevisionOverride !== undefined) {
      body.rosterRevision = state.rosterRevisionOverride;
    }

    return body;
  };

  const resourceOf = (message) =>
    message.recallControl
      ? {
          createdAt: message.createdAt,
          recallControl: message.recallControl,
          recalledAt: message.recalledAt,
          seq: message.seq,
        }
      : { createdAt: message.createdAt, envelope: message.envelope, seq: message.seq };

  const handle = (method, path, body) => {
    const url = new URL(`https://x${path}`);
    const parts = url.pathname.split('/').filter(Boolean);

    if (method === 'GET' && url.pathname === '/chats') {
      return jsonResponse(200, { items: [chat], nextCursor: null });
    }

    if (parts[0] !== 'chats' || parts[1] !== chatId) {
      return jsonResponse(404, { code: 'NOT_FOUND', message: 'Not found', requestId: null });
    }

    if (method === 'GET' && parts[2] === 'roster') {
      return jsonResponse(200, rosterBody());
    }

    if (method === 'POST' && parts[2] === 'read') {
      state.reads.push(body.seq);
      return jsonResponse(204);
    }

    if (parts[2] === 'messages' && parts.length === 3 && method === 'POST') {
      if (state.nextSendError) {
        const error = state.nextSendError;
        state.nextSendError = null;
        return jsonResponse(error.status, { code: error.code, message: 'x', requestId: null });
      }

      if (typeof state.beforeSend === 'function') {
        const hook = state.beforeSend;
        state.beforeSend = null;
        hook();
      }

      const envelope = body;
      const rev = envelope.header.rosterRevision;
      const current = rosterBody();

      if (
        rev.membershipVersion !== state.membershipRevision ||
        JSON.stringify(rev.deviceVersions) !== JSON.stringify(state.deviceVersions) ||
        envelope.header.rosterHash !== current.rosterHash
      ) {
        return jsonResponse(409, { code: 'ROSTER_CHANGED', message: 'x', requestId: null });
      }

      const seq = String(state.messages.length + 1);
      const createdAt = 1794864000000 + state.messages.length;
      state.messages.push({ createdAt, envelope, seq });

      return jsonResponse(201, {
        chatId,
        createdAt,
        envelopeHash: sec.computeEnvelopeHash(envelope),
        idempotent: false,
        messageId: envelope.header.messageId,
        seq,
      });
    }

    if (parts[2] === 'messages' && parts.length === 3 && method === 'GET') {
      const limit = Number(url.searchParams.get('limit') || 50);
      const before = url.searchParams.get('cursor');
      const visible = state.messages
        .filter((message) => !message.recallControl)
        .filter((message) => !before || BigInt(message.seq) < BigInt(before))
        .sort((left, right) => Number(BigInt(right.seq) - BigInt(left.seq)));
      const items = visible.slice(0, limit);
      const more = visible.length > limit;

      return jsonResponse(200, {
        items: items.map(resourceOf),
        nextCursor: more ? items[items.length - 1].seq : null,
      });
    }

    if (parts[2] === 'messages' && parts.length === 4 && method === 'GET') {
      const message = state.messages.find((m) => m.envelope.header.messageId === parts[3]);

      return message
        ? jsonResponse(200, resourceOf(message))
        : jsonResponse(404, { code: 'NOT_FOUND', message: 'x', requestId: null });
    }

    return jsonResponse(404, { code: 'NOT_FOUND', message: 'Not found', requestId: null });
  };

  const fetchImpl = async (url, init = {}) => {
    const device = tokens.get(String(init.headers.Authorization || '').replace('Bearer ', ''));
    const path = url.slice(BASE_URL.length);
    state.requests.push({ device: device && device.deviceId, method: init.method, path });

    if (!device) {
      return jsonResponse(401, { code: 'UNAUTHORIZED', message: 'x', requestId: null });
    }

    return handle(init.method || 'GET', path, init.body ? JSON.parse(init.body) : undefined);
  };

  const findMessage = (messageId) =>
    state.messages.find((message) => message.envelope.header.messageId === messageId);

  return { fetchImpl, findMessage, state };
};

const sessionFor = (device, storageKey = new Uint8Array(32).fill(7)) => ({
  getAccessToken: async () => `token-${device.deviceId}`,
  getApiBaseUrl: async () => BASE_URL,
  getDeviceIdentity: async () => ({
    deviceId: device.deviceId,
    keyVersion: device.keyVersion,
    keys: device.keys,
    userId: device.userId,
  }),
  getLocalStorageKey: async () => storageKey,
  getSocketUrl: async () => 'https://gateway.test:8443',
});

const stubIo = () => () => ({
  connect: () => {},
  disconnect: () => {},
  emit: () => {},
  on: () => {},
  removeAllListeners: () => {},
});

const inertTimers = { clearTimeout: () => {}, setTimeout: () => 0 };

module.exports = { BASE_URL, createFakeGateway, inertTimers, sessionFor, stubIo };
