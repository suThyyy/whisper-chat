import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { FormatError, parseStrictJson } from '../crypto-verification/index.js';
import type { AccessTokenVerifier, AuthContext } from '../messages/ports.js';
import { RateLimitedError } from '../rate-limit/limiter.js';
import { ApiError, authBadRequest, authUnauthorized } from './errors.js';
import type { AuthService } from './service.js';

export const MAX_AUTH_BODY_BYTES = 16 * 1024;
const BEARER_RE = /^Bearer ([A-Za-z0-9._~+/=-]{20,4096})$/;

export interface AuthRouteDeps {
  service: AuthService;
  tokens: AccessTokenVerifier;
}

export function extractBearer(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  const match = typeof header === 'string' ? BEARER_RE.exec(header) : null;
  return match?.[1] ?? null;
}

export function installAuthJsonAndErrors(scope: FastifyInstance): void {
  scope.removeContentTypeParser('application/json');
  scope.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: MAX_AUTH_BODY_BYTES },
    (_request, body, done) => {
      try {
        done(null, parseStrictJson(body as string, MAX_AUTH_BODY_BYTES));
      } catch (error) {
        done(error instanceof FormatError ? authBadRequest('BAD_REQUEST', 'Malformed JSON') : (error as Error), undefined);
      }
    }
  );

  scope.setErrorHandler((error: FastifyError | ApiError | RateLimitedError, request, reply: FastifyReply) => {
    if (error instanceof RateLimitedError) {
      return reply
        .status(429)
        .header('retry-after', String(error.retryAfterSeconds))
        .send({
          code: 'RATE_LIMITED',
          message: 'Too many requests',
          requestId: request.id,
          retryAfterSeconds: error.retryAfterSeconds
        });
    }
    if (error instanceof ApiError) {
      return reply.status(error.statusCode).send({
        code: error.code,
        message: error.message,
        requestId: request.id
      });
    }
    const statusCode = 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : 500;
    if (statusCode === 413) {
      return reply.status(413).send({
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Payload too large',
        requestId: request.id
      });
    }
    if (statusCode >= 400 && statusCode < 500) {
      return reply.status(statusCode).send({
        code: 'BAD_REQUEST',
        message: 'Invalid request',
        requestId: request.id
      });
    }
    request.log.error({ errName: error.name }, 'auth request failed');
    return reply.status(500).send({
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
      requestId: request.id
    });
  });
}

export async function authRoutes(scope: FastifyInstance, deps: AuthRouteDeps): Promise<void> {
  installAuthJsonAndErrors(scope);

  scope.post('/auth/challenge', { bodyLimit: MAX_AUTH_BODY_BYTES }, async (request, reply) => {
    const result = await deps.service.createChallenge(request.ip, request.body);
    return reply.status(201).send(result);
  });

  scope.post('/auth/register', { bodyLimit: MAX_AUTH_BODY_BYTES }, async (request, reply) => {
    const result = await deps.service.register(request.ip, request.id, request.body);
    return reply.status(201).send(result);
  });

  scope.post('/auth/login', { bodyLimit: MAX_AUTH_BODY_BYTES }, async (request, reply) => {
    const result = await deps.service.login(request.ip, request.id, request.body);
    return reply.status(result.status).send(result.body);
  });

  scope.post('/auth/refresh', { bodyLimit: MAX_AUTH_BODY_BYTES }, async (request, reply) => {
    const result = await deps.service.refresh(request.ip, request.id, request.body);
    return reply.status(200).send(result);
  });

  scope.post('/auth/logout', async (request, reply) => {
    const token = extractBearer(request);
    const auth: AuthContext | null = token ? await deps.tokens.verifyAccessToken(token) : null;
    if (!auth) throw authUnauthorized();
    await deps.service.logout(auth, request.id);
    return reply.status(204).send();
  });

  scope.post('/auth/reauth', { bodyLimit: MAX_AUTH_BODY_BYTES }, async (request, reply) => {
    const token = extractBearer(request);
    const auth: AuthContext | null = token ? await deps.tokens.verifyAccessToken(token) : null;
    if (!auth) throw authUnauthorized();
    const result = await deps.service.reauth(auth, request.ip, request.id, request.body);
    return reply.status(200).send(result);
  });

  scope.post('/devices/enroll', { bodyLimit: MAX_AUTH_BODY_BYTES }, async (request, reply) => {
    const result = await deps.service.enrollDevice(request.ip, request.id, request.body);
    return reply.status(202).send(result);
  });
}
