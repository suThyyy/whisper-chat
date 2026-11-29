import type { FastifyInstance } from 'fastify';
import type { AccessTokenVerifier } from '../messages/ports.js';
import { installAccessHttp, queryString } from '../policy/http.js';
import type { AdminService } from './service.js';

export interface AdminRouteDeps {
  service: AdminService;
  tokens: AccessTokenVerifier;
}

export async function adminRoutes(scope: FastifyInstance, deps: AdminRouteDeps): Promise<void> {
  const authOf = installAccessHttp(scope, deps.tokens);

  scope.get('/admin/audit', async (request) =>
    deps.service.listAudit(authOf(request), queryString(request, 'cursor'), request.id)
  );

  scope.post<{ Params: { userId: string } }>('/admin/users/:userId/disable', async (request, reply) => {
    await deps.service.disableUser(authOf(request), request.params.userId, request.body, request.id);
    return reply.status(204).send();
  });
}
