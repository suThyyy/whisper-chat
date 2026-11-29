/* GET /users, /friends, /friend-requests, accept/reject, DELETE /friends/:userId, PUT/DELETE /blocks/:userId. */
import type { FastifyInstance } from 'fastify';
import { queryString, type AuthOf } from '../policy/http.js';
import { RULES, type RateLimiter } from '../rate-limit/limiter.js';
import type { FriendService } from './service.js';

export function friendRoutes(scope: FastifyInstance, service: FriendService, authOf: AuthOf, limiter?: RateLimiter): void {
  scope.get('/users', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.usersSearchUid, auth.userId], [RULES.usersSearchIp, request.ip]);
    return service.search(auth, queryString(request, 'query'), queryString(request, 'cursor'));
  });

  scope.get('/friends', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.friendsListUid, auth.userId]);
    return service.listFriends(auth, queryString(request, 'cursor'));
  });

  scope.post('/friend-requests', async (request, reply) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.friendRequestCreateUid, auth.userId]);
    return reply.status(201).send(await service.createRequest(auth, request.body));
  });

  scope.post<{ Params: { requestId: string } }>('/friend-requests/:requestId/accept', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.friendMutateUid, auth.userId]);
    return service.respond(auth, request.params.requestId, 'accept');
  });

  scope.post<{ Params: { requestId: string } }>('/friend-requests/:requestId/reject', async (request, reply) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.friendMutateUid, auth.userId]);
    await service.respond(auth, request.params.requestId, 'reject');
    return reply.status(204).send();
  });

  scope.delete<{ Params: { userId: string } }>('/friends/:userId', async (request, reply) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.friendMutateUid, auth.userId]);
    await service.removeFriend(auth, request.params.userId);
    return reply.status(204).send();
  });

  scope.put<{ Params: { userId: string } }>('/blocks/:userId', async (request, reply) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.blocksMutateUid, auth.userId]);
    await service.block(auth, request.params.userId);
    return reply.status(204).send();
  });

  scope.delete<{ Params: { userId: string } }>('/blocks/:userId', async (request, reply) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.blocksMutateUid, auth.userId]);
    await service.unblock(auth, request.params.userId);
    return reply.status(204).send();
  });

  // contracts 1.3.0: list routes the Friends screen needs.
  scope.get('/friend-requests', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.friendRequestsListUid, auth.userId]);
    return service.listRequests(auth, queryString(request, 'direction'));
  });

  scope.get('/blocks', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.blocksListUid, auth.userId]);
    return service.listBlocks(auth);
  });
}
