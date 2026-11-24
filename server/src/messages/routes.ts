/*
 * HTTP routes (contracts/openapi.yaml): POST/GET /v1/chats/:chatId/messages,
 * GET /v1/chats/:chatId/messages/:messageId and GET /v1/sync.
 *
 * Registered as an encapsulated plugin: the strict JSON parser and error handler below only
 * apply to these routes.
 */
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { FormatError, MAX_ENVELOPE_BYTES, parseStrictJson } from '../crypto-verification/index.js';
import { MAX_SYNC_LIMIT, parseSyncCursor, readSyncPage, SyncCursorExpiredError } from '../events/inbox.js';
import { ApiError, badRequest, unauthorized } from './errors.js';
import type { AccessTokenVerifier, AuthContext } from './ports.js';
import { MAX_HISTORY_LIMIT, type MessageService } from './service.js';

export interface MessageRouteDeps {
  service: MessageService;
  tokens: AccessTokenVerifier;
}

const BEARER_RE = /^Bearer ([A-Za-z0-9._~+/=-]{20,4096})$/;
const LIMIT_RE = /^[1-9][0-9]{0,2}$/;

function parseLimit(value: unknown, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !LIMIT_RE.test(value)) throw badRequest('INVALID_LIMIT', `limit must be 1..${max}`);
  const limit = Number(value);
  if (limit > max) throw badRequest('INVALID_LIMIT', `limit must be 1..${max}`);
  return limit;
}

function queryString(request: FastifyRequest, name: string): string | undefined {
  const query = request.query as Record<string, unknown> | undefined;
  const value = query?.[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw badRequest('BAD_REQUEST', `${name} must be a single value`);
  return value;
}

export async function messageRoutes(scope: FastifyInstance, deps: MessageRouteDeps): Promise<void> {
  const contexts = new WeakMap<FastifyRequest, AuthContext>();
  const authOf = (request: FastifyRequest): AuthContext => {
    const ctx = contexts.get(request);
    if (!ctx) throw unauthorized();
    return ctx;
  };

  // Rejects duplicate keys, lone surrogates and trailing data; runs after the 256 KiB body cap.
  scope.removeContentTypeParser('application/json');
  scope.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: MAX_ENVELOPE_BYTES },
    (_request, body, done) => {
      try {
        done(null, parseStrictJson(body as string, MAX_ENVELOPE_BYTES));
      } catch (error) {
        done(error instanceof FormatError ? badRequest('INVALID_ENVELOPE', 'Malformed JSON') : (error as Error), undefined);
      }
    }
  );

  // Authenticate before the body is read.
  scope.addHook('onRequest', async (request) => {
    const header = request.headers.authorization;
    const match = typeof header === 'string' ? BEARER_RE.exec(header) : null;
    const ctx = match?.[1] ? await deps.tokens.verifyAccessToken(match[1]) : null;
    if (!ctx) throw unauthorized();
    contexts.set(request, ctx);
  });

  scope.setErrorHandler((error: FastifyError | ApiError | SyncCursorExpiredError, request, reply: FastifyReply) => {
    if (error instanceof ApiError) {
      return reply.status(error.statusCode).send({ code: error.code, message: error.message, requestId: request.id });
    }
    if (error instanceof SyncCursorExpiredError) {
      return reply.status(410).send({ code: 'RESYNC_REQUIRED', message: error.message, requestId: request.id });
    }
    const statusCode = 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : 500;
    if (statusCode === 413) {
      return reply.status(413).send({ code: 'PAYLOAD_TOO_LARGE', message: 'Payload too large', requestId: request.id });
    }
    if (statusCode >= 400 && statusCode < 500) {
      return reply.status(statusCode).send({ code: 'BAD_REQUEST', message: 'Invalid request', requestId: request.id });
    }
    request.log.error({ errName: error.name }, 'messaging request failed');
    return reply.status(500).send({ code: 'INTERNAL_ERROR', message: 'Internal server error', requestId: request.id });
  });

  scope.post<{ Params: { chatId: string } }>('/chats/:chatId/messages', async (request, reply) => {
    const result = await deps.service.send(
      authOf(request),
      request.params.chatId,
      request.headers['idempotency-key'],
      request.body
    );
    return reply.status(result.status).send(result.receipt);
  });

  scope.get<{ Params: { chatId: string } }>('/chats/:chatId/messages', async (request) => {
    const limit = parseLimit(queryString(request, 'limit'), MAX_HISTORY_LIMIT, MAX_HISTORY_LIMIT);
    const cursor = queryString(request, 'cursor');
    if (cursor !== undefined && cursor.length > 512) throw badRequest('INVALID_CURSOR', 'Invalid history cursor');
    return deps.service.list(authOf(request), request.params.chatId, cursor, limit);
  });

  scope.get<{ Params: { chatId: string; messageId: string } }>('/chats/:chatId/messages/:messageId', async (request) =>
    deps.service.get(authOf(request), request.params.chatId, request.params.messageId)
  );

  scope.get('/sync', async (request) => {
    const auth = authOf(request);
    const after = parseSyncCursor(queryString(request, 'after'));
    if (after === null) throw badRequest('INVALID_CURSOR', 'after must be a decimal cursor');
    const limit = parseLimit(queryString(request, 'limit'), MAX_SYNC_LIMIT, MAX_SYNC_LIMIT);
    return readSyncPage(deps.service.store, auth.deviceId, after, limit, deps.service.currentTime());
  });
}
