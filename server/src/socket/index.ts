/*
 * Socket.IO messaging channel (contracts/socket-events.schema.json):
 * - handshake auth {accessToken, protocolVersion: 1}; the server binds uid/sid/did and joins
 *   the device room itself (no client-driven join);
 * - at most 2 concurrent connections per session;
 * - server -> client `inbox.changed` (ID-only);
 * - client -> server `sync.request` {after, limit} (same rules as GET /sync) and
 *   `event.ack` {cursor} (monotonic per socket); any other event is rejected.
 */
import { randomUUID } from 'node:crypto';
import type { Server as SocketServer, Socket } from 'socket.io';
import {
  MAX_SYNC_LIMIT,
  parseSyncCursor,
  readSyncPage,
  SyncCursorExpiredError,
  toWire,
  type InboxEventRecord,
  type InboxEventStore,
  type InboxNotifier
} from '../events/inbox.js';
import type { AccessTokenVerifier, AuthContext } from '../messages/ports.js';

export const MAX_CONNECTIONS_PER_SESSION = 2;

export interface MessagingSocketDeps {
  tokens: AccessTokenVerifier;
  events: InboxEventStore;
  now?: () => Date;
  maxConnectionsPerSession?: number;
}

type Ack = (response: unknown) => void;

const deviceRoom = (deviceId: string): string => `device:${deviceId}`;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function rejectHandshake(code: string): Error {
  const error = new Error(code === 'UNAUTHORIZED' ? 'unauthorized' : 'rejected') as Error & {
    data?: Record<string, string>;
  };
  error.data = { code, requestId: randomUUID() };
  return error;
}

const errorReply = (code: string): { error: { code: string } } => ({ error: { code } });

export function attachMessagingSocket(io: SocketServer, deps: MessagingSocketDeps): InboxNotifier {
  const now = deps.now ?? (() => new Date());
  const maxPerSession = deps.maxConnectionsPerSession ?? MAX_CONNECTIONS_PER_SESSION;
  const perSession = new Map<string, number>();
  const contexts = new WeakMap<Socket, AuthContext>();

  io.use((socket, next) => {
    const auth: unknown = socket.handshake.auth;
    if (
      !isPlainRecord(auth) ||
      !hasExactKeys(auth, ['accessToken', 'protocolVersion']) ||
      auth.protocolVersion !== 1 ||
      typeof auth.accessToken !== 'string' ||
      auth.accessToken.length < 20 ||
      auth.accessToken.length > 4096
    ) {
      next(rejectHandshake('UNAUTHORIZED'));
      return;
    }
    deps.tokens
      .verifyAccessToken(auth.accessToken)
      .then((ctx) => {
        if (!ctx) {
          next(rejectHandshake('UNAUTHORIZED'));
          return;
        }
        const count = perSession.get(ctx.sessionId) ?? 0;
        if (count >= maxPerSession) {
          next(rejectHandshake('TOO_MANY_CONNECTIONS'));
          return;
        }
        perSession.set(ctx.sessionId, count + 1);
        contexts.set(socket, ctx);
        next();
      })
      .catch(() => next(rejectHandshake('UNAUTHORIZED')));
  });

  io.on('connection', (socket) => {
    const ctx = contexts.get(socket);
    if (!ctx) {
      socket.disconnect(true);
      return;
    }
    void socket.join(deviceRoom(ctx.deviceId));
    let lastAck = 0n;

    socket.on('disconnect', () => {
      const count = (perSession.get(ctx.sessionId) ?? 1) - 1;
      if (count <= 0) perSession.delete(ctx.sessionId);
      else perSession.set(ctx.sessionId, count);
    });

    socket.onAny((event: string, ...args: unknown[]) => {
      if (event === 'sync.request' || event === 'event.ack') return;
      const ack = args[args.length - 1];
      if (typeof ack === 'function') (ack as Ack)(errorReply('UNKNOWN_EVENT'));
    });

    socket.on('sync.request', (payload: unknown, ack?: Ack) => {
      if (typeof ack !== 'function') return;
      if (
        !isPlainRecord(payload) ||
        !hasExactKeys(payload, ['after', 'limit']) ||
        typeof payload.limit !== 'number' ||
        !Number.isInteger(payload.limit) ||
        payload.limit < 1 ||
        payload.limit > MAX_SYNC_LIMIT
      ) {
        ack(errorReply('BAD_REQUEST'));
        return;
      }
      const after = typeof payload.after === 'string' ? parseSyncCursor(payload.after) : null;
      if (after === null) {
        ack(errorReply('INVALID_CURSOR'));
        return;
      }
      readSyncPage(deps.events, ctx.deviceId, after, payload.limit, now())
        .then((page) => ack(page))
        .catch((error: unknown) =>
          ack(errorReply(error instanceof SyncCursorExpiredError ? 'RESYNC_REQUIRED' : 'INTERNAL_ERROR'))
        );
    });

    socket.on('event.ack', (payload: unknown, ack?: Ack) => {
      const reply = typeof ack === 'function' ? ack : () => undefined;
      const cursor =
        isPlainRecord(payload) && hasExactKeys(payload, ['cursor']) && typeof payload.cursor === 'string'
          ? parseSyncCursor(payload.cursor)
          : null;
      if (cursor === null) {
        reply(errorReply('INVALID_CURSOR'));
        return;
      }
      if (cursor < lastAck) {
        reply(errorReply('CURSOR_NOT_MONOTONIC'));
        return;
      }
      lastAck = cursor;
      reply({ cursor: cursor.toString() });
    });
  });

  return {
    notify(events: readonly InboxEventRecord[]): void {
      for (const event of events) {
        io.to(deviceRoom(event.deviceId)).emit('inbox.changed', toWire(event));
      }
    }
  };
}
