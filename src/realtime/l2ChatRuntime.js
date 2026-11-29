/*
 * Lát 2 chat runtime: wires the session adapter, REST clients, realtime /sync, the encrypted
 * outbox and the receive pipeline together for the chat screens.
 *
 * Send:    text -> roster (pinned) -> encryptMessage -> outbox.enqueue (sealed at rest) -> flush.
 *          ROSTER_CHANGED -> decrypt our own queued envelope, re-encrypt for the new roster with
 *          a new counter under the same messageId, replace and flush again.
 * Receive: inbox.changed / GET /sync -> GET /chats/{c}/messages/{m} -> decrypt or verify recall.
 * History: GET /chats/{c}/messages pages (<=50), merged by messageId into one timeline.
 * Files:   see services/attachmentService (one encrypted file per attachment message).
 * Controls: recall (signed control), hide-for-me, clear-for-me; expired items (signed
 *          header.expiresAt) are dropped from the timeline and their cached files deleted.
 *
 * Plaintext only exists in memory. Nothing here logs plaintext, envelopes, keys or tokens.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { createSyncApi } from './syncApi';
import { createFilesApi } from '../api/filesApi';
import { createRealtimeClient } from './socketClient';
import { createKeyDirectory } from '../services/l2KeyDirectory';
import { createHttpClient, createMessagesApi } from '../api/messagesApi';
import { safetyNumber, formatFingerprint, createRecallControl } from '../security';
import { resolveChatsAdapter as defaultResolveChatsAdapter } from '../services/l2Chats';
import {
  uploadAttachment,
  downloadAttachment,
  createAttachmentCache,
} from '../services/attachmentService';
import {
  getL2SessionGeneration,
  l2Session as defaultSession,
  randomUuid as defaultRandomUuid,
} from '../services/l2Session';
import {
  ITEM_STATUS,
  searchItems,
  createChatTimeline,
  createHistoryPager,
  createMessageOpener,
} from '../services/chatTimeline';
import {
  createOutbox,
  expiresAtFor,
  OUTBOX_STATUS,
  buildTextEnvelope,
  outboxRetryDelayMs,
  createSenderCounter,
  buildAttachmentEnvelope,
} from '../services/chatMessageService';

export const SYNC_CURSOR_PREFIX = 'wc:sync-cursor:v1';
const MAX_REBUILDS = 2;
const READ_RECEIPT_DELAY_MS = 1500;
const ROSTER_REFRESH_MIN_MS = 2000;
export const RECALL_WINDOW_MS = 10 * 60 * 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;

const runtimeError = (code, message) => {
  const error = new Error(message);
  error.code = code;

  return error;
};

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
    attachmentStore,
  } = deps;

  const chats = new Map();
  const rosterFetchedAt = new Map();
  const rosterInFlight = new Map();
  const attachmentCache = createAttachmentCache({ store: attachmentStore });
  const downloads = new Map();
  let learningChatId = null;
  // eslint-disable-next-line no-use-before-define
  const noteKeyEvent = (event) => recordKeyEvent(learningChatId, event);
  const keyDirectory = createKeyDirectory({
    onKeyEvent: (event) => {
      noteKeyEvent(event);

      if (typeof onKeyEvent === 'function') {
        onKeyEvent(event);
      }
    },
  });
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
          filesApi: createFilesApi({ request: http.request }),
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
    learningChatId = chatId;

    try {
      keyDirectory.learn(roster.devices);
    } finally {
      learningChatId = null;
    }

    rosterFetchedAt.set(chatId, now());
    // eslint-disable-next-line no-use-before-define
    chatState(chatId).lastRoster = roster;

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
        clearedThroughSeq: null,
        expiryAt: null,
        expiryTimer: null,
        historyError: null,
        keyAlert: null,
        lastRoster: null,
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
    keyAlert: state.keyAlert,
    loadingOlder: state.loadingOlder,
  });

  const purgeFiles = (messageIds) => {
    messageIds.forEach((messageId) => {
      attachmentCache.purge(messageId).catch(() => {});
    });
  };

  // Hide expired items now and wake up again at the next signed expiresAt.
  const sweepExpired = (chatId, state) => {
    purgeFiles(state.timeline.pruneExpired(now()));
    const next = state.timeline.nextExpiry();

    if (next === state.expiryAt && state.expiryTimer) {
      return;
    }

    if (state.expiryTimer) {
      timers.clearTimeout(state.expiryTimer);
      state.expiryTimer = null;
    }

    state.expiryAt = next;

    if (next !== null) {
      state.expiryTimer = timers.setTimeout(() => {
        state.expiryTimer = null;
        state.expiryAt = null;
        // eslint-disable-next-line no-use-before-define
        emit(chatId);
      }, Math.min(MAX_TIMER_MS, Math.max(0, next - now()) + 50));
    }
  };

  const emit = (chatId) => {
    const state = chats.get(chatId);

    if (!state) {
      return;
    }

    sweepExpired(chatId, state);
    const view = snapshot(state);
    state.listeners.forEach((listener) => {
      try {
        listener(view);
      } catch (error) {
        // UI listener errors must not break delivery
      }
    });
  };

  const recordKeyEvent = (chatId, event) => {
    if (!chatId || !event) {
      return;
    }

    const state = chatState(chatId);
    const type = event.type === 'trust-conflict' ? 'conflict' : 'changed';

    if (state.keyAlert && state.keyAlert.type === 'conflict' && type !== 'conflict') {
      return;
    }

    state.keyAlert = { deviceId: event.deviceId, type, userId: event.userId };
    emit(chatId);
  };

  const isCleared = (state, seq) =>
    Boolean(seq) && state.clearedThroughSeq !== null && BigInt(seq) <= BigInt(state.clearedThroughSeq);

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

    if (isCleared(state, resource.seq)) {
      return;
    }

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
        purgeFiles([messageId]);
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
      purgeFiles([messageId]);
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
        purgeFiles([messageId]);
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
        if (!item || isCleared(state, item.seq)) {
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

    if (!own || own.status === ITEM_STATUS.UNVERIFIED) {
      return false;
    }

    const [identity, roster] = await Promise.all([getIdentity(), fetchRoster(record.chatId)]);
    const options = {
      attachment: own.attachment,
      chatId: record.chatId,
      clientSentAt: now(),
      expiresAt: own.expiresAt === undefined ? null : own.expiresAt,
      identity,
      messageId,
      roster,
      senderCounter: await counter.next(),
      text: own.text,
    };
    let envelope;

    if (own.type === 'text') {
      envelope = buildTextEnvelope(options);
    } else if (own.type === 'attachment' && own.attachment) {
      // Same messageId, so the uploaded blob (AAD-bound to it) is reused as is.
      envelope = buildAttachmentEnvelope(options);
    } else {
      return false;
    }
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

  const enqueueAndShow = async ({ chatId, envelope, item }) => {
    const { outbox } = await getClients();
    await outbox.enqueue({ envelope });

    chatState(chatId).timeline.upsert({ ...item, seq: null, status: ITEM_STATUS.SENDING });
    emit(chatId);

    flushOutbox().catch(() => {
      scheduleFlush(outboxRetryDelayMs({ attempts: 1 }));
    });
  };

  /** @param {{ttlMs?:number|null}} [options] self-destruct after ttlMs (60 s .. 24 h) */
  const sendText = async (chatId, rawText, { ttlMs = null } = {}) => {
    const text = typeof rawText === 'string' ? rawText.trim() : '';

    if (!text) {
      return null;
    }

    const { counter } = await getClients();
    const [identity, roster] = await Promise.all([getIdentity(), fetchRoster(chatId)]);
    const messageId = randomUuid();
    const clientSentAt = now();
    const expiresAt = expiresAtFor(ttlMs, clientSentAt);
    const envelope = buildTextEnvelope({
      chatId,
      clientSentAt,
      expiresAt,
      identity,
      messageId,
      roster,
      senderCounter: await counter.next(),
      text,
    });

    await enqueueAndShow({
      chatId,
      envelope,
      item: {
        attachment: null,
        clientSentAt,
        createdAt: clientSentAt,
        expiresAt,
        messageId,
        senderDeviceId: identity.deviceId,
        senderUserId: identity.userId,
        text,
        type: 'text',
      },
    });

    return messageId;
  };

  /**
   * One file per message: check -> encrypt -> reserve -> PUT -> encrypted attachment message.
   * @param {{bytes:Uint8Array, filename:string, declaredMime?:string}} file
   */
  const sendAttachment = async (chatId, file, { ttlMs = null } = {}) => {
    const { counter, filesApi } = await getClients();
    const [identity, roster] = await Promise.all([getIdentity(), fetchRoster(chatId)]);
    const messageId = randomUuid();
    const attachment = await uploadAttachment({ chatId, file, filesApi, messageId });
    const clientSentAt = now();
    const expiresAt = expiresAtFor(ttlMs, clientSentAt);
    const envelope = buildAttachmentEnvelope({
      attachment,
      chatId,
      clientSentAt,
      expiresAt,
      identity,
      messageId,
      roster,
      senderCounter: await counter.next(),
    });

    await attachmentCache.put(messageId, file.bytes, attachment).catch(() => null);
    await enqueueAndShow({
      chatId,
      envelope,
      item: {
        attachment,
        clientSentAt,
        createdAt: clientSentAt,
        expiresAt,
        messageId,
        senderDeviceId: identity.deviceId,
        senderUserId: identity.userId,
        text: '',
        type: 'attachment',
      },
    });

    return messageId;
  };

  /** Download, verify and decrypt the file of a verified attachment item (deduplicated). */
  const openAttachment = async (chatId, messageId) => {
    const cached = attachmentCache.get(messageId);

    if (cached) {
      return cached;
    }

    if (downloads.has(messageId)) {
      return downloads.get(messageId);
    }

    const state = chatState(chatId);
    const item = state.timeline.get(messageId);

    if (
      !item ||
      !item.attachment ||
      (item.status !== ITEM_STATUS.VERIFIED && item.status !== ITEM_STATUS.SENT)
    ) {
      throw runtimeError('ATTACHMENT_UNAVAILABLE', 'Attachment is not available');
    }

    const pending = (async () => {
      const { filesApi } = await getClients();
      const bytes = await downloadAttachment({
        attachment: item.attachment,
        chatId,
        filesApi,
        messageId,
      });
      const current = state.timeline.get(messageId);

      if (!current || !current.attachment) {
        // recalled, hidden or expired while downloading
        throw runtimeError('ATTACHMENT_UNAVAILABLE', 'Attachment is not available');
      }

      return attachmentCache.put(messageId, bytes, item.attachment);
    })().finally(() => downloads.delete(messageId));

    downloads.set(messageId, pending);

    return pending;
  };

  const recallOwnMessage = async (chatId, messageId) => {
    const state = chatState(chatId);
    const item = state.timeline.get(messageId);
    const identity = await getIdentity();

    if (!item || item.senderUserId !== identity.userId || !item.seq) {
      throw runtimeError('RECALL_NOT_ALLOWED', 'Only your own sent messages can be recalled');
    }

    if (now() - (item.createdAt || item.clientSentAt || 0) > RECALL_WINDOW_MS) {
      throw runtimeError('RECALL_WINDOW_EXPIRED', 'Recall window has passed');
    }

    const { messagesApi } = await getClients();
    const control = createRecallControl({
      actor: identity,
      chatId,
      controlId: randomUuid(),
      issuedAt: now(),
      messageId,
    });
    const response = await messagesApi.recallMessage({ chatId, control, messageId });
    const receipt = response && response.data;

    if (!receipt || receipt.messageId !== messageId) {
      throw runtimeError('INVALID_RESPONSE', 'Unexpected recall receipt');
    }

    state.timeline.markRecalled(messageId, receipt.recalledAt);
    purgeFiles([messageId]);
    emit(chatId);
  };

  const hideForMe = async (chatId, messageId) => {
    const state = chatState(chatId);
    const item = state.timeline.get(messageId);

    if (item && !item.seq) {
      // eslint-disable-next-line no-use-before-define
      await discardMessage(chatId, messageId);
      purgeFiles([messageId]);

      return;
    }

    const { messagesApi } = await getClients();

    try {
      await messagesApi.hideLocalMessage({ chatId, messageId });
    } catch (error) {
      if (!isGone(error)) {
        throw error;
      }
    }

    state.timeline.remove(messageId);
    purgeFiles([messageId]);
    emit(chatId);
  };

  const clearChatForMe = async (chatId) => {
    const { messagesApi } = await getClients();
    const response = await messagesApi.clearChat({ chatId });
    const through = response && response.data && response.data.clearedThroughSeq;

    if (typeof through !== 'string' || !/^[0-9]+$/.test(through)) {
      throw runtimeError('INVALID_RESPONSE', 'Unexpected clear receipt');
    }

    const state = chatState(chatId);

    if (state.clearedThroughSeq === null || BigInt(through) > BigInt(state.clearedThroughSeq)) {
      state.clearedThroughSeq = through;
    }

    purgeFiles(state.timeline.clearThrough(through));
    emit(chatId);

    return through;
  };

  /** Search only what is already decrypted in memory; nothing is sent to the server. */
  const searchChat = (chatId, query) => searchItems(chatState(chatId).timeline.list(), query);

  /**
   * Safety number of a direct chat (60 digits) plus every device fingerprint of the roster.
   * Group chats (or > 3 devices per user) only get the per-device fingerprints.
   */
  const getSafetyInfo = async (chatId) => {
    const state = chatState(chatId);
    const roster = state.lastRoster || (await fetchRoster(chatId));
    const identity = await getIdentity();
    const byUser = new Map();

    roster.devices.forEach((device) => {
      if (!byUser.has(device.userId)) {
        byUser.set(device.userId, []);
      }

      byUser.get(device.userId).push(device);
    });

    const devices = roster.devices.map((device) => ({
      deviceId: device.deviceId,
      fingerprint: formatFingerprint(device),
      keyVersion: device.keyVersion,
      mine: device.userId === identity.userId,
      userId: device.userId,
    }));
    const peers = [...byUser.keys()].filter((userId) => userId !== identity.userId);
    let number = null;

    if (byUser.size === 2 && peers.length === 1) {
      try {
        number = safetyNumber(
          { bundles: byUser.get(identity.userId), userId: identity.userId },
          { bundles: byUser.get(peers[0]), userId: peers[0] }
        );
      } catch (error) {
        number = null;
      }
    }

    return { devices, keyAlert: state.keyAlert, number, peerUserId: peers.length === 1 ? peers[0] : null };
  };

  const acknowledgeKeyAlert = (chatId) => {
    const state = chatState(chatId);

    if (state.keyAlert && state.keyAlert.type !== 'conflict') {
      state.keyAlert = null;
      emit(chatId);
    }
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
      await sendText(chatId, own.text, {
        ttlMs: typeof own.expiresAt === 'number' ? own.expiresAt - now() : null,
      });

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
      acknowledgeKeyAlert: () => acknowledgeKeyAlert(chatId),
      clearChat: () => clearChatForMe(chatId),
      discard: (messageId) => discardMessage(chatId, messageId),
      getCachedAttachment: (messageId) => attachmentCache.get(messageId),
      getSafetyInfo: () => getSafetyInfo(chatId),
      hideForMe: (messageId) => hideForMe(chatId, messageId),
      loadOlder: () => loadOlder(chatId),
      openAttachment: (messageId) => openAttachment(chatId, messageId),
      ready,
      recall: (messageId) => recallOwnMessage(chatId, messageId),
      retry: (messageId) => retryMessage(chatId, messageId),
      search: (query) => searchChat(chatId, query),
      sendAttachment: (file, options) => sendAttachment(chatId, file, options),
      sendText: (text, options) => sendText(chatId, text, options),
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

      if (state.expiryTimer) {
        timers.clearTimeout(state.expiryTimer);
      }

      state.timeline.clear();
    });
    chats.clear();
    attachmentCache.purgeAll().catch(() => {});
  };

  return {
    attachmentCache,
    clearChat: clearChatForMe,
    flushOutbox,
    getMyUserId,
    getSafetyInfo,
    handleInboxEvent,
    hideForMe,
    keyDirectory,
    listChats,
    loadOlder,
    openAttachment,
    openChat,
    recallMessage: recallOwnMessage,
    retryMessage,
    searchChat,
    sendAttachment,
    sendText,
    start,
    stop,
    sweepExpired: (chatId) => emit(chatId),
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
