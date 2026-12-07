/*
 * Persistence for accounts, devices, challenges, sessions and refresh tokens. The Postgres
 * implementation is the reference (row locks, one transaction per state change); the
 * in-memory one mirrors it for route tests.
 */

import type { InboxEventRecord } from '../events/inbox.js';

export type GlobalRole = 'USER' | 'ADMIN';
export type DeviceState = 'PENDING' | 'APPROVED' | 'REVOKED';

export interface UserRecord {
  id: string;
  normalizedEmail: string;
  passwordHash: string;
  displayName: string;
  about: string;
  avatarObjectKey: string | null;
  avatarMime: 'image/jpeg' | 'image/png' | null;
  globalRole: GlobalRole;
  createdAt: Date;
  disabledAt: Date | null;
  deletedAt: Date | null;
}

export interface DeviceKeyRecord {
  deviceId: string;
  keyVersion: number;
  x25519Public: string;
  ed25519Public: string;
  bundleSignature: string;
}

export interface DeviceRecord {
  id: string;
  userId: string;
  status: DeviceState;
  currentKeyVersion: number;
  /** Key of currentKeyVersion. */
  currentKey: DeviceKeyRecord | null;
}

export interface DeviceSummary {
  id: string;
  status: DeviceState;
  keyVersion: number;
  displayName: string;
  enrolledAt: Date;
  revokedAt: Date | null;
  bundle: DeviceKeyRecord | null;
}

export interface SessionSummary {
  id: string;
  deviceId: string;
  active: boolean;
  createdAt: Date;
  expiresAt: Date;
  lastSeenAt: Date | null;
}

export interface ChallengeRecord {
  id: string;
  purpose: string;
  challengeHash: string;
  expiresAt: Date;
  userId?: string | null;
  deviceId?: string | null;
}

export interface NewRefreshToken {
  id: string;
  selector: string;
  tokenHash: string;
  expiresAt: Date;
}

export interface NewSession {
  id: string;
  familyId: string;
  userId: string;
  deviceId: string;
  /** Absolute end of the refresh family. */
  expiresAt: Date;
  refresh: NewRefreshToken;
}

export interface NewAccount {
  user: { id: string; normalizedEmail: string; passwordHash: string; displayName: string };
  device: { displayName: string; key: DeviceKeyRecord };
  session: NewSession;
}

export interface NewPendingDevice {
  userId: string;
  displayName: string;
  key: DeviceKeyRecord;
  enrollment: ChallengeRecord;
}

export interface RefreshLookup {
  tokenHash: string;
  familyId: string;
  sessionId: string;
  userId: string;
  deviceId: string;
  used: boolean;
}

export type RotateResult =
  | { kind: 'rotated'; sessionId: string; userId: string; deviceId: string; familyId: string }
  | { kind: 'reused'; sessionId: string; userId: string }
  | { kind: 'invalid' };

export interface AuditRecord {
  action: string;
  outcome: 'ALLOWED' | 'DENIED' | 'FAILED';
  requestId: string;
  actorUserId?: string | null;
  actorSessionId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, string | number | boolean> | null;
}

export interface StoredAuditEvent {
  id: string;
  actorUserId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  outcome: 'ALLOWED' | 'DENIED' | 'FAILED';
  requestId: string;
  createdAt: Date;
}

export type DisableUserResult =
  | { kind: 'disabled'; revokedSessionIds: string[] }
  | { kind: 'not_found' }
  | { kind: 'sole_admin' };

export type DeleteAccountResult =
  | { kind: 'deleted'; revokedSessionIds: string[]; previousAvatarKey: string | null; inboxEvents: InboxEventRecord[] }
  | { kind: 'owns_group' }
  | { kind: 'not_found' };

export type ApproveDeviceResult =
  | { kind: 'approved'; device: DeviceSummary }
  | { kind: 'not_found' }
  | { kind: 'not_approved_approver' }
  | { kind: 'revoked' }
  | { kind: 'already_approved' }
  | { kind: 'invalid_signature' }
  | { kind: 'max_devices' };

export interface AuthStore {
  insertChallenge(challenge: ChallengeRecord): Promise<void>;
  /** Marks the challenge used iff unused, unexpired and of `purpose`; returns its hash, else null. */
  consumeChallenge(id: string, purpose: string, now: Date): Promise<string | null>;
  consumeEnrollmentToken(id: string, now: Date): Promise<{ userId: string; deviceId: string | null } | null>;

  findUserByEmail(normalizedEmail: string): Promise<UserRecord | null>;
  getUser(userId: string): Promise<UserRecord | null>;
  /** User + approved first device + key version 1 row + session + first refresh token, atomically. */
  createAccount(account: NewAccount, now: Date): Promise<'created' | 'email_taken' | 'device_taken'>;
  updateProfile(userId: string, patch: { displayName?: string; about?: string }, now: Date): Promise<UserRecord | null>;
  changePassword(
    userId: string,
    keepSessionId: string,
    newPasswordHash: string,
    now: Date
  ): Promise<{ changed: boolean; revokedSessionIds: string[] }>;
  deleteAccount(userId: string, now: Date, audit: AuditRecord): Promise<DeleteAccountResult>;
  setUserAvatar(
    userId: string,
    objectKey: string,
    mime: 'image/jpeg' | 'image/png',
    now: Date
  ): Promise<{ ok: boolean; previousObjectKey: string | null }>;
  clearUserAvatar(userId: string, now: Date): Promise<{ ok: boolean; previousObjectKey: string | null }>;
  getUserAvatarMeta(userId: string): Promise<{ objectKey: string; mime: 'image/jpeg' | 'image/png' } | null>;

  getDevice(deviceId: string): Promise<DeviceRecord | null>;
  /** Exact (user, device, keyVersion), history included. */
  getDeviceKey(
    userId: string,
    deviceId: string,
    keyVersion: number
  ): Promise<{ key: DeviceKeyRecord; status: DeviceState; currentKeyVersion: number } | null>;
  createPendingDevice(device: NewPendingDevice, now: Date): Promise<'created' | 'device_taken'>;
  /** Re-issues the enrollment handle of a still-pending device. */
  renewEnrollment(enrollment: ChallengeRecord): Promise<void>;
  approveDevice(params: {
    userId: string;
    approvingDeviceId: string;
    targetDeviceId: string;
    approvalSignature: string;
    maxApprovedDevices: number;
    now: Date;
    verifySignature: (approvingEd25519Public: string, target: DeviceKeyRecord) => boolean;
  }): Promise<ApproveDeviceResult>;

  listUserDevices(userId: string): Promise<DeviceSummary[]>;
  listUserSessions(userId: string): Promise<SessionSummary[]>;
  /** Atomically revokes an owned session and its refresh family. Returns false if missing or foreign. */
  revokeOwnSession(userId: string, sessionId: string, reason: string, now: Date): Promise<boolean>;
  /** Atomically revokes an owned device, bumps deviceRosterVersion and revokes all its sessions. */
  revokeOwnDevice(userId: string, deviceId: string, reason: string, now: Date): Promise<{ found: boolean; revokedSessionIds: string[] }>;

  setDevicePushToken(userId: string, deviceId: string, provider: string, token: string): Promise<'ok' | 'not_found' | 'not_approved'>;
  clearDevicePushToken(userId: string, deviceId: string): Promise<boolean>;

  /** New session on an approved, non-revoked device of an enabled user. */
  createSession(session: NewSession, now: Date): Promise<boolean>;
  findRefresh(selector: string): Promise<RefreshLookup | null>;
  /**
   * Strict rotation under row locks: an unused, live token is marked used and `child` inserted
   * into the same family; a used token revokes its whole family and session and is audited.
   */
  rotateRefresh(selector: string, tokenHash: string, child: NewRefreshToken, now: Date, audit: AuditRecord): Promise<RotateResult>;
  revokeSession(sessionId: string, reason: string, now: Date): Promise<void>;
  /** Session active and unexpired for (user, device), device approved, user enabled. */
  isSessionUsable(sessionId: string, userId: string, deviceId: string, now: Date): Promise<boolean>;

  /** Admin: newest first, keyset paginated by (createdAt, id). */
  listAuditEvents(limit: number, cursor: { ms: number; id: string } | null): Promise<{ items: StoredAuditEvent[]; nextCursor: string | null }>;
  /** Admin: atomically disables a user (guarding the sole active admin) and revokes all sessions. */
  disableUser(targetUserId: string, reason: string, now: Date, audit: AuditRecord): Promise<DisableUserResult>;

  audit(event: AuditRecord): Promise<void>;
}
