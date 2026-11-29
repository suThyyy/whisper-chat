/*
 * Realtime client (contracts/socket-events.schema.json, protocol v1).
 *
 * - socket.io-client, websocket transport only; auth only in the handshake
 *   `auth: {accessToken, protocolVersion: 1}` (never in the URL or query).
 * - The socket is a hint channel. Durable events come from REST `GET /sync?after=<cursor>`:
 *   on every (re)connect the client drains /sync from its persisted cursor.
 * - Events are processed one at a time through a single lane (sync pages and live
 *   `inbox.changed`), deduplicated by eventId. An event is marked seen and the cursor advances
 *   only after `onEvent` resolves; if it throws, live events stop advancing the cursor and a
 *   /sync from the last good cursor is scheduled, so nothing is skipped.
 * - `event.ack {cursor}` is monotonic and throttled (server limit: 30/min/device).
 * - 410 RESYNC_REQUIRED: dedup state resets, `onResyncRequired` runs (full authorized REST
 *   hydrate), then /sync restarts from cursor 0.
 * Tokens and payloads are never logged.
 */
export const PROTOCOL_VERSION = 1;
export const DEFAULT_SYNC_LIMIT = 100;
export const DEFAULT_ACK_INTERVAL_MS = 2500;
export const DEFAULT_RETRY_DELAY_MS = 3000;

const SERVER_EVENTS = ['presence.changed', 'session.revoked', 'session.expiring'];
const CURSOR_PATTERN = /^(0|[1-9][0-9]*)$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const serverEventListeners = new Set();

export const subscribeServerEvents = (listener) => {
  if (typeof listener !== 'function') {
    return () => {};
  }

  serverEventListeners.add(listener);

  return () => {
    serverEventListeners.delete(listener);
  };
};

export const emitServerEvent = (name, payload) => {
  serverEventListeners.forEach((listener) => {
    try {
      listener(name, payload);
    } catch (error) {
      // listener failure must not break other subscribers
    }
  });
};

const loadSocketIo = () => {
  // eslint-disable-next-line global-require
  const moduleRef = require('socket.io-client');

  return moduleRef.io || moduleRef.default || moduleRef;
};

const defaultIoFactory = (url, options) => loadSocketIo()(url, options);

const isCursor = (value) => typeof value === 'string' && CURSOR_PATTERN.test(value);

const isAfter = (candidate, current) => BigInt(candidate) > BigInt(current);

const isInboxEvent = (event) =>
  Boolean(event) &&
  typeof event.eventId === 'string' &&
  UUID_PATTERN.test(event.eventId) &&
  isCursor(event.cursor) &&
  event.cursor !== '0';

export const createRealtimeClient = (options = {}) => {
  const {
    baseUrl,
    getAccessToken,
    sync,
    io = defaultIoFactory,
    initialCursor = '0',
    limit = DEFAULT_SYNC_LIMIT,
    maxSeen = 5000,
    ackIntervalMs = DEFAULT_ACK_INTERVAL_MS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    onCursor,
    onEvent,
    onServerEvent,
    onStatus,
    onSyncError,
    onResyncRequired,
    socketOptions = {},
    timers = { clearTimeout, now: () => Date.now(), setTimeout },
  } = options;

  if (typeof sync !== 'function') {
    throw new Error('createRealtimeClient requires a sync function');
  }

  if (!isCursor(initialCursor)) {
    throw new Error('createRealtimeClient requires a decimal initialCursor');
  }

  let socket = null;
  let cursor = initialCursor;
  let ackedCursor = null;
  let lastAckAt = -Infinity;
  let ackTimer = null;
  let retryTimer = null;
  let lane = Promise.resolve();
  let syncPromise = null;
  // True while live events must not move the cursor (a sync is running or an event failed).
  let liveBlocked = true;
  let closed = true;
  let connected = false;
  const seen = new Set();
  const seenOrder = [];

  const status = (state) => {
    if (typeof onStatus === 'function') {
      onStatus({ state });
    }
  };

  const reportError = (error) => {
    if (typeof onSyncError === 'function') {
      onSyncError(error);
    }
  };

  const remember = (eventId) => {
    seen.add(eventId);
    seenOrder.push(eventId);

    while (seenOrder.length > maxSeen) {
      seen.delete(seenOrder.shift());
    }
  };

  const resetSeen = () => {
    seen.clear();
    seenOrder.length = 0;
  };

  const setCursor = (next) => {
    if (isCursor(next) && isAfter(next, cursor)) {
      cursor = next;

      if (typeof onCursor === 'function') {
        onCursor(cursor);
      }
    }
  };

  const sendAck = () => {
    ackTimer = null;

    if (!socket || !connected || cursor === '0' || cursor === ackedCursor) {
      return;
    }

    if (ackedCursor !== null && !isAfter(cursor, ackedCursor)) {
      return;
    }

    ackedCursor = cursor;
    lastAckAt = timers.now();
    socket.emit('event.ack', { cursor });
  };

  const scheduleAck = () => {
    if (ackTimer) {
      return;
    }

    const wait = Math.max(0, lastAckAt + ackIntervalMs - timers.now());

    if (wait === 0) {
      sendAck();
    } else {
      ackTimer = timers.setTimeout(sendAck, wait);
    }
  };

  // Serialize all event handling.
  const inLane = (task) => {
    const next = lane.then(task);
    lane = next.then(
      () => undefined,
      () => undefined
    );

    return next;
  };

  const handleEvent = async (event, { advance }) => {
    if (!isInboxEvent(event) || seen.has(event.eventId)) {
      return;
    }

    if (typeof onEvent === 'function') {
      await onEvent(event);
    }

    remember(event.eventId);

    if (advance) {
      setCursor(event.cursor);
    }
  };

  const drain = async (after) => {
    let from = after;

    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const page = await sync({ after: from, limit });
      const items = page && Array.isArray(page.items) ? page.items : [];

      for (let index = 0; index < items.length; index += 1) {
        // eslint-disable-next-line no-await-in-loop
        await handleEvent(items[index], { advance: true });
      }

      if (page && isCursor(page.cursor)) {
        setCursor(page.cursor);
      }

      if (!page || !page.hasMore || cursor === from) {
        break;
      }

      from = cursor;
    }

    scheduleAck();
  };

  const scheduleRetry = () => {
    if (retryTimer || closed) {
      return;
    }

    retryTimer = timers.setTimeout(() => {
      retryTimer = null;
      // eslint-disable-next-line no-use-before-define
      runSync().catch(reportError);
    }, retryDelayMs);
  };

  const syncOnce = async () => {
    try {
      await drain(cursor);
    } catch (error) {
      if (!error || error.code !== 'RESYNC_REQUIRED') {
        throw error;
      }

      resetSeen();
      cursor = '0';
      ackedCursor = null;

      if (typeof onCursor === 'function') {
        onCursor(cursor);
      }

      if (typeof onResyncRequired === 'function') {
        await onResyncRequired(error);
      }

      await drain('0');
    }
  };

  /** Drain /sync from the current cursor. Concurrent callers share one run. */
  const runSync = () => {
    if (!syncPromise) {
      liveBlocked = true;
      syncPromise = inLane(syncOnce)
        .then(
          () => {
            liveBlocked = false;

            return cursor;
          },
          (error) => {
            scheduleRetry();
            throw error;
          }
        )
        .finally(() => {
          syncPromise = null;
        });
    }

    return syncPromise;
  };

  const handleInboxChanged = (event) => {
    inLane(() => handleEvent(event, { advance: !liveBlocked }))
      .then(() => {
        if (!liveBlocked) {
          scheduleAck();
        }
      })
      .catch((error) => {
        liveBlocked = true;
        reportError(error);
        scheduleRetry();
      });
  };

  const handleConnect = () => {
    connected = true;
    status('connected');
    runSync().catch(reportError);
  };

  const handleDisconnect = () => {
    connected = false;
    liveBlocked = true;
    status('disconnected');
  };

  const handleConnectError = () => {
    connected = false;
    status('connect_error');
  };

  const handleServerEvent = (name) => (payload) => {
    if (typeof onServerEvent === 'function') {
      onServerEvent(name, payload);
    }

    emitServerEvent(name, payload);
  };

  // socket.io calls this before every (re)connect attempt, so a refreshed token is picked up.
  const buildAuth = (callback) => {
    Promise.resolve()
      .then(() => getAccessToken())
      .then(
        (token) => callback({ accessToken: token || '', protocolVersion: PROTOCOL_VERSION }),
        () => callback({ accessToken: '', protocolVersion: PROTOCOL_VERSION })
      );
  };

  const connect = async () => {
    if (socket) {
      return socket;
    }

    if (!baseUrl) {
      throw new Error('createRealtimeClient requires a baseUrl');
    }

    if (typeof getAccessToken !== 'function') {
      throw new Error('createRealtimeClient requires getAccessToken');
    }

    closed = false;
    socket = io(baseUrl, {
      ...socketOptions,
      auth: buildAuth,
      autoConnect: false,
      path: socketOptions.path || '/socket.io',
      reconnection: true,
      transports: ['websocket'],
    });

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('connect_error', handleConnectError);
    socket.on('inbox.changed', handleInboxChanged);
    SERVER_EVENTS.forEach((name) => socket.on(name, handleServerEvent(name)));

    status('connecting');
    socket.connect();

    return socket;
  };

  const disconnect = () => {
    closed = true;
    connected = false;
    liveBlocked = true;

    [ackTimer, retryTimer].forEach((timer) => {
      if (timer) {
        timers.clearTimeout(timer);
      }
    });
    ackTimer = null;
    retryTimer = null;

    if (socket) {
      socket.removeAllListeners();
      socket.disconnect();
      socket = null;
    }

    status('closed');
  };

  return {
    connect,
    disconnect,
    getCursor: () => cursor,
    getState: () => ({ closed, connected, cursor }),
    hasSeen: (eventId) => seen.has(eventId),
    runSync,
  };
};
