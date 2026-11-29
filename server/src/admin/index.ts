import type { FastifyInstance } from 'fastify';
import type { AuthStore } from '../auth/store.js';
import type { ReauthVerifier } from '../groups/service.js';
import type { AccessTokenVerifier } from '../messages/ports.js';
import type { RateLimiter } from '../rate-limit/limiter.js';
import type { SessionDisconnector } from '../sessions/socket-registry.js';
import { adminRoutes } from './routes.js';
import { AdminService } from './service.js';

export interface RegisterAdminDeps {
  tokens: AccessTokenVerifier;
  store: AuthStore;
  reauth: ReauthVerifier;
  limiter?: RateLimiter;
  disconnector?: SessionDisconnector;
  now?: () => Date;
}

export function registerAdmin(app: FastifyInstance, deps: RegisterAdminDeps): AdminService {
  const service = new AdminService({
    store: deps.store,
    reauth: deps.reauth,
    ...(deps.limiter ? { limiter: deps.limiter } : {}),
    ...(deps.disconnector ? { disconnector: deps.disconnector } : {}),
    ...(deps.now ? { now: deps.now } : {})
  });
  void app.register(async (scope) => adminRoutes(scope, { service, tokens: deps.tokens }), { prefix: '/v1' });
  return service;
}

export { AdminService, AUDIT_PAGE_SIZE, type AdminServiceDeps, type AuditEventWire, type AuditPageWire } from './service.js';
export { adminRoutes, type AdminRouteDeps } from './routes.js';
