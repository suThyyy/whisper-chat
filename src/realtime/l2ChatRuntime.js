/*
 * Lát 2 chat runtime: wires the session adapter, REST clients, realtime /sync, the encrypted
 * outbox and the receive pipeline together for the chat screens.
 *
 * Send:    text -> roster (pinned) -> encryptMessage -> outbox.enqueue (sealed at rest) -> flush.
 *          ROSTER_CHANGED -> decrypt our own queued envelope, re-encrypt for the new roster with
 *          a new counter under the same messageId, replace and flush again.
 * Receive: inbox.changed / GET /sync -> GET /chats/{c}/messages/{m} -> decrypt or verify recall.
 * History: GET /chats/{c}/messages pages (<=50), merged by messageId into one timeline.
 *
 * Plaintext only exists in memory. Nothing here logs plaintext, envelopes, keys or tokens.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { createSyncApi } from './syncApi';
import { createRealtimeClient } from './socketClient';
import { createKeyDirectory } from '../services/l2KeyDirectory';
import { createHttpClient, createMessagesApi } from '../api/messagesApi';
import { resolveChatsAdapter as defaultResolveChatsAdapter } from '../services/l2Chats';
import {
  ITEM_STATUS,
  createChatTimeline,
  createHistoryPager,
  createMessageOpener,
} from '../services/chatTimeline';
import {
  getL2SessionGeneration,
  l2Session as defaultSession,
  randomUuid as defaultRandomUuid,
} from '../services/l2Session';
import {
  createOutbox,
  OUTBOX_STATUS,
  buildTextEnvelope,
  outboxRetryDelayMs,
  createSenderCounter,
} from '../services/chatMessageService';

export const SYNC_CURSOR_PREFIX = 'wc:sync-cursor:v1';
const MAX_REBUILDS = 2;
const READ_RECEIPT_DELAY_MS = 1500;
const ROSTER_REFRESH_MIN_MS = 2000;

const isRetryable = (error) =>
  Boolean(error) &&
  (error.code === 'NETWORK_ERROR' ||
    error.code === 'UNAUTHENTICATED' ||
    error.status === 401 ||
    error.status === 429 ||
    (typeof error.status === 'number' && error.status >= 500));

const isGone = (error) =>
  Boolean(error) && (error.status === 404 || error.status === 410 || error.code === 'NOT_FOUND');

/**
 * @param {object} [deps] all optional; tests inject fakes.
 * @param {object} [deps.session] l2Session-like adapter
 * @param {Function} [deps.fetchImpl] fetch for REST
 * @param {Function} [deps.io] socket.io factory
 * @param {object} [deps.storage] AsyncStorage-compatible
 * @param {object} [deps.chatsAdapter] overrides the chats/roster adapter
 * @param {Function} [deps.onKeyEvent] key-change notifications (later: banner)
 */
export const createL2ChatRuntime = (deps = {}) => {
  const {
    session = defaultSession,
    fetchImpl,
    io,
    storage = AsyncStorage,
    chatsAdapter: injectedChatsAdapter,
    resolveChatsAdapter = defaultResolveChatsAdapter,
    onKeyEvent,
    now = () => Date.now(),
    randomUuid = defaultRandomUuid,
    timers = { clearTimeout, setTimeout },
  } = deps;

  const chats = new Map();
  const rosterFetchedAt = new Map();
  const rosterInFlight = new Map();
  const keyDirectory = createKeyDirectory({ onKeyEvent });
  let clientsPromise = null;
  let realtime = null;
  let flushTimer = null;
  let identityPromise = null;

  const getIdentity = () => {
    if (!identityPromise) {
      identityPromise = session.getDeviceIdentity().catch((error) => {
        identityPromise = null;
        throw error;
      });
    }

    return identityPromise;
  };

  const getDeviceContext = async () => {
    const identity = await getIdentity();

    return { deviceId: identity.deviceId, uid: identity.userId };
  };

  const getClients = () => {
    if (!clientsPromise) {
      clientsPromise = (async () => {
        const baseUrl = await session.getApiBaseUrl();
        const http = createHttpClient({
          baseUrl,
          fetchImpl,
          getAccessToken: () => session.getAccessToken(),
        });
        const messagesApi = createMessagesApi({ request: http.request });
        const outbox = createOutbox({
          getDeviceContext,
          getRecordKey: () => session.getLocalStorageKey(),
          storage,
          transport: messagesApi,
          now,
        });

        return {
          chatsAdapter: injectedChatsAdapter || resolveChatsAdapter({ request: http.request }),
          counter: createSenderCounter({ getDeviceContext, now, storage }),
          http,
          messagesApi,
          outbox,
          syncApi: createSyncApi({ request: http.request }),
        };
      })().catch((error) => {
        clientsPromise = null;
        throw error;
      });
    }

    return clientsPromise;
  };

  /* ---------------------------------------------------------------- roster / keys */

  const fetchRoster = async (chatId) => {
    const { chatsAdapter } = await getClients();
    const roster = await chatsAdapter.getRoster(chatId);
    keyDirectory.learn(roster.devices);
    rosterFetchedAt.set(chatId, now());

    return roster;
  };

  // For the receive path: at most one roster fetch per chat every ROSTER_REFRESH_MIN_MS.
  const refreshRoster = async (chatId) => {
    if (rosterInFlight.has(chatId)) {
      return rosterInFlight.get(chatId);
    }

    const last = rosterFetchedAt.get(chatId);

    if (last !== undefined && now() - last < ROSTER_REFRESH_MIN_MS) {
      return undefined;
    }

    const pending = fetchRoster(chatId).finally(() => rosterInFlight.delete(chatId));
    rosterInFlight.set(chatId, pending);

    return pending;
  };

  const opener = createMessageOpener({ getIdentity, keyDirectory, now, refreshRoster });

  /* ---------------------------------------------------------------- chat state */

  const chatState = (chatId) => {
    if (!chats.has(chatId)) {
      chats.set(chatId, {
        historyError: null,
        listeners: new Set(),
        loadingOlder: false,
        olderPromise: null,
        pager: null,
        readTimer: null,
        readSeq: null,
        timeline: createChatTimeline(),
      });
    }

    return chats.get(chatId);
  };

  const snapshot = (state) => ({
    hasMore: state.pager ? state.pager.hasMore() : true,
    historyError: state.historyError,
    items: state.timeline.list(),
    loadingOlder: state.loadingOlder,
  });

  const emit = (chatId) => {
    const state = chats.get(chatId);

    if (!state) {
      return;
    }

    const view = snapshot(state);
    state.listeners.forEach((listener) => {
      try {
        listener(view);
      } catch (error) {
        // UI listener errors must not break delivery
      }
    });
  };

  const scheduleReadReceipt = (chatId) => {
    const state = chatState(chatId);

    if (state.listeners.size === 0 || state.readTimer) {
      return;
    }

    state.readTimer = timers.setTimeout(async () => {
      state.readTimer = null;
      const seq = state.timeline.latestSeq();

      if (!seq || seq === state.readSeq) {
        return;
      }

      try {
        const { messagesApi } = await getClients();
        await messagesApi.markRead({ chatId, seq });
        state.readSeq = seq;
      } catch (error) {
        // best effort; retried on the next incoming message
      }
    }, READ_RECEIPT_DELAY_MS);
  };

  /* ---------------------------------------------------------------- receive */

  const applyResource = async (chatId, messageId, resource) => {
    const state = chatState(chatId);

    if (resource.kind === 'message') {
      const item = await opener.openStored({
        chatId,
        expectedMessageId: messageId,
        stored: resource,
      });

      if (item) {
        state.timeline.upsert(item);
      } else {
        state.timeline.remove(messageId);
      }

      return;
    }

    const result = await opener.openRecalled({
      chatId,
      messageId,
      original: state.timeline.get(messageId),
      recalled: resource,
    });

    if (result.action === 'recall') {
      state.timeline.markRecalled(messageId, result.recalledAt);
    } else if (result.action === 'unverified' && !state.timeline.get(messageId)) {
      state.timeline.upsert({
        createdAt: resource.createdAt,
        messageId,
        senderUserId: null,
        seq: resource.seq,
        status: ITEM_STATUS.UNVERIFIED,
        text: null,
      });
    }
  };

  const fetchAndApply = async (chatId, messageId) => {
    const { messagesApi } = await getClients();
    let resource;

    try {
      resource = await messagesApi.fetchMessage({ chatId, messageId });
    } catch (error) {
      if (isRetryable(error)) {
        throw error;
      }

      if (isGone(error)) {
        // hidden, expired or no longer visible to this device
        chatState(chatId).timeline.remove(messageId);
      } else if (error && error.code === 'INVALID_RESPONSE') {
        chatState(chatId).timeline.upsert({
          createdAt: now(),
          messageId,
          senderUserId: null,
          seq: null,
          status: ITEM_STATUS.UNVERIFIED,
          text: null,
        });
      } else {
        return;
      }

      emit(chatId);

      return;
    }

    await applyResource(chatId, messageId, resource);
    emit(chatId);
    scheduleReadReceipt(chatId);
  };

  const handleInboxEvent = async (event) => {
    if (!event || !event.chatId || (event.kind !== 'message' && event.kind !== 'recall')) {
      // group/device/session events belong to other modules
      return;
    }

    await fetchAndApply(event.chatId, event.objectId);
  };

  /* ---------------------------------------------------------------- history */

  const loadOlderOnce = async (chatId, state) => {
    const { messagesApi } = await getClients();

    if (!state.pager) {
      state.pager = createHistoryPager({ chatId, listMessages: messagesApi.listMessages });
    }

    if (!state.pager.hasMore()) {
      return 0;
    }

    state.loadingOlder = true;
    state.historyError = null;
    emit(chatId);

    try {
      const page = await state.pager.loadOlder();
      const items = await Promise.all(
        page.map((stored) => opener.openStored({ chatId, stored }))
      );
      let added = 0;

      items.forEach((item) => {
        if (!item) {
          return;
        }

        if (!state.timeline.get(item.messageId)) {
          added += 1;
        }

        state.timeline.upsert(item);
      });

      return added;
    } catch (error) {
      state.historyError = error && error.code ? error.code : 'HISTORY_FAILED';
      throw error;
    } finally {
      state.loadingOlder = false;
      emit(chatId);
      scheduleReadReceipt(chatId);
    }
  };

  /** Load the next older page; concurrent calls (scroll + button) share one run. */
  const loadOlder = (chatId) => {
    const state = chatState(chatId);

    if (!state.olderPromise) {
      state.olderPromise = loadOlderOnce(chatId, state).finally(() => {
        state.olderPromise = null;
      });
    }

    return state.olderPromise;
  };

  /* ---------------------------------------------------------------- send */

  const pendingStatus = (record) =>
    record.status === OUTBOX_STATUS.PENDING ? ITEM_STATUS.SENDING : ITEM_STATUS.FAILED;

  // Our own queued envelope, decrypted with our device keys (we are always a recipient).
  const openOwnRecord = async (record) => {
    const item = await opener.openStored({
      chatId: record.chatId,
      expectedMessageId: record.messageId,
      stored: { createdAt: record.createdAt, envelope: record.envelope, seq: null },
    });

    if (!item) {
      return null;
    }

    return { ...item, seq: null, status: pendingStatus(record) };
  };

  const scheduleFlush = (delayMs) => {
    if (flushTimer) {
      return;
    }

    flushTimer = timers.setTimeout(() => {
      flushTimer = null;
      // eslint-disable-next-line no-use-before-define
      flushOutbox().catch(() => {});
    }, delayMs);
  };

  const rebuildForNewRoster = async (outbox, counter, messageId) => {
    const records = await outbox.load();
    const record = records.find((candidate) => candidate.messageId === messageId);

    if (!record || record.status !== OUTBOX_STATUS.ROSTER_CHANGED) {
      return false;
    }

    const own = await openOwnRecord(record);

    if (!own || own.status === ITEM_STATUS.UNVERIFIED || own.type !== 'text') {
      return false;
    }

    const [identity, roster] = await Promise.all([getIdentity(), fetchRoster(record.chatId)]);
    const envelope = buildTextEnvelope({
      chatId: record.chatId,
      clientSentAt: now(),
      identity,
      messageId,
      roster,
      senderCounter: await counter.next(),
      text: own.text,
    });
    await outbox.enqueue({ envelope, replace: true });

    return true;
  };

  const applyFlushSummary = async (summary, outbox) => {
    const touched = new Set();

    summary.delivered.forEach(({ messageId, seq }) => {
      chats.forEach((state, chatId) => {
        const item = state.timeline.get(messageId);

        if (item) {
          state.timeline.upsert({ ...item, seq, status: ITEM_STATUS.SENT });
          touched.add(chatId);
        }
      });
    });

    if (summary.failed.length || summary.pending.length) {
      const records = await outbox.load();

      records.forEach((record) => {
        const state = chats.get(record.chatId);
        const item = state && state.timeline.get(record.messageId);

        if (item && !item.seq) {
          state.timeline.upsert({ ...item, status: pendingStatus(record) });
          touched.add(record.chatId);
        }
      });
    }

    touched.forEach(emit);
  };

  const flushOutbox = async () => {
    const { counter, outbox } = await getClients();

    for (let round = 0; round <= MAX_REBUILDS; round += 1) {
      // eslint-disable-next-line no-await-in-loop
      const summary = await outbox.flush();
      // eslint-disable-next-line no-await-in-loop
      await applyFlushSummary(summary, outbox);

      if (summary.pending.length) {
        const records = await outbox.load(); // eslint-disable-line no-await-in-loop
        const first = records.find((record) => record.status === OUTBOX_STATUS.PENDING);
        scheduleFlush(
          outboxRetryDelayMs({
            attempts: first ? first.attempts : 0,
            retryAfterSeconds: summary.retryAfterSeconds,
          })
        );
      }

      if (!summary.needsRebuild.length || round === MAX_REBUILDS) {
        if (summary.needsRebuild.length) {
          // eslint-disable-next-line no-await-in-loop
          await applyFlushSummary({ delivered: [], failed: summary.needsRebuild, pending: [] }, outbox);
        }

        return summary;
      }

      let rebuilt = 0;

      for (let index = 0; index < summary.needsRebuild.length; index += 1) {
        try {
          // eslint-disable-next-line no-await-in-loop
          if (await rebuildForNewRoster(outbox, counter, summary.needsRebuild[index])) {
            rebuilt += 1;
          }
        } catch (error) {
          // stays ROSTER_CHANGED; shown as failed, the user can retry
        }
      }

      if (!rebuilt) {
        // eslint-disable-next-line no-await-in-loop
        await applyFlushSummary({ delivered: [], failed: summary.needsRebuild, pending: [] }, outbox);

        return summary;
      }
    }

    return null;
  };

  const sendText = async (chatId, rawText) => {
    const text = typeof rawText === 'string' ? rawText.trim() : '';

    if (!text) {
      return null;
    }

    const { counter, outbox } = await getClients();
    const [identity, roster] = await Promise.all([getIdentity(), fetchRoster(chatId)]);
    const messageId = randomUuid();
    const clientSentAt = now();
    const envelope = buildTextEnvelope({
      chatId,
      clientSentAt,
      identity,
      messageId,
      roster,
      senderCounter: await counter.next(),
      text,
    });

    await outbox.enqueue({ envelope });

    const state = chatState(chatId);
    state.timeline.upsert({
      clientSentAt,
      createdAt: clientSentAt,
      messageId,
      senderDeviceId: identity.deviceId,
      senderUserId: identity.userId,
      seq: null,
      status: ITEM_STATUS.SENDING,
      text,
      type: 'text',
    });
    emit(chatId);

    flushOutbox().catch(() => {
      scheduleFlush(outboxRetryDelayMs({ attempts: 1 }));
    });

    return messageId;
  };

  /** Failed / roster-changed message: try again (re-encrypting when the roster changed). */
  const retryMessage = async (chatId, messageId) => {
    const { counter, outbox } = await getClients();
    const record = await outbox.get({ chatId, messageId });

    if (!record) {
      return;
    }

    if (record.status === OUTBOX_STATUS.ROSTER_CHANGED) {
      await rebuildForNewRoster(outbox, counter, messageId);
    } else if (record.status === OUTBOX_STATUS.FAILED) {
      const own = await openOwnRecord(record);

      if (!own || own.type !== 'text') {
        return;
      }

      // Permanent server rejection: new messageId/counter, then drop the old record.
      await outbox.remove({ chatId, messageId });
      chatState(chatId).timeline.remove(messageId);
      emit(chatId);
      await sendText(chatId, own.text);

      return;
    }

    const state = chatState(chatId);
    const item = state.timeline.get(messageId);

    if (item) {
      state.timeline.upsert({ ...item, status: ITEM_STATUS.SENDING });
      emit(chatId);
    }

    await flushOutbox();
  };

  const discardMessage = async (chatId, messageId) => {
    const { outbox } = await getClients();
    await outbox.remove({ chatId, messageId });
    chatState(chatId).timeline.remove(messageId);
    emit(chatId);
  };

  const restorePending = async (chatId) => {
    const { outbox } = await getClients();
    let records = [];

    try {
      records = await outbox.load({ chatId });
    } catch (error) {
      // OUTBOX_INTEGRITY_FAILED: never fall back to anything readable
      return;
    }

    const state = chatState(chatId);
    const items = await Promise.all(records.map((record) => openOwnRecord(record)));

    items.forEach((item) => {
      if (item && !state.timeline.get(item.messageId)) {
        state.timeline.upsert(item);
      }
    });
    emit(chatId);
  };

  /* ---------------------------------------------------------------- realtime */

  const cursorKey = async () => {
    const context = await getDeviceContext();

    return `${SYNC_CURSOR_PREFIX}:${encodeURIComponent(context.uid)}:${encodeURIComponent(
      context.deviceId
    )}`;
  };

  const start = async () => {
    if (realtime) {
      return realtime;
    }

    const { syncApi } = await getClients();
    const key = await cursorKey();
    const stored = await storage.getItem(key);
    const socketUrl = await session.getSocketUrl();

    realtime = createRealtimeClient({
      baseUrl: socketUrl,
      getAccessToken: () => session.getAccessToken(),
      initialCursor: typeof stored === 'string' && /^(0|[1-9][0-9]*)$/.test(stored) ? stored : '0',
      io,
      onCursor: (next) => {
        storage.setItem(key, next).catch(() => {});
      },
      onEvent: handleInboxEvent,
      onResyncRequired: async () => {
        // Durable cursor expired: rebuild every open chat from authorized REST history.
        const open = [...chats.entries()].filter(([, state]) => state.listeners.size > 0);
        chats.forEach((state) => {
          state.pager = null;
          state.timeline.list().forEach((item) => {
            if (item.seq) {
              state.timeline.remove(item.messageId);
            }
          });
        });
        await Promise.all(open.map(([chatId]) => loadOlder(chatId).catch(() => 0)));
      },
      onStatus: ({ state }) => {
        if (state === 'connected') {
          flushOutbox().catch(() => {});
        }
      },
      sync: syncApi.sync,
    });
    await realtime.connect();

    return realtime;
  };

  /* ---------------------------------------------------------------- public API */

  /**
   * Subscribe a chat screen. Restores this device's queued messages, loads the newest history
   * page and returns controls. `listener({items, hasMore, loadingOlder, historyError})`.
   */
  const openChat = (chatId, listener) => {
    const state = chatState(chatId);
    state.listeners.add(listener);
    listener(snapshot(state));

    const ready = (async () => {
      await restorePending(chatId);

      if (!state.pager) {
        await loadOlder(chatId).catch(() => 0);
      }

      start().catch(() => {});
      flushOutbox().catch(() => {});
    })();

    return {
      close: () => {
        state.listeners.delete(listener);

        if (state.readTimer && state.listeners.size === 0) {
          timers.clearTimeout(state.readTimer);
          state.readTimer = null;
        }
      },
      discard: (messageId) => discardMessage(chatId, messageId),
      loadOlder: () => loadOlder(chatId),
      ready,
      retry: (messageId) => retryMessage(chatId, messageId),
      sendText: (text) => sendText(chatId, text),
    };
  };

  const listChats = async (options) => {
    const { chatsAdapter } = await getClients();

    return chatsAdapter.listChats(options);
  };

  const getMyUserId = async () => (await getIdentity()).userId;

  const stop = () => {
    if (realtime) {
      realtime.disconnect();
      realtime = null;
    }

    if (flushTimer) {
      timers.clearTimeout(flushTimer);
      flushTimer = null;
    }

    chats.forEach((state) => {
      if (state.readTimer) {
        timers.clearTimeout(state.readTimer);
      }

      state.timeline.clear();
    });
    chats.clear();
  };

  return {
    flushOutbox,
    getMyUserId,
    handleInboxEvent,
    keyDirectory,
    listChats,
    loadOlder,
    openChat,
    retryMessage,
    sendText,
    start,
    stop,
  };
};

/* One runtime per session generation (login/logout/device change builds a new one). */
let shared = null;
let sharedGeneration = -1;

export const getL2ChatRuntime = () => {
  const generation = getL2SessionGeneration();

  if (!shared || sharedGeneration !== generation) {
    if (shared) {
      shared.stop();
    }

    shared = createL2ChatRuntime();
    sharedGeneration = generation;
  }

  return shared;
};
