import { sanitizeAuditMetadata } from '../audit/index.js';
import { verifyBundleSignature, verifyDeviceApprovalSignature } from '../auth/signing.js';
import type { AuthStore, DeviceSummary } from '../auth/store.js';
import {
  validateDeviceApprovalRequest,
  validatePushTokenRequest,
  validateSecurityEventRequest
} from '../auth/validation.js';
import type { ReauthVerifier } from '../groups/service.js';
import type { AuthContext } from '../messages/ports.js';
import { badRequest, conflict, forbidden, notFound, pathUuid } from '../policy/index.js';
import { RULES, type RateLimiter } from '../rate-limit/limiter.js';
import type { SessionDisconnector } from '../sessions/socket-registry.js';

export const MAX_APPROVED_DEVICES = 3;

export interface DeviceBundleWire {
  deviceId: string;
  keyVersion: number;
  x25519Public: string;
  ed25519Public: string;
  bundleSignature: string;
}

export interface DeviceWire {
  id: string;
  status: 'pending' | 'approved' | 'revoked';
  keyVersion: number;
  displayName: string;
  enrolledAt: number;
  revokedAt: number | null;
  bundle?: DeviceBundleWire;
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
  reauth?: ReauthVerifier;
  disconnector?: SessionDisconnector;
  now?: () => Date;
}

export class DeviceSessionService {
  private readonly now: () => Date;

  constructor(private readonly deps: DeviceSessionServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private toDeviceWire(d: DeviceSummary): DeviceWire {
    return {
      id: d.id,
      status: d.status.toLowerCase() as DeviceWire['status'],
      keyVersion: d.keyVersion,
      displayName: d.displayName,
      enrolledAt: d.enrolledAt.getTime(),
      revokedAt: d.revokedAt ? d.revokedAt.getTime() : null,
      ...(d.bundle
        ? {
            bundle: {
              deviceId: d.bundle.deviceId,
              keyVersion: d.bundle.keyVersion,
              x25519Public: d.bundle.x25519Public,
              ed25519Public: d.bundle.ed25519Public,
              bundleSignature: d.bundle.bundleSignature
            }
          }
        : {})
    };
  }

  async listDevices(auth: AuthContext): Promise<DeviceWire[]> {
    await this.deps.limiter.consume([RULES.devicesListUid, auth.userId]);
    const rows = await this.deps.store.listUserDevices(auth.userId);
    return rows.map((d) => this.toDeviceWire(d));
  }

  async approveDevice(
    auth: AuthContext,
    deviceIdParam: string,
    requestId: string,
    body: unknown
  ): Promise<DeviceWire> {
    await this.deps.limiter.consume([RULES.deviceApproveUid, auth.userId]);
    const targetDeviceId = pathUuid(deviceIdParam);
    const input = validateDeviceApprovalRequest(body);
    if (input.approvingDeviceId !== auth.deviceId) {
      throw forbidden('DEVICE_MISMATCH', 'approvingDeviceId must match the authenticated device');
    }
    if (!this.deps.reauth || !(await this.deps.reauth.verify(auth, input.reauthToken))) {
      throw forbidden('REAUTH_REQUIRED', 'Recent re-authentication required');
    }

    const result = await this.deps.store.approveDevice({
      userId: auth.userId,
      approvingDeviceId: auth.deviceId,
      targetDeviceId,
      approvalSignature: input.approvalSignature,
      maxApprovedDevices: MAX_APPROVED_DEVICES,
      now: this.now(),
      verifySignature: (approvingEd25519Public, target) =>
        verifyBundleSignature(target) &&
        verifyDeviceApprovalSignature(approvingEd25519Public, input.approvalSignature, {
          userId: auth.userId,
          approvingDeviceId: auth.deviceId,
          deviceId: target.deviceId,
          keyVersion: target.keyVersion,
          x25519Public: target.x25519Public,
          ed25519Public: target.ed25519Public
        })
    });

    if (result.kind === 'not_found') throw notFound();
    if (result.kind === 'not_approved_approver') {
      await this.deps.store.audit({
        action: 'device.approve',
        outcome: 'DENIED',
        requestId,
        actorUserId: auth.userId,
        actorSessionId: auth.sessionId,
        targetType: 'device',
        targetId: targetDeviceId,
        metadata: sanitizeAuditMetadata({ reason: 'approver_not_approved' })
      });
      throw forbidden('DEVICE_NOT_APPROVED', 'Approving device is not active');
    }
    if (result.kind === 'revoked') {
      await this.deps.store.audit({
        action: 'device.approve',
        outcome: 'DENIED',
        requestId,
        actorUserId: auth.userId,
        actorSessionId: auth.sessionId,
        targetType: 'device',
        targetId: targetDeviceId,
        metadata: sanitizeAuditMetadata({ reason: 'target_revoked' })
      });
      throw conflict('DEVICE_REVOKED', 'Cannot approve a revoked device');
    }
    if (result.kind === 'already_approved') {
      throw conflict('DEVICE_ALREADY_APPROVED', 'Device is already approved');
    }
    if (result.kind === 'invalid_signature') {
      await this.deps.store.audit({
        action: 'device.approve',
        outcome: 'DENIED',
        requestId,
        actorUserId: auth.userId,
        actorSessionId: auth.sessionId,
        targetType: 'device',
        targetId: targetDeviceId,
        metadata: sanitizeAuditMetadata({ reason: 'invalid_signature' })
      });
      throw badRequest('INVALID_SIGNATURE', 'Invalid device approval signature');
    }
    if (result.kind === 'max_devices') {
      await this.deps.store.audit({
        action: 'device.approve',
        outcome: 'DENIED',
        requestId,
        actorUserId: auth.userId,
        actorSessionId: auth.sessionId,
        targetType: 'device',
        targetId: targetDeviceId,
        metadata: sanitizeAuditMetadata({ reason: 'max_devices' })
      });
      throw conflict('MAX_DEVICES_REACHED', 'Maximum of 3 approved devices reached');
    }

    await this.deps.store.audit({
      action: 'device.approve',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'device',
      targetId: targetDeviceId
    });
    return this.toDeviceWire(result.device);
  }

  async reportSecurityEvent(auth: AuthContext, requestId: string, body: unknown): Promise<void> {
    await this.deps.limiter.consume([RULES.securityEventDevice, auth.deviceId]);
    const input = validateSecurityEventRequest(body);
    await this.deps.store.audit({
      action: `security.${input.kind}`,
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'device',
      targetId: auth.deviceId,
      metadata: sanitizeAuditMetadata({ kind: input.kind })
    });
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
