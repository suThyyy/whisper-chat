import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Envelope } from '../src/crypto-verification/index.js';
import type { StoredMessage } from '../src/messages/store.js';
import { A1, A2, B, C, D, DIRECT_CHAT, GROUP_CHAT, buildEnvelope, createHarness, getAs, postEnvelope, type Harness } from './message-helpers.js';

interface Page {
  items: StoredMessage[];
  nextCursor: string | null;
}

describe('GET message history and single message', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  const send = async (env: Envelope): Promise<Envelope> => {
    const sender = [A1, A2, B, C].find((d) => d.deviceId === env.header.senderDeviceId);
    if (!sender) throw new Error('unknown sender');
    const response = await postEnvelope(h, sender, env);
    expect(response.statusCode).toBe(201);
    return env;
  };

  it('pages newest first with a (seq,messageId) cursor and limit<=50', async () => {
    const sent: Envelope[] = [];
    for (let i = 0; i < 5; i += 1) sent.push(await send(await buildEnvelope(h.directory, A1)));

    const first = (await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages?limit=2`)).json() as Page;
    expect(first.items.map((m) => m.seq)).toEqual(['5', '4']);
    expect(first.nextCursor).toBe(`4:${sent[3]?.header.messageId}`);
    expect(first.items[0]?.envelope).toEqual(sent[4]);

    const second = (await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages?limit=2&cursor=${first.nextCursor}`)).json() as Page;
    expect(second.items.map((m) => m.seq)).toEqual(['3', '2']);
    const third = (await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages?limit=2&cursor=${second.nextCursor}`)).json() as Page;
    expect(third.items.map((m) => m.seq)).toEqual(['1']);
    expect(third.nextCursor).toBeNull();

    expect((await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages?limit=51`)).statusCode).toBe(400);
    expect((await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages?cursor=abc`)).json().code).toBe('INVALID_CURSOR');
    const all = (await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages`)).json() as Page;
    expect(all.items).toHaveLength(5);
    expect(all.nextCursor).toBeNull();
  });

  it('hides history from non-members (404) and from members outside the original audience', async () => {
    const env = await send(await buildEnvelope(h.directory, A1));
    const id = env.header.messageId;

    expect((await getAs(h, C, `/v1/chats/${DIRECT_CHAT}/messages`)).statusCode).toBe(404);
    expect((await getAs(h, C, `/v1/chats/${DIRECT_CHAT}/messages/${id}`)).statusCode).toBe(404);
    // Wrong chat for a real message id looks like a missing message.
    expect((await getAs(h, A1, `/v1/chats/${GROUP_CHAT}/messages/${id}`)).statusCode).toBe(404);

    // A new member knowing the message ID still gets nothing.
    h.directory.addMember(DIRECT_CHAT, D.userId);
    const page = (await getAs(h, D, `/v1/chats/${DIRECT_CHAT}/messages`)).json() as Page;
    expect(page.items).toEqual([]);
    expect((await getAs(h, D, `/v1/chats/${DIRECT_CHAT}/messages/${id}`)).statusCode).toBe(404);

    const ok = await getAs(h, A2, `/v1/chats/${DIRECT_CHAT}/messages/${id}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ seq: '1', createdAt: h.clock.now, envelope: env });
  });

  it('denies recalled, expired (server clock) and hidden messages', async () => {
    const recalled = await send(await buildEnvelope(h.directory, A1));
    const expiring = await send(await buildEnvelope(h.directory, A1, { expiresAt: h.clock.now + 61_000 }));
    const hidden = await send(await buildEnvelope(h.directory, A1));
    const kept = await send(await buildEnvelope(h.directory, A1));

    const row = h.store.messages.get(recalled.header.messageId);
    if (!row) throw new Error('row missing');
    row.recalledAt = new Date(h.clock.now);
    h.store.hidden.add(`${B.userId}:${hidden.header.messageId}`);
    h.clock.now += 61_000;

    for (const env of [recalled, expiring, hidden]) {
      expect((await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages/${env.header.messageId}`)).statusCode).toBe(404);
    }
    const page = (await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages`)).json() as Page;
    expect(page.items.map((m) => m.envelope.header.messageId)).toEqual([kept.header.messageId]);
    // Hidden only for B; A1 still sees it.
    expect((await getAs(h, A1, `/v1/chats/${DIRECT_CHAT}/messages/${hidden.header.messageId}`)).statusCode).toBe(200);
    expect((await getAs(h, B, `/v1/chats/${DIRECT_CHAT}/messages/${randomUUID()}`)).statusCode).toBe(404);
  });
});

describe('GET /v1/sync', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it('returns ID-only events for the caller device only, after a cursor', async () => {
    const env = await buildEnvelope(h.directory, A1);
    await postEnvelope(h, A1, env);

    const page = (await getAs(h, B, '/v1/sync?after=0&limit=100')).json() as { items: Array<Record<string, unknown>>; cursor: string; hasMore: boolean };
    expect(page.items).toHaveLength(1);
    const event = page.items[0];
    expect(Object.keys(event ?? {}).sort()).toEqual(['chatId', 'cursor', 'eventId', 'kind', 'objectId', 'revision']);
    expect(event).toMatchObject({ kind: 'message', chatId: DIRECT_CHAT, objectId: env.header.messageId, revision: 0 });
    expect(page.cursor).toBe(event?.cursor);
    expect(page.hasMore).toBe(false);

    expect(((await getAs(h, A1, '/v1/sync')).json() as { items: unknown[] }).items).toEqual([]);
    expect(((await getAs(h, A2, '/v1/sync')).json() as { items: unknown[] }).items).toHaveLength(1);
    expect(((await getAs(h, C, '/v1/sync')).json() as { items: unknown[] }).items).toEqual([]);
    expect(((await getAs(h, B, `/v1/sync?after=${page.cursor}`)).json() as { items: unknown[]; cursor: string })).toEqual({
      items: [],
      cursor: page.cursor,
      hasMore: false
    });
  });

  it('pages with hasMore and requires a resync once events after the cursor expired', async () => {
    for (let i = 0; i < 3; i += 1) await postEnvelope(h, A1, await buildEnvelope(h.directory, A1));
    const first = (await getAs(h, B, '/v1/sync?after=0&limit=2')).json() as { items: unknown[]; cursor: string; hasMore: boolean };
    expect(first.items).toHaveLength(2);
    expect(first.hasMore).toBe(true);

    h.clock.now += 8 * 24 * 3600_000;
    const expired = await getAs(h, B, `/v1/sync?after=${first.cursor}`);
    expect(expired.statusCode).toBe(410);
    expect(expired.json().code).toBe('RESYNC_REQUIRED');
    expect((await getAs(h, B, '/v1/sync?after=-1')).statusCode).toBe(400);
    expect((await getAs(h, B, '/v1/sync?limit=101')).statusCode).toBe(400);
  });
});
