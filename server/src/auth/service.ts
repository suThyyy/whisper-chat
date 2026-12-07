import { randomBytes, randomUUID } from 'node:crypto';
import type { ReadStream } from 'node:fs';
import { sanitizeAuditMetadata } from '../audit/index.js';
import { toBase64Url } from '../crypto-verification/index.js';
import type { InboxNotifier } from '../events/inbox.js';
import type { ReauthVerifier } from '../groups/service.js';
import type { AuthContext } from '../messages/ports.js';
import { forbidden, notFound, pathUuid } from '../policy/index.js';
import { RULES, type RateLimiter } from '../rate-limit/limiter.js';
import {
  newRefreshToken,
  parseRefreshToken,
  REFRESH_IDLE_MS,
  sameTokenHash,
  SESSION_MAX_MS
} from '../sessions/refresh-token.js';
import type { SessionDisconnector } from '../sessions/socket-registry.js';
import {
  type AvatarVolume,
  MAX_AVATAR_BYTES,
  matchesImageMagic,
  parseAvatarContentType,
  type AvatarMime
} from '../users/avatar-volume.js';
import { ApiError, authBadRequest, authConflict, authUnauthorized, invalidCredentials } from './errors.js';
import type { AccessTokens } from './jwt.js';
import type { PasswordHasher } from './password.js';
import { verifyAuthProof, verifyBundleSignature, type AuthPurpose } from './signing.js';
import type { AuthStore, NewSession, UserRecord } from './store.js';
import {
  validateChallengeRequest,
  validateDeleteAccountRequest,
  validateDeviceEnrollRequest,
  validateLoginRequest,
  validatePasswordChangeRequest,
  validateProfilePatch,
  validateReauthRequest,
  validateRefreshRequest,
  validateRegisterRequest,
  type ValidatedDeviceBundle,
  type ValidatedDeviceProof
} from './validation.js';

export const CHALLENGE_BYTES = 32;
export const CHALLENGE_TTL_MS = 60 * 1000;
export const ENROLLMENT_TTL_MS = 24 * 60 * 60 * 1000;

export interface ChallengeWire {
  challengeId: string;
  challenge: string;
  expiresAt: number;
}

export interface AuthTokensWire {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
  sessionId: string;
  deviceId: string;
}

export interface PendingEnrollmentWire {
  enrollmentId: string;
  deviceId: string;
  status: 'pending';
  expiresAt: number;
}

export type LoginResult =
  | { status: 200; body: AuthTokensWire }
  | { status: 202; body: PendingEnrollmentWire };

export interface ReauthWire {
  reauthToken: string;
  expiresAt: number;
}

export interface UserProfileWire {
  id: string;
  displayName: string;
  about: string;
  createdAt: number;
}

export interface MeProfileWire extends UserProfileWire {
  globalRole: 'user' | 'admin';
}

export interface JobAcceptedWire {
  jobId: string;
  status: 'accepted';
}

export interface AuthServiceDeps {
  store: AuthStore;
  tokens: AccessTokens;
  hasher: PasswordHasher;
  limiter: RateLimiter;
  reauth?: ReauthVerifier;
  avatarVolume?: AvatarVolume;
  canViewAvatar?: (viewerId: string, targetUserId: string) => Promise<boolean>;
  notifier?: InboxNotifier;
  disconnector?: SessionDisconnector;
  now?: () => Date;
}

const challengeFromHex = (hex: string): string => Buffer.from(hex.trim(), 'hex').toString('base64url');

export class AuthService {
  private readonly now: () => Date;

  constructor(private readonly deps: AuthServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async createChallenge(ip: string, body: unknown): Promise<ChallengeWire> {
    await this.deps.limiter.consume([RULES.challengeIp, ip]);
    const { purpose } = validateChallengeRequest(body);
    const now = this.now();
    const raw = randomBytes(CHALLENGE_BYTES);
    const id = randomUUID();
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);
    await this.deps.store.insertChallenge({
      id,
      purpose,
      challengeHash: raw.toString('hex'),
      expiresAt
    });
    return {
      challengeId: id,
      challenge: toBase64Url(raw),
      expiresAt: expiresAt.getTime()
    };
  }

  async register(ip: string, requestId: string, body: unknown): Promise<AuthTokensWire> {
    await this.deps.limiter.consume([RULES.registerIp, ip]);
    const input = validateRegisterRequest(body);
    const now = this.now();

    if (!verifyBundleSignature(input.deviceBundle)) {
      throw authBadRequest('INVALID_SIGNATURE', 'Invalid device bundle signature');
    }
    const proofOk = await this.consumeAndVerifyProof(
      input.proof,
      'enroll',
      input.deviceBundle.deviceId,
      input.deviceBundle.ed25519Public,
      now
    );
    if (!proofOk) {
      throw authBadRequest('INVALID_PROOF', 'Invalid or expired challenge proof');
    }

    const passwordHash = await this.deps.hasher.hash(input.password);
    const userId = randomUUID();
    const { session, rawRefresh } = this.buildNewSession(userId, input.deviceBundle.deviceId, now);

    const outcome = await this.deps.store.createAccount(
      {
        user: {
          id: userId,
          normalizedEmail: input.normalizedEmail,
          passwordHash,
          displayName: input.displayName
        },
        device: {
          displayName: input.deviceBundle.displayName ?? 'Device',
          key: this.toDeviceKey(input.deviceBundle)
        },
        session
      },
      now
    );

    if (outcome === 'email_taken') {
      throw authConflict('EMAIL_TAKEN', 'Account already exists');
    }
    if (outcome === 'device_taken') {
      throw authConflict('DEVICE_TAKEN', 'Device is already registered');
    }

    const issued = await this.deps.tokens.issue({
      userId,
      sessionId: session.id,
      deviceId: input.deviceBundle.deviceId
    });

    await this.deps.store.audit({
      action: 'auth.register',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: userId,
      actorSessionId: session.id,
      targetType: 'device',
      targetId: input.deviceBundle.deviceId
    });

    return {
      accessToken: issued.token,
      refreshToken: rawRefresh,
      accessExpiresAt: issued.expiresAtMs,
      sessionId: session.id,
      deviceId: input.deviceBundle.deviceId
    };
  }

  async login(ip: string, requestId: string, body: unknown): Promise<LoginResult> {
    const input = validateLoginRequest(body);
    await this.deps.limiter.assertNoLoginDelay(input.normalizedEmail);
    await this.deps.limiter.consume([RULES.loginIp, ip], [RULES.loginEmail, input.normalizedEmail]);

    const now = this.now();
    const user = await this.deps.store.findUserByEmail(input.normalizedEmail);
    const passwordOk = user
      ? await this.deps.hasher.verify(user.passwordHash, input.password)
      : await this.deps.hasher.verifyDummy(input.password);

    if (!user || !passwordOk || user.disabledAt !== null || user.deletedAt !== null) {
      await this.deps.limiter.loginFailed(input.normalizedEmail);
      await this.deps.store.audit({
        action: 'auth.login',
        outcome: 'FAILED',
        requestId,
        actorUserId: user?.id ?? null,
        metadata: sanitizeAuditMetadata({ reason: 'credentials' })
      });
      throw invalidCredentials();
    }

    if (!verifyBundleSignature(input.deviceBundle)) {
      await this.deps.limiter.loginFailed(input.normalizedEmail);
      await this.deps.store.audit({
        action: 'auth.login',
        outcome: 'FAILED',
        requestId,
        actorUserId: user.id,
        targetType: 'device',
        targetId: input.deviceBundle.deviceId,
        metadata: sanitizeAuditMetadata({ reason: 'bundle_signature' })
      });
      throw invalidCredentials();
    }

    const existing = await this.deps.store.getDevice(input.deviceBundle.deviceId);
    if (existing && (existing.userId !== user.id || existing.status === 'REVOKED')) {
      await this.deps.limiter.loginFailed(input.normalizedEmail);
      await this.deps.store.audit({
        action: 'auth.login',
        outcome: 'DENIED',
        requestId,
        actorUserId: user.id,
        targetType: 'device',
        targetId: input.deviceBundle.deviceId,
        metadata: sanitizeAuditMetadata({ reason: 'device_not_usable' })
      });
      throw invalidCredentials();
    }

    if (existing && existing.currentKey) {
      if (
        existing.currentKey.ed25519Public !== input.deviceBundle.ed25519Public ||
        existing.currentKey.x25519Public !== input.deviceBundle.x25519Public
      ) {
        await this.deps.limiter.loginFailed(input.normalizedEmail);
        throw invalidCredentials();
      }
    }

    const verifyKey = existing?.currentKey?.ed25519Public ?? input.deviceBundle.ed25519Public;
    const proofOk = await this.consumeAndVerifyProof(
      input.proof,
      'login',
      input.deviceBundle.deviceId,
      verifyKey,
      now
    );
    if (!proofOk) {
      await this.deps.limiter.loginFailed(input.normalizedEmail);
      await this.deps.store.audit({
        action: 'auth.login',
        outcome: 'FAILED',
        requestId,
        actorUserId: user.id,
        targetType: 'device',
        targetId: input.deviceBundle.deviceId,
        metadata: sanitizeAuditMetadata({ reason: 'proof' })
      });
      throw invalidCredentials();
    }

    await this.deps.limiter.loginSucceeded(input.normalizedEmail);

    if (existing && existing.status === 'APPROVED') {
      const { session, rawRefresh } = this.buildNewSession(user.id, existing.id, now);
      const created = await this.deps.store.createSession(session, now);
      if (!created) throw invalidCredentials();

      const issued = await this.deps.tokens.issue({
        userId: user.id,
        sessionId: session.id,
        deviceId: existing.id
      });

      await this.deps.store.audit({
        action: 'auth.login',
        outcome: 'ALLOWED',
        requestId,
        actorUserId: user.id,
        actorSessionId: session.id,
        targetType: 'device',
        targetId: existing.id
      });

      return {
        status: 200,
        body: {
          accessToken: issued.token,
          refreshToken: rawRefresh,
          accessExpiresAt: issued.expiresAtMs,
          sessionId: session.id,
          deviceId: existing.id
        }
      };
    }

    const enrollmentId = randomUUID();
    const expiresAt = new Date(now.getTime() + ENROLLMENT_TTL_MS);
    const enrollmentChallenge = {
      id: enrollmentId,
      purpose: 'enroll_pending',
      challengeHash: randomBytes(CHALLENGE_BYTES).toString('hex'),
      userId: user.id,
      deviceId: input.deviceBundle.deviceId,
      expiresAt
    };

    if (!existing) {
      const res = await this.deps.store.createPendingDevice(
        {
          userId: user.id,
          displayName: input.deviceBundle.displayName ?? 'Device',
          key: this.toDeviceKey(input.deviceBundle),
          enrollment: enrollmentChallenge
        },
        now
      );
      if (res === 'device_taken') throw invalidCredentials();
    } else {
      await this.deps.store.renewEnrollment(enrollmentChallenge);
    }

    await this.deps.store.audit({
      action: 'auth.login_pending_device',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: user.id,
      targetType: 'device',
      targetId: input.deviceBundle.deviceId
    });

    return {
      status: 202,
      body: {
        enrollmentId,
        deviceId: input.deviceBundle.deviceId,
        status: 'pending',
        expiresAt: expiresAt.getTime()
      }
    };
  }

  async refresh(ip: string, requestId: string, body: unknown): Promise<AuthTokensWire> {
    await this.deps.limiter.consume([RULES.refreshIp, ip]);
    const input = validateRefreshRequest(body);
    const parsed = parseRefreshToken(input.refreshToken);
    if (!parsed) throw authUnauthorized('Invalid or expired session');

    const lookup = await this.deps.store.findRefresh(parsed.selector);
    if (!lookup) throw authUnauthorized('Invalid or expired session');

    await this.deps.limiter.consume([RULES.refreshFamily, lookup.familyId]);

    if (!sameTokenHash(lookup.tokenHash, parsed.tokenHash)) {
      throw authUnauthorized('Invalid or expired session');
    }

    const now = this.now();
    const nextRefresh = newRefreshToken();
    const child = {
      id: randomUUID(),
      selector: nextRefresh.selector,
      tokenHash: nextRefresh.tokenHash,
      expiresAt: new Date(now.getTime() + REFRESH_IDLE_MS)
    };
    const reuseAudit = {
      action: 'auth.refresh_reuse',
      outcome: 'DENIED' as const,
      requestId,
      metadata: sanitizeAuditMetadata({ familyId: lookup.familyId })
    };

    // If a valid secret of an already-used refresh token is presented (even with a replayed
    // challenge), revoke the entire family and session immediately.
    if (lookup.used) {
      const reused = await this.deps.store.rotateRefresh(parsed.selector, parsed.tokenHash, child, now, reuseAudit);
      if (reused.kind === 'reused') {
        this.deps.disconnector?.disconnectSession(reused.sessionId, 'refresh_reuse');
      }
      throw authUnauthorized('Invalid or expired session');
    }

    const device = await this.deps.store.getDevice(lookup.deviceId);
    if (!device || device.userId !== lookup.userId || device.status !== 'APPROVED' || !device.currentKey) {
      throw authUnauthorized('Invalid or expired session');
    }

    const proofOk = await this.consumeAndVerifyProof(
      input.proof,
      'refresh',
      device.id,
      device.currentKey.ed25519Public,
      now
    );
    if (!proofOk) {
      throw authUnauthorized('Invalid or expired session');
    }

    const rotated = await this.deps.store.rotateRefresh(parsed.selector, parsed.tokenHash, child, now, reuseAudit);
    if (rotated.kind === 'reused') {
      this.deps.disconnector?.disconnectSession(rotated.sessionId, 'refresh_reuse');
      throw authUnauthorized('Invalid or expired session');
    }
    if (rotated.kind !== 'rotated') {
      throw authUnauthorized('Invalid or expired session');
    }

    const issued = await this.deps.tokens.issue({
      userId: rotated.userId,
      sessionId: rotated.sessionId,
      deviceId: rotated.deviceId
    });

    return {
      accessToken: issued.token,
      refreshToken: nextRefresh.token,
      accessExpiresAt: issued.expiresAtMs,
      sessionId: rotated.sessionId,
      deviceId: rotated.deviceId
    };
  }

  async logout(auth: AuthContext, requestId: string): Promise<void> {
    await this.deps.limiter.consume([RULES.logoutSid, auth.sessionId]);
    const now = this.now();
    await this.deps.store.revokeSession(auth.sessionId, 'logout', now);
    this.deps.disconnector?.disconnectSession(auth.sessionId, 'logout');
    await this.deps.store.audit({
      action: 'auth.logout',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'session',
      targetId: auth.sessionId
    });
  }

  async reauth(auth: AuthContext, ip: string, requestId: string, body: unknown): Promise<ReauthWire> {
    await this.deps.limiter.consume([RULES.reauthSid, auth.sessionId]);
    const input = validateReauthRequest(body);

    const user = await this.deps.store.getUser(auth.userId);
    if (!user || user.disabledAt !== null || user.deletedAt !== null) {
      throw authUnauthorized();
    }

    await this.deps.limiter.assertNoLoginDelay(user.normalizedEmail);
    await this.deps.limiter.consume([RULES.loginIp, ip], [RULES.loginEmail, user.normalizedEmail]);

    const passwordOk = await this.deps.hasher.verify(user.passwordHash, input.password);
    if (!passwordOk) {
      await this.deps.limiter.loginFailed(user.normalizedEmail);
      await this.deps.store.audit({
        action: 'auth.reauth',
        outcome: 'FAILED',
        requestId,
        actorUserId: auth.userId,
        actorSessionId: auth.sessionId,
        targetType: 'session',
        targetId: auth.sessionId,
        metadata: sanitizeAuditMetadata({ reason: 'credentials' })
      });
      throw authUnauthorized('Invalid credentials');
    }

    const device = await this.deps.store.getDevice(auth.deviceId);
    if (!device || device.userId !== auth.userId || device.status !== 'APPROVED' || !device.currentKey) {
      throw authUnauthorized();
    }

    const now = this.now();
    const proofOk = await this.consumeAndVerifyProof(
      input.proof,
      'reauth',
      device.id,
      device.currentKey.ed25519Public,
      now
    );
    if (!proofOk) {
      await this.deps.limiter.loginFailed(user.normalizedEmail);
      await this.deps.store.audit({
        action: 'auth.reauth',
        outcome: 'FAILED',
        requestId,
        actorUserId: auth.userId,
        actorSessionId: auth.sessionId,
        targetType: 'session',
        targetId: auth.sessionId,
        metadata: sanitizeAuditMetadata({ reason: 'proof' })
      });
      throw authUnauthorized('Invalid credentials');
    }

    const stillUsable = await this.deps.store.isSessionUsable(auth.sessionId, auth.userId, auth.deviceId, now);
    if (!stillUsable) {
      throw authUnauthorized();
    }

    await this.deps.limiter.loginSucceeded(user.normalizedEmail);
    const issued = await this.deps.tokens.issueReauth({
      userId: auth.userId,
      sessionId: auth.sessionId,
      deviceId: auth.deviceId
    });

    await this.deps.store.audit({
      action: 'auth.reauth',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'session',
      targetId: auth.sessionId
    });

    return { reauthToken: issued.token, expiresAt: issued.expiresAtMs };
  }

  async getMe(auth: AuthContext): Promise<MeProfileWire> {
    await this.deps.limiter.consume([RULES.meUid, auth.userId]);
    const user = await this.deps.store.getUser(auth.userId);
    if (!user || user.disabledAt !== null || user.deletedAt !== null) {
      throw authUnauthorized();
    }
    return this.toMeProfile(user);
  }

  async updateMe(auth: AuthContext, requestId: string, body: unknown): Promise<MeProfileWire> {
    await this.deps.limiter.consume([RULES.mePatchUid, auth.userId]);
    const patch = validateProfilePatch(body);
    const updated = await this.deps.store.updateProfile(auth.userId, patch, this.now());
    if (!updated) throw authUnauthorized();
    await this.deps.store.audit({
      action: 'user.profile_update',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'user',
      targetId: auth.userId
    });
    return this.toMeProfile(updated);
  }

  async changePassword(auth: AuthContext, requestId: string, body: unknown): Promise<void> {
    await this.deps.limiter.consume([RULES.mePasswordUid, auth.userId]);
    const input = validatePasswordChangeRequest(body);
    if (!this.deps.reauth || !(await this.deps.reauth.verify(auth, input.reauthToken))) {
      throw forbidden('REAUTH_REQUIRED', 'Recent re-authentication required');
    }
    const user = await this.deps.store.getUser(auth.userId);
    if (!user || user.disabledAt !== null || user.deletedAt !== null) {
      throw authUnauthorized();
    }
    const currentOk = await this.deps.hasher.verify(user.passwordHash, input.currentPassword);
    if (!currentOk) {
      await this.deps.store.audit({
        action: 'user.password_change',
        outcome: 'FAILED',
        requestId,
        actorUserId: auth.userId,
        actorSessionId: auth.sessionId,
        targetType: 'user',
        targetId: auth.userId,
        metadata: sanitizeAuditMetadata({ reason: 'credentials' })
      });
      throw authUnauthorized('Invalid credentials');
    }

    const newHash = await this.deps.hasher.hash(input.newPassword);
    const now = this.now();
    const res = await this.deps.store.changePassword(auth.userId, auth.sessionId, newHash, now);
    if (!res.changed) throw authUnauthorized();

    for (const sid of res.revokedSessionIds) {
      this.deps.disconnector?.disconnectSession(sid, 'password_changed');
    }
    await this.deps.store.audit({
      action: 'user.password_change',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'user',
      targetId: auth.userId
    });
  }

  async deleteMe(auth: AuthContext, requestId: string, body: unknown): Promise<JobAcceptedWire> {
    await this.deps.limiter.consume([RULES.meDeleteUid, auth.userId]);
    const input = validateDeleteAccountRequest(body);
    if (!this.deps.reauth || !(await this.deps.reauth.verify(auth, input.reauthToken))) {
      throw forbidden('REAUTH_REQUIRED', 'Recent re-authentication required');
    }
    const now = this.now();
    const res = await this.deps.store.deleteAccount(auth.userId, now, {
      action: 'user.account_delete',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'user',
      targetId: auth.userId
    });
    if (res.kind === 'owns_group') {
      throw authConflict('GROUP_OWNER_MUST_TRANSFER', 'Transfer ownership or dissolve your groups first');
    }
    if (res.kind === 'not_found') throw authUnauthorized();

    if (res.previousAvatarKey && this.deps.avatarVolume) {
      await this.deps.avatarVolume.remove(res.previousAvatarKey);
    }
    for (const sid of res.revokedSessionIds) {
      this.deps.disconnector?.disconnectSession(sid, 'account_deleted');
    }
    this.deps.disconnector?.disconnectUser?.(auth.userId, 'account_deleted');
    if (res.inboxEvents.length > 0) {
      this.deps.notifier?.notify(res.inboxEvents);
    }
    return { jobId: randomUUID(), status: 'accepted' };
  }

  async enrollDevice(ip: string, requestId: string, body: unknown): Promise<PendingEnrollmentWire> {
    await this.deps.limiter.consume([RULES.deviceEnrollIp, ip]);
    const input = validateDeviceEnrollRequest(body);
    if (!verifyBundleSignature(input.deviceBundle)) {
      throw authBadRequest('INVALID_SIGNATURE', 'Invalid device bundle signature');
    }
    const now = this.now();
    const tokenInfo = await this.deps.store.consumeEnrollmentToken(input.enrollmentToken, now);
    if (!tokenInfo) {
      throw authUnauthorized('Invalid or expired enrollment token');
    }
    const user = await this.deps.store.getUser(tokenInfo.userId);
    if (!user || user.disabledAt !== null || user.deletedAt !== null) {
      throw authUnauthorized('Invalid or expired enrollment token');
    }
    await this.deps.limiter.consume([RULES.deviceEnrollUid, user.id]);

    if (tokenInfo.deviceId && tokenInfo.deviceId !== input.deviceBundle.deviceId) {
      throw authConflict('DEVICE_MISMATCH', 'Enrollment token does not match device');
    }
    const proofOk = await this.consumeAndVerifyProof(
      input.proof,
      'enroll',
      input.deviceBundle.deviceId,
      input.deviceBundle.ed25519Public,
      now
    );
    if (!proofOk) {
      throw authBadRequest('INVALID_PROOF', 'Invalid or expired challenge proof');
    }

    const existing = await this.deps.store.getDevice(input.deviceBundle.deviceId);
    if (existing) {
      if (existing.userId !== user.id) throw authConflict('DEVICE_TAKEN', 'Device is already registered');
      if (existing.status === 'APPROVED') throw authConflict('DEVICE_ALREADY_APPROVED', 'Device is already approved');
      if (existing.status === 'REVOKED') throw authConflict('DEVICE_REVOKED', 'Device has been revoked');
      if (
        existing.currentKey &&
        (existing.currentKey.ed25519Public !== input.deviceBundle.ed25519Public ||
          existing.currentKey.x25519Public !== input.deviceBundle.x25519Public ||
          existing.currentKey.keyVersion !== input.deviceBundle.keyVersion)
      ) {
        throw authConflict('DEVICE_KEY_MISMATCH', 'Device keys do not match pending device');
      }
    }

    const enrollmentId = randomUUID();
    const expiresAt = new Date(now.getTime() + ENROLLMENT_TTL_MS);
    const challenge = {
      id: enrollmentId,
      purpose: 'enroll_pending',
      challengeHash: randomBytes(CHALLENGE_BYTES).toString('hex'),
      userId: user.id,
      deviceId: input.deviceBundle.deviceId,
      expiresAt
    };

    if (!existing) {
      const created = await this.deps.store.createPendingDevice(
        {
          userId: user.id,
          displayName: input.deviceBundle.displayName ?? 'Device',
          key: this.toDeviceKey(input.deviceBundle),
          enrollment: challenge
        },
        now
      );
      if (created === 'device_taken') throw authConflict('DEVICE_TAKEN', 'Device is already registered');
    } else {
      await this.deps.store.renewEnrollment(challenge);
    }

    await this.deps.store.audit({
      action: 'device.enroll',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: user.id,
      targetType: 'device',
      targetId: input.deviceBundle.deviceId
    });

    return {
      enrollmentId,
      deviceId: input.deviceBundle.deviceId,
      status: 'pending',
      expiresAt: expiresAt.getTime()
    };
  }

  async setMyAvatar(auth: AuthContext, requestId: string, contentType: unknown, body: unknown): Promise<void> {
    await this.deps.limiter.consume([RULES.meAvatarPutUid, auth.userId]);
    const mime = parseAvatarContentType(contentType);
    if (!mime) {
      throw authBadRequest('INVALID_IMAGE_TYPE', 'Content-Type must be image/jpeg or image/png');
    }
    const bytes = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
    if (bytes.length > MAX_AVATAR_BYTES) {
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Avatar exceeds 512 KiB limit');
    }
    if (!matchesImageMagic(mime, bytes)) {
      throw authBadRequest('INVALID_IMAGE_FORMAT', 'Image bytes do not match Content-Type');
    }
    const volume = this.deps.avatarVolume;
    if (!volume) throw new Error('AvatarVolume not configured');

    const objectKey = await volume.save(bytes);
    const updated = await this.deps.store.setUserAvatar(auth.userId, objectKey, mime, this.now());
    if (!updated.ok) {
      await volume.remove(objectKey);
      throw authUnauthorized();
    }
    if (updated.previousObjectKey) {
      await volume.remove(updated.previousObjectKey);
    }
    await this.deps.store.audit({
      action: 'user.avatar_update',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'user',
      targetId: auth.userId
    });
  }

  async deleteMyAvatar(auth: AuthContext, requestId: string): Promise<void> {
    await this.deps.limiter.consume([RULES.meAvatarDeleteUid, auth.userId]);
    const cleared = await this.deps.store.clearUserAvatar(auth.userId, this.now());
    if (!cleared.ok) throw authUnauthorized();
    if (cleared.previousObjectKey && this.deps.avatarVolume) {
      await this.deps.avatarVolume.remove(cleared.previousObjectKey);
    }
    await this.deps.store.audit({
      action: 'user.avatar_delete',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'user',
      targetId: auth.userId
    });
  }

  async getUserAvatar(
    auth: AuthContext,
    userIdParam: string
  ): Promise<{ stream: ReadStream; size: number; mime: AvatarMime }> {
    await this.deps.limiter.consume([RULES.userAvatarGetUid, auth.userId]);
    const targetUserId = pathUuid(userIdParam);
    if (targetUserId !== auth.userId) {
      const allowed = this.deps.canViewAvatar ? await this.deps.canViewAvatar(auth.userId, targetUserId) : false;
      if (!allowed) throw notFound();
    }
    const meta = await this.deps.store.getUserAvatarMeta(targetUserId);
    if (!meta || !this.deps.avatarVolume) throw notFound();
    const opened = await this.deps.avatarVolume.open(meta.objectKey);
    if (!opened) throw notFound();
    return { stream: opened.stream, size: opened.size, mime: meta.mime };
  }

  private toMeProfile(user: UserRecord): MeProfileWire {
    return {
      id: user.id,
      displayName: user.displayName,
      about: user.about,
      createdAt: user.createdAt.getTime(),
      globalRole: user.globalRole === 'ADMIN' ? 'admin' : 'user'
    };
  }

  private async consumeAndVerifyProof(
    proof: ValidatedDeviceProof,
    purpose: AuthPurpose,
    deviceId: string,
    ed25519Public: string,
    now: Date
  ): Promise<boolean> {
    const challengeHex = await this.deps.store.consumeChallenge(proof.challengeId, purpose, now);
    if (!challengeHex) return false;
    return verifyAuthProof(ed25519Public, proof.signature, {
      challengeId: proof.challengeId,
      challenge: challengeFromHex(challengeHex),
      purpose,
      deviceId
    });
  }

  private toDeviceKey(bundle: ValidatedDeviceBundle) {
    return {
      deviceId: bundle.deviceId,
      keyVersion: bundle.keyVersion,
      x25519Public: bundle.x25519Public,
      ed25519Public: bundle.ed25519Public,
      bundleSignature: bundle.bundleSignature
    };
  }

  private buildNewSession(userId: string, deviceId: string, now: Date): { session: NewSession; rawRefresh: string } {
    const sessionId = randomUUID();
    const familyId = randomUUID();
    const refresh = newRefreshToken();
    const sessionExpiresAt = new Date(now.getTime() + SESSION_MAX_MS);
    const refreshExpiresAt = new Date(Math.min(now.getTime() + REFRESH_IDLE_MS, sessionExpiresAt.getTime()));
    return {
      session: {
        id: sessionId,
        familyId,
        userId,
        deviceId,
        expiresAt: sessionExpiresAt,
        refresh: {
          id: randomUUID(),
          selector: refresh.selector,
          tokenHash: refresh.tokenHash,
          expiresAt: refreshExpiresAt
        }
      },
      rawRefresh: refresh.token
    };
  }
}
