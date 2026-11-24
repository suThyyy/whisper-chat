/*
 * HTTP routes (contracts/openapi.yaml, tag Files): POST /v1/chats/:chatId/uploads,
 * PUT /v1/uploads/:uploadId and GET /v1/attachments/:attachmentId. No static file route exists.
 */
import type { FastifyInstance } from 'fastify';
import type { Readable } from 'node:stream';
import { badRequest, notFound } from '../messages/errors.js';
import type { AccessTokenVerifier } from '../messages/ports.js';
import { installGuards } from './http.js';
import type { FileService } from './service.js';

export interface FileRouteDeps {
  /** null when the slice is not wired: every route answers 404 after authentication. */
  files: FileService | null;
  tokens: AccessTokenVerifier;
}

const OCTET_STREAM = 'application/octet-stream';

export async function fileRoutes(scope: FastifyInstance, deps: FileRouteDeps): Promise<void> {
  const authOf = installGuards(scope, deps.tokens);
  const service = (): FileService => {
    if (!deps.files) throw notFound();
    return deps.files;
  };

  // Hand the raw request stream to the handler; size, magic and hash are enforced while streaming.
  scope.addContentTypeParser(OCTET_STREAM, (_request, payload, done) => done(null, payload));

  scope.post<{ Params: { chatId: string } }>('/chats/:chatId/uploads', async (request, reply) => {
    const reservation = await service().reserve(authOf(request), request.params.chatId, request.body);
    return reply.status(201).header('cache-control', 'no-store').send(reservation);
  });

  scope.put<{ Params: { uploadId: string } }>('/uploads/:uploadId', async (request, reply) => {
    const auth = authOf(request);
    const contentType = request.headers['content-type'];
    if (typeof contentType !== 'string' || contentType.split(';')[0]?.trim().toLowerCase() !== OCTET_STREAM) {
      throw badRequest('BAD_REQUEST', 'Body must be application/octet-stream');
    }
    try {
      const record = await service().authorizeUpload(auth, request.params.uploadId, request.headers['content-length']);
      const result = await service().upload(auth, record, request.body as Readable);
      return await reply.status(201).header('cache-control', 'no-store').send(result);
    } catch (error) {
      // The body may be partly unread: do not keep the connection for a next request.
      reply.header('connection', 'close');
      throw error;
    }
  });

  scope.get<{ Params: { attachmentId: string } }>('/attachments/:attachmentId', async (request, reply) => {
    const download = await service().download(authOf(request), request.params.attachmentId);
    return reply
      .status(200)
      .header('content-type', OCTET_STREAM)
      .header('content-length', String(download.size))
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', 'attachment')
      .send(download.stream);
  });
}
