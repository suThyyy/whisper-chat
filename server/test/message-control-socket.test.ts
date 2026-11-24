import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { io as createClient, type Socket } from 'socket.io-client';
import { createFilesHarness, postRecall, signRecall, type FilesHarness } from './files-helpers.js';
import { A1, B, DIRECT_CHAT, buildEnvelope, postEnvelope, tokenFor, type Harness } from './message-helpers.js';

describe('recall real-time hint', () => {
  let h: FilesHarness;
  let port = 0;
  const clients: Socket[] = [];

  beforeEach(async () => {
    h = await createFilesHarness();
    await h.app.listen({ host: '127.0.0.1', port: 0 });
    const address = h.app.server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    port = address.port;
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await h.close();
  });

  it('pushes an ID-only inbox.changed kind=recall over the messaging socket', async () => {
    const b = createClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      reconnection: false,
      timeout: 2_000,
      auth: { accessToken: tokenFor(B), protocolVersion: 1 }
    });
    clients.push(b);
    await new Promise<void>((resolve, reject) => {
      b.once('connect', () => resolve());
      b.once('connect_error', reject);
    });
    const env = await buildEnvelope(h.directory, A1, { mutate: (e) => (e.header.clientSentAt = h.clock.now) });
    const messageEvent = new Promise<Record<string, unknown>>((resolve) => b.once('inbox.changed', resolve));
    expect((await postEnvelope({ app: h.app } as Harness, A1, env)).statusCode).toBe(201);
    expect(await messageEvent).toMatchObject({ kind: 'message' });

    const recallEvent = new Promise<Record<string, unknown>>((resolve) => b.once('inbox.changed', resolve));
    const control = signRecall(A1, { chatId: DIRECT_CHAT, messageId: env.header.messageId });
    expect((await postRecall(h, A1, control)).statusCode).toBe(200);
    const event = await recallEvent;
    expect(Object.keys(event).sort()).toEqual(['chatId', 'cursor', 'eventId', 'kind', 'objectId', 'revision']);
    expect(event).toMatchObject({ kind: 'recall', chatId: DIRECT_CHAT, objectId: env.header.messageId, revision: 1 });
    expect(JSON.stringify(event)).not.toContain(control.signature);
  });
});
