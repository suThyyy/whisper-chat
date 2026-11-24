/*
 * Lát 2 chats/roster adapter. GET /chats and GET /chats/{chatId}/roster belong to the
 * chats/groups module; the chat UI only goes through this file so the HTTP implementation (or a
 * contract fixture while those routes are not deployed) can be swapped in one place.
 *
 * Adapter interface:
 *   listChats({cursor}) -> {items: Chat[], nextCursor: string|null}        (ChatPage)
 *   getRoster(chatId)   -> {chatId, membershipVersion, deviceVersions|null, rosterHash, devices}
 *
 * `devices` are reduced to the public roster entry {userId, deviceId, keyVersion, x25519Public,
 * ed25519Public} and the server's rosterHash must equal the hash recomputed locally.
 *
 * Contract gap (reported, not invented here): the frozen Roster schema has no per-user
 * `deviceVersions`, but the server checks `rosterRevision.deviceVersions` on send. The adapter
 * passes `deviceVersions` through when the response carries it and otherwise returns null; the
 * sender then refuses to encrypt (ROSTER_REVISION_UNAVAILABLE) instead of guessing.
 */
import { normalizeRoster, computeRosterHash } from '../security';

const encodeSegment = (value) => encodeURIComponent(String(value));

const makeError = (code, message) => {
  const error = new Error(message);
  error.code = code;

  return error;
};

const parseDeviceVersions = (value) => {
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }

  const ok = value.every(
    (entry) =>
      entry &&
      typeof entry.userId === 'string' &&
      Number.isSafeInteger(entry.version) &&
      entry.version >= 1
  );

  if (!ok) {
    return null;
  }

  return value
    .map((entry) => ({ userId: entry.userId, version: entry.version }))
    .sort((left, right) => (left.userId < right.userId ? -1 : 1));
};

/** Validate a Roster response; throws ROSTER_INVALID on any inconsistency. */
export const parseRosterResponse = (data, chatId) => {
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

  let devices;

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

  const rosterHash = computeRosterHash(devices);

  if (rosterHash !== data.rosterHash) {
    throw makeError('ROSTER_INVALID', 'Roster hash does not match its devices');
  }

  return {
    chatId,
    deviceVersions: parseDeviceVersions(data.deviceVersions),
    devices,
    membershipVersion: data.membershipRevision,
    rosterHash,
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
