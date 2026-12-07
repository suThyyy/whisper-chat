import type { FastifyInstance } from 'fastify';
import type { AccessTokenVerifier } from '../messages/ports.js';
import { installAccessHttp } from '../policy/http.js';
import type { DeviceSessionService } from './service.js';

export interface DeviceSessionRouteDeps {
  service: DeviceSessionService;
  tokens: AccessTokenVerifier;
}

export async function deviceSessionRoutes(scope: FastifyInstance, deps: DeviceSessionRouteDeps): Promise<void> {
  const authOf = installAccessHttp(scope, deps.tokens);

  scope.get('/devices', async (request) => deps.service.listDevices(authOf(request)));

  scope.post<{ Params: { deviceId: string } }>('/devices/:deviceId/approve', async (request) =>
    deps.service.approveDevice(authOf(request), request.params.deviceId, request.id, request.body)
  );

  scope.get('/sessions', async (request) => deps.service.listSessions(authOf(request)));

  scope.delete<{ Params: { sessionId: string } }>('/sessions/:sessionId', async (request, reply) => {
    await deps.service.revokeSession(authOf(request), request.params.sessionId, request.id);
    return reply.status(204).send();
  });

  scope.delete<{ Params: { deviceId: string } }>('/devices/:deviceId', async (request, reply) => {
    await deps.service.revokeDevice(authOf(request), request.params.deviceId, request.id);
    return reply.status(204).send();
  });

  scope.put<{ Params: { deviceId: string } }>('/devices/:deviceId/push-token', async (request, reply) => {
    await deps.service.setPushToken(authOf(request), request.params.deviceId, request.id, request.body);
    return reply.status(204).send();
  });

  scope.delete<{ Params: { deviceId: string } }>('/devices/:deviceId/push-token', async (request, reply) => {
    await deps.service.deletePushToken(authOf(request), request.params.deviceId, request.id);
    return reply.status(204).send();
  });

  scope.post('/security-events', async (request, reply) => {
    await deps.service.reportSecurityEvent(authOf(request), request.id, request.body);
    return reply.status(204).send();
  });
}
