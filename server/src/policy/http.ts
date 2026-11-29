/*
 * Shared Fastify plumbing of the access routes: Bearer authentication before the body is read,
 * a small JSON parser that tolerates an empty body, and the contract error envelope.
 */
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiError, unauthorized } from '../messages/errors.js';
import type { AccessTokenVerifier, AuthContext } from '../messages/ports.js';
import { RateLimitedError } from '../rate-limit/limiter.js';

const BEARER_RE = /^Bearer ([A-Za-z0-9._~+/=-]{20,4096})$/;
const BODY_LIMIT = 8 * 1024;

export type AuthOf = (request: FastifyRequest) => AuthContext;

export function installAccessHttp(scope: FastifyInstance, tokens: AccessTokenVerifier): AuthOf {
  const contexts = new WeakMap<FastifyRequest, AuthContext>();

  scope.removeContentTypeParser('application/json');
  scope.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: BODY_LIMIT }, (_request, body, done) => {
    const text = body as string;
    if (text.length === 0) {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new ApiError(400, 'BAD_REQUEST', 'Malformed JSON'), undefined);
    }
  });

  scope.addHook('onRequest', async (request) => {
    const header = request.headers.authorization;
    const match = typeof header === 'string' ? BEARER_RE.exec(header) : null;
    const ctx = match?.[1] ? await tokens.verifyAccessToken(match[1]) : null;
    if (!ctx) throw unauthorized();
    contexts.set(request, ctx);
  });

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
      return reply.status(error.statusCode).send({ code: error.code, message: error.message, requestId: request.id });
    }
    const statusCode = 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : 500;
    if (statusCode === 413) {
      return reply.status(413).send({ code: 'PAYLOAD_TOO_LARGE', message: 'Payload too large', requestId: request.id });
    }
    if (statusCode >= 400 && statusCode < 500) {
      return reply.status(statusCode).send({ code: 'BAD_REQUEST', message: 'Invalid request', requestId: request.id });
    }
    request.log.error({ errName: error.name }, 'access request failed');
    return reply.status(500).send({ code: 'INTERNAL_ERROR', message: 'Internal server error', requestId: request.id });
  });

  return (request) => {
    const ctx = contexts.get(request);
    if (!ctx) throw unauthorized();
    return ctx;
  };
}

export function queryString(request: FastifyRequest, name: string): string | undefined {
  const value = (request.query as Record<string, unknown> | undefined)?.[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ApiError(400, 'BAD_REQUEST', `${name} must be a single value`);
  return value;
}
