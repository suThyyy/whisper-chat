import type { FastifyInstance } from 'fastify';
import type { Server as SocketServer } from 'socket.io';
import type { AccessStore } from '../chats/store.js';
import type { AccessTokenVerifier } from '../messages/ports.js';
import type { RateLimiter } from '../rate-limit/limiter.js';
import { presenceRoutes } from './routes.js';
import { PresenceService } from './service.js';

export interface RegisterPresenceDeps {
  io: SocketServer;
  tokens: AccessTokenVerifier;
  store: AccessStore;
  limiter?: RateLimiter;
  graceMs?: number;
  now?: () => Date;
}

export function registerPresence(app: FastifyInstance, deps: RegisterPresenceDeps): PresenceService {
  const service = new PresenceService({
    io: deps.io,
    store: deps.store,
    ...(deps.limiter ? { limiter: deps.limiter } : {}),
    ...(deps.graceMs !== undefined ? { graceMs: deps.graceMs } : {}),
    ...(deps.now ? { now: deps.now } : {})
  });
  void app.register(async (scope) => presenceRoutes(scope, { service, tokens: deps.tokens }), { prefix: '/v1' });
  return service;
}

export { MAX_PRESENCE_QUERY_IDS, PRESENCE_GRACE_MS, PresenceService, type PresenceWire } from './service.js';
export { presenceRoutes, type PresenceRouteDeps } from './routes.js';
