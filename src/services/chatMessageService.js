import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  doc,
  limit,
  query,
  getDoc,
  orderBy,
  collection,
  onSnapshot,
  runTransaction,
  serverTimestamp,
} from 'firebase/firestore';

import { auth, database } from '../config/firebase';
import { gcmOpen, gcmSeal } from '../security/primitives';
import { mergeMessages, MESSAGE_STATUS, normalizeMessage } from '../utils/chat';
import {
  utf8Decode,
  utf8Encode,
  toBase64Url,
  fromBase64Url,
  parseEnvelope,
  canonicalBytes,
  encryptMessage,
  secureRandomBytes,
  makeTextPlaintext,
  computeEnvelopeHash,
  makeAttachmentPlaintext,
} from '../security';

const CHAT_MESSAGE_PAGE_SIZE = 50;
const PENDING_MESSAGES_STORAGE_KEY = 'pendingChatMessages';

const getChatRef = (chatId) => doc(database, 'chats', chatId);
const getMemberRef = (chatId, uid) => doc(database, 'chats', chatId, 'members', uid);
const getMessagesCollection = (chatId) => collection(database, 'chats', chatId, 'messages');
const getMessageRef = (chatId, messageId) =>
  doc(getMessagesCollection(chatId), String(messageId));

const buildMessageUser = (message, sender) => ({
  _id: sender.email,
  avatar: message?.user?.avatar ?? '',
  name: sender.displayName ?? sender.email,
  uid: sender.uid,
});

const buildStoredMessage = (message, sender) => {
  const normalizedMessage = normalizeMessage(message);

  return {
    _id: String(normalizedMessage._id),
    createdAt: serverTimestamp(),
    image: normalizedMessage.image || null,
    senderId: sender.uid,
    status: MESSAGE_STATUS.SENT,
    text: normalizedMessage.text,
    user: buildMessageUser(normalizedMessage, sender),
    video: normalizedMessage.video || null,
  };
};

const buildLastMessageMetadata = (storedMessage) => ({
  ...storedMessage,
  createdAt: serverTimestamp(),
});

const readPendingMessagesStore = async () => {
  const storedMessages = await AsyncStorage.getItem(PENDING_MESSAGES_STORAGE_KEY);

  return storedMessages ? JSON.parse(storedMessages) : {};
};

const writePendingMessagesStore = async (store) => {
  await AsyncStorage.setItem(PENDING_MESSAGES_STORAGE_KEY, JSON.stringify(store));
};

export const loadPendingMessages = async (chatId) => {
  const store = await readPendingMessagesStore();

  return (store[chatId] ?? []).map(normalizeMessage);
};

export const upsertPendingMessage = async (chatId, message) => {
  const store = await readPendingMessagesStore();
  const pendingMessages = store[chatId] ?? [];
  const nextMessage = normalizeMessage(message);
  const existingIndex = pendingMessages.findIndex((entry) => entry._id === nextMessage._id);
  const updatedMessages =
    existingIndex === -1
      ? [nextMessage, ...pendingMessages]
      : pendingMessages.map((entry, index) => (index === existingIndex ? nextMessage : entry));

  await writePendingMessagesStore({ ...store, [chatId]: updatedMessages });

  return updatedMessages.map(normalizeMessage);
};

export const removePendingMessage = async (chatId, messageId) => {
  const store = await readPendingMessagesStore();
  const pendingMessages = (store[chatId] ?? []).filter((entry) => entry._id !== messageId);

  await writePendingMessagesStore({ ...store, [chatId]: pendingMessages });

  return pendingMessages.map(normalizeMessage);
};

export const clearDeliveredPendingMessages = async (chatId, deliveredMessageIds = []) => {
  if (!deliveredMessageIds.length) {
    return loadPendingMessages(chatId);
  }

  const deliveredMessageIdSet = new Set(deliveredMessageIds);
  const store = await readPendingMessagesStore();
  const pendingMessages = (store[chatId] ?? []).filter(
    (entry) => !deliveredMessageIdSet.has(entry._id)
  );

  await writePendingMessagesStore({ ...store, [chatId]: pendingMessages });

  return pendingMessages.map(normalizeMessage);
};

export const subscribeToChatMessages = (chatId, onMessages, onError) =>
  onSnapshot(
    query(getMessagesCollection(chatId), orderBy('createdAt', 'desc'), limit(CHAT_MESSAGE_PAGE_SIZE)),
    (snapshot) => {
      onMessages(
        snapshot.docs.map((messageDoc) =>
          normalizeMessage({ _id: messageDoc.id, ...messageDoc.data() })
        )
      );
    },
    onError
  );

export const sendChatMessage = async ({ chatId, message }) => {
  const sender = auth.currentUser;

  if (!sender?.uid || !sender?.email) {
    throw new Error('You must be signed in to send a message.');
  }

  await runTransaction(database, async (transaction) => {
    const chatRef = getChatRef(chatId);
    const chatSnapshot = await transaction.get(chatRef);

    if (!chatSnapshot.exists()) {
      throw new Error('Chat does not exist');
    }

    const chatData = chatSnapshot.data();
    const memberIds = chatData?.memberIds ?? [];

    if (!memberIds.includes(sender.uid)) {
      throw new Error('You are not a member of this chat.');
    }

    const memberSnapshots = await Promise.all(
      memberIds.map(async (memberId) => {
        const memberRef = getMemberRef(chatId, memberId);
        const memberSnapshot = await transaction.get(memberRef);

        if (!memberSnapshot.exists()) {
          throw new Error('Chat membership data is incomplete.');
        }

        return { memberId, memberRef, memberSnapshot };
      })
    );

    const storedMessage = buildStoredMessage(message, sender);
    const messageRef = getMessageRef(chatId, storedMessage._id);

    transaction.set(messageRef, storedMessage);
    transaction.update(chatRef, {
      lastMessage: buildLastMessageMetadata(storedMessage),
      lastUpdated: serverTimestamp(),
    });

    memberSnapshots.forEach(({ memberId, memberRef, memberSnapshot }) => {
      const memberState = memberSnapshot.data();
      const isSender = memberId === sender.uid;

      transaction.update(memberRef, {
        hidden: false,
        lastAccess: isSender ? serverTimestamp() : memberState.lastAccess,
        lastMessageId: storedMessage._id,
        unreadCount: isSender ? 0 : (memberState.unreadCount ?? 0) + 1,
      });
    });
  });
};

export const markChatAsRead = async ({ chatId, userId }) => {
  if (!chatId || !userId) {
    return;
  }

  await runTransaction(database, async (transaction) => {
    const memberRef = getMemberRef(chatId, userId);
    const memberSnapshot = await transaction.get(memberRef);

    if (!memberSnapshot.exists()) {
      return;
    }

    transaction.update(memberRef, {
      hidden: false,
      lastAccess: serverTimestamp(),
      unreadCount: 0,
    });
  });
};

export const flushPendingMessages = async ({ chatId }) => {
  const pendingMessages = await loadPendingMessages(chatId);
  const unsentMessages = pendingMessages.filter(
    (pendingMessage) => pendingMessage.status !== MESSAGE_STATUS.SENT
  );

  await Promise.all(
    unsentMessages.map(async (pendingMessage) => {
      await sendChatMessage({
        chatId,
        message: {
          ...pendingMessage,
          status: MESSAGE_STATUS.SENDING,
        },
      });
      await removePendingMessage(chatId, pendingMessage._id);
    })
  );
};

export const getChatMetadata = async (chatId) => {
  const chatSnapshot = await getDoc(getChatRef(chatId));

  return chatSnapshot.exists() ? chatSnapshot.data() : null;
};

export const getChatMemberState = async (chatId, userId) => {
  if (!chatId || !userId) {
    return null;
  }

  const memberSnapshot = await getDoc(getMemberRef(chatId, userId));

  return memberSnapshot.exists() ? memberSnapshot.data() : null;
};

export const mergeServerAndPendingMessages = (serverMessages, pendingMessages) =>
  mergeMessages(serverMessages, pendingMessages);

export { CHAT_MESSAGE_PAGE_SIZE };

/*
 * Encrypted outbox (wc-e2ee-v1 client side).
 *
 * - Every record holds the FULL signed envelope produced by src/security `encryptMessage`, so a
 *   retry resends the same envelope under the same Idempotency-Key (= header.messageId).
 * - Records are sealed at rest with AES-256-GCM under a 32-byte local storage key supplied by
 *   the caller (`getRecordKey`, kept in the secure store). A fresh random nonce is drawn on every
 *   physical write. The AAD binds schema/uid/deviceId/chatId/messageId, so a record copied to
 *   another key, account or device fails authentication. Tampering is never answered with a
 *   plaintext fallback: the read throws OUTBOX_INTEGRITY_FAILED.
 * - Writes go through one serial queue; each record is a single storage key written with one
 *   setItem (AsyncStorage writes a key atomically), so a crash leaves the old or the new value.
 * - Sending is serial in senderCounter order and stops at the first retryable failure, because
 *   the server keeps a counter high-water mark per device and a later counter would invalidate
 *   an earlier one that is still pending.
 * Nothing in here logs envelopes, keys or tokens.
 */
export const OUTBOX_RECORD_SCHEMA = 'wc-outbox-record-v1';
export const OUTBOX_STORAGE_PREFIX = 'wc:outbox:v1';
export const OUTBOX_ALGORITHM = 'AES-256-GCM';
export const OUTBOX_STATUS = Object.freeze({
  FAILED: 'failed',
  PENDING: 'pending',
  ROSTER_CHANGED: 'roster_changed',
});

const OUTBOX_AAD_DOMAIN = 'whisperchat/outbox-record/v1';
const RECORD_KEY_BYTES = 32;
const RECORD_NONCE_BYTES = 12;
const RECORD_TAG_BYTES = 16;

const makeOutboxError = (code, message, details = {}) => {
  const error = new Error(message);
  error.name = 'OutboxError';
  error.code = code;
  Object.assign(error, details);

  return error;
};

const integrityError = () =>
  makeOutboxError('OUTBOX_INTEGRITY_FAILED', 'Outbox record failed verification');

const buildOutboxAad = ({ uid, deviceId, chatId, messageId }) =>
  canonicalBytes({
    chatId,
    deviceId,
    domain: OUTBOX_AAD_DOMAIN,
    messageId,
    schema: OUTBOX_RECORD_SCHEMA,
    uid,
  });

/**
 * AES-256-GCM record cipher for the outbox. `getRecordKey` returns the 32-byte local key
 * (secure store, owned by the device-keys module); it is injected so this file never stores it.
 */
export const createOutboxRecordCipher = ({ getRecordKey } = {}) => {
  if (typeof getRecordKey !== 'function') {
    throw new Error('createOutboxRecordCipher requires getRecordKey');
  }

  const loadKey = async () => {
    const key = await getRecordKey();

    if (!(key instanceof Uint8Array) || key.length !== RECORD_KEY_BYTES) {
      throw makeOutboxError('OUTBOX_KEY_UNAVAILABLE', 'Outbox record key is unavailable');
    }

    return key;
  };

  const seal = async (binding, plaintextText) => {
    const key = await loadKey();
    const nonce = secureRandomBytes(RECORD_NONCE_BYTES);
    const { ciphertext, tag } = gcmSeal(
      key,
      nonce,
      utf8Encode(plaintextText),
      buildOutboxAad(binding)
    );

    return {
      alg: OUTBOX_ALGORITHM,
      ciphertext: toBase64Url(ciphertext),
      nonce: toBase64Url(nonce),
      tag: toBase64Url(tag),
      v: 1,
    };
  };

  const open = async (binding, sealed) => {
    const key = await loadKey();

    if (
      !sealed ||
      typeof sealed !== 'object' ||
      sealed.v !== 1 ||
      sealed.alg !== OUTBOX_ALGORITHM ||
      typeof sealed.nonce !== 'string' ||
      typeof sealed.ciphertext !== 'string' ||
      typeof sealed.tag !== 'string'
    ) {
      throw integrityError();
    }

    try {
      const plaintext = gcmOpen(
        key,
        fromBase64Url(sealed.nonce, RECORD_NONCE_BYTES),
        fromBase64Url(sealed.ciphertext),
        fromBase64Url(sealed.tag, RECORD_TAG_BYTES),
        buildOutboxAad(binding)
      );

      return utf8Decode(plaintext);
    } catch (error) {
      throw integrityError();
    }
  };

  return { open, seal };
};

const encodeKeyPart = (value) => encodeURIComponent(String(value));

const outboxNamespacePrefix = (context) =>
  `${OUTBOX_STORAGE_PREFIX}:${encodeKeyPart(context.uid)}:${encodeKeyPart(context.deviceId)}:`;

const outboxRecordKey = (context, chatId, messageId) =>
  `${outboxNamespacePrefix(context)}${encodeKeyPart(chatId)}:${encodeKeyPart(messageId)}`;

const decodeOutboxRecordKey = (key, context) => {
  const remainder = key.slice(outboxNamespacePrefix(context).length).split(':');

  if (remainder.length !== 2) {
    throw integrityError();
  }

  return {
    chatId: decodeURIComponent(remainder[0]),
    messageId: decodeURIComponent(remainder[1]),
  };
};

const compareRecords = (left, right) => {
  const a = BigInt(left.counter);
  const b = BigInt(right.counter);

  if (a !== b) {
    return a < b ? -1 : 1;
  }

  return left.createdAt - right.createdAt || left.messageId.localeCompare(right.messageId);
};

const RETRYABLE_CODES = new Set(['NETWORK_ERROR', 'RATE_LIMITED', 'UNAUTHENTICATED']);

const isRetryable = (error) =>
  Boolean(error) &&
  (error.status === 429 ||
    error.status === 401 ||
    (typeof error.status === 'number' && error.status >= 500) ||
    RETRYABLE_CODES.has(error.code));

/**
 * @param {object} options
 * @param {() => Promise<Uint8Array>} options.getRecordKey 32-byte local outbox key.
 * @param {() => Promise<{uid: string, deviceId: string}>} options.getDeviceContext signed-in
 *   account and enrolled device; records are namespaced and AAD-bound to both.
 * @param {{sendMessage: Function}} options.transport usually `createMessagesApi(...)`.
 * @param {object} [options.storage] AsyncStorage-compatible (getItem/setItem/removeItem/getAllKeys).
 */
export const createOutbox = (options = {}) => {
  const {
    getRecordKey,
    getDeviceContext,
    transport,
    storage = AsyncStorage,
    now = () => Date.now(),
  } = options;
  const cipher = createOutboxRecordCipher({ getRecordKey });

  if (
    !storage ||
    typeof storage.getItem !== 'function' ||
    typeof storage.setItem !== 'function' ||
    typeof storage.removeItem !== 'function' ||
    typeof storage.getAllKeys !== 'function'
  ) {
    throw new Error('createOutbox requires an AsyncStorage-like storage adapter');
  }

  if (!transport || typeof transport.sendMessage !== 'function') {
    throw new Error('createOutbox requires a transport with sendMessage');
  }

  if (typeof getDeviceContext !== 'function') {
    throw new Error('createOutbox requires getDeviceContext');
  }

  let writeChain = Promise.resolve();
  let flushPromise = null;

  // Serial write queue: every read-modify-write of a record runs alone.
  const runWrite = (task) => {
    const next = writeChain.then(task, task);
    writeChain = next.then(
      () => undefined,
      () => undefined
    );

    return next;
  };

  const getContext = async () => {
    const context = await getDeviceContext();

    if (!context || !context.uid || !context.deviceId) {
      throw makeOutboxError('OUTBOX_CONTEXT_MISSING', 'Outbox requires uid and deviceId');
    }

    return { deviceId: String(context.deviceId), uid: String(context.uid) };
  };

  const readRecord = async (key, binding) => {
    const raw = await storage.getItem(key);

    if (raw === null || raw === undefined) {
      return null;
    }

    let sealed;

    try {
      sealed = JSON.parse(raw);
    } catch (error) {
      throw integrityError();
    }

    const text = await cipher.open(binding, sealed);
    let record;

    try {
      record = JSON.parse(text);
    } catch (error) {
      throw integrityError();
    }

    if (
      !record ||
      record.schema !== OUTBOX_RECORD_SCHEMA ||
      record.uid !== binding.uid ||
      record.deviceId !== binding.deviceId ||
      record.chatId !== binding.chatId ||
      record.messageId !== binding.messageId
    ) {
      throw integrityError();
    }

    return record;
  };

  const writeRecord = async (key, record) => {
    const sealed = await cipher.seal(record, JSON.stringify(record));

    await storage.setItem(key, JSON.stringify(sealed));
  };

  const checkEnvelope = (envelope, context) => {
    let parsed;

    try {
      parsed = parseEnvelope(envelope);
    } catch (error) {
      throw makeOutboxError('OUTBOX_INVALID_ENVELOPE', 'Envelope failed validation');
    }

    if (
      parsed.header.senderUserId !== context.uid ||
      parsed.header.senderDeviceId !== context.deviceId
    ) {
      throw makeOutboxError(
        'OUTBOX_SENDER_MISMATCH',
        'Envelope sender does not match the signed-in device'
      );
    }

    return parsed;
  };

  /**
   * Persist the full envelope before any network send. Re-enqueueing the identical envelope is
   * a no-op. A different envelope under the same messageId is refused unless `replace` is set
   * and the stored record was rejected with ROSTER_CHANGED (nothing was committed for it).
   */
  const enqueue = async ({ envelope, replace = false } = {}) => {
    const context = await getContext();
    const parsed = checkEnvelope(envelope, context);
    const { chatId, messageId, senderCounter } = parsed.header;
    const binding = { ...context, chatId, messageId };
    const key = outboxRecordKey(context, chatId, messageId);
    const envelopeHash = computeEnvelopeHash(parsed);

    return runWrite(async () => {
      const existing = await readRecord(key, binding);

      if (existing) {
        if (existing.envelopeHash === envelopeHash) {
          return existing;
        }

        if (!replace || existing.status !== OUTBOX_STATUS.ROSTER_CHANGED) {
          throw makeOutboxError(
            'OUTBOX_MESSAGE_CONFLICT',
            'A different envelope is already queued for this messageId',
            { messageId }
          );
        }
      }

      const timestamp = now();
      const record = {
        attempts: 0,
        chatId,
        counter: String(senderCounter),
        createdAt: existing ? existing.createdAt : timestamp,
        deviceId: context.deviceId,
        envelope: parsed,
        envelopeHash,
        lastError: null,
        messageId,
        schema: OUTBOX_RECORD_SCHEMA,
        status: OUTBOX_STATUS.PENDING,
        uid: context.uid,
        updatedAt: timestamp,
      };

      await writeRecord(key, record);

      return record;
    });
  };

  const listKeys = async (context, chatId) => {
    const namespace = outboxNamespacePrefix(context);
    const targetPrefix = chatId ? `${namespace}${encodeKeyPart(chatId)}:` : namespace;
    const keys = await storage.getAllKeys();

    return keys.filter((key) => key.startsWith(targetPrefix));
  };

  /** All records of this uid/device (optionally one chat), in send order. Throws on tamper. */
  const load = async ({ chatId } = {}) => {
    const context = await getContext();
    const keys = await listKeys(context, chatId);
    const records = await Promise.all(
      keys.map((key) => readRecord(key, { ...context, ...decodeOutboxRecordKey(key, context) }))
    );

    return records.filter(Boolean).sort(compareRecords);
  };

  const get = async ({ chatId, messageId } = {}) => {
    const context = await getContext();

    return readRecord(outboxRecordKey(context, chatId, messageId), {
      ...context,
      chatId,
      messageId,
    });
  };

  const remove = async ({ chatId, messageId } = {}) => {
    const context = await getContext();

    return runWrite(() => storage.removeItem(outboxRecordKey(context, chatId, messageId)));
  };

  const clear = async ({ chatId } = {}) => {
    const context = await getContext();
    const keys = await listKeys(context, chatId);

    return runWrite(() => Promise.all(keys.map((key) => storage.removeItem(key))));
  };

  // Update a record only if it still holds the envelope we sent (it may have been replaced).
  const updateIfUnchanged = (record, mutate) => {
    const binding = {
      chatId: record.chatId,
      deviceId: record.deviceId,
      messageId: record.messageId,
      uid: record.uid,
    };
    const key = outboxRecordKey(binding, record.chatId, record.messageId);

    return runWrite(async () => {
      const current = await readRecord(key, binding);

      if (!current || current.envelopeHash !== record.envelopeHash) {
        return;
      }

      const next = mutate(current);

      if (next) {
        await writeRecord(key, next);
      } else {
        await storage.removeItem(key);
      }
    });
  };

  const recordFailure = (record, code, status) =>
    updateIfUnchanged(record, (current) => {
      const timestamp = now();

      return {
        ...current,
        attempts: current.attempts + 1,
        lastError: { at: timestamp, code },
        status,
        updatedAt: timestamp,
      };
    });

  const sendOne = async (record, summary) => {
    let response;

    try {
      response = await transport.sendMessage({
        chatId: record.chatId,
        envelope: record.envelope,
        messageId: record.messageId,
      });
    } catch (error) {
      const code = (error && error.code) || 'OUTBOX_SEND_FAILED';
      const entry = {
        code,
        messageId: record.messageId,
        retryAfterSeconds:
          error && typeof error.retryAfterSeconds === 'number' ? error.retryAfterSeconds : null,
      };

      summary.errors.push(entry);

      if (code === 'RESYNC_REQUIRED') {
        summary.resyncRequired = true;
      }

      if (isRetryable(error)) {
        summary.pending.push(record.messageId);
        summary.retryAfterSeconds = entry.retryAfterSeconds;
        await recordFailure(record, code, OUTBOX_STATUS.PENDING);

        return false;
      }

      if (code === 'ROSTER_CHANGED') {
        summary.rosterChanged = true;
        summary.needsRebuild.push(record.messageId);
        await recordFailure(record, code, OUTBOX_STATUS.ROSTER_CHANGED);

        return true;
      }

      summary.failed.push(record.messageId);
      await recordFailure(record, code, OUTBOX_STATUS.FAILED);

      return true;
    }

    const receipt = response && response.data;
    const httpStatus = response && response.status;

    if (
      (httpStatus !== 200 && httpStatus !== 201) ||
      !receipt ||
      receipt.messageId !== record.messageId ||
      receipt.chatId !== record.chatId ||
      receipt.envelopeHash !== record.envelopeHash
    ) {
      // The server acknowledged something other than what we stored: keep it for inspection.
      summary.errors.push({
        code: 'OUTBOX_RECEIPT_MISMATCH',
        messageId: record.messageId,
        retryAfterSeconds: null,
      });
      summary.failed.push(record.messageId);
      await recordFailure(record, 'OUTBOX_RECEIPT_MISMATCH', OUTBOX_STATUS.FAILED);

      return true;
    }

    await updateIfUnchanged(record, () => null);
    summary.delivered.push({
      idempotent: Boolean(receipt.idempotent),
      messageId: record.messageId,
      seq: receipt.seq,
    });

    return true;
  };

  const runFlush = async () => {
    const records = (await load()).filter((record) => record.status === OUTBOX_STATUS.PENDING);
    const summary = {
      delivered: [],
      errors: [],
      failed: [],
      needsRebuild: [],
      pending: [],
      resyncRequired: false,
      retryAfterSeconds: null,
      rosterChanged: false,
    };

    for (let index = 0; index < records.length; index += 1) {
      // Serial on purpose: counter order must be preserved (see header comment).
      // eslint-disable-next-line no-await-in-loop
      const proceed = await sendOne(records[index], summary);

      if (!proceed) {
        records.slice(index + 1).forEach((rest) => summary.pending.push(rest.messageId));
        break;
      }
    }

    return summary;
  };

  /** Send pending records of this device in counter order. Concurrent calls share one run. */
  const flush = () => {
    if (!flushPromise) {
      flushPromise = runFlush().finally(() => {
        flushPromise = null;
      });
    }

    return flushPromise;
  };

  return { clear, enqueue, flush, get, load, remove };
};

/** Exponential retry delay for the caller's scheduler, honouring Retry-After when present. */
export const outboxRetryDelayMs = ({ attempts = 0, retryAfterSeconds = null } = {}) => {
  if (typeof retryAfterSeconds === 'number' && retryAfterSeconds > 0) {
    return retryAfterSeconds * 1000;
  }

  return Math.min(60000, 1000 * 2 ** Math.min(attempts, 6));
};

/*
 * Sender counter (wc-e2ee-v1 header.senderCounter) for this uid/device.
 * The server keeps a per-device high-water mark and rejects any counter <= it, so the next value
 * is max(stored + 1, now_ms * 1000): monotonic across restarts, and still above the high-water
 * mark after a reinstall wiped the stored value. The new value is written BEFORE it is used; a
 * crash only skips counters, which the protocol allows. Counters are not secret.
 */
export const SENDER_COUNTER_PREFIX = 'wc:counter:v1';

export const createSenderCounter = ({
  storage = AsyncStorage,
  getDeviceContext,
  now = () => Date.now(),
} = {}) => {
  if (typeof getDeviceContext !== 'function') {
    throw new Error('createSenderCounter requires getDeviceContext');
  }

  let chain = Promise.resolve();

  const allocate = async () => {
    const context = await getDeviceContext();
    const key = `${SENDER_COUNTER_PREFIX}:${encodeKeyPart(context.uid)}:${encodeKeyPart(
      context.deviceId
    )}`;
    const raw = await storage.getItem(key);
    const stored = typeof raw === 'string' && /^(0|[1-9][0-9]*)$/.test(raw) ? BigInt(raw) : -1n;
    const floor = BigInt(Math.floor(now())) * 1000n;
    const next = stored + 1n > floor ? stored + 1n : floor;

    await storage.setItem(key, next.toString());

    return next.toString();
  };

  const next = () => {
    const result = chain.then(allocate, allocate);
    chain = result.then(
      () => undefined,
      () => undefined
    );

    return result;
  };

  return { next };
};

/**
 * Encrypt one text message for the chat roster. `roster` is the parsed roster from the chats
 * adapter ({rosterRevision, devices}); rosterRevision (contracts v1.2.0 Roster.rosterRevision)
 * is copied as-is into header.rosterRevision. Without it the server cannot accept the envelope,
 * so this refuses instead of guessing a revision.
 */
const buildEnvelope = (
  { identity, roster, chatId, messageId, senderCounter, clientSentAt, expiresAt = null },
  type,
  plaintext
) => {
  if (!roster || !roster.rosterRevision) {
    throw makeOutboxError(
      'ROSTER_REVISION_UNAVAILABLE',
      'Roster revision is not available for this chat'
    );
  }

  return encryptMessage({
    chatId,
    clientSentAt,
    expiresAt,
    messageId,
    plaintext,
    roster: roster.devices,
    rosterRevision: roster.rosterRevision,
    sender: {
      deviceId: identity.deviceId,
      keyVersion: identity.keyVersion,
      keys: identity.keys,
      userId: identity.userId,
    },
    senderCounter,
    type,
  });
};

export const buildTextEnvelope = (options) =>
  buildEnvelope(options, 'text', makeTextPlaintext(options.text));

/** Attachment message: the descriptor (attachmentId, FK, hash, size, name, MIME) is E2EE. */
export const buildAttachmentEnvelope = (options) =>
  buildEnvelope(options, 'attachment', makeAttachmentPlaintext(options.attachment));

/*
 * Self-destruct choices. The server accepts expiresAt in [now + 60 s, now + 24 h] by ITS clock
 * at submit time, so the extremes keep a margin for clock skew and outbox latency.
 */
export const EXPIRY_MARGIN_MS = 15000;
export const EXPIRY_OPTIONS = Object.freeze([
  { label: 'Tắt', ttlMs: null },
  { label: '1 phút', ttlMs: 60000 },
  { label: '5 phút', ttlMs: 5 * 60000 },
  { label: '1 giờ', ttlMs: 60 * 60000 },
  { label: '24 giờ', ttlMs: 24 * 60 * 60000 },
]);

export const expiresAtFor = (ttlMs, nowMs) => {
  if (ttlMs === null || ttlMs === undefined) {
    return null;
  }

  const clamped = Math.min(Math.max(ttlMs, 60000), 24 * 60 * 60000);

  if (clamped <= 60000) {
    return nowMs + 60000 + EXPIRY_MARGIN_MS;
  }

  if (clamped >= 24 * 60 * 60000) {
    return nowMs + clamped - EXPIRY_MARGIN_MS;
  }

  return nowMs + clamped;
};
