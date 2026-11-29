/* Group routes of contracts/openapi.yaml (1.3.0). */
import type { FastifyInstance } from 'fastify';
import { normalizeUuid } from '../policy/index.js';
import type { AuthOf } from '../policy/http.js';
import { RULES, type RateLimiter } from '../rate-limit/limiter.js';
import type { GroupService } from './service.js';

const reauthHeader = (value: string | string[] | undefined): string | undefined => (typeof value === 'string' ? value : undefined);
const chatBucketKey = (chatId: string, userId: string): string => normalizeUuid(chatId) ?? `invalid:${userId}`;

export function groupRoutes(scope: FastifyInstance, service: GroupService, authOf: AuthOf, limiter?: RateLimiter): void {
  scope.post('/groups', async (request, reply) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.groupCreateUid, auth.userId]);
    return reply.status(201).send(await service.create(auth, request.body));
  });

  scope.patch<{ Params: { chatId: string } }>('/groups/:chatId', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.groupRenameChat, chatBucketKey(request.params.chatId, auth.userId)]);
    return service.rename(auth, request.params.chatId, request.body);
  });

  // The contract gives DELETE no body, so the recent-reauth proof travels in X-Reauth-Token.
  scope.delete<{ Params: { chatId: string } }>('/groups/:chatId', async (request, reply) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.groupSensitiveChat, chatBucketKey(request.params.chatId, auth.userId)]);
    await service.dissolve(auth, request.params.chatId, reauthHeader(request.headers['x-reauth-token']));
    return reply.status(204).send();
  });

  scope.post<{ Params: { chatId: string } }>('/groups/:chatId/invites', async (request, reply) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.groupInviteCreateChat, chatBucketKey(request.params.chatId, auth.userId)]);
    return reply.status(201).send(await service.invite(auth, request.params.chatId, request.body));
  });

  scope.post<{ Params: { inviteId: string } }>('/group-invites/:inviteId/accept', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.groupInviteRespondUid, auth.userId]);
    return service.respondInvite(auth, request.params.inviteId, 'accept');
  });

  scope.post<{ Params: { inviteId: string } }>('/group-invites/:inviteId/reject', async (request, reply) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.groupInviteRespondUid, auth.userId]);
    await service.respondInvite(auth, request.params.inviteId, 'reject');
    return reply.status(204).send();
  });

  scope.delete<{ Params: { chatId: string; userId: string } }>('/groups/:chatId/members/:userId', async (request, reply) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.groupMembershipChat, chatBucketKey(request.params.chatId, auth.userId)]);
    await service.removeMember(auth, request.params.chatId, request.params.userId);
    return reply.status(204).send();
  });

  scope.post<{ Params: { chatId: string } }>('/groups/:chatId/leave', async (request, reply) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.groupMembershipChat, chatBucketKey(request.params.chatId, auth.userId)]);
    await service.leave(auth, request.params.chatId);
    return reply.status(204).send();
  });

  scope.patch<{ Params: { chatId: string; userId: string } }>('/groups/:chatId/members/:userId/role', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.groupSensitiveChat, chatBucketKey(request.params.chatId, auth.userId)]);
    return service.changeRole(auth, request.params.chatId, request.params.userId, request.body);
  });

  scope.post<{ Params: { chatId: string } }>('/groups/:chatId/transfer-owner', async (request, reply) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.groupSensitiveChat, chatBucketKey(request.params.chatId, auth.userId)]);
    await service.transferOwner(auth, request.params.chatId, request.body, reauthHeader(request.headers['x-reauth-token']));
    return reply.status(204).send();
  });

  // contracts 1.3.0: member list with roles and the caller's pending invites.
  scope.get<{ Params: { chatId: string } }>('/groups/:chatId/members', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.groupMembersListUid, auth.userId]);
    return service.listMembers(auth, request.params.chatId);
  });

  scope.get('/group-invites', async (request) => {
    const auth = authOf(request);
    if (limiter) await limiter.consume([RULES.groupInvitesListUid, auth.userId]);
    return service.listInvites(auth);
  });
}
