import { sanitizeAuditMetadata } from '../audit/index.js';
import type { AuthStore } from '../auth/store.js';
import { parseChatCursor } from '../chats/store.js';
import type { ReauthVerifier } from '../groups/service.js';
import type { AuthContext } from '../messages/ports.js';
import { badRequest, exactBody, forbidden, notFound, pathUuid } from '../policy/index.js';
import { RULES, type RateLimiter } from '../rate-limit/limiter.js';
import type { SessionDisconnector } from '../sessions/socket-registry.js';

export const AUDIT_PAGE_SIZE = 50;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export interface AuditEventWire {
  id: string;
  actorUserId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  outcome: 'allowed' | 'denied' | 'failed';
  createdAt: number;
  requestId: string;
}

export interface AuditPageWire {
  items: AuditEventWire[];
  nextCursor: string | null;
}

export interface AdminServiceDeps {
  store: AuthStore;
  reauth: ReauthVerifier;
  limiter?: RateLimiter;
  disconnector?: SessionDisconnector;
  now?: () => Date;
}

export class AdminService {
  private readonly now: () => Date;

  constructor(private readonly deps: AdminServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private async assertDbAdmin(auth: AuthContext, action: string, requestId: string): Promise<void> {
    const actor = await this.deps.store.getUser(auth.userId);
    if (!actor || actor.disabledAt !== null || actor.deletedAt !== null || actor.globalRole !== 'ADMIN') {
      await this.deps.store.audit({
        action,
        outcome: 'DENIED',
        requestId,
        actorUserId: auth.userId,
        actorSessionId: auth.sessionId,
        metadata: sanitizeAuditMetadata({ reason: 'not_admin' })
      });
      throw forbidden('FORBIDDEN', 'Admin role required');
    }
  }

  async listAudit(auth: AuthContext, cursorParam: string | undefined, requestId: string): Promise<AuditPageWire> {
    await this.assertDbAdmin(auth, 'admin.audit_read', requestId);
    if (this.deps.limiter) {
      await this.deps.limiter.consume([RULES.adminAudit, auth.userId]);
    }
    let cursor: { ms: number; id: string } | null = null;
    if (cursorParam !== undefined) {
      if (cursorParam.length > 512) throw badRequest('INVALID_CURSOR', 'Invalid cursor');
      cursor = parseChatCursor(cursorParam);
      if (!cursor) throw badRequest('INVALID_CURSOR', 'Invalid cursor');
    }
    const page = await this.deps.store.listAuditEvents(AUDIT_PAGE_SIZE, cursor);
    return {
      items: page.items.map((e) => ({
        id: e.id,
        actorUserId: e.actorUserId,
        action: e.action,
        targetType: e.targetType,
        targetId: e.targetId,
        outcome: e.outcome.toLowerCase() as AuditEventWire['outcome'],
        createdAt: e.createdAt.getTime(),
        requestId: e.requestId
      })),
      nextCursor: page.nextCursor
    };
  }

  async disableUser(auth: AuthContext, targetUserIdParam: string, body: unknown, requestId: string): Promise<void> {
    await this.assertDbAdmin(auth, 'admin.user_disable', requestId);
    if (this.deps.limiter) {
      await this.deps.limiter.consume([RULES.adminDisable, auth.userId]);
    }
    const targetUserId = pathUuid(targetUserIdParam);
    const fields = exactBody(body, ['reason', 'reauthToken']);
    if (typeof fields.reason !== 'string' || CONTROL_CHAR_RE.test(fields.reason)) {
      throw badRequest('BAD_REQUEST', 'reason must be a valid string');
    }
    const reason = fields.reason.trim();
    if (reason.length < 3 || reason.length > 300) {
      throw badRequest('BAD_REQUEST', 'reason must be 3..300 characters');
    }
    if (typeof fields.reauthToken !== 'string' || fields.reauthToken.length < 20 || fields.reauthToken.length > 2048) {
      throw badRequest('BAD_REQUEST', 'Invalid reauthToken');
    }

    const reauthOk = await this.deps.reauth.verify(auth, fields.reauthToken);
    if (!reauthOk) {
      throw forbidden('REAUTH_REQUIRED', 'Recent re-authentication required');
    }

    const now = this.now();
    const result = await this.deps.store.disableUser(targetUserId, 'user_disabled', now, {
      action: 'admin.user_disable',
      outcome: 'ALLOWED',
      requestId,
      actorUserId: auth.userId,
      actorSessionId: auth.sessionId,
      targetType: 'user',
      targetId: targetUserId,
      metadata: sanitizeAuditMetadata({ reason })
    });

    if (result.kind === 'not_found') throw notFound();
    if (result.kind === 'sole_admin') {
      throw forbidden('SOLE_ADMIN', 'Cannot disable the sole active admin');
    }

    for (const sid of result.revokedSessionIds) {
      this.deps.disconnector?.disconnectSession(sid, 'user_disabled');
    }
    this.deps.disconnector?.disconnectUser?.(targetUserId, 'user_disabled');
  }
}
