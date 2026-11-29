import type { AuthStore } from '../auth/store.js';
import { validatePushTokenRequest } from '../auth/validation.js';
import type { AuthContext } from '../messages/ports.js';
import { conflict, notFound, pathUuid } from '../policy/index.js';
import { RULES, type RateLimiter } from '../rate-limit/limiter.js';
import type { SessionDisconnector } from '../sessions/socket-registry.js';

export interface DeviceWire {
  id: string;
  status: 'pending' | 'approved' | 'revoked';
  keyVersion: number;
  displayName: string;
  enrolledAt: number;
  revokedAt: number | null;
}

export interface SessionWire {
  id: string;
  deviceId: string;
  active: boolean;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number | null;
}

export interface DeviceSessionServiceDeps {
  store: AuthStore;
  limiter: RateLimiter;
  disconnector?: SessionDisconnector;
  now?: () => Date;
}

export class DeviceSessionService {
  private readonly now: () => Date;

  constructor(private readonly deps: DeviceSessionServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async listDevices(auth: AuthContext): Promise<DeviceWire[]> {
    await this.deps.limiter.consume([RULES.devicesListUid, auth.userId]);
    const rows = await this.deps.store.listUserDevices(auth.userId);
    return rows.map((d) => ({
      id: d.id,
      status: d.status.toLowerCase() as DeviceWire['status'],
      keyVersion: d.keyVersion,
      displayName: d.displayName,
      enrolledAt: d.enrolledAt.getTime(),
      revokedAt: d.revokedAt ? d.revokedAt.getTime() : null
    }));
  }

  async listSessions(auth: AuthContext): Promise<SessionWire[]> {
    await this.deps.limiter.consume([RULES.sessionsListUid, auth.userId]);
    const rows = await this.deps.store.listUserSessions(auth.userId);
    return rows.map((s) => ({
      id: s.id,
      deviceId: s.deviceId,
      active: s.active,
      createdAt: s.createdAt.getTime(),
      expiresAt: s.expiresAt.getTime(),
      lastSeenAt: s.lastSeenAt ? s.lastSeenAt.getTime() : null
    }));
  }

  async revokeSession(auth: AuthContext, sessionIdParam: string, requestId: string): Promise<void> {
    await this.deps.limiter.consume([RULES.sessionRevokeUid, auth.userId]);
    const sessionId = pathUuid(sessionIdParam);
    const now = this.now();
    const found = await this.deps.store.revokeOwnSession(auth.userId, sessionId, 'session_revoked', now);
    if (!found) throw notFound();
    this.deps.disconnector?.disconnectSession(sessionId, 'session_revoked');
    await this.deps.store.audit({
      action: 'session.revoke',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'session',
      targetId: sessionId
    });
  }

  async revokeDevice(auth: AuthContext, deviceIdParam: string, requestId: string): Promise<void> {
    await this.deps.limiter.consume([RULES.deviceRevokeUid, auth.userId]);
    const deviceId = pathUuid(deviceIdParam);
    const now = this.now();
    const { found, revokedSessionIds } = await this.deps.store.revokeOwnDevice(auth.userId, deviceId, 'device_revoked', now);
    if (!found) throw notFound();
    for (const sid of revokedSessionIds) {
      this.deps.disconnector?.disconnectSession(sid, 'device_revoked');
    }
    this.deps.disconnector?.disconnectDevice?.(deviceId, 'device_revoked');
    await this.deps.store.audit({
      action: 'device.revoke',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'device',
      targetId: deviceId
    });
  }

  async setPushToken(auth: AuthContext, deviceIdParam: string, requestId: string, body: unknown): Promise<void> {
    await this.deps.limiter.consume([RULES.pushTokenDevice, auth.deviceId]);
    const deviceId = pathUuid(deviceIdParam);
    const input = validatePushTokenRequest(body);
    const result = await this.deps.store.setDevicePushToken(auth.userId, deviceId, input.provider, input.token);
    if (result === 'not_found') throw notFound();
    if (result === 'not_approved') throw conflict('DEVICE_NOT_APPROVED', 'Device is not active');
    await this.deps.store.audit({
      action: 'device.push_token_set',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'device',
      targetId: deviceId
    });
  }

  async deletePushToken(auth: AuthContext, deviceIdParam: string, requestId: string): Promise<void> {
    await this.deps.limiter.consume([RULES.pushTokenDevice, auth.deviceId]);
    const deviceId = pathUuid(deviceIdParam);
    const found = await this.deps.store.clearDevicePushToken(auth.userId, deviceId);
    if (!found) throw notFound();
    await this.deps.store.audit({
      action: 'device.push_token_delete',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'device',
      targetId: deviceId
    });
  }
}
