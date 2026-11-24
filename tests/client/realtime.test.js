const { ApiError } = require('../../src/api/messagesApi');
const { createSyncApi } = require('../../src/realtime/syncApi');
const { createRealtimeClient } = require('../../src/realtime/socketClient');

const BASE_URL = 'https://gateway.test:8443';
const CHAT_ID = '22222222-2222-4222-8222-222222222222';

const flush = () => new Promise((resolve) => setImmediate(resolve));

const createFakeSocket = () => {
  const handlers = {};
  const socket = {
    connectCalls: 0,
    emitted: [],
    connect() {
      socket.connectCalls += 1;
    },
    disconnect() {},
    emit(name, payload) {
      socket.emitted.push({ name, payload });
    },
    on(name, handler) {
      (handlers[name] = handlers[name] || []).push(handler);

      return socket;
    },
    removeAllListeners() {
      Object.keys(handlers).forEach((name) => delete handlers[name]);
    },
    trigger(name, payload) {
      (handlers[name] || []).forEach((handler) => handler(payload));
    },
  };

  return socket;
};

const eventId = (n) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
const makeEvent = (n, cursor = String(n)) => ({
  chatId: CHAT_ID,
  cursor,
  eventId: eventId(n),
  kind: 'message',
  objectId: '55555555-5555-4555-8555-555555555555',
  revision: 1,
});
const page = (items, cursor, hasMore = false) => ({ cursor, hasMore, items });

const makeTimers = () => {
  let current = 0;
  let pending = [];

  return {
    advance(ms) {
      current += ms;
      const due = pending.filter((t) => t.at <= current);
      pending = pending.filter((t) => t.at > current);
      due.forEach((t) => t.fn());
    },
    clearTimeout(timer) {
      pending = pending.filter((t) => t !== timer);
    },
    now: () => current,
    pendingCount: () => pending.length,
    setTimeout(fn, ms) {
      const timer = { at: current + ms, fn };
      pending.push(timer);

      return timer;
    },
  };
};

const setup = ({ sync, onEvent = jest.fn(), initialCursor } = {}) => {
  const socket = createFakeSocket();
  const io = jest.fn(() => socket);
  const timers = makeTimers();
  const onCursor = jest.fn();
  const onResyncRequired = jest.fn();
  const onServerEvent = jest.fn();
  const onSyncError = jest.fn();
  const syncFn = sync || jest.fn(async () => page([], '0'));
  const client = createRealtimeClient({
    baseUrl: BASE_URL,
    getAccessToken: async () => 'handshake-token-value-0123456789',
    initialCursor,
    io,
    onCursor,
    onEvent,
    onResyncRequired,
    onServerEvent,
    onSyncError,
    sync: syncFn,
    timers,
  });
  const acks = () => socket.emitted.filter((e) => e.name === 'event.ack').map((e) => e.payload);
  const connect = async () => {
    await client.connect();
    socket.trigger('connect');
    await flush();
  };

  return {
    acks,
    client,
    connect,
    io,
    onCursor,
    onEvent,
    onResyncRequired,
    onServerEvent,
    onSyncError,
    socket,
    syncFn,
    timers,
  };
};

describe('realtime socket client', () => {
  it('connects websocket-only with handshake auth and no token in the URL', async () => {
    const { client, io, socket } = setup();

    await client.connect();

    const [url, options] = io.mock.calls[0];
    expect(url).toBe(BASE_URL);
    expect(JSON.stringify(options.query || {})).not.toContain('handshake-token');
    expect(options.transports).toEqual(['websocket']);
    expect(options.path).toBe('/socket.io');
    expect(options.autoConnect).toBe(false);
    expect(options.reconnection).toBe(true);
    expect(socket.connectCalls).toBe(1);

    const auth = await new Promise((resolve) => options.auth(resolve));
    expect(auth).toEqual({ accessToken: 'handshake-token-value-0123456789', protocolVersion: 1 });
  });

  it('drains /sync from the persisted cursor on connect and acks once', async () => {
    const syncFn = jest.fn(async () => page([makeEvent(4), makeEvent(5)], '5'));
    const { acks, client, connect, onCursor, onEvent } = setup({
      initialCursor: '3',
      sync: syncFn,
    });

    await connect();

    expect(syncFn).toHaveBeenCalledWith({ after: '3', limit: 100 });
    expect(onEvent.mock.calls.map(([e]) => e.eventId)).toEqual([eventId(4), eventId(5)]);
    expect(acks()).toEqual([{ cursor: '5' }]);
    expect(onCursor).toHaveBeenLastCalledWith('5');
    expect(client.getCursor()).toBe('5');
  });

  it('dedupes by eventId across live events and /sync', async () => {
    const syncFn = jest
      .fn()
      .mockResolvedValueOnce(page([], '0'))
      .mockResolvedValueOnce(page([makeEvent(1), makeEvent(2)], '2'));
    const { client, connect, onEvent, socket } = setup({ sync: syncFn });

    await connect();
    socket.trigger('inbox.changed', makeEvent(1));
    socket.trigger('inbox.changed', makeEvent(1));
    await flush();
    expect(onEvent).toHaveBeenCalledTimes(1);

    socket.trigger('disconnect');
    socket.trigger('connect');
    await flush();

    expect(onEvent.mock.calls.map(([e]) => e.eventId)).toEqual([eventId(1), eventId(2)]);
    expect(client.hasSeen(eventId(2))).toBe(true);
    expect(client.getCursor()).toBe('2');
  });

  it('ignores malformed inbox events', async () => {
    const { connect, onEvent, socket } = setup();

    await connect();
    socket.trigger('inbox.changed', { ...makeEvent(1), eventId: 'not-a-uuid' });
    socket.trigger('inbox.changed', { ...makeEvent(2), cursor: '01' });
    socket.trigger('inbox.changed', null);
    await flush();

    expect(onEvent).not.toHaveBeenCalled();
  });

  it('throttles event.ack for live events and keeps it monotonic', async () => {
    const { acks, connect, socket, timers } = setup();

    await connect();
    [1, 2, 3].forEach((n) => socket.trigger('inbox.changed', makeEvent(n)));
    await flush();
    expect(acks()).toEqual([{ cursor: '1' }]);

    timers.advance(2500);
    expect(acks()).toEqual([{ cursor: '1' }, { cursor: '3' }]);

    timers.advance(10000);
    expect(acks()).toHaveLength(2);
  });

  it('does not skip an event whose handler failed: blocks live cursor and resyncs', async () => {
    const onEvent = jest
      .fn()
      .mockRejectedValueOnce(new Error('store busy'))
      .mockResolvedValue(undefined);
    const syncFn = jest
      .fn()
      .mockResolvedValueOnce(page([], '0'))
      .mockResolvedValueOnce(page([makeEvent(1), makeEvent(2)], '2'));
    const { client, connect, onSyncError, socket, timers } = setup({ onEvent, sync: syncFn });

    await connect();
    socket.trigger('inbox.changed', makeEvent(1));
    await flush();
    socket.trigger('inbox.changed', makeEvent(2));
    await flush();

    expect(onSyncError).toHaveBeenCalledTimes(1);
    expect(client.hasSeen(eventId(1))).toBe(false);
    expect(client.getCursor()).toBe('0');

    timers.advance(3000);
    await flush();

    expect(syncFn.mock.calls[1][0]).toEqual({ after: '0', limit: 100 });
    expect(onEvent.mock.calls.map(([e]) => e.eventId)).toEqual([
      eventId(1),
      eventId(2),
      eventId(1),
    ]);
    expect(client.getCursor()).toBe('2');
  });

  it('follows hasMore pages until drained', async () => {
    const syncFn = jest
      .fn()
      .mockResolvedValueOnce(page([makeEvent(1)], '1', true))
      .mockResolvedValueOnce(page([makeEvent(3)], '3'));
    const { client, connect } = setup({ sync: syncFn });

    await connect();

    expect(syncFn.mock.calls[1][0]).toEqual({ after: '1', limit: 100 });
    expect(client.getCursor()).toBe('3');
  });

  it('handles RESYNC_REQUIRED (410): full hydrate then restart from cursor 0', async () => {
    const syncFn = jest
      .fn()
      .mockRejectedValueOnce(new ApiError({ code: 'RESYNC_REQUIRED', status: 410 }))
      .mockResolvedValueOnce(page([makeEvent(9)], '9'));
    const { client, connect, onCursor, onResyncRequired } = setup({
      initialCursor: '7',
      sync: syncFn,
    });

    await connect();

    expect(onResyncRequired).toHaveBeenCalledTimes(1);
    expect(onCursor).toHaveBeenCalledWith('0');
    expect(syncFn.mock.calls[1][0]).toEqual({ after: '0', limit: 100 });
    expect(client.getCursor()).toBe('9');
  });

  it('retries /sync after a transient failure', async () => {
    const syncFn = jest
      .fn()
      .mockRejectedValueOnce(new ApiError({ code: 'NETWORK_ERROR' }))
      .mockResolvedValueOnce(page([makeEvent(1)], '1'));
    const { client, connect, onSyncError, timers } = setup({ sync: syncFn });

    await connect();
    expect(onSyncError).toHaveBeenCalledWith(expect.objectContaining({ code: 'NETWORK_ERROR' }));

    timers.advance(3000);
    await flush();
    expect(client.getCursor()).toBe('1');
  });

  it('surfaces presence and session hints without acting on them', async () => {
    const { client, onServerEvent, socket } = setup();

    await client.connect();
    socket.trigger('presence.changed', { lastSeen: 1, online: true, userId: 'u-1' });
    socket.trigger('session.revoked', { reason: 'revoked', sessionId: 's-1' });

    expect(onServerEvent).toHaveBeenCalledWith('presence.changed', {
      lastSeen: 1,
      online: true,
      userId: 'u-1',
    });
    expect(onServerEvent).toHaveBeenCalledWith('session.revoked', {
      reason: 'revoked',
      sessionId: 's-1',
    });
    expect(client.getState().closed).toBe(false);
  });

  it('disconnect clears timers and listeners', async () => {
    const { client, connect, socket, timers } = setup();

    await connect();
    [1, 2].forEach((n) => socket.trigger('inbox.changed', makeEvent(n)));
    await flush();
    client.disconnect();

    expect(timers.pendingCount()).toBe(0);
    expect(client.getState()).toMatchObject({ closed: true, connected: false });
  });
});

describe('sync REST adapter', () => {
  it('calls GET /sync?after=&limit= through the injected authorized request', async () => {
    const request = jest.fn(async () => ({ data: page([], '4') }));
    const { sync } = createSyncApi({ request });

    expect(await sync({ after: '4', limit: 50 })).toEqual(page([], '4'));
    expect(request).toHaveBeenCalledWith({ method: 'GET', path: '/sync?after=4&limit=50' });
  });
});
