import type { FastifyInstance } from 'fastify';
import { extractBearer, installAuthJsonAndErrors } from '../auth/routes.js';
import { authUnauthorized } from '../auth/errors.js';
import type { AuthService } from '../auth/service.js';
import type { AccessTokenVerifier } from '../messages/ports.js';

export interface UserRouteDeps {
  service: AuthService;
  tokens: AccessTokenVerifier;
}

export async function userRoutes(scope: FastifyInstance, deps: UserRouteDeps): Promise<void> {
  installAuthJsonAndErrors(scope);

  scope.get('/me', async (request) => {
    const token = extractBearer(request);
    const auth = token ? await deps.tokens.verifyAccessToken(token) : null;
    if (!auth) throw authUnauthorized();
    return deps.service.getMe(auth);
  });
}
