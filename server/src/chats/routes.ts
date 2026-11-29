/* POST /chats/direct, GET /chats, GET /chats/:chatId/roster. */
import type { FastifyInstance } from 'fastify';
import { pathUuid } from '../policy/index.js';
import { queryString, type AuthOf } from '../policy/http.js';
import type { ChatService } from './service.js';

export function chatRoutes(scope: FastifyInstance, service: ChatService, authOf: AuthOf): void {
  scope.post('/chats/direct', async (request) => service.createDirect(authOf(request), request.body));

  scope.get('/chats', async (request) => service.list(authOf(request), queryString(request, 'cursor')));

  scope.get<{ Params: { chatId: string } }>('/chats/:chatId/roster', async (request) =>
    service.roster(authOf(request), pathUuid(request.params.chatId))
  );
}
