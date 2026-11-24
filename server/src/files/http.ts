/*
 * Shared guards for the file and control route scopes: Bearer authentication before the body is
 * read, a strict small JSON parser and the contract error shape {code,message,requestId}.
 * Mirrors messages/routes.ts, which belongs to another module and is not reused directly.
 */
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { FormatError, parseStrictJson } from '../crypto-verification/index.js';
import { ApiError, badRequest, unauthorized } from '../messages/errors.js';
import type { AccessTokenVerifier, AuthContext } from '../messages/ports.js';

const BEARER_RE = /^Bearer ([A-Za-z0-9._~+/=-]{20,4096})$/;
export const MAX_CONTROL_JSON_BYTES = 4 * 1024;

export class RateLimitError extends ApiError {
  constructor(
    message: string,
    readonly retryAfterSeconds: number
  ) {
    super(429, 'RATE_LIMITED', message);
  }
}

export const payloadTooLarge = (code: string, message: string): ApiError => new ApiError(413, code, message);
export const forbidden = (code: string, message: string): ApiError => new ApiError(403, code, message);

/** Installs auth + error handling on an encapsulated scope; returns the per-request auth accessor. */
export function installGuards(scope: FastifyInstance, tokens: AccessTokenVerifier): (request: FastifyRequest) => AuthContext {
  const contexts = new WeakMap<FastifyRequest, AuthContext>();

  scope.removeContentTypeParser('application/json');
  scope.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: MAX_CONTROL_JSON_BYTES },
    (_request, body, done) => {
      try {
        done(null, parseStrictJson(body as string, MAX_CONTROL_JSON_BYTES));
      } catch (error) {
        done(error instanceof FormatError ? badRequest('BAD_REQUEST', 'Malformed JSON') : (error as Error), undefined);
      }
    }
  );

  scope.addHook('onRequest', async (request) => {
    const header = request.headers.authorization;
    const match = typeof header === 'string' ? BEARER_RE.exec(header) : null;
    const ctx = match?.[1] ? await tokens.verifyAccessToken(match[1]) : null;
    if (!ctx) throw unauthorized();
    contexts.set(request, ctx);
  });

  scope.setErrorHandler((error: FastifyError | ApiError, request, reply: FastifyReply) => {
    if (error instanceof RateLimitError) {
      return reply
        .status(429)
        .header('retry-after', String(error.retryAfterSeconds))
        .send({ code: error.code, message: error.message, requestId: request.id, retryAfterSeconds: error.retryAfterSeconds });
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
    request.log.error({ errName: error.name }, 'file/control request failed');
    return reply.status(500).send({ code: 'INTERNAL_ERROR', message: 'Internal server error', requestId: request.id });
  });

  return (request) => {
    const ctx = contexts.get(request);
    if (!ctx) throw unauthorized();
    return ctx;
  };
}
