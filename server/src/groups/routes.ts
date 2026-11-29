/* Group routes of contracts/openapi.yaml (1.3.0). */
import type { FastifyInstance } from 'fastify';
import type { AuthOf } from '../policy/http.js';
import type { GroupService } from './service.js';

const reauthHeader = (value: string | string[] | undefined): string | undefined => (typeof value === 'string' ? value : undefined);

export function groupRoutes(scope: FastifyInstance, service: GroupService, authOf: AuthOf): void {
  scope.post('/groups', async (request, reply) => reply.status(201).send(await service.create(authOf(request), request.body)));

  scope.patch<{ Params: { chatId: string } }>('/groups/:chatId', async (request) =>
    service.rename(authOf(request), request.params.chatId, request.body)
  );

  // The contract gives DELETE no body, so the recent-reauth proof travels in X-Reauth-Token.
  scope.delete<{ Params: { chatId: string } }>('/groups/:chatId', async (request, reply) => {
    await service.dissolve(authOf(request), request.params.chatId, reauthHeader(request.headers['x-reauth-token']));
    return reply.status(204).send();
  });

  scope.post<{ Params: { chatId: string } }>('/groups/:chatId/invites', async (request, reply) =>
    reply.status(201).send(await service.invite(authOf(request), request.params.chatId, request.body))
  );

  scope.post<{ Params: { inviteId: string } }>('/group-invites/:inviteId/accept', async (request) =>
    service.respondInvite(authOf(request), request.params.inviteId, 'accept')
  );

  scope.post<{ Params: { inviteId: string } }>('/group-invites/:inviteId/reject', async (request, reply) => {
    await service.respondInvite(authOf(request), request.params.inviteId, 'reject');
    return reply.status(204).send();
  });

  scope.delete<{ Params: { chatId: string; userId: string } }>('/groups/:chatId/members/:userId', async (request, reply) => {
    await service.removeMember(authOf(request), request.params.chatId, request.params.userId);
    return reply.status(204).send();
  });

  scope.post<{ Params: { chatId: string } }>('/groups/:chatId/leave', async (request, reply) => {
    await service.leave(authOf(request), request.params.chatId);
    return reply.status(204).send();
  });

  scope.patch<{ Params: { chatId: string; userId: string } }>('/groups/:chatId/members/:userId/role', async (request) =>
    service.changeRole(authOf(request), request.params.chatId, request.params.userId, request.body)
  );

  scope.post<{ Params: { chatId: string } }>('/groups/:chatId/transfer-owner', async (request, reply) => {
    await service.transferOwner(authOf(request), request.params.chatId, request.body, reauthHeader(request.headers['x-reauth-token']));
    return reply.status(204).send();
  });

  // contracts 1.3.0: member list with roles and the caller's pending invites.
  scope.get<{ Params: { chatId: string } }>('/groups/:chatId/members', async (request) =>
    service.listMembers(authOf(request), request.params.chatId)
  );
  scope.get('/group-invites', async (request) => service.listInvites(authOf(request)));
}
