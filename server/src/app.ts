import Fastify, { type FastifyInstance } from 'fastify';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { Server as SocketServer } from 'socket.io';
import {
  generateJwtKeySet,
  InMemoryAuthStore,
  loadJwtKeySet,
  PrismaAuthStore,
  registerAuth,
  type AccessClaims,
  type AuthSlice,
  type AuthStore,
  type JwtKeySet,
  type PasswordHasher
} from './auth/index.js';
import {
  FileVolume,
  InMemoryControlStore,
  InMemoryFileStore,
  PrismaControlStore,
  PrismaFileStore,
  registerFilesSlice
} from './files/index.js';
import { InMemoryAccessStore, PrismaAccessStore, registerAccessSlice } from './chats/index.js';
import { InMemoryMessageStore, PrismaMessageStore, registerMessaging, type SqlClient } from './messages/index.js';
import { InMemoryRateLimitStore, PrismaRateLimitStore, type RateLimitStore } from './rate-limit/index.js';
import { SessionSocketRegistry } from './sessions/index.js';

export interface Gateway {
  app: FastifyInstance;
  io: SocketServer;
  auth: AuthSlice;
}

export interface GatewayOptions {
  logger?: boolean;
  db?: SqlClient;
  authStore?: AuthStore;
  rateLimitStore?: RateLimitStore;
  jwtKeys?: JwtKeySet;
  hmacKey?: Uint8Array;
  hasher?: PasswordHasher;
  ciphertextRoot?: string;
  startJobs?: boolean;
  now?: () => Date;
}

const gatewayCleanups = new WeakMap<Gateway, () => Promise<void>>();

const redactionPaths = [
  'req.headers.authorization',
  'req.body.password',
  'req.body.currentPassword',
  'req.body.newPassword',
  'req.body.token',
  'req.body.accessToken',
  'req.body.refreshToken',
  'req.body.envelope.payload',
  'req.body.envelope.wraps',
  'req.body.payload',
  'req.body.wraps',
  'res.headers.authorization'
];

function isHandshakeAuth(value: unknown): value is { accessToken: string; protocolVersion: 1 } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  return (
    keys.length === 2 &&
    keys.includes('accessToken') &&
    keys.includes('protocolVersion') &&
    obj.protocolVersion === 1 &&
    typeof obj.accessToken === 'string' &&
    obj.accessToken.length >= 20 &&
    obj.accessToken.length <= 4096
  );
}

function rejectSocketAuth(): Error {
  const authError = new Error('unauthorized') as Error & { data?: Record<string, string> };
  authError.data = { code: 'UNAUTHORIZED', requestId: randomUUID() };
  return authError;
}

function resolveJwtKeys(options: GatewayOptions, hasDatabase: boolean): JwtKeySet {
  if (options.jwtKeys) return options.jwtKeys;
  const keyFile = process.env.JWT_SIGNING_KEY_FILE;
  if (keyFile) return loadJwtKeySet(keyFile);
  if (hasDatabase) {
    throw new Error('JWT_SIGNING_KEY_FILE is required when DATABASE_URL is configured');
  }
  return generateJwtKeySet();
}

function resolveHmacKey(options: GatewayOptions, jwtKeys: JwtKeySet): Uint8Array {
  if (options.hmacKey) return options.hmacKey;
  const envKey = process.env.RATE_LIMIT_HMAC_KEY;
  if (envKey) return createHash('sha256').update(envKey, 'utf8').digest();
  const keyDer = jwtKeys.privateKey.export({ type: 'pkcs8', format: 'der' });
  return createHash('sha256').update('whisperchat/rate-limit-hmac/v1\u0000').update(keyDer).digest();
}

export function createGateway(options: GatewayOptions = {}): Gateway {
  const now = options.now ?? (() => new Date());
  const useEnvDb =
    !options.db && !options.authStore && !process.env.VITEST && Boolean(process.env.DATABASE_URL);
  const ownedPrisma = useEnvDb ? new PrismaClient() : null;
  const db: SqlClient | null = options.db ?? ownedPrisma;
  const jwtKeys = resolveJwtKeys(options, Boolean(db));
  const hmacKey = resolveHmacKey(options, jwtKeys);

  const authStore: AuthStore = options.authStore ?? (db ? new PrismaAuthStore(db) : new InMemoryAuthStore());
  const rateLimitStore: RateLimitStore =
    options.rateLimitStore ?? (db ? new PrismaRateLimitStore(db) : new InMemoryRateLimitStore());

  const app = Fastify({
    bodyLimit: 256 * 1024,
    logger: options.logger
      ? {
          level: process.env.LOG_LEVEL ?? 'info',
          redact: { paths: redactionPaths, censor: '[REDACTED]' }
        }
      : false,
    requestIdHeader: 'x-request-id',
    genReqId: () => randomUUID()
  });

  app.get(
    '/v1/health',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['status'],
            properties: { status: { const: 'ready' } }
          }
        }
      }
    },
    async () => ({ status: 'ready' as const })
  );

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    request.log.error({ err: error }, 'request failed');
    const statusCode = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    return reply.status(statusCode).send({
      code: statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : statusCode >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST',
      message: statusCode >= 500 ? 'Internal server error' : error.message,
      requestId: request.id
    });
  });

  const io = new SocketServer(app.server, {
    transports: ['websocket'],
    allowUpgrades: false,
    serveClient: false,
    maxHttpBufferSize: 8 * 1024
  });

  const sessionSockets = new SessionSocketRegistry(now);
  const auth = registerAuth(app, {
    store: authStore,
    rateLimitStore,
    jwtKeys,
    hmacKey,
    ...(options.hasher ? { hasher: options.hasher } : {}),
    disconnector: sessionSockets,
    now
  });

  io.use((socket, next) => {
    const handshakeAuth: unknown = socket.handshake.auth;
    if (!isHandshakeAuth(handshakeAuth)) {
      next(rejectSocketAuth());
      return;
    }
    auth.verifier
      .verifyAccessTokenWithClaims(handshakeAuth.accessToken)
      .then((claims) => {
        if (!claims) {
          next(rejectSocketAuth());
          return;
        }
        (socket.data as { auth?: AccessClaims }).auth = claims;
        next();
      })
      .catch(() => next(rejectSocketAuth()));
  });

  const messageStore = db ? new PrismaMessageStore(db) : new InMemoryMessageStore(async () => null);
  const fileStore = db ? new PrismaFileStore(db) : new InMemoryFileStore(messageStore as InMemoryMessageStore);
  const controlStore = db ? new PrismaControlStore(db) : new InMemoryControlStore(messageStore as InMemoryMessageStore);
  const ciphertextRoot =
    options.ciphertextRoot ?? process.env.CIPHERTEXT_ROOT ?? join(tmpdir(), 'whisperchat-ciphertext-local');

  const access = registerAccessSlice(app, {
    tokens: auth.verifier,
    store: db ? new PrismaAccessStore(db) : new InMemoryAccessStore(),
    now
  });

  const messaging = registerMessaging(app, io, {
    tokens: auth.verifier,
    deviceKeys: auth.deviceKeys,
    chats: access.chats,
    store: messageStore,
    now
  });
  registerFilesSlice(app, {
    tokens: auth.verifier,
    deviceKeys: auth.deviceKeys,
    chats: access.chats,
    files: fileStore,
    controls: controlStore,
    volume: new FileVolume(ciphertextRoot),
    notifier: { notify: (events) => messaging.notify(events) },
    now,
    startJobs: options.startJobs ?? Boolean(db)
  });

  io.on('connection', (socket) => {
    const claims = (socket.data as { auth?: AccessClaims }).auth;
    if (!claims) {
      socket.disconnect(true);
      return;
    }
    const expiresAtMs = claims.expiresAt * 1000;
    sessionSockets.track(socket, claims.sessionId, expiresAtMs);
    socket.emit('session.expiring', { expiresAt: expiresAtMs });
  });

  const gateway: Gateway = { app, io, auth };
  gatewayCleanups.set(gateway, async () => {
    sessionSockets.close();
    if (ownedPrisma) await ownedPrisma.$disconnect();
  });
  return gateway;
}

export async function closeGateway(gateway: Gateway): Promise<void> {
  const cleanup = gatewayCleanups.get(gateway);
  await new Promise<void>((resolve) => gateway.io.close(() => resolve()));
  if (gateway.app.server.listening) {
    await gateway.app.close();
  }
  if (cleanup) await cleanup();
}
