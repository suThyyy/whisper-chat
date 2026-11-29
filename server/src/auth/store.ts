/*
 * Persistence for accounts, devices, challenges, sessions and refresh tokens. The Postgres
 * implementation is the reference (row locks, one transaction per state change); the
 * in-memory one mirrors it for route tests.
 */

export type DeviceState = 'PENDING' | 'APPROVED' | 'REVOKED';

export interface UserRecord {
  id: string;
  normalizedEmail: string;
  passwordHash: string;
  displayName: string;
  about: string;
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

export interface AuthStore {
  insertChallenge(challenge: ChallengeRecord): Promise<void>;
  /** Marks the challenge used iff unused, unexpired and of `purpose`; returns its hash, else null. */
  consumeChallenge(id: string, purpose: string, now: Date): Promise<string | null>;

  findUserByEmail(normalizedEmail: string): Promise<UserRecord | null>;
  getUser(userId: string): Promise<UserRecord | null>;
  /** User + approved first device + key version 1 row + session + first refresh token, atomically. */
  createAccount(account: NewAccount, now: Date): Promise<'created' | 'email_taken' | 'device_taken'>;

  getDevice(deviceId: string): Promise<DeviceRecord | null>;
  /** Exact (user, device, keyVersion), history included. */
  getDeviceKey(userId: string, deviceId: string, keyVersion: number): Promise<{ key: DeviceKeyRecord; status: DeviceState; currentKeyVersion: number } | null>;
  createPendingDevice(device: NewPendingDevice, now: Date): Promise<'created' | 'device_taken'>;
  /** Re-issues the enrollment handle of a still-pending device. */
  renewEnrollment(enrollment: ChallengeRecord): Promise<void>;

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

  audit(event: AuditRecord): Promise<void>;
}
