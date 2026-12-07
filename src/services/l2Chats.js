/*
 * Lát 2 chats/roster adapter. GET /chats and GET /chats/{chatId}/roster belong to the
 * chats/groups module; the chat UI only goes through this file so the HTTP implementation (or a
 * contract fixture while those routes are not deployed) can be swapped in one place.
 *
 * Adapter interface:
 *   listChats({cursor}) -> {items: Chat[], nextCursor: string|null}        (ChatPage)
 *   getRoster(chatId)   -> {chatId, membershipVersion, rosterRevision|null, rosterHash, devices}
 *
 * `devices` are reduced to the public roster entry {userId, deviceId, keyVersion, x25519Public,
 * ed25519Public} and the server's rosterHash must equal the hash recomputed locally.
 * `rosterRevision` (contracts v1.2.0, Roster.rosterRevision) is the exact value the sender puts in
 * envelope header.rosterRevision. If it is missing or malformed it is returned as null: the
 * receive path can still pin keys, but the sender refuses to encrypt
 * (ROSTER_REVISION_UNAVAILABLE) instead of guessing a revision.
 */
import { ed25519Verify } from '../security/primitives';
import { deviceBundleSigningBytes } from '../platform/security/authSigning';
import { fromBase64Url, normalizeRoster, computeRosterHash } from '../security';

const KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;

const encodeSegment = (value) => encodeURIComponent(String(value));

const makeError = (code, message) => {
  const error = new Error(message);
  error.code = code;

  return error;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_DEVICE_VERSIONS = 10; // e2ee-envelope.schema.json $defs/rosterRevision

const hasExactKeys = (value, keys) =>
  Boolean(value) &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));

const isPositiveInt = (value) => Number.isSafeInteger(value) && value >= 1;

/**
 * Roster.rosterRevision -> copy, or null when it does not have exactly the envelope shape
 * {membershipVersion, deviceVersions:[{userId, version}]} (sorted by userId, unique), does not
 * match the chat's membershipRevision, or misses a member that owns a roster device.
 */
export const parseRosterRevision = (value, { membershipRevision, devices }) => {
  if (
    !hasExactKeys(value, ['deviceVersions', 'membershipVersion']) ||
    !isPositiveInt(value.membershipVersion) ||
    value.membershipVersion !== membershipRevision ||
    !Array.isArray(value.deviceVersions) ||
    value.deviceVersions.length < 1 ||
    value.deviceVersions.length > MAX_DEVICE_VERSIONS
  ) {
    return null;
  }

  const entries = value.deviceVersions;

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];

    if (
      !hasExactKeys(entry, ['userId', 'version']) ||
      typeof entry.userId !== 'string' ||
      !UUID_PATTERN.test(entry.userId) ||
      !isPositiveInt(entry.version) ||
      (index > 0 && !(entries[index - 1].userId < entry.userId))
    ) {
      return null;
    }
  }

  const members = new Set(entries.map((entry) => entry.userId));

  if (!devices.every((device) => members.has(device.userId))) {
    return null;
  }

  return {
    deviceVersions: entries.map((entry) => ({ userId: entry.userId, version: entry.version })),
    membershipVersion: value.membershipVersion,
  };
};

/** Verify a RosterDevice self-signature (`whisperchat/device-bundle/v1`). */
export const verifyDeviceBundleSignature = (device) => {
  if (
    !device ||
    typeof device !== 'object' ||
    typeof device.deviceId !== 'string' ||
    !Number.isSafeInteger(device.keyVersion) ||
    device.keyVersion < 1 ||
    typeof device.x25519Public !== 'string' ||
    typeof device.ed25519Public !== 'string' ||
    typeof device.bundleSignature !== 'string'
  ) {
    return false;
  }

  try {
    const publicKey = fromBase64Url(device.ed25519Public, KEY_BYTES);
    const signature = fromBase64Url(device.bundleSignature, SIGNATURE_BYTES);
    const message = deviceBundleSigningBytes({
      deviceId: device.deviceId,
      ed25519Public: device.ed25519Public,
      keyVersion: device.keyVersion,
      x25519Public: device.x25519Public,
    });

    return ed25519Verify(signature, message, publicKey) === true;
  } catch (error) {
    return false;
  }
};

/** Validate a Roster response; throws ROSTER_INVALID or INVALID_BUNDLE_SIGNATURE. */
export const parseRosterResponse = (data, chatId, { verifySignatures = true } = {}) => {
  if (
    !data ||
    typeof data !== 'object' ||
    data.chatId !== chatId ||
    !Number.isSafeInteger(data.membershipRevision) ||
    data.membershipRevision < 1 ||
    !Array.isArray(data.devices)
  ) {
    throw makeError('ROSTER_INVALID', 'Roster response is invalid');
  }

  if (verifySignatures && !data.devices.every(verifyDeviceBundleSignature)) {
    throw makeError('INVALID_BUNDLE_SIGNATURE', 'Roster device bundle signature is invalid');
  }

  let devices = [];
  let rosterHash = typeof data.rosterHash === 'string' ? data.rosterHash : null;

  if (data.devices.length > 0) {
    try {
      devices = normalizeRoster(
        data.devices.map((device) => ({
          deviceId: device.deviceId,
          ed25519Public: device.ed25519Public,
          keyVersion: device.keyVersion,
          userId: device.userId,
          x25519Public: device.x25519Public,
        }))
      );
    } catch (error) {
      throw makeError('ROSTER_INVALID', 'Roster response is invalid');
    }

    rosterHash = computeRosterHash(devices);

    if (rosterHash !== data.rosterHash) {
      throw makeError('ROSTER_INVALID', 'Roster hash does not match its devices');
    }
  }

  const metaByRef = new Map(
    data.devices.map((device) => [
      `${device.userId}|${device.deviceId}|${device.keyVersion}`,
      {
        bundleSignature: device.bundleSignature,
        displayName:
          typeof device.displayName === 'string' && device.displayName.trim()
            ? device.displayName.trim()
            : null,
      },
    ])
  );

  return {
    chatId,
    devices,
    membershipVersion: data.membershipRevision,
    rosterHash,
    rosterRevision: parseRosterRevision(data.rosterRevision, {
      devices,
      membershipRevision: data.membershipRevision,
    }),
    signedDevices: devices.map((device) => {
      const meta = metaByRef.get(`${device.userId}|${device.deviceId}|${device.keyVersion}`);

      return {
        ...device,
        ...(meta && typeof meta.bundleSignature === 'string'
          ? { bundleSignature: meta.bundleSignature }
          : {}),
        ...(meta && meta.displayName ? { displayName: meta.displayName } : {}),
      };
    }),
  };
};

/** HTTP adapter over the shared request function (createHttpClient(...).request). */
export const createHttpChatsAdapter = ({ request } = {}) => {
  if (typeof request !== 'function') {
    throw new Error('createHttpChatsAdapter requires a request function');
  }

  const listChats = async ({ cursor } = {}) => {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const response = await request({ method: 'GET', path: `/chats${query}` });
    const data = response.data || {};

    return {
      items: Array.isArray(data.items) ? data.items : [],
      nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
    };
  };

  const getRoster = async (chatId) => {
    const response = await request({
      method: 'GET',
      path: `/chats/${encodeSegment(chatId)}/roster`,
    });

    return parseRosterResponse(response.data, chatId);
  };

  return { getRoster, listChats };
};

/**
 * Contract-shaped fixture adapter (ChatPage / Roster) for UI work before the chats routes exist.
 * `rosters` maps chatId -> Roster response object (as the server would send it).
 */
export const createFixtureChatsAdapter = ({ chats = [], rosters = {} } = {}) => ({
  getRoster: async (chatId) => {
    if (!rosters[chatId]) {
      throw makeError('NOT_FOUND', 'Roster not found');
    }

    return parseRosterResponse(rosters[chatId], chatId);
  },
  listChats: async () => ({ items: chats.slice(), nextCursor: null }),
});

let override = null;

/** Replace the adapter app-wide (tests, fixtures, or the chats module's own client). */
export const setChatsAdapter = (adapter) => {
  override = adapter;
};

export const resolveChatsAdapter = ({ request }) => override || createHttpChatsAdapter({ request });

/** Title for a chat row/header; direct chats have no name in the contract. */
export const chatDisplayName = (chat) => {
  if (chat && typeof chat.name === 'string' && chat.name.trim()) {
    return chat.name.trim();
  }

  return chat && chat.type === 'group' ? 'Nhóm' : 'Trò chuyện 1-1';
};
