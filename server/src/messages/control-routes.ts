/*
 * HTTP routes for message controls:
 *   DELETE /v1/chats/:chatId/messages/:messageId/local   (contract hideMessageForMe, 204)
 *   POST   /v1/chats/:chatId/messages/:messageId/recall  (contract recallMessage, RecallReceipt)
 *   POST   /v1/chats/:chatId/clear                       (Amendment A1; not yet in contracts/,
 *                                                          200 {clearedThroughSeq})
 */
import type { FastifyInstance } from 'fastify';
import { installGuards } from '../files/http.js';
import type { ControlService } from './control-service.js';
import type { AccessTokenVerifier } from './ports.js';

export interface ControlRouteDeps {
  controls: ControlService;
  tokens: AccessTokenVerifier;
}

export async function controlRoutes(scope: FastifyInstance, deps: ControlRouteDeps): Promise<void> {
  const authOf = installGuards(scope, deps.tokens);

  scope.post<{ Params: { chatId: string; messageId: string } }>('/chats/:chatId/messages/:messageId/recall', async (request) =>
    deps.controls.recall(authOf(request), request.params.chatId, request.params.messageId, request.body)
  );

  scope.delete<{ Params: { chatId: string; messageId: string } }>('/chats/:chatId/messages/:messageId/local', async (request, reply) => {
    await deps.controls.hide(authOf(request), request.params.chatId, request.params.messageId);
    return reply.status(204).send();
  });

  scope.post<{ Params: { chatId: string } }>('/chats/:chatId/clear', async (request) =>
    deps.controls.clear(authOf(request), request.params.chatId)
  );
}
