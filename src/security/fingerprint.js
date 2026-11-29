/*
 * Identity fingerprint and pair safety number (plan section 5 "Fingerprint").
 *
 * fingerprint(bundle) = SHA-256(UTF8(JCS({userId,deviceId,keyVersion,x25519Public,ed25519Public})))
 * safetyNumber(A, B): each user's device fingerprints sorted, users sorted by userId, then
 *   SHA-512(UTF8(JCS({domain:"whisperchat/safety-number/v1",users:[{userId,fingerprints}]})))
 *   rendered as 60 decimal digits (12 groups of 5; each group = 5 digest bytes mod 100000).
 * Result is independent of argument order and of device order.
 */
import { canonicalBytes } from './jcs';
import { toHex, toBase64Url } from './bytes';
import { validateRosterEntry } from './roster';
import { expectUuid, expectArray } from './validate';
import { formatFail, E2EEInputError } from './errors';
import { sha256Bytes, sha512Bytes } from './primitives';

export const SAFETY_NUMBER_DOMAIN = 'whisperchat/safety-number/v1';

const bundleOf = (b) => ({
  userId: b.userId,
  deviceId: b.deviceId,
  keyVersion: b.keyVersion,
  x25519Public: b.x25519Public,
  ed25519Public: b.ed25519Public,
});

/** @returns {string} base64url SHA-256 fingerprint (43 chars) */
export function deviceFingerprint(bundle) {
  try {
    validateRosterEntry(bundle);
  } catch (e) {
    throw new E2EEInputError(e.message);
  }
  return toBase64Url(sha256Bytes(canonicalBytes(bundleOf(bundle))));
}

/** Human display of a device fingerprint: 16 groups of 4 uppercase hex digits. */
export function formatFingerprint(bundle) {
  const hex = toHex(sha256Bytes(canonicalBytes(bundleOf(validateRosterEntry(bundle)))));
  return hex.toUpperCase().match(/.{4}/g).join(' ');
}

function userEntry(u) {
  expectUuid(u.userId, 'userId');
  expectArray(u.bundles, 1, 3, 'bundles');
  const fps = u.bundles.map((b) => {
    if (b.userId !== u.userId) formatFail('bundle belongs to another user');
    return deviceFingerprint(b);
  });
  fps.sort();
  for (let i = 1; i < fps.length; i += 1) if (fps[i] === fps[i - 1]) formatFail('duplicate bundle');
  return { userId: u.userId, fingerprints: fps };
}

/**
 * @param {{userId:string,bundles:Array}} userA approved device bundles of user A
 * @param {{userId:string,bundles:Array}} userB
 * @returns {string} "12345 67890 ..." (12 groups of 5 digits)
 */
export function safetyNumber(userA, userB) {
  let users;
  try {
    users = [userEntry(userA), userEntry(userB)];
    if (users[0].userId === users[1].userId) formatFail('same user');
  } catch (e) {
    if (e instanceof E2EEInputError) throw e;
    throw new E2EEInputError(e.message);
  }
  users.sort((a, b) => (a.userId < b.userId ? -1 : 1));
  const digest = sha512Bytes(canonicalBytes({ domain: SAFETY_NUMBER_DOMAIN, users }));
  const groups = [];
  for (let g = 0; g < 12; g += 1) {
    let v = 0;
    for (let i = 0; i < 5; i += 1) v = v * 256 + digest[g * 5 + i];
    groups.push(String(v % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}
