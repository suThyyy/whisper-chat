/*
 * Public roster: every approved device of every member at send time, including the sender's
 * own devices. rosterHash = b64url(SHA256(UTF8(JCS(sorted roster)))).
 */
import { formatFail } from './errors';
import { toBase64Url } from './bytes';
import { canonicalBytes } from './jcs';
import { KEY_BYTES, sha256Bytes } from './primitives';
import {
  expectB64,
  expectInt,
  expectUuid,
  expectArray,
  sameDeviceRef,
  expectExactKeys,
  compareDeviceRef,
} from './validate';

export const MAX_ROSTER_DEVICES = 30;
const ENTRY_KEYS = ['userId', 'deviceId', 'keyVersion', 'x25519Public', 'ed25519Public'];

export function validateRosterEntry(entry) {
  expectExactKeys(entry, ENTRY_KEYS, 'roster entry');
  expectUuid(entry.userId, 'userId');
  expectUuid(entry.deviceId, 'deviceId');
  expectInt(entry.keyVersion, 1, 'keyVersion');
  expectB64(entry.x25519Public, KEY_BYTES, 'x25519Public');
  expectB64(entry.ed25519Public, KEY_BYTES, 'ed25519Public');
  return entry;
}

/**
 * Validate and return a sorted copy. Rejects duplicates and the same device appearing with
 * two key versions.
 */
export function normalizeRoster(roster) {
  expectArray(roster, 1, MAX_ROSTER_DEVICES, 'roster');
  const copy = roster.map((e) => {
    validateRosterEntry(e);
    return {
      userId: e.userId,
      deviceId: e.deviceId,
      keyVersion: e.keyVersion,
      x25519Public: e.x25519Public,
      ed25519Public: e.ed25519Public,
    };
  });
  copy.sort(compareDeviceRef);
  for (let i = 1; i < copy.length; i += 1) {
    if (copy[i - 1].userId === copy[i].userId && copy[i - 1].deviceId === copy[i].deviceId) {
      formatFail('roster: duplicate device');
    }
  }
  return copy;
}

export function computeRosterHash(roster) {
  return toBase64Url(sha256Bytes(canonicalBytes(normalizeRoster(roster))));
}

export function findRosterEntry(sortedRoster, ref) {
  for (let i = 0; i < sortedRoster.length; i += 1) {
    if (sameDeviceRef(sortedRoster[i], ref)) return { entry: sortedRoster[i], index: i };
  }
  return null;
}
