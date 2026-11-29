/*
 * Wiring for the access slice: users/friends/blocks, direct chats and groups, roster, and the
 * ChatDirectory the messaging and files slices consume. Every route requires a Bearer token
 * that `deps.tokens` accepts.
 */
import type { FastifyInstance } from 'fastify';
import { friendRoutes } from '../friends/routes.js';
import { FriendService } from '../friends/service.js';
import { groupRoutes } from '../groups/routes.js';
import { GroupService, type ReauthVerifier } from '../groups/service.js';
import type { AccessTokenVerifier, ChatDirectory } from '../messages/ports.js';
import { installAccessHttp } from '../policy/http.js';
import type { RateLimiter } from '../rate-limit/limiter.js';
import { chatRoutes } from './routes.js';
import { ChatService, StoreChatDirectory } from './service.js';
import type { AccessStore } from './store.js';

export interface AccessDeps {
  tokens: AccessTokenVerifier;
  store: AccessStore;
  /** Recent-reauth proof for transfer-owner and dissolve; without it both answer 403 REAUTH_REQUIRED. */
  reauth?: ReauthVerifier;
  limiter?: RateLimiter;
  now?: () => Date;
}

export interface AccessSlice {
  chats: ChatDirectory;
  friends: FriendService;
  chatService: ChatService;
  groups: GroupService;
}

export function registerAccessSlice(app: FastifyInstance, deps: AccessDeps): AccessSlice {
  const common = { store: deps.store, ...(deps.now ? { now: deps.now } : {}) };
  const friends = new FriendService({ ...common, ...(deps.limiter ? { limiter: deps.limiter } : {}) });
  const chatService = new ChatService(common);
  const groups = new GroupService({ ...common, ...(deps.reauth ? { reauth: deps.reauth } : {}) });
  void app.register(
    async (scope) => {
      const authOf = installAccessHttp(scope, deps.tokens);
      friendRoutes(scope, friends, authOf, deps.limiter);
      chatRoutes(scope, chatService, authOf, deps.limiter);
      groupRoutes(scope, groups, authOf, deps.limiter);
    },
    { prefix: '/v1' }
  );
  return { chats: new StoreChatDirectory(deps.store), friends, chatService, groups };
}

/** ChatDirectory over a store; hand it to registerMessaging / registerFilesSlice as `chats`. */
export const createChatDirectory = (store: AccessStore): ChatDirectory => new StoreChatDirectory(store);

export { InMemoryAccessStore } from './memory-store.js';
export { PrismaAccessStore } from './prisma-store.js';
export { StoreChatDirectory } from './service.js';
export type { AccessStore } from './store.js';
export type { ReauthVerifier } from '../groups/service.js';
