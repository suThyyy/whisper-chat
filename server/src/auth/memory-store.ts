import { sameTokenHash } from '../sessions/refresh-token.js';
import type {
  AuditRecord,
  AuthStore,
  ChallengeRecord,
  DeviceKeyRecord,
  DeviceRecord,
  DeviceState,
  NewAccount,
  NewPendingDevice,
  NewRefreshToken,
  NewSession,
  RefreshLookup,
  RotateResult,
  UserRecord
} from './store.js';

interface MemDevice {
  id: string;
  userId: string;
  displayName: string;
  status: DeviceState;
  currentKeyVersion: number;
}

interface MemSession {
  id: string;
  userId: string;
  deviceId: string;
  familyId: string;
  active: boolean;
  expiresAt: Date;
  revokedAt: Date | null;
  revokeReason: string | null;
  lastSeenAt: Date | null;
}

interface MemRefresh extends NewRefreshToken {
  sessionId: string;
  familyId: string;
  parentId: string | null;
  usedAt: Date | null;
  revokedAt: Date | null;
}

interface MemChallenge extends ChallengeRecord {
  usedAt: Date | null;
}

/** TEST-ONLY AuthStore with the same semantics as PrismaAuthStore (single-threaded, so no locks). */
export class InMemoryAuthStore implements AuthStore {
  readonly users = new Map<string, UserRecord>();
  readonly devices = new Map<string, MemDevice>();
  readonly keys = new Map<string, DeviceKeyRecord>();
  readonly challenges = new Map<string, MemChallenge>();
  readonly sessions = new Map<string, MemSession>();
  readonly refreshTokens = new Map<string, MemRefresh>();
  readonly auditEvents: AuditRecord[] = [];

  private keyOf = (deviceId: string, keyVersion: number): string => `${deviceId}#${keyVersion}`;

  async insertChallenge(challenge: ChallengeRecord): Promise<void> {
    this.challenges.set(challenge.id, { ...challenge, usedAt: null });
  }

  async consumeChallenge(id: string, purpose: string, now: Date): Promise<string | null> {
    const c = this.challenges.get(id);
    if (!c || c.purpose !== purpose || c.usedAt || c.expiresAt <= now) return null;
    c.usedAt = now;
    return c.challengeHash;
  }

  async findUserByEmail(normalizedEmail: string): Promise<UserRecord | null> {
    return [...this.users.values()].find((u) => u.normalizedEmail === normalizedEmail) ?? null;
  }

  async getUser(userId: string): Promise<UserRecord | null> {
    return this.users.get(userId) ?? null;
  }

  async createAccount(account: NewAccount, now: Date): Promise<'created' | 'email_taken' | 'device_taken'> {
    if (await this.findUserByEmail(account.user.normalizedEmail)) return 'email_taken';
    if (this.devices.has(account.device.key.deviceId)) return 'device_taken';
    this.users.set(account.user.id, { ...account.user, about: '', createdAt: now, disabledAt: null, deletedAt: null });
    this.addDevice(account.user.id, account.device.displayName, account.device.key, 'APPROVED');
    this.addSession(account.session);
    return 'created';
  }

  private addDevice(userId: string, displayName: string, key: DeviceKeyRecord, status: DeviceState): void {
    this.devices.set(key.deviceId, { id: key.deviceId, userId, displayName, status, currentKeyVersion: key.keyVersion });
    this.keys.set(this.keyOf(key.deviceId, key.keyVersion), { ...key });
  }

  private addSession(session: NewSession): void {
    this.sessions.set(session.id, {
      id: session.id,
      userId: session.userId,
      deviceId: session.deviceId,
      familyId: session.familyId,
      active: true,
      expiresAt: session.expiresAt,
      revokedAt: null,
      revokeReason: null,
      lastSeenAt: null
    });
    this.addRefresh(session.refresh, session.id, session.familyId, null);
  }

  private addRefresh(token: NewRefreshToken, sessionId: string, familyId: string, parentId: string | null): void {
    this.refreshTokens.set(token.selector, { ...token, sessionId, familyId, parentId, usedAt: null, revokedAt: null });
  }

  async getDevice(deviceId: string): Promise<DeviceRecord | null> {
    const d = this.devices.get(deviceId);
    if (!d) return null;
    const key = this.keys.get(this.keyOf(d.id, d.currentKeyVersion)) ?? null;
    return { id: d.id, userId: d.userId, status: d.status, currentKeyVersion: d.currentKeyVersion, currentKey: key };
  }

  async getDeviceKey(userId: string, deviceId: string, keyVersion: number) {
    const d = this.devices.get(deviceId);
    const key = this.keys.get(this.keyOf(deviceId, keyVersion));
    if (!d || d.userId !== userId || !key) return null;
    return { key, status: d.status, currentKeyVersion: d.currentKeyVersion };
  }

  async createPendingDevice(device: NewPendingDevice): Promise<'created' | 'device_taken'> {
    if (this.devices.has(device.key.deviceId)) return 'device_taken';
    this.addDevice(device.userId, device.displayName, device.key, 'PENDING');
    await this.insertChallenge(device.enrollment);
    return 'created';
  }

  async renewEnrollment(enrollment: ChallengeRecord): Promise<void> {
    await this.insertChallenge(enrollment);
  }

  async createSession(session: NewSession, now: Date): Promise<boolean> {
    const user = this.users.get(session.userId);
    const device = this.devices.get(session.deviceId);
    if (!user || user.disabledAt || user.deletedAt || !device || device.userId !== user.id || device.status !== 'APPROVED') {
      return false;
    }
    void now;
    this.addSession(session);
    return true;
  }

  async findRefresh(selector: string): Promise<RefreshLookup | null> {
    const t = this.refreshTokens.get(selector);
    const s = t ? this.sessions.get(t.sessionId) : undefined;
    if (!t || !s) return null;
    return { tokenHash: t.tokenHash, familyId: t.familyId, sessionId: s.id, userId: s.userId, deviceId: s.deviceId, used: t.usedAt !== null };
  }

  async rotateRefresh(selector: string, tokenHash: string, child: NewRefreshToken, now: Date, audit: AuditRecord): Promise<RotateResult> {
    const t = this.refreshTokens.get(selector);
    const s = t ? this.sessions.get(t.sessionId) : undefined;
    if (!t || !s || !sameTokenHash(t.tokenHash, tokenHash)) return { kind: 'invalid' };
    if (t.usedAt) {
      this.revokeFamily(s, t.familyId, 'refresh_reuse', now);
      this.auditEvents.push({ ...audit, actorUserId: s.userId, actorSessionId: s.id, targetType: 'session', targetId: s.id });
      return { kind: 'reused', sessionId: s.id, userId: s.userId };
    }
    const user = this.users.get(s.userId);
    const device = this.devices.get(s.deviceId);
    if (
      t.revokedAt ||
      t.expiresAt <= now ||
      !s.active ||
      s.expiresAt <= now ||
      !user ||
      user.disabledAt ||
      user.deletedAt ||
      device?.status !== 'APPROVED'
    ) {
      return { kind: 'invalid' };
    }
    t.usedAt = now;
    s.lastSeenAt = now;
    const boundedChild: NewRefreshToken = {
      ...child,
      expiresAt: child.expiresAt < s.expiresAt ? child.expiresAt : s.expiresAt
    };
    this.addRefresh(boundedChild, s.id, t.familyId, t.id);
    return { kind: 'rotated', sessionId: s.id, userId: s.userId, deviceId: s.deviceId, familyId: t.familyId };
  }

  private revokeFamily(s: MemSession, familyId: string, reason: string, now: Date): void {
    for (const r of this.refreshTokens.values()) {
      if (r.familyId === familyId && !r.revokedAt) r.revokedAt = now;
    }
    if (s.active) {
      s.active = false;
      s.revokedAt = now;
      s.revokeReason = reason;
    }
  }

  async revokeSession(sessionId: string, reason: string, now: Date): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) this.revokeFamily(s, s.familyId, reason, now);
  }

  async isSessionUsable(sessionId: string, userId: string, deviceId: string, now: Date): Promise<boolean> {
    const s = this.sessions.get(sessionId);
    const user = this.users.get(userId);
    const device = this.devices.get(deviceId);
    return Boolean(
      s &&
        s.active &&
        s.expiresAt > now &&
        s.userId === userId &&
        s.deviceId === deviceId &&
        user &&
        !user.disabledAt &&
        !user.deletedAt &&
        device?.userId === userId &&
        device.status === 'APPROVED'
    );
  }

  async audit(event: AuditRecord): Promise<void> {
    this.auditEvents.push({ ...event });
  }
}
