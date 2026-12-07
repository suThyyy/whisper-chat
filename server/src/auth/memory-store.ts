import { randomUUID } from 'node:crypto';
import { sameTokenHash } from '../sessions/refresh-token.js';
import type {
  ApproveDeviceResult,
  AuditRecord,
  AuthStore,
  ChallengeRecord,
  DeleteAccountResult,
  DeviceKeyRecord,
  DeviceRecord,
  DeviceState,
  DeviceSummary,
  DisableUserResult,
  GlobalRole,
  NewAccount,
  NewPendingDevice,
  NewRefreshToken,
  NewSession,
  RefreshLookup,
  RotateResult,
  SessionSummary,
  StoredAuditEvent,
  UserRecord
} from './store.js';

interface MemDevice {
  id: string;
  userId: string;
  displayName: string;
  status: DeviceState;
  currentKeyVersion: number;
  enrolledAt: Date;
  revokedAt: Date | null;
  pushProvider: string | null;
  pushToken: string | null;
}

interface MemSession {
  id: string;
  userId: string;
  deviceId: string;
  familyId: string;
  active: boolean;
  createdAt: Date;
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

export interface MemAuditEntry extends AuditRecord {
  id: string;
  createdAt: Date;
}

export interface InMemoryAuthHooks {
  onAccountCreated?: (account: NewAccount, now: Date) => void;
  onProfileUpdated?: (userId: string, patch: { displayName?: string; about?: string }) => void;
  onDeviceApproved?: (userId: string, device: { displayName: string; key: DeviceKeyRecord }) => void;
  onDeviceRevoked?: (userId: string, deviceId: string) => void;
  onUserDisabled?: (userId: string) => void;
  hasOwnedActiveGroup?: (userId: string) => boolean;
  onAccountDeleted?: (userId: string) => void;
  runAccountDelete?: (
    userId: string,
    now: Date,
    performAuthDelete: () => DeleteAccountResult
  ) => Promise<DeleteAccountResult>;
}

/** TEST-ONLY AuthStore with the same semantics as PrismaAuthStore (single-threaded, so no locks). */
export class InMemoryAuthStore implements AuthStore {
  readonly users = new Map<string, UserRecord>();
  readonly devices = new Map<string, MemDevice>();
  readonly keys = new Map<string, DeviceKeyRecord>();
  readonly challenges = new Map<string, MemChallenge>();
  readonly sessions = new Map<string, MemSession>();
  readonly refreshTokens = new Map<string, MemRefresh>();
  readonly auditEvents: MemAuditEntry[] = [];
  private hooks: InMemoryAuthHooks = {};

  constructor(private readonly now: () => Date = () => new Date()) {}

  setHooks(hooks: InMemoryAuthHooks): void {
    this.hooks = hooks;
  }

  /** Test helper matching CLI make-admin.mjs (no public route). */
  setGlobalRole(userId: string, role: GlobalRole): void {
    const user = this.users.get(userId);
    if (user) user.globalRole = role;
  }

  getDevicePushTargets(deviceIds: readonly string[]): Array<{ deviceId: string; provider: string; token: string }> {
    const out: Array<{ deviceId: string; provider: string; token: string }> = [];
    for (const deviceId of deviceIds) {
      const d = this.devices.get(deviceId);
      if (!d || d.status !== 'APPROVED' || !d.pushToken || !d.pushProvider) continue;
      const u = this.users.get(d.userId);
      if (!u || u.disabledAt || u.deletedAt) continue;
      out.push({ deviceId: d.id, provider: d.pushProvider, token: d.pushToken });
    }
    return out;
  }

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

  async consumeEnrollmentToken(id: string, now: Date): Promise<{ userId: string; deviceId: string | null } | null> {
    const c = this.challenges.get(id);
    if (!c || c.purpose !== 'enroll_pending' || c.usedAt || c.expiresAt <= now || !c.userId) return null;
    c.usedAt = now;
    return { userId: c.userId, deviceId: c.deviceId ?? null };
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
    this.users.set(account.user.id, {
      ...account.user,
      about: '',
      avatarObjectKey: null,
      avatarMime: null,
      globalRole: 'USER',
      createdAt: now,
      disabledAt: null,
      deletedAt: null
    });
    this.addDevice(account.user.id, account.device.displayName, account.device.key, 'APPROVED', now);
    this.addSession(account.session, now);
    this.hooks.onAccountCreated?.(account, now);
    return 'created';
  }

  async updateProfile(
    userId: string,
    patch: { displayName?: string; about?: string }
  ): Promise<UserRecord | null> {
    const user = this.users.get(userId);
    if (!user || user.disabledAt || user.deletedAt) return null;
    if (patch.displayName !== undefined) user.displayName = patch.displayName;
    if (patch.about !== undefined) user.about = patch.about;
    this.hooks.onProfileUpdated?.(userId, patch);
    return { ...user };
  }

  async changePassword(
    userId: string,
    keepSessionId: string,
    newPasswordHash: string,
    now: Date
  ): Promise<{ changed: boolean; revokedSessionIds: string[] }> {
    const user = this.users.get(userId);
    if (!user || user.disabledAt || user.deletedAt) return { changed: false, revokedSessionIds: [] };
    user.passwordHash = newPasswordHash;
    const revokedSessionIds: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.userId === userId && s.id !== keepSessionId) {
        if (s.active) revokedSessionIds.push(s.id);
        this.revokeFamily(s, s.familyId, 'password_changed', now);
      }
    }
    return { changed: true, revokedSessionIds };
  }

  async deleteAccount(userId: string, now: Date, audit: AuditRecord): Promise<DeleteAccountResult> {
    const performAuthDelete = (): DeleteAccountResult => {
      const user = this.users.get(userId);
      if (!user || user.deletedAt !== null) return { kind: 'not_found' };
      const previousAvatarKey = user.avatarObjectKey;
      user.normalizedEmail = `deleted:${userId}`;
      user.passwordHash = '!deleted';
      user.displayName = 'Deleted User';
      user.about = '';
      user.avatarObjectKey = null;
      user.avatarMime = null;
      user.deletedAt = now;
      for (const d of this.devices.values()) {
        if (d.userId === userId && d.status !== 'REVOKED') {
          d.status = 'REVOKED';
          d.revokedAt = now;
          d.pushProvider = null;
          d.pushToken = null;
        }
      }
      const revokedSessionIds: string[] = [];
      for (const s of this.sessions.values()) {
        if (s.userId === userId) {
          if (s.active) revokedSessionIds.push(s.id);
          this.revokeFamily(s, s.familyId, 'account_deleted', now);
        }
      }
      this.pushAudit(audit, now);
      return { kind: 'deleted', revokedSessionIds, previousAvatarKey, inboxEvents: [] };
    };

    if (this.hooks.runAccountDelete) {
      return this.hooks.runAccountDelete(userId, now, performAuthDelete);
    }
    if (this.hooks.hasOwnedActiveGroup?.(userId)) {
      return { kind: 'owns_group' };
    }
    const result = performAuthDelete();
    if (result.kind === 'deleted') this.hooks.onAccountDeleted?.(userId);
    return result;
  }

  async setUserAvatar(
    userId: string,
    objectKey: string,
    mime: 'image/jpeg' | 'image/png'
  ): Promise<{ ok: boolean; previousObjectKey: string | null }> {
    const user = this.users.get(userId);
    if (!user || user.disabledAt || user.deletedAt) return { ok: false, previousObjectKey: null };
    const previousObjectKey = user.avatarObjectKey;
    user.avatarObjectKey = objectKey;
    user.avatarMime = mime;
    return { ok: true, previousObjectKey };
  }

  async clearUserAvatar(userId: string): Promise<{ ok: boolean; previousObjectKey: string | null }> {
    const user = this.users.get(userId);
    if (!user || user.disabledAt || user.deletedAt) return { ok: false, previousObjectKey: null };
    const previousObjectKey = user.avatarObjectKey;
    user.avatarObjectKey = null;
    user.avatarMime = null;
    return { ok: true, previousObjectKey };
  }

  async getUserAvatarMeta(userId: string): Promise<{ objectKey: string; mime: 'image/jpeg' | 'image/png' } | null> {
    const user = this.users.get(userId);
    if (!user || user.disabledAt || user.deletedAt || !user.avatarObjectKey || !user.avatarMime) return null;
    return { objectKey: user.avatarObjectKey, mime: user.avatarMime };
  }

  private addDevice(userId: string, displayName: string, key: DeviceKeyRecord, status: DeviceState, now: Date): void {
    this.devices.set(key.deviceId, {
      id: key.deviceId,
      userId,
      displayName,
      status,
      currentKeyVersion: key.keyVersion,
      enrolledAt: now,
      revokedAt: null,
      pushProvider: null,
      pushToken: null
    });
    this.keys.set(this.keyOf(key.deviceId, key.keyVersion), { ...key });
  }

  private addSession(session: NewSession, now: Date): void {
    this.sessions.set(session.id, {
      id: session.id,
      userId: session.userId,
      deviceId: session.deviceId,
      familyId: session.familyId,
      active: true,
      createdAt: now,
      expiresAt: session.expiresAt,
      revokedAt: null,
      revokeReason: null,
      lastSeenAt: now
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

  async createPendingDevice(device: NewPendingDevice, now: Date): Promise<'created' | 'device_taken'> {
    if (this.devices.has(device.key.deviceId)) return 'device_taken';
    this.addDevice(device.userId, device.displayName, device.key, 'PENDING', now);
    await this.insertChallenge(device.enrollment);
    return 'created';
  }

  async renewEnrollment(enrollment: ChallengeRecord): Promise<void> {
    await this.insertChallenge(enrollment);
  }

  async approveDevice(params: {
    userId: string;
    approvingDeviceId: string;
    targetDeviceId: string;
    approvalSignature: string;
    maxApprovedDevices: number;
    now: Date;
    verifySignature: (approvingEd25519Public: string, target: DeviceKeyRecord) => boolean;
  }): Promise<ApproveDeviceResult> {
    const user = this.users.get(params.userId);
    if (!user || user.disabledAt || user.deletedAt) return { kind: 'not_approved_approver' };
    const approving = this.devices.get(params.approvingDeviceId);
    const approvingKey = approving ? this.keys.get(this.keyOf(approving.id, approving.currentKeyVersion)) : undefined;
    if (!approving || approving.userId !== params.userId || approving.status !== 'APPROVED' || !approvingKey) {
      return { kind: 'not_approved_approver' };
    }
    const target = this.devices.get(params.targetDeviceId);
    if (!target || target.userId !== params.userId) return { kind: 'not_found' };
    if (target.status === 'REVOKED') return { kind: 'revoked' };
    if (target.status === 'APPROVED') return { kind: 'already_approved' };
    const targetKey = this.keys.get(this.keyOf(target.id, target.currentKeyVersion));
    if (!targetKey || !params.verifySignature(approvingKey.ed25519Public, targetKey)) {
      return { kind: 'invalid_signature' };
    }
    const approvedCount = [...this.devices.values()].filter(
      (d) => d.userId === params.userId && d.status === 'APPROVED'
    ).length;
    if (approvedCount >= params.maxApprovedDevices) return { kind: 'max_devices' };
    target.status = 'APPROVED';
    this.hooks.onDeviceApproved?.(params.userId, { displayName: target.displayName, key: { ...targetKey } });
    return {
      kind: 'approved',
      device: {
        id: target.id,
        status: target.status,
        keyVersion: target.currentKeyVersion,
        displayName: target.displayName,
        enrolledAt: target.enrolledAt,
        revokedAt: target.revokedAt,
        bundle: { ...targetKey }
      }
    };
  }

  async listUserDevices(userId: string): Promise<DeviceSummary[]> {
    return [...this.devices.values()]
      .filter((d) => d.userId === userId)
      .sort((a, b) => b.enrolledAt.getTime() - a.enrolledAt.getTime() || (a.id < b.id ? -1 : 1))
      .map((d) => {
        const key = this.keys.get(this.keyOf(d.id, d.currentKeyVersion)) ?? null;
        return {
          id: d.id,
          status: d.status,
          keyVersion: d.currentKeyVersion,
          displayName: d.displayName,
          enrolledAt: d.enrolledAt,
          revokedAt: d.revokedAt,
          bundle: key ? { ...key } : null
        };
      });
  }

  async listUserSessions(userId: string): Promise<SessionSummary[]> {
    return [...this.sessions.values()]
      .filter((s) => s.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? -1 : 1))
      .map((s) => ({
        id: s.id,
        deviceId: s.deviceId,
        active: s.active,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        lastSeenAt: s.lastSeenAt
      }));
  }

  async revokeOwnSession(userId: string, sessionId: string, reason: string, now: Date): Promise<boolean> {
    const s = this.sessions.get(sessionId);
    if (!s || s.userId !== userId) return false;
    this.revokeFamily(s, s.familyId, reason, now);
    return true;
  }

  async revokeOwnDevice(
    userId: string,
    deviceId: string,
    reason: string,
    now: Date
  ): Promise<{ found: boolean; revokedSessionIds: string[] }> {
    const d = this.devices.get(deviceId);
    if (!d || d.userId !== userId) return { found: false, revokedSessionIds: [] };
    if (d.status !== 'REVOKED') {
      d.status = 'REVOKED';
      d.revokedAt = now;
      d.pushProvider = null;
      d.pushToken = null;
    }
    const revokedSessionIds: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.deviceId === deviceId) {
        if (s.active) revokedSessionIds.push(s.id);
        this.revokeFamily(s, s.familyId, reason, now);
      }
    }
    this.hooks.onDeviceRevoked?.(userId, deviceId);
    return { found: true, revokedSessionIds };
  }

  async setDevicePushToken(
    userId: string,
    deviceId: string,
    provider: string,
    token: string
  ): Promise<'ok' | 'not_found' | 'not_approved'> {
    const d = this.devices.get(deviceId);
    if (!d || d.userId !== userId) return 'not_found';
    if (d.status !== 'APPROVED') return 'not_approved';
    d.pushProvider = provider;
    d.pushToken = token;
    return 'ok';
  }

  async clearDevicePushToken(userId: string, deviceId: string): Promise<boolean> {
    const d = this.devices.get(deviceId);
    if (!d || d.userId !== userId) return false;
    d.pushProvider = null;
    d.pushToken = null;
    return true;
  }

  async createSession(session: NewSession, now: Date): Promise<boolean> {
    const user = this.users.get(session.userId);
    const device = this.devices.get(session.deviceId);
    if (!user || user.disabledAt || user.deletedAt || !device || device.userId !== user.id || device.status !== 'APPROVED') {
      return false;
    }
    this.addSession(session, now);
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
      this.pushAudit({ ...audit, actorUserId: s.userId, actorSessionId: s.id, targetType: 'session', targetId: s.id }, now);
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

  async listAuditEvents(
    limit: number,
    cursor: { ms: number; id: string } | null
  ): Promise<{ items: StoredAuditEvent[]; nextCursor: string | null }> {
    const sorted = [...this.auditEvents].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
    );
    const filtered = cursor
      ? sorted.filter((e) => e.createdAt.getTime() < cursor.ms || (e.createdAt.getTime() === cursor.ms && e.id < cursor.id))
      : sorted;
    const page = filtered.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((e) => ({
        id: e.id,
        actorUserId: e.actorUserId ?? null,
        action: e.action,
        targetType: e.targetType ?? null,
        targetId: e.targetId ?? null,
        outcome: e.outcome,
        requestId: e.requestId,
        createdAt: e.createdAt
      })),
      nextCursor: filtered.length > limit && last ? `${last.createdAt.getTime()}:${last.id}` : null
    };
  }

  async disableUser(targetUserId: string, reason: string, now: Date, audit: AuditRecord): Promise<DisableUserResult> {
    const target = this.users.get(targetUserId);
    if (!target || target.deletedAt !== null) return { kind: 'not_found' };
    const activeAdmins = [...this.users.values()].filter(
      (u) => u.globalRole === 'ADMIN' && u.disabledAt === null && u.deletedAt === null
    );
    if (target.globalRole === 'ADMIN' && target.disabledAt === null && activeAdmins.length <= 1) {
      return { kind: 'sole_admin' };
    }
    if (!target.disabledAt) target.disabledAt = now;
    const revokedSessionIds: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.userId === targetUserId) {
        if (s.active) revokedSessionIds.push(s.id);
        this.revokeFamily(s, s.familyId, reason, now);
      }
    }
    this.pushAudit(audit, now);
    this.hooks.onUserDisabled?.(targetUserId);
    return { kind: 'disabled', revokedSessionIds };
  }

  private pushAudit(event: AuditRecord, now: Date): void {
    this.auditEvents.push({ ...event, id: randomUUID(), createdAt: now });
  }

  async audit(event: AuditRecord): Promise<void> {
    this.pushAudit(event, this.now());
  }
}
