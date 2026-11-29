/*
 * Server-side checks for a submitted envelope (plan section 5 "Server kiểm chữ ký Ed25519 thực
 * sự ... exact recipient set hiện tại"). Pure functions; the caller supplies the trusted state.
 */
import {
  computeRosterHash,
  normalizeRoster,
  sameDeviceRef,
  verifyEnvelopeSignature,
  type Envelope,
  type RosterDevice,
  type RosterRevision
} from './envelope.js';

export const MIN_EXPIRY_MS = 60_000;
export const MAX_EXPIRY_MS = 24 * 60 * 60 * 1000;

export interface CurrentRoster {
  membershipVersion: number;
  /** Sorted by userId, one entry per active member. */
  deviceVersions: Array<{ userId: string; version: number }>;
  /** Every approved device of every active member, current key versions. */
  devices: RosterDevice[];
}

export type RosterCheck = 'ok' | 'revision' | 'hash' | 'recipients';

export function sameRosterRevision(a: RosterRevision, b: RosterRevision): boolean {
  if (a.membershipVersion !== b.membershipVersion) return false;
  if (a.deviceVersions.length !== b.deviceVersions.length) return false;
  return a.deviceVersions.every((dv, i) => {
    const other = b.deviceVersions[i];
    return other !== undefined && other.userId === dv.userId && other.version === dv.version;
  });
}

/**
 * The envelope must be built for exactly the current roster: same revision, same public roster
 * hash and a recipient list equal to the current device set (no extra, none missing).
 */
export function checkExactRoster(env: Envelope, current: CurrentRoster): RosterCheck {
  const expectedRevision: RosterRevision = {
    membershipVersion: current.membershipVersion,
    deviceVersions: [...current.deviceVersions].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0))
  };
  if (!sameRosterRevision(env.header.rosterRevision, expectedRevision)) return 'revision';
  let sorted: RosterDevice[];
  try {
    sorted = normalizeRoster(current.devices);
  } catch {
    return 'hash';
  }
  if (computeRosterHash(sorted) !== env.header.rosterHash) return 'hash';
  if (sorted.length !== env.recipients.length) return 'recipients';
  const allMatch = sorted.every((device, i) => {
    const recipient = env.recipients[i];
    return recipient !== undefined && sameDeviceRef(device, recipient);
  });
  return allMatch ? 'ok' : 'recipients';
}

/** expiresAt is null or within [now + 60 s, now + 24 h] by the server clock at submit time. */
export function isExpiryAcceptable(expiresAt: number | null, nowMs: number): boolean {
  if (expiresAt === null) return true;
  return expiresAt >= nowMs + MIN_EXPIRY_MS && expiresAt <= nowMs + MAX_EXPIRY_MS;
}

export { verifyEnvelopeSignature };
