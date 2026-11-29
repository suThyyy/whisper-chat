/* GET /users, /friends, /friend-requests, accept/reject, DELETE /friends/:userId, PUT/DELETE /blocks/:userId. */
import type { FastifyInstance } from 'fastify';
import { queryString, type AuthOf } from '../policy/http.js';
import type { FriendService } from './service.js';

export function friendRoutes(scope: FastifyInstance, service: FriendService, authOf: AuthOf): void {
  scope.get('/users', async (request) => service.search(authOf(request), queryString(request, 'query'), queryString(request, 'cursor')));

  scope.get('/friends', async (request) => service.listFriends(authOf(request), queryString(request, 'cursor')));

  scope.post('/friend-requests', async (request, reply) => reply.status(201).send(await service.createRequest(authOf(request), request.body)));

  scope.post<{ Params: { requestId: string } }>('/friend-requests/:requestId/accept', async (request) =>
    service.respond(authOf(request), request.params.requestId, 'accept')
  );

  scope.post<{ Params: { requestId: string } }>('/friend-requests/:requestId/reject', async (request, reply) => {
    await service.respond(authOf(request), request.params.requestId, 'reject');
    return reply.status(204).send();
  });

  scope.delete<{ Params: { userId: string } }>('/friends/:userId', async (request, reply) => {
    await service.removeFriend(authOf(request), request.params.userId);
    return reply.status(204).send();
  });

  scope.put<{ Params: { userId: string } }>('/blocks/:userId', async (request, reply) => {
    await service.block(authOf(request), request.params.userId);
    return reply.status(204).send();
  });

  scope.delete<{ Params: { userId: string } }>('/blocks/:userId', async (request, reply) => {
    await service.unblock(authOf(request), request.params.userId);
    return reply.status(204).send();
  });

  // contracts 1.3.0: list routes the Friends screen needs.
  scope.get('/friend-requests', async (request) => service.listRequests(authOf(request), queryString(request, 'direction')));
  scope.get('/blocks', async (request) => service.listBlocks(authOf(request)));
}
