/*
 * Receive side of the Lát 2 chat: open server messages into view items, keep one de-duplicated
 * timeline per chat and page history.
 *
 * - A message is shown with content only after decryptMessage (strict parse, schema, roster
 *   hash/recipients against PINNED keys, Ed25519 signature, unwrap, GCM, plaintext schema).
 *   Any failure gives a `status: 'unverified'` item with NO text from the envelope; the UI shows
 *   "Không xác thực được tin nhắn". Nothing is logged.
 * - Recall: the RecalledMessage control is verified (signature by the original sender's pinned
 *   key, chatId/messageId binding) before an item becomes `recalled`; a bad control is ignored.
 * - Plaintext lives only in memory (the timeline); nothing here touches AsyncStorage.
 */
import { verifyRecalledMessage } from '../api/messagesApi';
import {
  parseEnvelope,
  decryptMessage,
  parseTextPlaintext,
  parseAttachmentPlaintext,
} from '../security';

export const UNVERIFIED_TEXT = 'Không xác thực được tin nhắn';
export const UNCONFIRMED_DEVICE_TEXT = 'Thiết bị chưa xác nhận';
export const RECALLED_TEXT = 'Tin nhắn đã được thu hồi';
export const ATTACHMENT_PLACEHOLDER_TEXT = 'Tệp đính kèm (chưa hỗ trợ hiển thị)';
export const HISTORY_PAGE_SIZE = 50;

export const ITEM_STATUS = Object.freeze({
  FAILED: 'failed',
  RECALLED: 'recalled',
  SENDING: 'sending',
  SENT: 'sent',
  UNVERIFIED: 'unverified',
  VERIFIED: 'verified',
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isRetryableError = (error) =>
  Boolean(error) &&
  (error.code === 'NETWORK_ERROR' ||
    error.status === 429 ||
    (typeof error.status === 'number' && error.status >= 500));

const unverifiedItem = ({ messageId, seq, createdAt }) => ({
  createdAt: typeof createdAt === 'number' ? createdAt : Date.now(),
  messageId: UUID_PATTERN.test(messageId || '') ? messageId : `seq:${seq}`,
  senderUserId: null,
  seq: seq || null,
  status: ITEM_STATUS.UNVERIFIED,
  text: null,
});

/**
 * @param {object} deps
 * @param {() => Promise<{userId,deviceId,keyVersion,keys}>} deps.getIdentity this device
 * @param {{rosterFor:Function, lookup:Function}} deps.keyDirectory pinned public keys
 * @param {(chatId:string) => Promise<void>} deps.refreshRoster fetch + pin the current roster
 * @param {() => number} [deps.now]
 */
export const createMessageOpener = ({ getIdentity, keyDirectory, refreshRoster, now }) => {
  const clock = now || (() => Date.now());

  // Pinned keys first; on a miss refresh the chat roster once and retry. Network failures are
  // rethrown (the caller retries later) rather than shown as a verification failure.
  const withPinnedKeys = async (chatId, resolve) => {
    if (typeof keyDirectory.load === 'function') {
      try {
        await keyDirectory.load();
      } catch (error) {
        return null;
      }
    }

    const first = resolve();

    if (first) {
      return first;
    }

    try {
      await refreshRoster(chatId);
    } catch (error) {
      if (isRetryableError(error)) {
        throw error;
      }

      return null;
    }

    return resolve();
  };

  /** StoredMessage {seq, createdAt, envelope} -> verified | unverified item (null if expired). */
  const openStored = async ({ chatId, stored, expectedMessageId }) => {
    const { seq, createdAt, envelope } = stored || {};
    const claimedId =
      expectedMessageId ||
      (envelope && envelope.header && typeof envelope.header.messageId === 'string'
        ? envelope.header.messageId
        : null);
    let parsed;

    try {
      parsed = parseEnvelope(envelope);
    } catch (error) {
      return unverifiedItem({ createdAt, messageId: claimedId, seq });
    }

    const roster = await withPinnedKeys(chatId, () =>
      keyDirectory.rosterFor(parsed.recipients, { includePending: true })
    );

    if (!roster) {
      return unverifiedItem({ createdAt, messageId: claimedId, seq });
    }

    let opened;

    try {
      const identity = await getIdentity();
      opened = decryptMessage(parsed, {
        expectedChatId: chatId,
        expectedMessageId: expectedMessageId || parsed.header.messageId,
        recipient: identity,
        roster,
      });
    } catch (error) {
      if (error && error.code === 'L2_SESSION_UNAVAILABLE') {
        throw error;
      }

      return unverifiedItem({ createdAt, messageId: claimedId, seq });
    }

    const { header, plaintext } = opened;

    if (header.expiresAt !== null && header.expiresAt <= clock()) {
      return null;
    }

    let text;
    let attachment = null;

    try {
      if (header.type === 'text') {
        ({ text } = parseTextPlaintext(plaintext));
      } else {
        // The verified descriptor (incl. the file key) stays in memory only.
        attachment = parseAttachmentPlaintext(plaintext);
        text = '';
      }
    } catch (error) {
      return unverifiedItem({ createdAt, messageId: claimedId, seq });
    }

    const unconfirmedDevice =
      typeof keyDirectory.isPending === 'function' &&
      keyDirectory.isPending({
        deviceId: header.senderDeviceId,
        keyVersion: header.senderKeyVersion,
        userId: header.senderUserId,
      });

    return {
      attachment,
      clientSentAt: header.clientSentAt,
      createdAt: typeof createdAt === 'number' ? createdAt : header.clientSentAt,
      expiresAt: header.expiresAt,
      messageId: header.messageId,
      senderDeviceId: header.senderDeviceId,
      senderKeyVersion: header.senderKeyVersion,
      senderUserId: header.senderUserId,
      seq: seq || null,
      status: ITEM_STATUS.VERIFIED,
      text,
      type: header.type,
      unconfirmedDevice,
    };
  };

  /**
   * RecalledMessage -> {action:'recall', messageId, recalledAt} when the control verifies against
   * the original (verified) item; {action:'ignore'} when there is no verified original to recall
   * (nothing was ever shown); {action:'unverified'} when the control fails verification.
   */
  const openRecalled = async ({ chatId, messageId, recalled, original }) => {
    if (original && original.status === ITEM_STATUS.RECALLED) {
      return { action: 'ignore' };
    }

    const originalSenderUserId =
      original &&
      (original.status === ITEM_STATUS.VERIFIED || original.status === ITEM_STATUS.SENT) &&
      original.senderUserId
        ? original.senderUserId
        : null;
    const control = recalled && recalled.recallControl;
    const ref =
      control && typeof control === 'object'
        ? { deviceId: control.actorDid, keyVersion: control.actorKeyVersion, userId: control.actorUid }
        : null;

    if (ref) {
      await withPinnedKeys(chatId, () => keyDirectory.lookup(ref, { includePending: true }));
    }

    try {
      verifyRecalledMessage(recalled, {
        chatId,
        messageId,
        // Without a verified original we still check the signature, but cannot confirm the
        // author; such a recall changes nothing on screen.
        originalSenderUserId: originalSenderUserId || (ref ? ref.userId : null),
        resolveActorKey: (actor) => {
          const entry = keyDirectory.lookup(actor, { includePending: true });

          return entry ? entry.ed25519Public : null;
        },
      });
    } catch (error) {
      return { action: 'unverified' };
    }

    if (!originalSenderUserId) {
      return { action: 'ignore' };
    }

    return { action: 'recall', messageId, recalledAt: recalled.recalledAt };
  };

  return { openRecalled, openStored };
};

const compareSeqDesc = (left, right) => {
  const a = BigInt(left);
  const b = BigInt(right);

  if (a === b) {
    return 0;
  }

  return a > b ? -1 : 1;
};

const compareItems = (left, right) => {
  // Not yet committed (no seq) first, newest first; then by server seq, newest first.
  if (!left.seq && !right.seq) {
    return (right.clientSentAt || 0) - (left.clientSentAt || 0);
  }

  if (!left.seq) {
    return -1;
  }

  if (!right.seq) {
    return 1;
  }

  return compareSeqDesc(left.seq, right.seq);
};

/** One de-duplicated, ordered list of view items per chat (in memory only). */
export const createChatTimeline = () => {
  const items = new Map();

  const upsert = (item) => {
    if (!item || !item.messageId) {
      return false;
    }

    const existing = items.get(item.messageId);

    // A verified recall is final: later copies never bring the content back.
    if (existing && existing.status === ITEM_STATUS.RECALLED) {
      return false;
    }

    items.set(item.messageId, existing ? { ...existing, ...item } : item);

    return true;
  };

  const markRecalled = (messageId, recalledAt) => {
    const existing = items.get(messageId);

    if (!existing) {
      return false;
    }

    items.set(messageId, {
      attachment: null,
      createdAt: existing.createdAt,
      messageId,
      recalledAt,
      senderDeviceId: existing.senderDeviceId,
      senderUserId: existing.senderUserId,
      seq: existing.seq,
      status: ITEM_STATUS.RECALLED,
      text: null,
    });

    return true;
  };

  const remove = (messageId) => items.delete(messageId);

  const get = (messageId) => items.get(messageId) || null;

  const list = () => [...items.values()].sort(compareItems);

  const latestSeq = () => {
    let best = null;

    items.forEach((item) => {
      if (item.seq && (best === null || BigInt(item.seq) > BigInt(best))) {
        best = item.seq;
      }
    });

    return best;
  };

  const clear = () => items.clear();

  /** Drop every item whose signed expiresAt has passed; returns the removed messageIds. */
  const pruneExpired = (nowMs) => {
    const removed = [];

    items.forEach((item, messageId) => {
      if (typeof item.expiresAt === 'number' && item.expiresAt <= nowMs) {
        removed.push(messageId);
      }
    });
    removed.forEach((messageId) => items.delete(messageId));

    return removed;
  };

  const nextExpiry = () => {
    let best = null;

    items.forEach((item) => {
      if (typeof item.expiresAt === 'number' && (best === null || item.expiresAt < best)) {
        best = item.expiresAt;
      }
    });

    return best;
  };

  /** After POST /chats/{c}/clear: drop committed items with seq <= clearedThroughSeq. */
  const clearThrough = (clearedThroughSeq) => {
    const limit = BigInt(clearedThroughSeq);
    const removed = [];

    items.forEach((item, messageId) => {
      if (item.seq && BigInt(item.seq) <= limit) {
        removed.push(messageId);
      }
    });
    removed.forEach((messageId) => items.delete(messageId));

    return removed;
  };

  return {
    clear,
    clearThrough,
    get,
    latestSeq,
    list,
    markRecalled,
    nextExpiry,
    pruneExpired,
    remove,
    size: () => items.size,
    upsert,
  };
};

/**
 * History pager over GET /chats/{id}/messages (seq DESC, opaque nextCursor, <=50 per page).
 * Concurrent loadOlder() calls share one request; after the last page it returns [].
 */
export const createHistoryPager = ({ listMessages, chatId, pageSize = HISTORY_PAGE_SIZE }) => {
  const limit = Math.min(Math.max(1, pageSize), HISTORY_PAGE_SIZE);
  let cursor = null;
  let done = false;
  let inFlight = null;

  const loadOlder = () => {
    if (done) {
      return Promise.resolve([]);
    }

    if (!inFlight) {
      inFlight = (async () => {
        const response = await listMessages({ chatId, cursor: cursor || undefined, limit });
        const data = (response && response.data) || {};
        const page = Array.isArray(data.items) ? data.items : [];

        cursor = typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null;
        done = cursor === null;

        return page;
      })().finally(() => {
        inFlight = null;
      });
    }

    return inFlight;
  };

  return {
    hasMore: () => !done,
    isLoading: () => Boolean(inFlight),
    loadOlder,
  };
};

/** View item -> react-native-gifted-chat message. */
export const toGiftedMessage = (item, { myUserId, nameOf } = {}) => {
  const createdAt = new Date(item.createdAt || item.clientSentAt || Date.now());
  const base = { _id: item.messageId, createdAt, status: item.status };

  if (item.status === ITEM_STATUS.UNVERIFIED) {
    return {
      ...base,
      text: UNVERIFIED_TEXT,
      unverified: true,
      user: { _id: '__unverified__', name: '' },
    };
  }

  const userId = item.senderUserId || '__unknown__';
  const user = {
    _id: userId,
    name: typeof nameOf === 'function' ? nameOf(userId) : undefined,
  };

  if (item.status === ITEM_STATUS.RECALLED) {
    return { ...base, recalled: true, text: RECALLED_TEXT, user };
  }

  const attachment = item.attachment
    ? { filename: item.attachment.filename, mime: item.attachment.mime, size: item.attachment.size }
    : null;

  return {
    ...base,
    attachment,
    expiresAt: typeof item.expiresAt === 'number' ? item.expiresAt : null,
    mine: Boolean(myUserId) && userId === myUserId,
    pending: item.status === ITEM_STATUS.SENDING,
    received: item.status === ITEM_STATUS.VERIFIED || item.status === ITEM_STATUS.SENT,
    sent: Boolean(item.seq),
    text: item.text || '',
    unconfirmedDevice: Boolean(item.unconfirmedDevice),
    user,
  };
};

const SEARCHABLE = new Set([ITEM_STATUS.VERIFIED, ITEM_STATUS.SENT, ITEM_STATUS.SENDING]);

const foldForSearch = (value) =>
  String(value || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();

/**
 * Local search over items already decrypted on this device (text and attachment file names).
 * Pure: the query never leaves the device. Diacritics-insensitive ("tham" finds "thắm").
 */
export const searchItems = (items, query) => {
  const needle = foldForSearch(query).trim();

  if (!needle) {
    return [];
  }

  return (items || []).filter((item) => {
    if (!item || !SEARCHABLE.has(item.status)) {
      return false;
    }

    const haystack = [item.text, item.attachment && item.attachment.filename]
      .filter(Boolean)
      .join(' ');

    return foldForSearch(haystack).includes(needle);
  });
};
