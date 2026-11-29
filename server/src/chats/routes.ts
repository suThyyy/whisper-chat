/* POST /chats/direct, GET /chats, GET /chats/:chatId/roster. */
import type { FastifyInstance } from 'fastify';
import { pathUuid } from '../policy/index.js';
import { queryString, type AuthOf } from '../policy/http.js';
import { RULES, type RateLimiter } from '../rate-limit/limiter.js';
import type { ChatService } from './service.js';

export function chatRoutes(scope: FastifyInstance, service: ChatService, authOf: AuthOf, limiter?: RateLimiter): void {
  scope.post('/chats/direct', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.directChatCreateUid, auth.userId]);
    return service.createDirect(auth, request.body);
  });

  scope.get('/chats', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.chatsListUid, auth.userId]);
    return service.list(auth, queryString(request, 'cursor'));
  });

  scope.get<{ Params: { chatId: string } }>('/chats/:chatId/roster', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.chatRosterUid, auth.userId]);
    return service.roster(auth, pathUuid(request.params.chatId));
  });
}
