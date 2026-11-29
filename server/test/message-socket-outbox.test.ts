import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { io as createClient, type Socket } from 'socket.io-client';
import { OutboxWorker, PUSH_MESSAGE_JOB, type OutboxJobRecord } from '../src/events/outbox.js';
import { A1, A2, B, DIRECT_CHAT, buildEnvelope, createHarness, postEnvelope, tokenFor, type Harness } from './message-helpers.js';

describe('messaging socket', () => {
  let h: Harness;
  let port = 0;
  const clients: Socket[] = [];

  beforeEach(async () => {
    h = await createHarness();
    await h.app.listen({ host: '127.0.0.1', port: 0 });
    const address = h.app.server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    port = address.port;
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await h.close();
  });

  const connect = (auth: Record<string, unknown>): Socket => {
    const client = createClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false, timeout: 2_000, auth });
    clients.push(client);
    return client;
  };

  const connected = (client: Socket): Promise<void> =>
    new Promise((resolve, reject) => {
      client.once('connect', () => resolve());
      client.once('connect_error', (error) => reject(error));
    });

  const rejected = (client: Socket): Promise<Error & { data?: { code?: string } }> =>
    new Promise((resolve, reject) => {
      client.once('connect', () => reject(new Error('unexpectedly connected')));
      client.once('connect_error', (error) => resolve(error));
    });

  it('rejects bad handshakes', async () => {
    for (const auth of [
      {},
      { accessToken: tokenFor(B) },
      { accessToken: tokenFor(B), protocolVersion: 2 },
      { accessToken: 'unknown-token-xxxxxxxxxxxxxxxx', protocolVersion: 1 },
      { accessToken: tokenFor(B), protocolVersion: 1, userId: A1.userId }
    ]) {
      const error = await rejected(connect(auth));
      expect(error.data?.code).toBe('UNAUTHORIZED');
    }
  });

  it('pushes ID-only inbox.changed to recipient devices and serves sync.request/event.ack', async () => {
    const b = connect({ accessToken: tokenFor(B), protocolVersion: 1 });
    const a1 = connect({ accessToken: tokenFor(A1), protocolVersion: 1 });
    await Promise.all([connected(b), connected(a1)]);
    let senderNotified = false;
    a1.on('inbox.changed', () => {
      senderNotified = true;
    });

    const received = new Promise<Record<string, unknown>>((resolve) => b.once('inbox.changed', resolve));
    const env = await buildEnvelope(h.directory, A1);
    expect((await postEnvelope(h, A1, env)).statusCode).toBe(201);
    const event = await received;
    expect(Object.keys(event).sort()).toEqual(['chatId', 'cursor', 'eventId', 'kind', 'objectId', 'revision']);
    expect(event).toMatchObject({ kind: 'message', chatId: DIRECT_CHAT, objectId: env.header.messageId });
    expect(JSON.stringify(event)).not.toContain(env.payload.ciphertext);

    const page = (await b.timeout(2_000).emitWithAck('sync.request', { after: '0', limit: 10 })) as { items: Array<{ eventId: string }>; cursor: string };
    expect(page.items.map((i) => i.eventId)).toEqual([event.eventId]);
    expect(await b.timeout(2_000).emitWithAck('sync.request', { after: '0', limit: 1000 })).toEqual({ error: { code: 'BAD_REQUEST' } });

    expect(await b.timeout(2_000).emitWithAck('event.ack', { cursor: page.cursor })).toEqual({ cursor: page.cursor });
    expect(await b.timeout(2_000).emitWithAck('event.ack', { cursor: '0' })).toEqual({ error: { code: 'CURSOR_NOT_MONOTONIC' } });
    expect(await b.timeout(2_000).emitWithAck('room.join', { room: `device:${A2.deviceId}` })).toEqual({ error: { code: 'UNKNOWN_EVENT' } });
    expect(senderNotified).toBe(false);
  });

  it('allows at most two connections per session', async () => {
    const auth = { accessToken: tokenFor(B), protocolVersion: 1 };
    const first = connect(auth);
    const second = connect(auth);
    await Promise.all([connected(first), connected(second)]);
    const error = await rejected(connect(auth));
    expect(error.data?.code).toBe('TOO_MANY_CONNECTIONS');
  });
});

describe('outbox worker', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it('processes the push job written in the message transaction, once', async () => {
    const env = await buildEnvelope(h.directory, A1);
    await postEnvelope(h, A1, env);
    await postEnvelope(h, A1, env);
    const seen: OutboxJobRecord[] = [];
    const worker = new OutboxWorker({
      store: h.store,
      handlers: { [PUSH_MESSAGE_JOB]: async (job) => void seen.push(job) },
      now: () => new Date(h.clock.now)
    });
    expect(await worker.runOnce()).toBe(1);
    expect(await worker.runOnce()).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.payload).toEqual({ chatId: DIRECT_CHAT, messageId: env.header.messageId });
    expect(h.store.jobs[0]?.status).toBe('COMPLETED');
  });

  it('retries with backoff, recovers expired leases and gives up after maxAttempts', async () => {
    await postEnvelope(h, A1, await buildEnvelope(h.directory, A1));
    let calls = 0;
    const worker = new OutboxWorker({
      store: h.store,
      handlers: {
        [PUSH_MESSAGE_JOB]: async () => {
          calls += 1;
          throw new Error('provider said token=secret');
        }
      },
      maxAttempts: 2,
      now: () => new Date(h.clock.now)
    });
    await worker.runOnce();
    const job = h.store.jobs[0];
    expect(job?.status).toBe('PENDING');
    expect(job?.lastError).toBe('Error');
    expect(await worker.runOnce()).toBe(0);
    expect(calls).toBe(1);
    h.clock.now += 2_000;
    await worker.runOnce();
    expect(calls).toBe(2);
    expect(job?.status).toBe('FAILED');

    // A lease left by a crashed worker is picked up again after it expires.
    await postEnvelope(h, A1, await buildEnvelope(h.directory, A1));
    const crashed = await h.store.leaseDueJobs({
      kinds: [PUSH_MESSAGE_JOB],
      owner: 'crashed',
      now: new Date(h.clock.now),
      leaseUntil: new Date(h.clock.now + 1_000),
      limit: 10
    });
    expect(crashed).toHaveLength(1);
    const recovered = new OutboxWorker({ store: h.store, handlers: { [PUSH_MESSAGE_JOB]: async () => undefined }, now: () => new Date(h.clock.now) });
    expect(await recovered.runOnce()).toBe(0);
    h.clock.now += 1_001;
    expect(await recovered.runOnce()).toBe(1);
  });
});
