/*
 * Wiring for the messaging slice: HTTP routes under /v1, the socket channel and the outbox.
 *
 * Without `deps` the routes are registered fail-closed (every request 401) and the socket
 * channel is not attached, so the P0 gateway behaviour is unchanged until the auth, devices
 * and chats modules provide real implementations.
 */
import type { FastifyInstance } from 'fastify';
import type { Server as SocketServer } from 'socket.io';
import { attachMessagingSocket } from '../socket/index.js';
import { InMemoryMessageStore } from './memory-store.js';
import {
  denyAllTokens,
  emptyChats,
  emptyDeviceKeys,
  type AccessTokenVerifier,
  type ChatDirectory,
  type DeviceKeyDirectory
} from './ports.js';
import { messageRoutes } from './routes.js';
import { MessageService } from './service.js';
import type { MessageStore } from './store.js';

export interface MessagingDeps {
  tokens: AccessTokenVerifier;
  deviceKeys: DeviceKeyDirectory;
  chats: ChatDirectory;
  store: MessageStore;
  now?: () => Date;
}

export function registerMessaging(app: FastifyInstance, io: SocketServer, deps?: MessagingDeps): MessageService {
  const resolved: MessagingDeps = deps ?? {
    tokens: denyAllTokens,
    deviceKeys: emptyDeviceKeys,
    chats: emptyChats,
    store: new InMemoryMessageStore(async () => null)
  };
  const service = new MessageService({
    store: resolved.store,
    chats: resolved.chats,
    deviceKeys: resolved.deviceKeys,
    ...(resolved.now ? { now: resolved.now } : {})
  });
  if (deps) {
    service.setNotifier(
      attachMessagingSocket(io, { tokens: deps.tokens, events: deps.store, ...(deps.now ? { now: deps.now } : {}) })
    );
  }
  void app.register(async (scope) => messageRoutes(scope, { service, tokens: resolved.tokens }), { prefix: '/v1' });
  return service;
}

export { InMemoryMessageStore } from './memory-store.js';
export { PrismaMessageStore, type SqlClient } from './prisma-store.js';
export { MessageService } from './service.js';
export type { AccessTokenVerifier, AuthContext, ChatDirectory, DeviceKeyDirectory } from './ports.js';
