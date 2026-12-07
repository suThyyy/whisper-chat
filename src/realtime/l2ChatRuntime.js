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
import { checkFile } from '../services/fileCheck';
import { createRealtimeClient } from './socketClient';
import { gcmOpen, gcmSeal } from '../security/primitives';
import { createKeyDirectory } from '../services/l2KeyDirectory';
import { createHttpClient, createMessagesApi } from '../api/messagesApi';
import { resolveChatsAdapter as defaultResolveChatsAdapter } from '../services/l2Chats';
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
  downloadAttachment,
  sweepPlaintextCache,
  createAttachmentCache,
  createPendingUploadStore,
  uploadEncryptedAttachment,
} from '../services/attachmentService';
import {
  createOutbox,
  expiresAtFor,
  OUTBOX_STATUS,
  buildTextEnvelope,
  outboxRetryDelayMs,
  createSenderCounter,
  buildAttachmentEnvelope,
} from '../services/chatMessageService';
import {
  utf8Decode,
  utf8Encode,
  decryptFile,
  encryptFile,
  toBase64Url,
  safetyNumber,
  fromBase64Url,
  canonicalBytes,
  formatFingerprint,
  secureRandomBytes,
  createRecallControl,
} from '../security';

export const SYNC_CURSOR_PREFIX = 'wc:sync-cursor:v1';
export const UNREAD_STORAGE_PREFIX = 'wc:unread:v1';
const UNREAD_SCHEMA = 'wc-unread-v1';
const UNREAD_AAD_DOMAIN = 'whisperchat/unread/v1';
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
  const chatTypeById = new Map();
  const rosterFetchedAt = new Map();
  const rosterInFlight = new Map();
  const attachmentCache = createAttachmentCache({ store: attachmentStore });

  if (!attachmentStore) {
    sweepPlaintextCache({ all: true });
  }

  const downloads = new Map();
  const unreadByChat = new Map();
  const readSeqByChat = new Map();
  const unreadListeners = new Set();
  let unreadLoaded = false;
  let unreadLoadPromise = null;
  let unreadWriteChain = Promise.resolve();
  let learningChatId = null;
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

  // eslint-disable-next-line no-use-before-define
  const noteKeyEvent = (event) => recordKeyEvent(learningChatId, event);
  const keyDirectory = createKeyDirectory({
    getDeviceContext,
    getRecordKey: () => session.getLocalStorageKey(),
    now,
    onKeyEvent: (event) => {
      noteKeyEvent(event);

      if (typeof onKeyEvent === 'function') {
        onKeyEvent(event);
      }
    },
    storage,
  });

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
        const getRecordKey = () => session.getLocalStorageKey();
        const outbox = createOutbox({
          getDeviceContext,
          getRecordKey,
          now,
          storage,
          transport: messagesApi,
        });
        const pendingUploads = createPendingUploadStore({
          blobStore: attachmentStore,
          getDeviceContext,
          getRecordKey,
          now,
          storage,
        });

        return {
          chatsAdapter: injectedChatsAdapter || resolveChatsAdapter({ request: http.request }),
          counter: createSenderCounter({ getDeviceContext, now, storage }),
          filesApi: createFilesApi({ request: http.request }),
          http,
          messagesApi,
          outbox,
          pendingUploads,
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

  const loadKeyDirectorySafe = async (chatId) => {
    try {
      await keyDirectory.load();

      if (chatId) {
        // eslint-disable-next-line no-use-before-define
        const state = chatState(chatId);

        if (state.keyAlert && state.keyAlert.type === 'key-unavailable') {
          state.keyAlert = null;
          // eslint-disable-next-line no-use-before-define
          emit(chatId);
        }
      }
    } catch (error) {
      if (chatId) {
        if (error && error.code === 'KEYDIR_KEY_UNAVAILABLE') {
          // eslint-disable-next-line no-use-before-define
          const state = chatState(chatId);
          state.keyAlert = { deviceId: null, type: 'key-unavailable', userId: null };
          // eslint-disable-next-line no-use-before-define
          emit(chatId);
        } else if (
          keyDirectory.isCorrupted() ||
          (error && error.code === 'KEYDIR_INTEGRITY_FAILED')
        ) {
          // eslint-disable-next-line no-use-before-define
          const state = chatState(chatId);
          state.keyAlert = { deviceId: null, type: 'corrupted', userId: null };
          // eslint-disable-next-line no-use-before-define
          emit(chatId);
        }
      }

      throw error;
    }
  };

  const toRosterRef = (entry) => ({
    deviceId: entry.deviceId,
    ed25519Public: entry.ed25519Public,
    keyVersion: entry.keyVersion,
    userId: entry.userId,
    x25519Public: entry.x25519Public,
  });

  const formatPendingDevices = (pending, myUserId) =>
    pending.map((entry) => ({
      deviceId: entry.deviceId,
      displayName: entry.displayName || null,
      fingerprint: formatFingerprint(toRosterRef(entry)),
      keyVersion: entry.keyVersion,
      mine: Boolean(myUserId) && entry.userId === myUserId,
      reason: entry.reason || 'device-added',
      userId: entry.userId,
    }));

  const formatPendingMembers = (members, myUserId) =>
    (Array.isArray(members) ? members : []).map((member) => ({
      devices: (Array.isArray(member.devices) ? member.devices : []).map((device) => ({
        deviceId: device.deviceId,
        displayName: device.displayName || null,
        fingerprint: formatFingerprint(toRosterRef({ ...device, userId: member.userId })),
        keyVersion: device.keyVersion,
      })),
      mine: Boolean(myUserId) && member.userId === myUserId,
      userId: member.userId,
    }));

  const normalizePendingSnapshot = ({ pendingDevices = [], pendingMembers = [] } = {}) => ({
    devices: (Array.isArray(pendingDevices) ? pendingDevices : [])
      .map(
        (device) =>
          `${device.userId}|${device.deviceId}|${device.keyVersion}|${
            device.fingerprint || formatFingerprint(toRosterRef(device))
          }`
      )
      .sort(),
    members: (Array.isArray(pendingMembers) ? pendingMembers : [])
      .map((member) => {
        const deviceKeys = (Array.isArray(member.devices) ? member.devices : [])
          .map(
            (device) =>
              `${device.deviceId}|${device.keyVersion}|${
                device.fingerprint ||
                formatFingerprint(toRosterRef({ ...device, userId: member.userId }))
              }`
          )
          .sort()
          .join(',');

        return `${member.userId}|${deviceKeys}`;
      })
      .sort(),
  });

  const resolveServerChatType = async (chatId, hintType = null) => {
    try {
      const { chatsAdapter } = await getClients();

      if (typeof chatsAdapter.listChats === 'function') {
        let cursor;

        for (let page = 0; page < 5; page += 1) {
          // eslint-disable-next-line no-await-in-loop
          const response = await chatsAdapter.listChats({ cursor });
          const items = Array.isArray(response && response.items) ? response.items : [];

          items.forEach((chat) => {
            if (chat && chat.id && (chat.type === 'direct' || chat.type === 'group')) {
              chatTypeById.set(chat.id, chat.type);
            }
          });

          const match = items.find((chat) => chat && chat.id === chatId);

          if (match && (match.type === 'direct' || match.type === 'group')) {
            return match.type;
          }

          if (!response || !response.nextCursor) {
            break;
          }

          cursor = response.nextCursor;
        }
      }
    } catch (error) {
      // Best-effort live chat metadata; fall back to local hint/pinned chat record.
    }

    const existing = keyDirectory.getChatRecord(chatId);

    return hintType || chatTypeById.get(chatId) || (existing && existing.type) || null;
  };

  const setPendingKeyAlert = async (
    chatId,
    { pendingDevices = [], pendingMembers = [] } = {}
  ) => {
    if (!chatId || (pendingDevices.length === 0 && pendingMembers.length === 0)) {
      return;
    }

    const identity = await getIdentity().catch(() => null);
    const myUserId = identity && identity.userId;
    // eslint-disable-next-line no-use-before-define
    const state = chatState(chatId);

    if (
      state.keyAlert &&
      (state.keyAlert.type === 'conflict' ||
        state.keyAlert.type === 'corrupted' ||
        state.keyAlert.type === 'direct-invalid')
    ) {
      return;
    }

    const formattedDevices = formatPendingDevices(pendingDevices, myUserId);
    const formattedMembers = formatPendingMembers(pendingMembers, myUserId);
    const isMembers = formattedMembers.length > 0;

    state.keyAlert = {
      deviceId: formattedDevices[0] ? formattedDevices[0].deviceId : null,
      pendingDevices: formattedDevices,
      pendingMembers: formattedMembers,
      type: isMembers ? 'pending-members' : 'pending',
      userId: isMembers
        ? formattedMembers[0].userId
        : formattedDevices[0] && formattedDevices[0].userId,
    };
    // eslint-disable-next-line no-use-before-define
    emit(chatId);
  };

  const fetchRoster = async (chatId, options = {}) => {
    await loadKeyDirectorySafe(chatId);
    // eslint-disable-next-line no-use-before-define
    const state = chatState(chatId);
    const effectiveExpectedPeerUserId = options.expectedPeerUserId || state.expectedPeerUserId || null;
    const effectiveChatTypeHint =
      (options.chatType === 'direct' || options.chatType === 'group' ? options.chatType : null) ||
      state.chatTypeHint ||
      (effectiveExpectedPeerUserId ? 'direct' : null);

    const { chatsAdapter } = await getClients();
    const [roster, identity, serverChatType] = await Promise.all([
      chatsAdapter.getRoster(chatId),
      getIdentity().catch(() => null),
      resolveServerChatType(chatId, effectiveChatTypeHint),
    ]);
    const signedDevices = roster.signedDevices || roster.devices;
    learningChatId = chatId;

    let syncResult;

    try {
      syncResult = await keyDirectory.syncChatRoster({
        chatId,
        chatType: serverChatType,
        expectedPeerUserId: effectiveExpectedPeerUserId,
        myUserId: identity && identity.userId,
        rosterRevision: roster.rosterRevision,
        signedDevices,
      });
      await keyDirectory.learn(signedDevices, { skipUserIds: syncResult.skipUserIds });
    } catch (error) {
      if (error && error.code === 'DIRECT_ROSTER_INVALID') {
        state.keyAlert = {
          deviceId: null,
          pendingDevices: [],
          pendingMembers: [],
          type: 'direct-invalid',
          userId: null,
        };
        // eslint-disable-next-line no-use-before-define
        emit(chatId);
      }

      throw error;
    } finally {
      learningChatId = null;
    }

    if (options.expectedPeerUserId && !state.expectedPeerUserId) {
      state.expectedPeerUserId = options.expectedPeerUserId;
    }

    if (
      !state.chatTypeHint &&
      (options.chatType === 'direct' || options.chatType === 'group')
    ) {
      state.chatTypeHint = options.chatType;
    }

    rosterFetchedAt.set(chatId, now());
    state.lastRoster = roster;

    const pendingMembers = keyDirectory.pendingMembersFor(chatId);
    const pendingDevices = keyDirectory.pendingFor(roster.devices);

    if (pendingMembers.length > 0 || pendingDevices.length > 0) {
      await setPendingKeyAlert(chatId, { pendingDevices, pendingMembers });
    } else if (
      state.keyAlert &&
      (state.keyAlert.type === 'pending' ||
        state.keyAlert.type === 'pending-members' ||
        state.keyAlert.type === 'direct-invalid')
    ) {
      state.keyAlert = null;
      // eslint-disable-next-line no-use-before-define
      emit(chatId);
    }

    return roster;
  };

  const assertRosterTrusted = async (chatId, devices) => {
    await loadKeyDirectorySafe(chatId);
    // eslint-disable-next-line no-use-before-define
    const state = chatState(chatId);

    if (state.keyAlert && state.keyAlert.type === 'direct-invalid') {
      throw runtimeError(
        'DIRECT_ROSTER_INVALID',
        'Direct chat roster is invalid and cannot send'
      );
    }

    const pendingMembers = keyDirectory.pendingMembersFor(chatId);

    if (pendingMembers.length > 0) {
      const pendingDevices = keyDirectory.pendingFor(devices);
      await setPendingKeyAlert(chatId, { pendingDevices, pendingMembers });
      throw runtimeError(
        'MEMBER_CHANGE_UNACKNOWLEDGED',
        'New group members require user confirmation before sending'
      );
    }

    const pendingDevices = keyDirectory.pendingFor(devices);

    if (pendingDevices.length > 0) {
      await setPendingKeyAlert(chatId, { pendingDevices, pendingMembers: [] });
      throw runtimeError(
        'KEY_CHANGE_UNACKNOWLEDGED',
        'A device key change requires user confirmation before sending'
      );
    }

    if (!Array.isArray(devices) || devices.length === 0) {
      throw runtimeError('NO_ACTIVE_DEVICES', 'No active devices available to encrypt message');
    }
  };

  const assertChatTrusted = async (chatId, recipientUserIds = null) => {
    await loadKeyDirectorySafe(chatId);
    // eslint-disable-next-line no-use-before-define
    const state = chatState(chatId);

    if (state.keyAlert && state.keyAlert.type === 'direct-invalid') {
      throw runtimeError(
        'DIRECT_ROSTER_INVALID',
        'Direct chat roster is invalid and cannot send'
      );
    }

    const pendingMembers = keyDirectory.pendingMembersFor(chatId);

    if (pendingMembers.length > 0) {
      const pendingDevices = state.lastRoster
        ? keyDirectory.pendingFor(state.lastRoster.devices)
        : [];
      await setPendingKeyAlert(chatId, { pendingDevices, pendingMembers });
      throw runtimeError(
        'MEMBER_CHANGE_UNACKNOWLEDGED',
        'New group members require user confirmation before sending'
      );
    }

    if (state.lastRoster) {
      const pendingDevices = keyDirectory.pendingFor(state.lastRoster.devices);

      if (pendingDevices.length > 0) {
        await setPendingKeyAlert(chatId, { pendingDevices, pendingMembers: [] });
        throw runtimeError(
          'KEY_CHANGE_UNACKNOWLEDGED',
          'A device key change requires user confirmation before sending'
        );
      }
    }

    if (Array.isArray(recipientUserIds) && recipientUserIds.length > 0) {
      const pendingDevices = keyDirectory.pendingForUsers(recipientUserIds);

      if (pendingDevices.length > 0) {
        await setPendingKeyAlert(chatId, { pendingDevices, pendingMembers: [] });
        throw runtimeError(
          'KEY_CHANGE_UNACKNOWLEDGED',
          'A device key change requires user confirmation before sending'
        );
      }
    }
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
        chatTypeHint: null,
        clearedThroughSeq: null,
        expectedPeerUserId: null,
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

  const unreadSummary = () => {
    const byChat = {};
    let totalUnread = 0;

    unreadByChat.forEach((ids, chatId) => {
      if (ids.size > 0) {
        byChat[chatId] = ids.size;
        totalUnread += ids.size;
      }
    });

    return { byChat, totalUnread };
  };

  const emitUnread = () => {
    const summary = unreadSummary();
    unreadListeners.forEach((listener) => {
      try {
        listener(summary);
      } catch (error) {
        // UI listener errors must not break runtime
      }
    });
  };

  const unreadStorageKey = (context) =>
    `${UNREAD_STORAGE_PREFIX}:${encodeURIComponent(context.uid)}:${encodeURIComponent(
      context.deviceId
    )}`;

  const unreadAad = (context) =>
    canonicalBytes({
      deviceId: context.deviceId,
      domain: UNREAD_AAD_DOMAIN,
      schema: UNREAD_SCHEMA,
      uid: context.uid,
    });

  const loadUnreadState = async () => {
    if (unreadLoaded) {
      return;
    }

    if (!unreadLoadPromise) {
      unreadLoadPromise = (async () => {
        try {
          const [context, key] = await Promise.all([
            getDeviceContext(),
            session.getLocalStorageKey(),
          ]);

          if (!(key instanceof Uint8Array) || key.length !== 32) {
            unreadLoaded = true;
            return;
          }

          const raw = await storage.getItem(unreadStorageKey(context));

          if (!raw) {
            unreadLoaded = true;
            return;
          }

          const sealed = JSON.parse(raw);
          const plaintext = utf8Decode(
            gcmOpen(
              key,
              fromBase64Url(sealed.nonce, 12),
              fromBase64Url(sealed.ciphertext),
              fromBase64Url(sealed.tag, 16),
              unreadAad(context)
            )
          );
          const record = JSON.parse(plaintext);

          if (
            record &&
            record.schema === UNREAD_SCHEMA &&
            record.uid === context.uid &&
            record.deviceId === context.deviceId
          ) {
            Object.entries(record.readSeqByChat || {}).forEach(([chatId, seq]) => {
              if (typeof seq === 'string' && /^[0-9]+$/.test(seq)) {
                readSeqByChat.set(chatId, seq);
              }
            });
            Object.entries(record.unreadByChat || {}).forEach(([chatId, ids]) => {
              if (Array.isArray(ids) && ids.length > 0) {
                unreadByChat.set(chatId, new Set(ids.filter((id) => typeof id === 'string')));
              }
            });
            emitUnread();
          }

          unreadLoaded = true;
        } catch (error) {
          unreadLoaded = true;
        }
      })().finally(() => {
        unreadLoadPromise = null;
      });
    }

    await unreadLoadPromise;
  };

  const persistUnreadState = () => {
    const task = async () => {
      try {
        const [context, key] = await Promise.all([
          getDeviceContext(),
          session.getLocalStorageKey(),
        ]);

        if (!(key instanceof Uint8Array) || key.length !== 32) {
          return;
        }

        const serializedUnread = {};
        unreadByChat.forEach((ids, chatId) => {
          if (ids.size > 0) {
            serializedUnread[chatId] = [...ids];
          }
        });
        const record = {
          deviceId: context.deviceId,
          readSeqByChat: Object.fromEntries(readSeqByChat.entries()),
          schema: UNREAD_SCHEMA,
          uid: context.uid,
          unreadByChat: serializedUnread,
        };
        const nonce = secureRandomBytes(12);
        const { ciphertext, tag } = gcmSeal(
          key,
          nonce,
          utf8Encode(JSON.stringify(record)),
          unreadAad(context)
        );
        await storage.setItem(
          unreadStorageKey(context),
          JSON.stringify({
            alg: 'AES-256-GCM',
            ciphertext: toBase64Url(ciphertext),
            nonce: toBase64Url(nonce),
            tag: toBase64Url(tag),
            v: 1,
          })
        );
      } catch (error) {
        // best effort
      }
    };

    const next = unreadWriteChain.then(task, task);
    unreadWriteChain = next.then(
      () => undefined,
      () => undefined
    );

    return next;
  };

  const addUnread = (chatId, messageId) => {
    let set = unreadByChat.get(chatId);

    if (!set) {
      set = new Set();
      unreadByChat.set(chatId, set);
    }

    if (!set.has(messageId)) {
      set.add(messageId);
      emitUnread();
      persistUnreadState().catch(() => {});
    }
  };

  const removeUnread = (chatId, messageIds) => {
    const set = unreadByChat.get(chatId);

    if (!set || !messageIds || messageIds.length === 0) {
      return;
    }

    let changed = false;
    messageIds.forEach((id) => {
      if (set.delete(id)) {
        changed = true;
      }
    });

    if (set.size === 0) {
      unreadByChat.delete(chatId);
    }

    if (changed) {
      emitUnread();
      persistUnreadState().catch(() => {});
    }
  };

  const clearUnreadForChat = (chatId) => {
    if (unreadByChat.delete(chatId)) {
      emitUnread();
      persistUnreadState().catch(() => {});
    }
  };

  const purgeFiles = (messageIds) => {
    messageIds.forEach((messageId) => {
      attachmentCache.purge(messageId).catch(() => {});
    });
  };

  // Hide expired items now and wake up again at the next signed expiresAt.
  const sweepExpired = (chatId, state) => {
    const expired = state.timeline.pruneExpired(now());
    purgeFiles(expired);
    removeUnread(chatId, expired);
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
    if (!event) {
      return;
    }

    if (event.type === 'directory-corrupted') {
      chats.forEach((state, targetChatId) => {
        state.keyAlert = { deviceId: null, type: 'corrupted', userId: event.userId || null };
        emit(targetChatId);
      });

      if (chatId && !chats.has(chatId)) {
        const state = chatState(chatId);
        state.keyAlert = { deviceId: null, type: 'corrupted', userId: event.userId || null };
        emit(chatId);
      }

      return;
    }

    if (event.type === 'directory-reset') {
      rosterFetchedAt.clear();
      chats.forEach((state, targetChatId) => {
        state.lastRoster = null;
        state.keyAlert = null;
        emit(targetChatId);
      });

      return;
    }

    if (!chatId) {
      return;
    }

    const state = chatState(chatId);

    if (event.type === 'trust-conflict') {
      state.keyAlert = { deviceId: event.deviceId, type: 'conflict', userId: event.userId };
      emit(chatId);

      return;
    }

    if (
      state.keyAlert &&
      (state.keyAlert.type === 'conflict' ||
        state.keyAlert.type === 'corrupted' ||
        state.keyAlert.type === 'direct-invalid')
    ) {
      return;
    }

    const pending = keyDirectory.listPending();
    const relevant = pending.filter((entry) => entry.userId === event.userId);
    const pendingMembersList = formatPendingMembers(keyDirectory.pendingMembersFor(chatId));
    const existingList = (state.keyAlert && state.keyAlert.pendingDevices) || [];
    const byKey = new Map(
      existingList.map((entry) => [`${entry.userId}|${entry.deviceId}|${entry.keyVersion}`, entry])
    );

    relevant.forEach((entry) => {
      byKey.set(`${entry.userId}|${entry.deviceId}|${entry.keyVersion}`, {
        deviceId: entry.deviceId,
        displayName: entry.displayName || null,
        fingerprint: formatFingerprint(toRosterRef(entry)),
        keyVersion: entry.keyVersion,
        mine: false,
        reason: entry.reason || event.type,
        userId: entry.userId,
      });
    });

    const formattedDevices = [...byKey.values()];

    state.keyAlert = {
      deviceId: event.deviceId,
      pendingDevices: formattedDevices,
      pendingMembers: pendingMembersList,
      type: pendingMembersList.length > 0 ? 'pending-members' : 'pending',
      userId: event.userId,
    };
    emit(chatId);
  };

  const isCleared = (state, seq) =>
    Boolean(seq) && state.clearedThroughSeq !== null && BigInt(seq) <= BigInt(state.clearedThroughSeq);

  const sendMarkRead = async (chatId) => {
    const state = chatState(chatId);
    const seq = state.timeline.latestSeq();
    clearUnreadForChat(chatId);

    if (!seq) {
      return;
    }

    const knownRead = state.readSeq || readSeqByChat.get(chatId) || null;

    if (knownRead !== null && BigInt(seq) <= BigInt(knownRead)) {
      state.readSeq = knownRead;
      return;
    }

    try {
      const { messagesApi } = await getClients();
      await messagesApi.markRead({ chatId, seq });
      state.readSeq = seq;
      readSeqByChat.set(chatId, seq);
      persistUnreadState().catch(() => {});
    } catch (error) {
      // best effort; retried on the next open or incoming message
    }
  };

  const scheduleReadReceipt = (chatId) => {
    const state = chatState(chatId);

    if (state.listeners.size === 0 || state.readTimer) {
      return;
    }

    state.readTimer = timers.setTimeout(async () => {
      state.readTimer = null;
      await sendMarkRead(chatId);
    }, READ_RECEIPT_DELAY_MS);
  };

  /* ---------------------------------------------------------------- receive */

  const applyResource = async (chatId, messageId, resource, { countUnread = false } = {}) => {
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

        if (countUnread && state.listeners.size === 0 && item.seq) {
          await loadUnreadState();
          const identity = await getIdentity();
          const readSeq = state.readSeq || readSeqByChat.get(chatId) || null;

          if (
            item.senderUserId &&
            item.senderUserId !== identity.userId &&
            (readSeq === null || BigInt(item.seq) > BigInt(readSeq))
          ) {
            addUnread(chatId, item.messageId);
          }
        }
      } else {
        state.timeline.remove(messageId);
        purgeFiles([messageId]);
        removeUnread(chatId, [messageId]);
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
      removeUnread(chatId, [messageId]);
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

  const fetchAndApply = async (chatId, messageId, { countUnread = true } = {}) => {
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
        removeUnread(chatId, [messageId]);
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

    await applyResource(chatId, messageId, resource, { countUnread });
    emit(chatId);

    if (chatState(chatId).listeners.size > 0) {
      await sendMarkRead(chatId);
    }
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
    await assertRosterTrusted(record.chatId, roster.devices);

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

  const assertQueuedOutboxTrusted = async (outbox) => {
    await keyDirectory.load();
    const queued = (await outbox.load()).filter((record) => record.status === OUTBOX_STATUS.PENDING);

    for (let index = 0; index < queued.length; index += 1) {
      const record = queued[index];
      const recipientUsers = [
        ...new Set((record.envelope.recipients || []).map((recipient) => recipient.userId)),
      ];
      // eslint-disable-next-line no-await-in-loop
      await assertChatTrusted(record.chatId, recipientUsers);
    }
  };

  const flushOutbox = async () => {
    const { counter, outbox } = await getClients();
    await assertQueuedOutboxTrusted(outbox);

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
          if (
            error &&
            (error.code === 'KEY_CHANGE_UNACKNOWLEDGED' ||
              error.code === 'MEMBER_CHANGE_UNACKNOWLEDGED' ||
              error.code === 'DIRECT_ROSTER_INVALID' ||
              error.code === 'TRUST_CONFLICT' ||
              error.code === 'INVALID_BUNDLE_SIGNATURE' ||
              error.code === 'KEYDIR_INTEGRITY_FAILED' ||
              error.code === 'KEYDIR_KEY_UNAVAILABLE')
          ) {
            throw error;
          }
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

    flushOutbox().catch((error) => {
      if (
        error &&
        (error.code === 'KEY_CHANGE_UNACKNOWLEDGED' ||
          error.code === 'MEMBER_CHANGE_UNACKNOWLEDGED' ||
          error.code === 'DIRECT_ROSTER_INVALID' ||
          error.code === 'KEYDIR_INTEGRITY_FAILED' ||
          error.code === 'KEYDIR_KEY_UNAVAILABLE')
      ) {
        return;
      }

      scheduleFlush(outboxRetryDelayMs({ attempts: 1 }));
    });
  };

  /** @param {{ttlMs?:number|null, chatType?:string, expectedPeerUserId?:string}} [options] */
  const sendText = async (
    chatId,
    rawText,
    { chatType = null, expectedPeerUserId = null, ttlMs = null } = {}
  ) => {
    const text = typeof rawText === 'string' ? rawText.trim() : '';

    if (!text) {
      return null;
    }

    const { counter } = await getClients();
    const [identity, roster] = await Promise.all([
      getIdentity(),
      fetchRoster(chatId, { chatType, expectedPeerUserId }),
    ]);
    await assertRosterTrusted(chatId, roster.devices);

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

  const pendingUploadToTimelineItem = (record, identity) => ({
    attachment: {
      filename: record.filename,
      mime: record.mime,
      size: record.size,
    },
    clientSentAt: record.clientSentAt,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    messageId: record.messageId,
    senderDeviceId: identity.deviceId,
    senderUserId: identity.userId,
    seq: null,
    status: record.status === 'pending' ? ITEM_STATUS.SENDING : ITEM_STATUS.FAILED,
    text: '',
    type: 'attachment',
  });

  const uploadPendingRecord = async (record, { blob: initialBlob, roster: initialRoster } = {}) => {
    const { counter, filesApi, outbox, pendingUploads } = await getClients();
    const { chatId, messageId } = record;
    const identity = await getIdentity();
    const roster = initialRoster || (await fetchRoster(chatId));
    await assertRosterTrusted(chatId, roster.devices);

    const blob = initialBlob || (await pendingUploads.loadBlob(record));
    let activeRecord = record;

    const runUpload = async (targetRecord, targetBlob) => {
      const attachment = await uploadEncryptedAttachment({
        blob: targetBlob,
        blobSize: targetRecord.blobSize,
        chatId,
        ciphertextHash: targetRecord.ciphertextHash,
        fileKey: targetRecord.fileKey,
        filename: targetRecord.filename,
        filesApi,
        messageId: targetRecord.messageId,
        mime: targetRecord.mime,
        now,
        onReserve: async (reservation) => {
          const updated = await pendingUploads.update({
            chatId,
            messageId: targetRecord.messageId,
            patch: { reservation },
          });

          if (updated) {
            activeRecord = updated;
          }
        },
        onUploaded: async () => {
          const updated = await pendingUploads.update({
            chatId,
            messageId: targetRecord.messageId,
            patch: { uploaded: true },
          });

          if (updated) {
            activeRecord = updated;
          }
        },
        reservation: targetRecord.reservation,
        size: targetRecord.size,
        uploaded: targetRecord.uploaded,
      });

      return attachment;
    };

    let attachment;

    try {
      attachment = await runUpload(activeRecord, blob);
    } catch (error) {
      const canReEncryptNewId =
        error &&
        error.status === 409 &&
        ((error.code === 'UPLOAD_ALREADY_RESERVED' && !activeRecord.reservation) ||
          error.code === 'UPLOAD_EXPIRED');

      if (!canReEncryptNewId) {
        await pendingUploads.update({ chatId, messageId, patch: { status: 'failed' } }).catch(() => {});
        const state = chatState(chatId);
        const current = state.timeline.get(messageId);

        if (current) {
          state.timeline.upsert({ ...current, status: ITEM_STATUS.FAILED });
          emit(chatId);
        }

        throw error;
      }

      // Decrypt the WCFILE1 blob in RAM only and re-encrypt under a fresh messageId (AAD binding).
      const plaintextBytes = decryptFile(blob, {
        attachmentId: activeRecord.messageId,
        chatId,
        ciphertextHash: activeRecord.ciphertextHash,
        fileKey: activeRecord.fileKey,
        messageId: activeRecord.messageId,
      });
      const nextMessageId = randomUuid();
      const nextEncrypted = encryptFile(plaintextBytes, {
        attachmentId: nextMessageId,
        chatId,
        messageId: nextMessageId,
      });
      const nextRecord = await pendingUploads.save({
        blob: nextEncrypted.blob,
        chatId,
        checked: {
          filename: activeRecord.filename,
          mime: activeRecord.mime,
          size: activeRecord.size,
        },
        clientSentAt: activeRecord.clientSentAt,
        encrypted: nextEncrypted,
        expiresAt: activeRecord.expiresAt,
        messageId: nextMessageId,
        status: 'pending',
      });
      await pendingUploads.remove({ chatId, messageId: activeRecord.messageId });
      chatState(chatId).timeline.remove(activeRecord.messageId);
      chatState(chatId).timeline.upsert(pendingUploadToTimelineItem(nextRecord, identity));
      emit(chatId);
      activeRecord = nextRecord;

      try {
        attachment = await runUpload(activeRecord, nextEncrypted.blob);
      } catch (retryError) {
        await pendingUploads
          .update({ chatId, messageId: activeRecord.messageId, patch: { status: 'failed' } })
          .catch(() => {});
        const current = chatState(chatId).timeline.get(activeRecord.messageId);

        if (current) {
          chatState(chatId).timeline.upsert({ ...current, status: ITEM_STATUS.FAILED });
          emit(chatId);
        }

        throw retryError;
      }
    }

    const envelopeRoster = initialRoster || (await fetchRoster(chatId));
    await assertRosterTrusted(chatId, envelopeRoster.devices);
    const envelope = buildAttachmentEnvelope({
      attachment,
      chatId,
      clientSentAt: activeRecord.clientSentAt,
      expiresAt: activeRecord.expiresAt,
      identity,
      messageId: activeRecord.messageId,
      roster: envelopeRoster,
      senderCounter: await counter.next(),
    });

    await outbox.enqueue({ envelope });
    await pendingUploads.remove({ chatId, messageId: activeRecord.messageId });

    chatState(chatId).timeline.upsert({
      attachment,
      clientSentAt: activeRecord.clientSentAt,
      createdAt: activeRecord.createdAt,
      expiresAt: activeRecord.expiresAt,
      messageId: activeRecord.messageId,
      senderDeviceId: identity.deviceId,
      senderUserId: identity.userId,
      seq: null,
      status: ITEM_STATUS.SENDING,
      text: '',
      type: 'attachment',
    });
    emit(chatId);

    flushOutbox().catch(() => {
      scheduleFlush(outboxRetryDelayMs({ attempts: 1 }));
    });

    return activeRecord.messageId;
  };

  /**
   * One file per message: check -> encrypt -> persist sealed pending upload (.enc blob) ->
   * reserve -> PUT -> encrypted attachment message.
   * @param {{bytes:Uint8Array, filename:string, declaredMime?:string}} file
   */
  const sendAttachment = async (
    chatId,
    file,
    { chatType = null, expectedPeerUserId = null, ttlMs = null } = {}
  ) => {
    const checked = checkFile(file);
    const { pendingUploads } = await getClients();
    const [identity, roster] = await Promise.all([
      getIdentity(),
      fetchRoster(chatId, { chatType, expectedPeerUserId }),
    ]);
    await assertRosterTrusted(chatId, roster.devices);

    const messageId = randomUuid();
    const clientSentAt = now();
    const expiresAt = expiresAtFor(ttlMs, clientSentAt);
    const encrypted = encryptFile(file.bytes, { attachmentId: messageId, chatId, messageId });
    const record = await pendingUploads.save({
      blob: encrypted.blob,
      chatId,
      checked,
      clientSentAt,
      encrypted,
      expiresAt,
      messageId,
      status: 'pending',
    });

    chatState(chatId).timeline.upsert(pendingUploadToTimelineItem(record, identity));
    emit(chatId);

    return uploadPendingRecord(record, { blob: encrypted.blob, roster });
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
    removeUnread(chatId, [messageId]);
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
    clearUnreadForChat(chatId);
    emit(chatId);

    return through;
  };

  /** Search only what is already decrypted in memory; nothing is sent to the server. */
  const searchChat = (chatId, query) => searchItems(chatState(chatId).timeline.list(), query);

  const rosterKeysEqual = (left, right) => {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }

    const sortFn = (a, b) => {
      if (a.userId !== b.userId) {
        return a.userId.localeCompare(b.userId);
      }

      if (a.deviceId !== b.deviceId) {
        return a.deviceId.localeCompare(b.deviceId);
      }

      return a.keyVersion - b.keyVersion;
    };
    const sortedLeft = left.slice().sort(sortFn);
    const sortedRight = right.slice().sort(sortFn);

    return sortedLeft.every(
      (item, index) =>
        item.userId === sortedRight[index].userId &&
        item.deviceId === sortedRight[index].deviceId &&
        item.keyVersion === sortedRight[index].keyVersion &&
        item.x25519Public === sortedRight[index].x25519Public &&
        item.ed25519Public === sortedRight[index].ed25519Public
    );
  };

  /**
   * Safety number of a direct chat (60 digits) plus every device fingerprint of the roster.
   * Group chats (or > 3 devices per user) only get the per-device fingerprints.
   */
  const getSafetyInfo = async (chatId) => {
    await loadKeyDirectorySafe(chatId);
    const state = chatState(chatId);
    const roster = await fetchRoster(chatId);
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
      ed25519Public: device.ed25519Public,
      fingerprint: formatFingerprint(device),
      keyVersion: device.keyVersion,
      mine: device.userId === identity.userId,
      pending: keyDirectory.isPending(device),
      userId: device.userId,
      verified:
        device.userId !== identity.userId &&
        keyDirectory.isVerified(device.userId, byUser.get(device.userId)),
      x25519Public: device.x25519Public,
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

    const chatRecord = keyDirectory.getChatRecord(chatId);
    const chatType =
      (chatRecord && chatRecord.type) || chatTypeById.get(chatId) || state.chatTypeHint || null;
    const peerUserId = peers.length === 1 ? peers[0] : null;
    const verified =
      Boolean(peerUserId) && keyDirectory.isVerified(peerUserId, byUser.get(peerUserId));

    return {
      chatType,
      devices,
      expectedDevices: roster.devices.map((device) => ({ ...device })),
      keyAlert: state.keyAlert,
      number,
      pendingMembers: formatPendingMembers(keyDirectory.pendingMembersFor(chatId), identity.userId),
      peerHasNoDevices: chatType === 'direct' && peers.length === 0,
      peerUserId,
      verified,
    };
  };

  const markSafetyVerified = async (chatId, expectedInfo) => {
    if (
      !expectedInfo ||
      !Array.isArray(expectedInfo.expectedDevices || expectedInfo.devices) ||
      !expectedInfo.number
    ) {
      throw runtimeError(
        'SAFETY_ROSTER_MISMATCH',
        'Displayed safety number info is required to verify'
      );
    }

    await loadKeyDirectorySafe(chatId);
    const state = chatState(chatId);
    const roster = await fetchRoster(chatId);
    const expectedDevices = expectedInfo.expectedDevices || expectedInfo.devices;

    if (!rosterKeysEqual(roster.devices, expectedDevices)) {
      throw runtimeError(
        'SAFETY_ROSTER_MISMATCH',
        'Roster changed while verifying safety number; compare again'
      );
    }

    if (keyDirectory.pendingMembersFor(chatId).length > 0) {
      throw runtimeError(
        'MEMBER_CHANGE_UNACKNOWLEDGED',
        'New group members must be accepted before marking verified'
      );
    }

    if (keyDirectory.pendingFor(roster.devices).length > 0) {
      throw runtimeError(
        'KEY_CHANGE_UNACKNOWLEDGED',
        'Pending device keys must be accepted before marking verified'
      );
    }

    const identity = await getIdentity();
    const byUser = new Map();

    roster.devices.forEach((device) => {
      if (!byUser.has(device.userId)) {
        byUser.set(device.userId, []);
      }

      byUser.get(device.userId).push(device);
    });

    const peers = [...byUser.keys()].filter((userId) => userId !== identity.userId);

    if (byUser.size !== 2 || peers.length !== 1) {
      throw runtimeError('INVALID_ARGUMENT', 'Direct chat peer is required for safety verification');
    }

    const currentNumber = safetyNumber(
      { bundles: byUser.get(identity.userId), userId: identity.userId },
      { bundles: byUser.get(peers[0]), userId: peers[0] }
    );

    if (currentNumber !== expectedInfo.number) {
      throw runtimeError(
        'SAFETY_ROSTER_MISMATCH',
        'Safety number changed while verifying; compare again'
      );
    }

    await keyDirectory.markVerified(peers[0], byUser.get(peers[0]));

    if (state.keyAlert && state.keyAlert.type === 'changed') {
      state.keyAlert = null;
      emit(chatId);
    }

    return getSafetyInfo(chatId);
  };

  const acceptPendingKeys = async (chatId, expectedSnapshot) => {
    await loadKeyDirectorySafe(chatId);
    const state = chatState(chatId);

    if (state.keyAlert && state.keyAlert.type === 'direct-invalid') {
      throw runtimeError(
        'DIRECT_ROSTER_INVALID',
        'Direct chat roster is invalid and cannot be accepted'
      );
    }

    const roster = await fetchRoster(chatId);
    const identity = await getIdentity().catch(() => null);
    const myUserId = identity && identity.userId;

    const rawPendingDevices = keyDirectory.pendingFor(roster.devices);
    const rawPendingMembers = keyDirectory.pendingMembersFor(chatId);
    const currentFormattedDevices = formatPendingDevices(rawPendingDevices, myUserId);
    const currentFormattedMembers = formatPendingMembers(rawPendingMembers, myUserId);

    if (!expectedSnapshot || typeof expectedSnapshot !== 'object') {
      if (rawPendingDevices.length > 0 || rawPendingMembers.length > 0) {
        await setPendingKeyAlert(chatId, {
          pendingDevices: rawPendingDevices,
          pendingMembers: rawPendingMembers,
        });
      }

      throw runtimeError(
        'PENDING_ROSTER_MISMATCH',
        'Displayed pending keys and members snapshot is required'
      );
    }

    const expectedNormalized = normalizePendingSnapshot({
      pendingDevices: Array.isArray(expectedSnapshot.pendingDevices)
        ? expectedSnapshot.pendingDevices
        : [],
      pendingMembers: Array.isArray(expectedSnapshot.pendingMembers)
        ? expectedSnapshot.pendingMembers
        : [],
    });
    const currentNormalized = normalizePendingSnapshot({
      pendingDevices: currentFormattedDevices,
      pendingMembers: currentFormattedMembers,
    });
    const hasPending =
      currentNormalized.devices.length + currentNormalized.members.length > 0 &&
      expectedNormalized.devices.length + expectedNormalized.members.length > 0;

    if (
      !hasPending ||
      JSON.stringify(expectedNormalized) !== JSON.stringify(currentNormalized)
    ) {
      if (rawPendingDevices.length > 0 || rawPendingMembers.length > 0) {
        await setPendingKeyAlert(chatId, {
          pendingDevices: rawPendingDevices,
          pendingMembers: rawPendingMembers,
        });
      } else {
        state.keyAlert = null;
        emit(chatId);
      }

      throw runtimeError(
        'PENDING_ROSTER_MISMATCH',
        'Pending keys or members changed since banner was displayed'
      );
    }

    const acceptedMembers =
      rawPendingMembers.length > 0
        ? await keyDirectory.acceptMembers(chatId, rawPendingMembers)
        : [];
    const acceptedDevices =
      rawPendingDevices.length > 0
        ? await keyDirectory.acceptPending(rawPendingDevices)
        : [];

    if (acceptedDevices.length > 0) {
      const acceptedRefs = new Set(
        acceptedDevices.map((entry) => `${entry.userId}|${entry.deviceId}|${entry.keyVersion}`)
      );
      state.timeline.list().forEach((item) => {
        if (
          item.unconfirmedDevice &&
          acceptedRefs.has(
            `${item.senderUserId}|${item.senderDeviceId}|${item.senderKeyVersion}`
          )
        ) {
          state.timeline.upsert({ ...item, unconfirmedDevice: false });
        }
      });
    }

    if (
      state.keyAlert &&
      (state.keyAlert.type === 'pending' ||
        state.keyAlert.type === 'pending-members' ||
        state.keyAlert.type === 'changed')
    ) {
      state.keyAlert = null;
    }

    emit(chatId);

    return { acceptedDevices, acceptedMembers };
  };

  const resetCorruptedKeyDirectory = async () => {
    await keyDirectory.resetCorrupted();
    const open = [...chats.entries()].filter(([, state]) => state.listeners.size > 0);
    await Promise.all(
      open.map(async ([chatId, state]) => {
        state.keyAlert = null;
        state.pager = null;
        state.timeline.list().forEach((item) => {
          if (item.seq) {
            state.timeline.remove(item.messageId);
          }
        });
        emit(chatId);
        await loadOlder(chatId).catch(() => 0);
      })
    );
  };

  const retryKeyDirectoryLoad = async (chatId) => {
    await loadKeyDirectorySafe(chatId);
    chats.forEach((state, targetChatId) => {
      if (state.keyAlert && state.keyAlert.type === 'key-unavailable') {
        state.keyAlert = null;
        emit(targetChatId);
      }
    });

    if (chatId) {
      const state = chatState(chatId);
      state.pager = null;
      await loadOlder(chatId).catch(() => 0);
    }
  };

  const acknowledgeKeyAlert = (chatId) => {
    const state = chatState(chatId);

    if (
      state.keyAlert &&
      state.keyAlert.type !== 'conflict' &&
      state.keyAlert.type !== 'corrupted' &&
      state.keyAlert.type !== 'pending' &&
      state.keyAlert.type !== 'pending-members' &&
      state.keyAlert.type !== 'direct-invalid' &&
      state.keyAlert.type !== 'key-unavailable'
    ) {
      state.keyAlert = null;
      emit(chatId);
    }
  };

  /** Failed / roster-changed message: try again (re-encrypting when the roster changed). */
  const retryMessage = async (chatId, messageId) => {
    const roster = await fetchRoster(chatId);
    await assertRosterTrusted(chatId, roster.devices);

    const { counter, outbox, pendingUploads } = await getClients();
    const pendingUpload = await pendingUploads.get({ chatId, messageId });

    if (pendingUpload) {
      const state = chatState(chatId);
      const item = state.timeline.get(messageId);

      if (item) {
        state.timeline.upsert({ ...item, status: ITEM_STATUS.SENDING });
        emit(chatId);
      }

      await uploadPendingRecord(pendingUpload, { roster });
      return;
    }

    const record = await outbox.get({ chatId, messageId });

    if (!record) {
      return;
    }

    if (record.status === OUTBOX_STATUS.ROSTER_CHANGED) {
      await rebuildForNewRoster(outbox, counter, messageId);
    } else if (record.status === OUTBOX_STATUS.FAILED) {
      const own = await openOwnRecord(record);

      if (!own) {
        return;
      }

      if (own.type === 'text') {
        // Permanent server rejection: new messageId/counter, then drop the old record.
        await outbox.remove({ chatId, messageId });
        chatState(chatId).timeline.remove(messageId);
        emit(chatId);
        await sendText(chatId, own.text, {
          ttlMs: typeof own.expiresAt === 'number' ? own.expiresAt - now() : null,
        });

        return;
      }

      if (own.type === 'attachment' && own.attachment) {
        const identity = await getIdentity();
        const envelope = buildAttachmentEnvelope({
          attachment: own.attachment,
          chatId,
          clientSentAt: now(),
          expiresAt: own.expiresAt === undefined ? null : own.expiresAt,
          identity,
          messageId,
          roster,
          senderCounter: await counter.next(),
        });
        await outbox.remove({ chatId, messageId });
        await outbox.enqueue({ envelope });
      } else {
        return;
      }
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
    const { outbox, pendingUploads } = await getClients();
    await Promise.all([
      outbox.remove({ chatId, messageId }),
      pendingUploads.remove({ chatId, messageId }),
    ]);
    chatState(chatId).timeline.remove(messageId);
    emit(chatId);
  };

  const restorePending = async (chatId) => {
    const { outbox, pendingUploads } = await getClients();
    let records = [];
    let uploadRecords = [];

    try {
      [records, uploadRecords] = await Promise.all([
        outbox.load({ chatId }),
        pendingUploads.list({ chatId }),
      ]);
    } catch (error) {
      // OUTBOX_INTEGRITY_FAILED / PENDING_UPLOAD_INTEGRITY_FAILED: fail closed
      return;
    }

    const state = chatState(chatId);
    const [identity, items] = await Promise.all([
      getIdentity(),
      Promise.all(records.map((record) => openOwnRecord(record))),
    ]);

    items.forEach((item) => {
      if (item && !state.timeline.get(item.messageId)) {
        state.timeline.upsert(item);
      }
    });
    uploadRecords.forEach((record) => {
      if (!state.timeline.get(record.messageId)) {
        state.timeline.upsert(pendingUploadToTimelineItem(record, identity));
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

    await loadUnreadState().catch(() => {});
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
  const openChat = (chatId, listener, openOptions = {}) => {
    const state = chatState(chatId);

    if (openOptions && openOptions.expectedPeerUserId) {
      state.expectedPeerUserId = openOptions.expectedPeerUserId;
    }

    if (openOptions && (openOptions.chatType === 'direct' || openOptions.chatType === 'group')) {
      state.chatTypeHint = openOptions.chatType;
    }

    state.listeners.add(listener);
    clearUnreadForChat(chatId);
    listener(snapshot(state));

    const ready = (async () => {
      await loadKeyDirectorySafe(chatId).catch(() => {});
      await loadUnreadState().catch(() => {});
      clearUnreadForChat(chatId);
      await restorePending(chatId);

      if (!state.pager) {
        await loadOlder(chatId).catch(() => 0);
      }

      if (
        !keyDirectory.isCorrupted() &&
        (keyDirectory.listPending().length > 0 ||
          keyDirectory.pendingMembersFor(chatId).length > 0 ||
          Boolean(state.expectedPeerUserId))
      ) {
        await fetchRoster(chatId).catch(() => {});
      }

      await sendMarkRead(chatId).catch(() => {});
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
      acceptPendingKeys: (expected) => acceptPendingKeys(chatId, expected),
      acceptPendingMembers: (expected) => acceptPendingKeys(chatId, expected),
      acknowledgeKeyAlert: () => acknowledgeKeyAlert(chatId),
      clearChat: () => clearChatForMe(chatId),
      discard: (messageId) => discardMessage(chatId, messageId),
      getCachedAttachment: (messageId) => attachmentCache.get(messageId),
      getSafetyInfo: () => getSafetyInfo(chatId),
      hideForMe: (messageId) => hideForMe(chatId, messageId),
      loadOlder: () => loadOlder(chatId),
      markSafetyVerified: (expectedInfo) => markSafetyVerified(chatId, expectedInfo),
      openAttachment: (messageId) => openAttachment(chatId, messageId),
      ready,
      recall: (messageId) => recallOwnMessage(chatId, messageId),
      resetCorruptedKeyDirectory,
      retry: (messageId) => retryMessage(chatId, messageId),
      retryKeyDirectory: () => retryKeyDirectoryLoad(chatId),
      search: (query) => searchChat(chatId, query),
      sendAttachment: (file, options) => sendAttachment(chatId, file, options),
      sendText: (text, options) => sendText(chatId, text, options),
    };
  };

  const subscribeUnread = (listener) => {
    if (typeof listener !== 'function') {
      return () => {};
    }

    unreadListeners.add(listener);
    listener(unreadSummary());
    loadUnreadState().catch(() => {});

    return () => {
      unreadListeners.delete(listener);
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
    chatTypeById.clear();
    unreadByChat.clear();
    readSeqByChat.clear();
    unreadListeners.clear();
    attachmentCache.purgeAll().catch(() => {});
  };

  return {
    acceptPendingKeys,
    acceptPendingMembers: acceptPendingKeys,
    forgetMember: async (chatId, userId) => {
      await loadKeyDirectorySafe(chatId);

      return keyDirectory.forgetMember(chatId, userId);
    },
    attachmentCache,
    clearChat: clearChatForMe,
    flushOutbox,
    getMyUserId,
    getSafetyInfo,
    getUnreadSummary: unreadSummary,
    handleInboxEvent,
    hideForMe,
    keyDirectory,
    listChats,
    loadOlder,
    markChatRead: sendMarkRead,
    markSafetyVerified,
    openAttachment,
    openChat,
    recallMessage: recallOwnMessage,
    resetCorruptedKeyDirectory,
    retryKeyDirectory: retryKeyDirectoryLoad,
    retryMessage,
    searchChat,
    sendAttachment,
    sendText,
    start,
    stop,
    subscribeUnread,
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
