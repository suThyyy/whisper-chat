/*
 * Token buckets persisted in RateBucket (one atomic transaction per take) plus progressive
 * login delays. Keys are HMAC'd before storage, so neither IPs nor emails are kept in clear.
 * Nothing locks permanently: buckets refill and delays expire.
 */
import { createHmac } from 'node:crypto';

export interface BucketRule {
  name: string;
  capacity: number;
  windowSeconds: number;
}

export interface TakeResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface RateLimitStore {
  take(keyHash: string, capacity: number, refillPerSec: number, now: Date): Promise<TakeResult>;
  /** Seconds left on a progressive delay, 0 if none. */
  delayRemaining(keyHash: string, now: Date): Promise<number>;
  /** Count one more consecutive failure and start the matching delay. */
  recordFailure(keyHash: string, now: Date, delaysSeconds: readonly number[], resetAfterSeconds: number): Promise<number>;
  clearFailures(keyHash: string): Promise<void>;
}

/** Plan section 6 table (demo configuration). */
export const RULES = {
  challengeIp: { name: 'auth.challenge.ip', capacity: 20, windowSeconds: 60 },
  registerIp: { name: 'auth.register.ip', capacity: 3, windowSeconds: 3600 },
  loginIp: { name: 'auth.login.ip', capacity: 10, windowSeconds: 600 },
  loginEmail: { name: 'auth.login.email', capacity: 5, windowSeconds: 900 },
  refreshIp: { name: 'auth.refresh.ip', capacity: 30, windowSeconds: 300 },
  refreshFamily: { name: 'auth.refresh.family', capacity: 10, windowSeconds: 60 },
  logoutSid: { name: 'auth.logout.sid', capacity: 10, windowSeconds: 60 },
  reauthSid: { name: 'auth.reauth.sid', capacity: 10, windowSeconds: 60 },
  meUid: { name: 'me.get.uid', capacity: 60, windowSeconds: 60 },
  mePatchUid: { name: 'me.patch.uid', capacity: 10, windowSeconds: 60 },
  mePasswordUid: { name: 'me.password.uid', capacity: 3, windowSeconds: 3600 },
  meDeleteUid: { name: 'me.delete.uid', capacity: 3, windowSeconds: 3600 },
  meAvatarPutUid: { name: 'me.avatar.put.uid', capacity: 10, windowSeconds: 3600 },
  meAvatarDeleteUid: { name: 'me.avatar.delete.uid', capacity: 10, windowSeconds: 3600 },
  userAvatarGetUid: { name: 'users.avatar.get.uid', capacity: 60, windowSeconds: 60 },
  devicesListUid: { name: 'devices.list.uid', capacity: 30, windowSeconds: 60 },
  deviceEnrollIp: { name: 'devices.enroll.ip', capacity: 5, windowSeconds: 3600 },
  deviceEnrollUid: { name: 'devices.enroll.uid', capacity: 5, windowSeconds: 3600 },
  deviceApproveUid: { name: 'devices.approve.uid', capacity: 5, windowSeconds: 3600 },
  securityEventDevice: { name: 'security_events.post.device', capacity: 5, windowSeconds: 3600 },
  sessionsListUid: { name: 'sessions.list.uid', capacity: 30, windowSeconds: 60 },
  sessionRevokeUid: { name: 'sessions.revoke.uid', capacity: 10, windowSeconds: 60 },
  deviceRevokeUid: { name: 'devices.revoke.uid', capacity: 5, windowSeconds: 3600 },
  pushTokenDevice: { name: 'devices.push_token.device', capacity: 10, windowSeconds: 3600 },
  usersSearchUid: { name: 'users.search.uid', capacity: 20, windowSeconds: 60 },
  usersSearchIp: { name: 'users.search.ip', capacity: 60, windowSeconds: 60 },
  friendsListUid: { name: 'friends.list.uid', capacity: 30, windowSeconds: 60 },
  friendRequestsListUid: { name: 'friend_requests.list.uid', capacity: 30, windowSeconds: 60 },
  friendRequestCreateUid: { name: 'friend_requests.create.uid', capacity: 10, windowSeconds: 3600 },
  friendRequestPair: { name: 'friend_requests.create.pair', capacity: 3, windowSeconds: 86400 },
  friendMutateUid: { name: 'friends.mutate.uid', capacity: 20, windowSeconds: 60 },
  blocksListUid: { name: 'blocks.list.uid', capacity: 30, windowSeconds: 60 },
  blocksMutateUid: { name: 'blocks.mutate.uid', capacity: 10, windowSeconds: 60 },
  directChatCreateUid: { name: 'chats.direct.create.uid', capacity: 10, windowSeconds: 60 },
  chatsListUid: { name: 'chats.list.uid', capacity: 60, windowSeconds: 60 },
  chatRosterUid: { name: 'chats.roster.uid', capacity: 60, windowSeconds: 60 },
  groupCreateUid: { name: 'groups.create.uid', capacity: 5, windowSeconds: 3600 },
  groupRenameChat: { name: 'groups.rename.chat', capacity: 10, windowSeconds: 60 },
  groupInviteCreateChat: { name: 'groups.invites.create.chat', capacity: 20, windowSeconds: 3600 },
  groupInvitesListUid: { name: 'group_invites.list.uid', capacity: 30, windowSeconds: 60 },
  groupInviteRespondUid: { name: 'group_invites.respond.uid', capacity: 20, windowSeconds: 60 },
  groupMembersListUid: { name: 'groups.members.list.uid', capacity: 60, windowSeconds: 60 },
  groupMembershipChat: { name: 'groups.membership.chat', capacity: 10, windowSeconds: 60 },
  groupSensitiveChat: { name: 'groups.sensitive.chat', capacity: 5, windowSeconds: 60 },
  presenceDevice: { name: 'presence.get.device', capacity: 30, windowSeconds: 60 },
  adminAudit: { name: 'admin.audit.uid', capacity: 30, windowSeconds: 60 },
  adminDisable: { name: 'admin.disable.uid', capacity: 5, windowSeconds: 60 }
} as const satisfies Record<string, BucketRule>;

export const LOGIN_DELAYS_SECONDS = [1, 2, 4, 8, 16, 30] as const;
const LOGIN_FAILURE_RESET_SECONDS = 900;

export class RateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('rate limited');
    this.name = 'RateLimitedError';
  }
}

export class RateLimiter {
  constructor(
    private readonly store: RateLimitStore,
    private readonly hmacKey: Uint8Array,
    private readonly now: () => Date = () => new Date()
  ) {}

  keyHash(name: string, value: string): string {
    return createHmac('sha256', this.hmacKey).update(name).update('\u0000').update(value).digest('hex');
  }

  /** Takes one token from every bucket; throws RateLimitedError with the largest wait. */
  async consume(...buckets: Array<[BucketRule, string]>): Promise<void> {
    let wait = 0;
    for (const [rule, value] of buckets) {
      const result = await this.store.take(this.keyHash(rule.name, value), rule.capacity, rule.capacity / rule.windowSeconds, this.now());
      if (!result.allowed) wait = Math.max(wait, result.retryAfterSeconds);
    }
    if (wait > 0) throw new RateLimitedError(wait);
  }

  async assertNoLoginDelay(normalizedEmail: string): Promise<void> {
    const wait = await this.store.delayRemaining(this.keyHash('auth.login.delay', normalizedEmail), this.now());
    if (wait > 0) throw new RateLimitedError(wait);
  }

  /** Returns the delay (seconds) now in force for this email. */
  async loginFailed(normalizedEmail: string): Promise<number> {
    return this.store.recordFailure(this.keyHash('auth.login.delay', normalizedEmail), this.now(), LOGIN_DELAYS_SECONDS, LOGIN_FAILURE_RESET_SECONDS);
  }

  loginSucceeded(normalizedEmail: string): Promise<void> {
    return this.store.clearFailures(this.keyHash('auth.login.delay', normalizedEmail));
  }
}

/** Pure token-bucket step shared by both stores. */
export function bucketStep(
  state: { tokens: number; updatedAt: Date } | null,
  capacity: number,
  refillPerSec: number,
  now: Date
): { tokens: number; result: TakeResult } {
  const elapsed = state ? Math.max(0, (now.getTime() - state.updatedAt.getTime()) / 1000) : 0;
  const available = state ? Math.min(capacity, state.tokens + elapsed * refillPerSec) : capacity;
  if (available >= 1) return { tokens: available - 1, result: { allowed: true, retryAfterSeconds: 0 } };
  const retryAfterSeconds = Math.max(1, Math.ceil((1 - available) / refillPerSec));
  return { tokens: available, result: { allowed: false, retryAfterSeconds } };
}

export function delayFor(failures: number, delaysSeconds: readonly number[]): number {
  if (failures <= 0 || delaysSeconds.length === 0) return 0;
  return delaysSeconds[Math.min(failures, delaysSeconds.length) - 1] ?? 0;
}
