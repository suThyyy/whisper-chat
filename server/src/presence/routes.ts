import type { FastifyInstance } from 'fastify';
import type { AccessTokenVerifier } from '../messages/ports.js';
import { installAccessHttp, queryString } from '../policy/http.js';
import type { PresenceService } from './service.js';

export interface PresenceRouteDeps {
  service: PresenceService;
  tokens: AccessTokenVerifier;
}

export async function presenceRoutes(scope: FastifyInstance, deps: PresenceRouteDeps): Promise<void> {
  const authOf = installAccessHttp(scope, deps.tokens);

  scope.get('/presence', async (request) =>
    deps.service.query(authOf(request), queryString(request, 'userIds'))
  );
}
