import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authBadRequest, authUnauthorized } from '../auth/errors.js';
import { extractBearer, installAuthJsonAndErrors } from '../auth/routes.js';
import type { AuthService } from '../auth/service.js';
import type { AccessTokenVerifier, AuthContext } from '../messages/ports.js';
import { MAX_AVATAR_BYTES } from './avatar-volume.js';

export interface UserRouteDeps {
  service: AuthService;
  tokens: AccessTokenVerifier;
}

async function requireAuth(request: FastifyRequest, tokens: AccessTokenVerifier): Promise<AuthContext> {
  const token = extractBearer(request);
  const auth = token ? await tokens.verifyAccessToken(token) : null;
  if (!auth) throw authUnauthorized();
  return auth;
}

export async function userRoutes(scope: FastifyInstance, deps: UserRouteDeps): Promise<void> {
  installAuthJsonAndErrors(scope);

  scope.get('/me', async (request) => {
    const auth = await requireAuth(request, deps.tokens);
    return deps.service.getMe(auth);
  });

  scope.patch('/me', async (request) => {
    const auth = await requireAuth(request, deps.tokens);
    return deps.service.updateMe(auth, request.id, request.body);
  });

  scope.post('/me/password', async (request, reply) => {
    const auth = await requireAuth(request, deps.tokens);
    await deps.service.changePassword(auth, request.id, request.body);
    return reply.status(204).send();
  });

  scope.post('/me/delete', async (request, reply) => {
    const auth = await requireAuth(request, deps.tokens);
    const result = await deps.service.deleteMe(auth, request.id, request.body);
    return reply.status(202).send(result);
  });

  scope.delete('/me/avatar', async (request, reply) => {
    const auth = await requireAuth(request, deps.tokens);
    await deps.service.deleteMyAvatar(auth, request.id);
    return reply.status(204).send();
  });

  scope.get<{ Params: { userId: string } }>('/users/:userId/avatar', async (request, reply) => {
    const auth = await requireAuth(request, deps.tokens);
    const avatar = await deps.service.getUserAvatar(auth, request.params.userId);
    return reply
      .status(200)
      .header('content-type', avatar.mime)
      .header('content-length', String(avatar.size))
      .header('cache-control', 'private')
      .header('x-content-type-options', 'nosniff')
      .send(avatar.stream);
  });

  // Binary avatar upload scope: authenticate before reading body, enforce 512 KiB and image MIME.
  await scope.register(async (avatarScope) => {
    const contexts = new WeakMap<FastifyRequest, AuthContext>();
    avatarScope.removeAllContentTypeParsers();
    avatarScope.addContentTypeParser(
      ['image/jpeg', 'image/png'],
      { parseAs: 'buffer', bodyLimit: MAX_AVATAR_BYTES },
      (_request, body, done) => done(null, body)
    );
    avatarScope.addContentTypeParser('*', (_request, _payload, done) => {
      done(authBadRequest('INVALID_IMAGE_TYPE', 'Content-Type must be image/jpeg or image/png'), undefined);
    });
    avatarScope.addHook('onRequest', async (request) => {
      contexts.set(request, await requireAuth(request, deps.tokens));
    });

    avatarScope.put('/me/avatar', { bodyLimit: MAX_AVATAR_BYTES }, async (request, reply) => {
      const auth = contexts.get(request);
      if (!auth) throw authUnauthorized();
      await deps.service.setMyAvatar(auth, request.id, request.headers['content-type'], request.body);
      return reply.status(204).send();
    });
  });
}
