/*
 * Trusted public-key directory for the chat stack (TOFU pins + pending key changes + verification).
 *
 * - First time a userId is seen in a roster, its devices are TOFU-pinned into `pins`.
 * - For a known userId (including the signed-in user), any new device or new keyVersion goes into
 *   `pendingPins` ("chờ chấp nhận") instead of being auto-accepted; sending is blocked until the
 *   user explicitly accepts it.
 * - Every device's self-signed bundleSignature (whisperchat/device-bundle/v1) is verified before
 *   pinning or trusting.
 * - State is persisted per (uid, deviceId) in AsyncStorage, sealed at rest with AES-256-GCM
 *   (fresh random nonce per write, AAD bound to schema, uid, and deviceId).
 * - Transient key-store errors throw KEYDIR_KEY_UNAVAILABLE without marking the directory corrupt.
 * - Tampering/corruption fails closed (KEYDIR_INTEGRITY_FAILED) and emits `directory-corrupted`;
 *   only an explicit user-confirmed resetCorrupted() clears the corrupt record.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { verifyDeviceBundleSignature } from './l2Chats';
import { gcmOpen, gcmSeal } from '../security/primitives';
import {
  utf8Decode,
  utf8Encode,
  toBase64Url,
  fromBase64Url,
  canonicalBytes,
  secureRandomBytes,
} from '../security';

export const KEYDIR_RECORD_SCHEMA = 'wc-keydir-record-v3';
export const KEYDIR_STORAGE_PREFIX = 'wc:keydir:v3';
export const KEYDIR_ALGORITHM = 'AES-256-GCM';

const KEYDIR_AAD_DOMAIN = 'whisperchat/keydir-record/v3';
const RECORD_KEY_BYTES = 32;
const RECORD_NONCE_BYTES = 12;
const RECORD_TAG_BYTES = 16;

const refKey = ({ userId, deviceId, keyVersion }) => `${userId}|${deviceId}|${keyVersion}`;
const deviceKey = ({ userId, deviceId }) => `${userId}|${deviceId}`;
const storageKeyFor = ({ uid, deviceId }) =>
  `${KEYDIR_STORAGE_PREFIX}:${encodeURIComponent(String(uid))}:${encodeURIComponent(
    String(deviceId)
  )}`;

const makeError = (code, message) => {
  const error = new Error(message);
  error.code = code;

  return error;
};

const integrityError = () =>
  makeError('KEYDIR_INTEGRITY_FAILED', 'Key directory failed verification');

const buildAad = ({ uid, deviceId }) =>
  canonicalBytes({
    deviceId: String(deviceId),
    domain: KEYDIR_AAD_DOMAIN,
    schema: KEYDIR_RECORD_SCHEMA,
    uid: String(uid),
  });

const normalizePinEntry = (device) => ({
  deviceId: String(device.deviceId),
  ed25519Public: String(device.ed25519Public),
  keyVersion: device.keyVersion,
  userId: String(device.userId),
  x25519Public: String(device.x25519Public),
});

const normalizePendingEntry = (device, reason) => ({
  ...normalizePinEntry(device),
  displayName:
    typeof device.displayName === 'string' && device.displayName.trim()
      ? device.displayName.trim()
      : null,
  reason: reason === 'key-version-changed' ? 'key-version-changed' : 'device-added',
});

const normalizePendingMemberDevice = (device) => ({
  ...normalizePinEntry(device),
  ...(typeof device.bundleSignature === 'string'
    ? { bundleSignature: device.bundleSignature }
    : {}),
  displayName:
    typeof device.displayName === 'string' && device.displayName.trim()
      ? device.displayName.trim()
      : null,
});

const normalizeChatEntry = (entry) => ({
  chatId: String(entry.chatId),
  expectedPeerUserId:
    typeof entry.expectedPeerUserId === 'string' && entry.expectedPeerUserId
      ? entry.expectedPeerUserId
      : null,
  members: [...new Set(entry.members.map(String))].sort(),
  type: entry.type === 'group' ? 'group' : 'direct',
});

const isValidPinEntry = (entry) =>
  Boolean(entry) &&
  typeof entry === 'object' &&
  typeof entry.userId === 'string' &&
  typeof entry.deviceId === 'string' &&
  Number.isSafeInteger(entry.keyVersion) &&
  entry.keyVersion >= 1 &&
  typeof entry.x25519Public === 'string' &&
  typeof entry.ed25519Public === 'string';

const deviceSnapshot = (devices) =>
  devices
    .map((device) => ({
      deviceId: String(device.deviceId),
      ed25519Public: String(device.ed25519Public),
      keyVersion: device.keyVersion,
      x25519Public: String(device.x25519Public),
    }))
    .sort((left, right) => {
      if (left.deviceId !== right.deviceId) {
        return left.deviceId < right.deviceId ? -1 : 1;
      }

      return left.keyVersion - right.keyVersion;
    });

const snapshotsEqual = (left, right) => {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
    return false;
  }

  return left.every(
    (item, index) =>
      item.deviceId === right[index].deviceId &&
      item.keyVersion === right[index].keyVersion &&
      item.x25519Public === right[index].x25519Public &&
      item.ed25519Public === right[index].ed25519Public
  );
};

export const createKeyDirectory = ({
  onKeyEvent,
  storage = AsyncStorage,
  getRecordKey,
  getDeviceContext,
  requireBundleSignature = true,
  now = () => Date.now(),
} = {}) => {
  const persistenceEnabled =
    typeof getRecordKey === 'function' && typeof getDeviceContext === 'function';
  const pins = new Map();
  const pendingPins = new Map();
  const chatMembers = new Map();
  const pendingMembers = new Map();
  const latestVersion = new Map();
  const knownUsers = new Set();
  const verified = new Map();
  let corrupted = false;
  let loadedContext = null;
  let loadPromise = null;
  let writeChain = Promise.resolve();

  const emit = (event) => {
    if (typeof onKeyEvent === 'function') {
      try {
        onKeyEvent(event);
      } catch (error) {
        // listener errors never affect trust decisions
      }
    }
  };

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
      throw makeError('KEYDIR_CONTEXT_MISSING', 'Key directory requires uid and deviceId');
    }

    return { deviceId: String(context.deviceId), uid: String(context.uid) };
  };

  const loadKey = async () => {
    let key;

    try {
      key = await getRecordKey();
    } catch (error) {
      const unavailable = makeError(
        'KEYDIR_KEY_UNAVAILABLE',
        'Key directory key is temporarily unavailable'
      );
      unavailable.cause = error;
      throw unavailable;
    }

    if (!(key instanceof Uint8Array) || key.length !== RECORD_KEY_BYTES) {
      throw makeError('KEYDIR_KEY_UNAVAILABLE', 'Key directory key is unavailable');
    }

    return key;
  };

  const sealRecord = (key, context, payloadText) => {
    const nonce = secureRandomBytes(RECORD_NONCE_BYTES);
    const { ciphertext, tag } = gcmSeal(key, nonce, utf8Encode(payloadText), buildAad(context));

    return {
      alg: KEYDIR_ALGORITHM,
      ciphertext: toBase64Url(ciphertext),
      nonce: toBase64Url(nonce),
      tag: toBase64Url(tag),
      v: 1,
    };
  };

  const openRecord = (key, context, sealed) => {
    if (
      !sealed ||
      typeof sealed !== 'object' ||
      sealed.v !== 1 ||
      sealed.alg !== KEYDIR_ALGORITHM ||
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
        buildAad(context)
      );

      return utf8Decode(plaintext);
    } catch (error) {
      throw integrityError();
    }
  };

  const load = async () => {
    if (!persistenceEnabled) {
      return;
    }

    if (corrupted) {
      throw integrityError();
    }

    if (loadedContext !== null) {
      return;
    }

    if (!loadPromise) {
      loadPromise = (async () => {
        const context = await getContext();
        const raw = await storage.getItem(storageKeyFor(context));

        if (raw === null || raw === undefined) {
          loadedContext = context;
          return;
        }

        // Load the root key BEFORE integrity verification so transient SecureStore failures do
        // not mark an intact record as corrupted.
        const key = await loadKey();

        try {
          const sealed = JSON.parse(raw);
          const text = openRecord(key, context, sealed);
          const record = JSON.parse(text);

          if (
            !record ||
            typeof record !== 'object' ||
            record.schema !== KEYDIR_RECORD_SCHEMA ||
            record.uid !== context.uid ||
            record.deviceId !== context.deviceId ||
            !Array.isArray(record.pins) ||
            !Array.isArray(record.pendingPins) ||
            !Array.isArray(record.chatMembers) ||
            !Array.isArray(record.pendingMembers) ||
            !Array.isArray(record.latestVersion) ||
            !Array.isArray(record.knownUsers) ||
            !Array.isArray(record.verified)
          ) {
            throw integrityError();
          }

          pins.clear();
          pendingPins.clear();
          chatMembers.clear();
          pendingMembers.clear();
          latestVersion.clear();
          knownUsers.clear();
          verified.clear();

          record.chatMembers.forEach((entry) => {
            if (
              !entry ||
              typeof entry !== 'object' ||
              typeof entry.chatId !== 'string' ||
              (entry.type !== 'direct' && entry.type !== 'group') ||
              !Array.isArray(entry.members) ||
              entry.members.some((uid) => typeof uid !== 'string' || !uid)
            ) {
              throw integrityError();
            }

            const normalized = normalizeChatEntry(entry);
            chatMembers.set(normalized.chatId, normalized);
          });

          record.pendingMembers.forEach((entry) => {
            if (
              !entry ||
              typeof entry !== 'object' ||
              typeof entry.chatId !== 'string' ||
              typeof entry.userId !== 'string' ||
              !Array.isArray(entry.devices) ||
              entry.devices.some((device) => !isValidPinEntry(device))
            ) {
              throw integrityError();
            }

            if (!pendingMembers.has(entry.chatId)) {
              pendingMembers.set(entry.chatId, new Map());
            }

            pendingMembers.get(entry.chatId).set(entry.userId, {
              chatId: entry.chatId,
              devices: entry.devices.map(normalizePendingMemberDevice),
              userId: entry.userId,
            });
          });

          record.pins.forEach((entry) => {
            if (!isValidPinEntry(entry)) {
              throw integrityError();
            }

            const normalized = normalizePinEntry(entry);
            pins.set(refKey(normalized), normalized);
          });

          record.pendingPins.forEach((entry) => {
            if (!isValidPinEntry(entry)) {
              throw integrityError();
            }

            const normalized = normalizePendingEntry(entry, entry.reason);
            pendingPins.set(refKey(normalized), normalized);
          });

          record.latestVersion.forEach((pair) => {
            if (
              !Array.isArray(pair) ||
              pair.length !== 2 ||
              typeof pair[0] !== 'string' ||
              !Number.isSafeInteger(pair[1]) ||
              pair[1] < 1
            ) {
              throw integrityError();
            }

            latestVersion.set(pair[0], pair[1]);
          });

          record.knownUsers.forEach((userId) => {
            if (typeof userId !== 'string') {
              throw integrityError();
            }

            knownUsers.add(userId);
          });

          record.verified.forEach((entry) => {
            if (
              !entry ||
              typeof entry !== 'object' ||
              typeof entry.userId !== 'string' ||
              !Array.isArray(entry.devices) ||
              typeof entry.verifiedAt !== 'number'
            ) {
              throw integrityError();
            }

            verified.set(entry.userId, {
              devices: deviceSnapshot(entry.devices),
              verifiedAt: entry.verifiedAt,
            });
          });

          loadedContext = context;
        } catch (error) {
          corrupted = true;
          pins.clear();
          pendingPins.clear();
          chatMembers.clear();
          pendingMembers.clear();
          latestVersion.clear();
          knownUsers.clear();
          verified.clear();
          emit({ type: 'directory-corrupted', userId: context.uid });
          throw integrityError();
        }
      })().finally(() => {
        loadPromise = null;
      });
    }

    await loadPromise;
  };

  const persist = async () => {
    if (!persistenceEnabled || corrupted || loadedContext === null) {
      return;
    }

    const context = loadedContext;

    await runWrite(async () => {
      if (corrupted) {
        return;
      }

      const key = await loadKey();
      const serializedPendingMembers = [];

      pendingMembers.forEach((byUser) => {
        byUser.forEach((entry) => serializedPendingMembers.push(entry));
      });

      const payload = {
        chatMembers: [...chatMembers.values()],
        deviceId: context.deviceId,
        knownUsers: [...knownUsers],
        latestVersion: [...latestVersion.entries()],
        pendingMembers: serializedPendingMembers,
        pendingPins: [...pendingPins.values()],
        pins: [...pins.values()],
        schema: KEYDIR_RECORD_SCHEMA,
        uid: context.uid,
        verified: [...verified.entries()].map(([userId, entry]) => ({
          devices: entry.devices,
          userId,
          verifiedAt: entry.verifiedAt,
        })),
      };
      const sealed = sealRecord(key, context, JSON.stringify(payload));
      await storage.setItem(storageKeyFor(context), JSON.stringify(sealed));
    });
  };

  const assertValidSignatures = (devices) => {
    if (!Array.isArray(devices)) {
      throw makeError('ROSTER_INVALID', 'Roster devices must be an array');
    }

    for (let index = 0; index < devices.length; index += 1) {
      const device = devices[index];

      if (
        (requireBundleSignature || (device && device.bundleSignature !== undefined)) &&
        !verifyDeviceBundleSignature(device)
      ) {
        throw makeError('INVALID_BUNDLE_SIGNATURE', 'Device bundle signature is invalid');
      }
    }
  };

  const collectObservedUsers = (signedDevices, rosterRevision) => {
    const deviceUsers = new Set();

    signedDevices.forEach((device) => {
      if (device && typeof device.userId === 'string' && device.userId) {
        deviceUsers.add(device.userId);
      }
    });

    const revisionUsers = new Set();

    if (rosterRevision && Array.isArray(rosterRevision.deviceVersions)) {
      rosterRevision.deviceVersions.forEach((entry) => {
        if (entry && typeof entry.userId === 'string' && entry.userId) {
          revisionUsers.add(entry.userId);
        }
      });
    }

    return {
      deviceUsers,
      observedUsers: new Set([...deviceUsers, ...revisionUsers]),
    };
  };

  /**
   * Enforce per-chat membership rules before key pinning:
   * - Direct chats lock {self, peer} + `type: 'direct'` and reject unknown members or group downgrade.
   * - Group chats TOFU initial members, prune departed members so rejoining requires confirmation,
   *   and place any new member userId into `pendingMembers` without pinning its keys yet.
   */
  const syncChatRoster = async ({
    chatId,
    chatType,
    expectedPeerUserId,
    myUserId,
    rosterRevision,
    signedDevices,
  }) => {
    await load();

    if (typeof chatId !== 'string' || !chatId) {
      throw makeError('INVALID_ARGUMENT', 'chatId is required');
    }

    assertValidSignatures(signedDevices);

    const { deviceUsers, observedUsers } = collectObservedUsers(signedDevices, rosterRevision);
    const existing = chatMembers.get(chatId) || null;

    if (existing && existing.type === 'direct' && chatType === 'group') {
      throw makeError('DIRECT_ROSTER_INVALID', 'Direct chat cannot be changed to a group chat');
    }

    if (existing && existing.type === 'group' && chatType === 'direct') {
      throw makeError('DIRECT_ROSTER_INVALID', 'Group chat type mismatch');
    }

    if (expectedPeerUserId) {
      if (
        typeof expectedPeerUserId !== 'string' ||
        (typeof myUserId === 'string' && expectedPeerUserId === myUserId)
      ) {
        throw makeError('DIRECT_ROSTER_INVALID', 'Selected peer userId is invalid for direct chat');
      }

      if (existing && existing.type !== 'direct') {
        throw makeError('DIRECT_ROSTER_INVALID', 'Expected a direct chat');
      }

      if (existing) {
        if (
          existing.expectedPeerUserId &&
          existing.expectedPeerUserId !== expectedPeerUserId
        ) {
          throw makeError('DIRECT_ROSTER_INVALID', 'Direct chat peer does not match selected friend');
        }

        if (existing.members.some((uid) => uid !== myUserId && uid !== expectedPeerUserId)) {
          throw makeError('DIRECT_ROSTER_INVALID', 'Direct chat peer does not match selected friend');
        }
      }

      const allowedSelected = new Set([myUserId, expectedPeerUserId].filter(Boolean));
      const unauthorizedSelected = [...observedUsers].find((uid) => !allowedSelected.has(uid));

      if (unauthorizedSelected) {
        throw makeError(
          'DIRECT_ROSTER_INVALID',
          'Direct chat roster does not match the selected friend'
        );
      }
    }

    const effectiveType =
      (existing && existing.type) ||
      chatType ||
      (expectedPeerUserId || observedUsers.size <= 2 ? 'direct' : 'group');

    if (effectiveType === 'direct') {
      if (observedUsers.size > 2) {
        throw makeError('DIRECT_ROSTER_INVALID', 'Direct chat roster cannot exceed two members');
      }

      let dirty = pendingMembers.delete(chatId);

      if (existing) {
        const allowed = new Set(existing.members);

        if (expectedPeerUserId && !allowed.has(expectedPeerUserId)) {
          // Only possible when `existing.members` previously recorded just self (0 peer devices).
          if (existing.members.length <= 1) {
            allowed.add(expectedPeerUserId);
            existing.members = [...allowed].sort();
            dirty = true;
          } else {
            throw makeError('DIRECT_ROSTER_INVALID', 'Unexpected peer in direct chat roster');
          }
        }

        const unknownDirectUser = [...observedUsers].find((uid) => !allowed.has(uid));

        if (unknownDirectUser) {
          throw makeError('DIRECT_ROSTER_INVALID', 'Direct chat roster contains unknown member');
        }

        if (expectedPeerUserId && !existing.expectedPeerUserId) {
          existing.expectedPeerUserId = expectedPeerUserId;
          dirty = true;
        }
      } else {
        if (
          typeof myUserId === 'string' &&
          myUserId &&
          observedUsers.size > 0 &&
          !observedUsers.has(myUserId)
        ) {
          throw makeError('DIRECT_ROSTER_INVALID', 'Direct chat roster must include current user');
        }

        const initialMembers = expectedPeerUserId
          ? [...new Set([myUserId, expectedPeerUserId].filter(Boolean))].sort()
          : [...observedUsers].sort();

        if (initialMembers.length > 0) {
          chatMembers.set(
            chatId,
            normalizeChatEntry({
              chatId,
              expectedPeerUserId: expectedPeerUserId || null,
              members: initialMembers,
              type: 'direct',
            })
          );
          dirty = true;
        }
      }

      if (dirty) {
        await persist();
      }

      return { chatType: 'direct', pendingMembers: [], skipUserIds: new Set() };
    }

    if (!existing) {
      chatMembers.set(
        chatId,
        normalizeChatEntry({
          chatId,
          expectedPeerUserId: null,
          members: [...observedUsers].sort(),
          type: 'group',
        })
      );
      pendingMembers.delete(chatId);
      await persist();

      return { chatType: 'group', pendingMembers: [], skipUserIds: new Set() };
    }

    let dirty = false;
    const remainingMembers = existing.members.filter(
      (uid) => (myUserId && uid === myUserId) || (deviceUsers.has(uid) && observedUsers.has(uid))
    );

    if (remainingMembers.length !== existing.members.length) {
      const removed = existing.members.filter((uid) => !remainingMembers.includes(uid));
      removed.forEach((uid) => {
        verified.delete(uid);
      });
      existing.members = remainingMembers;
      dirty = true;
    }

    const acceptedSet = new Set(remainingMembers);
    const existingPendingMap = pendingMembers.get(chatId) || new Map();
    const nextPendingMap = new Map();

    observedUsers.forEach((uid) => {
      if (!acceptedSet.has(uid)) {
        const devicesForUser = signedDevices
          .filter((device) => device.userId === uid)
          .map(normalizePendingMemberDevice);
        nextPendingMap.set(uid, {
          chatId,
          devices: devicesForUser,
          userId: uid,
        });
      }
    });

    const prevKeys = [...existingPendingMap.keys()].sort().join('|');
    const nextKeys = [...nextPendingMap.keys()].sort().join('|');
    const prevSnapshot = JSON.stringify([...existingPendingMap.values()]);
    const nextSnapshot = JSON.stringify([...nextPendingMap.values()]);

    if (prevKeys !== nextKeys || prevSnapshot !== nextSnapshot) {
      dirty = true;
    }

    if (nextPendingMap.size > 0) {
      pendingMembers.set(chatId, nextPendingMap);
    } else {
      pendingMembers.delete(chatId);
    }

    if (dirty) {
      await persist();
    }

    const pendingList = [...nextPendingMap.values()].map((entry) => ({
      chatId: entry.chatId,
      devices: entry.devices.map((device) => ({ ...device })),
      userId: entry.userId,
    }));

    return {
      chatType: 'group',
      pendingMembers: pendingList,
      skipUserIds: new Set(nextPendingMap.keys()),
    };
  };

  /**
   * Verify signatures and learn roster devices:
   * - New users (never seen before) are TOFU-pinned into `pins`.
   * - Known users' new devices or keyVersions go to `pendingPins` until explicitly accepted.
   * - Optional `skipUserIds` defers pinning new group members until user confirms them.
   */
  const learn = async (devices, { skipUserIds } = {}) => {
    await load();
    assertValidSignatures(devices);

    const activeDevices =
      skipUserIds && skipUserIds.size > 0
        ? devices.filter((device) => !skipUserIds.has(device.userId))
        : devices;

    const unseen = [];
    let conflictDevice = null;

    for (let index = 0; index < activeDevices.length; index += 1) {
      const device = activeDevices[index];
      const existing = pins.get(refKey(device)) || pendingPins.get(refKey(device));

      if (existing) {
        if (
          existing.x25519Public !== device.x25519Public ||
          existing.ed25519Public !== device.ed25519Public
        ) {
          conflictDevice = device;
          break;
        }
      } else {
        unseen.push(device);
      }
    }

    if (conflictDevice) {
      if (verified.delete(conflictDevice.userId)) {
        await persist();
      }

      emit({
        deviceId: conflictDevice.deviceId,
        displayName: conflictDevice.displayName || null,
        type: 'trust-conflict',
        userId: conflictDevice.userId,
      });
      throw makeError('TRUST_CONFLICT', 'A pinned device key changed');
    }

    const previouslyKnown = new Set(knownUsers);
    let dirty = false;

    unseen.forEach((device) => {
      if (!previouslyKnown.has(device.userId)) {
        const entry = normalizePinEntry(device);
        const previousVersion = latestVersion.get(deviceKey(entry));
        pins.set(refKey(entry), entry);
        latestVersion.set(deviceKey(entry), Math.max(previousVersion || 0, entry.keyVersion));
        dirty = true;
      } else {
        const previousVersion = latestVersion.get(deviceKey(device));
        const reason =
          previousVersion !== undefined && device.keyVersion > previousVersion
            ? 'key-version-changed'
            : 'device-added';
        const entry = normalizePendingEntry(device, reason);
        pendingPins.set(refKey(entry), entry);
        verified.delete(entry.userId);
        dirty = true;
        emit({
          deviceId: entry.deviceId,
          displayName: entry.displayName,
          keyVersion: entry.keyVersion,
          reason,
          type: reason,
          userId: entry.userId,
        });
      }
    });

    const devicesByUser = new Map();

    activeDevices.forEach((device) => {
      if (!knownUsers.has(device.userId)) {
        knownUsers.add(device.userId);
        dirty = true;
      }

      if (!devicesByUser.has(device.userId)) {
        devicesByUser.set(device.userId, []);
      }

      devicesByUser.get(device.userId).push(device);
    });

    devicesByUser.forEach((userDevices, userId) => {
      const existingVerified = verified.get(userId);

      if (existingVerified && !snapshotsEqual(existingVerified.devices, deviceSnapshot(userDevices))) {
        verified.delete(userId);
        dirty = true;
      }
    });

    if (dirty) {
      await persist();
    }
  };

  const pendingMembersFor = (chatId) => {
    if (corrupted || typeof chatId !== 'string' || !chatId) {
      return [];
    }

    const map = pendingMembers.get(chatId);

    if (!map) {
      return [];
    }

    return [...map.values()].map((entry) => ({
      chatId: entry.chatId,
      devices: entry.devices.map((device) => ({ ...device })),
      userId: entry.userId,
    }));
  };

  const getChatRecord = (chatId) => {
    if (corrupted || typeof chatId !== 'string' || !chatId) {
      return null;
    }

    const entry = chatMembers.get(chatId);

    return entry
      ? {
          chatId: entry.chatId,
          expectedPeerUserId: entry.expectedPeerUserId,
          members: entry.members.slice(),
          type: entry.type,
        }
      : null;
  };

  /**
   * Accept pending group members along with their displayed device keys.
   * For previously unseen users, their keys are TOFU-pinned into `pins` at this exact moment.
   */
  const acceptMembers = async (chatId, members) => {
    await load();

    const chatEntry = chatMembers.get(chatId);

    if (!chatEntry || chatEntry.type !== 'group' || !Array.isArray(members) || members.length === 0) {
      return [];
    }

    const pendingMap = pendingMembers.get(chatId);
    const allDevices = [];

    members.forEach((member) => {
      if (member && Array.isArray(member.devices)) {
        member.devices.forEach((device) => allDevices.push(device));
      }
    });

    assertValidSignatures(allDevices);

    allDevices.forEach((device) => {
      const existing = pins.get(refKey(device));

      if (
        existing &&
        (existing.x25519Public !== device.x25519Public ||
          existing.ed25519Public !== device.ed25519Public)
      ) {
        throw makeError('TRUST_CONFLICT', 'A pinned device key changed');
      }
    });

    const accepted = [];

    members.forEach((member) => {
      if (!member || typeof member.userId !== 'string' || !member.userId) {
        return;
      }

      if (!chatEntry.members.includes(member.userId)) {
        chatEntry.members.push(member.userId);
      }

      if (pendingMap) {
        pendingMap.delete(member.userId);
      }

      const memberDevices = Array.isArray(member.devices) ? member.devices : [];

      memberDevices.forEach((device) => {
        const entry = normalizePinEntry(device);
        const key = refKey(entry);
        pins.set(key, entry);
        pendingPins.delete(key);
        const previousVersion = latestVersion.get(deviceKey(entry));
        latestVersion.set(deviceKey(entry), Math.max(previousVersion || 0, entry.keyVersion));
      });

      knownUsers.add(member.userId);
      verified.delete(member.userId);
      accepted.push(member.userId);
    });

    chatEntry.members.sort();

    if (pendingMap && pendingMap.size === 0) {
      pendingMembers.delete(chatId);
    }

    await persist();

    return accepted;
  };

  /**
   * This user removed the member themselves: do not wait for a roster without them, because they
   * (or a malicious server) could rejoin before the next fetch and stay trusted.
   */
  const forgetMember = async (chatId, userId) => {
    await load();

    const entry = chatMembers.get(chatId);

    if (!entry || entry.type !== 'group' || !entry.members.includes(userId)) {
      return false;
    }

    entry.members = entry.members.filter((uid) => uid !== userId);
    verified.delete(userId);
    await persist();

    return true;
  };

  /** Promote pending keys (for `devices`, or all pending keys if omitted) into `pins`. */
  const acceptPending = async (devices) => {
    await load();

    const targets = Array.isArray(devices)
      ? devices.map((device) => pendingPins.get(refKey(device))).filter(Boolean)
      : [...pendingPins.values()];

    if (targets.length === 0) {
      return [];
    }

    const accepted = [];

    targets.forEach((pending) => {
      const key = refKey(pending);
      const entry = normalizePinEntry(pending);
      const existing = pins.get(key);

      if (
        existing &&
        (existing.x25519Public !== entry.x25519Public ||
          existing.ed25519Public !== entry.ed25519Public)
      ) {
        throw makeError('TRUST_CONFLICT', 'A pinned device key changed');
      }

      pins.set(key, entry);
      pendingPins.delete(key);
      const previousVersion = latestVersion.get(deviceKey(entry));
      latestVersion.set(deviceKey(entry), Math.max(previousVersion || 0, entry.keyVersion));
      verified.delete(entry.userId);
      knownUsers.add(entry.userId);
      accepted.push(pending);
    });

    await persist();

    return accepted;
  };

  const pendingFor = (devices) => {
    if (corrupted || !Array.isArray(devices)) {
      return [];
    }

    const found = [];

    devices.forEach((device) => {
      const entry = pendingPins.get(refKey(device));

      if (entry) {
        found.push(entry);
      }
    });

    return found;
  };

  const pendingForUsers = (userIds) => {
    if (corrupted || !Array.isArray(userIds) || userIds.length === 0) {
      return [];
    }

    const wanted = new Set(userIds);

    return [...pendingPins.values()].filter((entry) => wanted.has(entry.userId));
  };

  const pendingMemberDevice = (ref) => {
    const key = refKey(ref);

    return [...pendingMembers.values()]
      .flatMap((members) => [...members.values()])
      .flatMap((member) => member.devices.map((device) => ({ ...device, userId: member.userId })))
      .find((device) => refKey(device) === key);
  };

  const isPending = (ref) =>
    !corrupted &&
    Boolean(
      ref &&
        (pendingPins.has(refKey(ref)) || (!pins.has(refKey(ref)) && pendingMemberDevice(ref)))
    );

  const markVerified = async (userId, devices) => {
    await load();

    if (typeof userId !== 'string' || !userId || !Array.isArray(devices) || devices.length === 0) {
      throw makeError('INVALID_ARGUMENT', 'User ID and devices are required to mark verified');
    }

    if (pendingFor(devices).length > 0) {
      throw makeError(
        'KEY_CHANGE_UNACKNOWLEDGED',
        'Pending device keys must be accepted before marking verified'
      );
    }

    verified.set(userId, {
      devices: deviceSnapshot(devices),
      verifiedAt: now(),
    });
    await persist();
  };

  const isVerified = (userId, devices) => {
    if (corrupted || typeof userId !== 'string' || !userId) {
      return false;
    }

    const entry = verified.get(userId);

    if (!entry) {
      return false;
    }

    if (Array.isArray(devices)) {
      return pendingFor(devices).length === 0 && snapshotsEqual(entry.devices, deviceSnapshot(devices));
    }

    return true;
  };

  const lookup = (ref, { includePending = false } = {}) => {
    if (corrupted || !ref) {
      return null;
    }

    const key = refKey(ref);
    const pinned = pins.get(key);

    if (pinned) {
      return pinned;
    }

    if (includePending) {
      // Accepted members already address unconfirmed ones; reading their messages needs those keys.
      const pending = pendingPins.get(key) || pendingMemberDevice(ref);

      return pending ? normalizePinEntry(pending) : null;
    }

    return null;
  };

  const rosterFor = (recipients, options = {}) => {
    if (corrupted || !Array.isArray(recipients) || recipients.length === 0) {
      return null;
    }

    const roster = [];

    for (let index = 0; index < recipients.length; index += 1) {
      const entry = lookup(recipients[index], options);

      if (!entry) {
        return null;
      }

      roster.push(entry);
    }

    return roster;
  };

  /** User-confirmed recovery for a tampered/corrupted key directory: deletes record and clears pins. */
  const resetCorrupted = async () => {
    await runWrite(async () => {
      if (persistenceEnabled) {
        const context = await getContext();
        await storage.removeItem(storageKeyFor(context));
        loadedContext = context;
      }

      pins.clear();
      pendingPins.clear();
      chatMembers.clear();
      pendingMembers.clear();
      latestVersion.clear();
      knownUsers.clear();
      verified.clear();
      corrupted = false;
    });

    emit({ type: 'directory-reset', userId: loadedContext ? loadedContext.uid : null });
  };

  return {
    acceptMembers,
    acceptPending,
    forgetMember,
    getChatRecord,
    isCorrupted: () => corrupted,
    isPending,
    isVerified,
    learn,
    listPending: () => (corrupted ? [] : [...pendingPins.values()]),
    load,
    lookup,
    markVerified,
    pendingFor,
    pendingForUsers,
    pendingMembersFor,
    resetCorrupted,
    rosterFor,
    syncChatRoster,
  };
};
