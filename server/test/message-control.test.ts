import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeGateway, createGateway } from '../src/app.js';
import { controlSigningBytes, verifyRecallSignature, type RecallControl } from '../src/messages/control-crypto.js';
import { auth, createFilesHarness, postRecall, signRecall, type FilesHarness } from './files-helpers.js';
import { A1, A2, B, C, D, DIRECT_CHAT, GROUP_CHAT, buildEnvelope, postEnvelope, tokenFor, type Harness, type VectorDevice } from './message-helpers.js';

const golden = JSON.parse(readFileSync(new URL('../../tests/security/vectors.json', import.meta.url), 'utf8')) as {
  recall: { control: RecallControl; signingInputHex: string };
};

const MINUTE = 60_000;

async function send(h: FilesHarness, sender: VectorDevice, chatId = DIRECT_CHAT): Promise<string> {
  const env = await buildEnvelope(h.directory, sender, { chatId, mutate: (e) => (e.header.clientSentAt = h.clock.now) });
  const res = await postEnvelope({ app: h.app } as Harness, sender, env);
  if (res.statusCode !== 201) throw new Error(`send failed ${res.statusCode}`);
  return env.header.messageId;
}

const getMessage = (h: FilesHarness, d: VectorDevice, chatId: string, messageId: string) =>
  h.app.inject({ method: 'GET', url: `/v1/chats/${chatId}/messages/${messageId}`, headers: auth(d) });

async function history(h: FilesHarness, d: VectorDevice, chatId: string): Promise<string[]> {
  const res = await h.app.inject({ method: 'GET', url: `/v1/chats/${chatId}/messages`, headers: auth(d) });
  expect(res.statusCode).toBe(200);
  return (res.json() as { items: Array<{ envelope: { header: { messageId: string } } }> }).items.map((i) => i.envelope.header.messageId);
}

async function syncKinds(h: FilesHarness, d: VectorDevice): Promise<Array<{ kind: string; objectId: string; revision: number }>> {
  const res = await h.app.inject({ method: 'GET', url: '/v1/sync', headers: auth(d) });
  return (res.json() as { items: Array<{ kind: string; objectId: string; revision: number }> }).items;
}

describe('recall control signature', () => {
  it('signs exactly the bytes of src/security/control.js (golden vector)', () => {
    const { control, signingInputHex } = golden.recall;
    expect(Buffer.from(controlSigningBytes(control)).toString('hex')).toBe(signingInputHex);
    const actor = [A1, A2, B, C, D].find((d) => d.userId === control.actorUid && d.deviceId === control.actorDid);
    expect(actor).toBeDefined();
    expect(verifyRecallSignature(control, actor?.bundle.ed25519Public ?? '')).toBe(true);
    expect(verifyRecallSignature({ ...control, issuedAt: control.issuedAt + 1 }, actor?.bundle.ed25519Public ?? '')).toBe(false);
  });
});

describe('POST /v1/chats/:chatId/messages/:messageId/recall', () => {
  let h: FilesHarness;
  beforeEach(async () => {
    h = await createFilesHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it('recalls within 10 minutes, emits recall inbox events and is idempotent per controlId', async () => {
    const messageId = await send(h, A1);
    h.clock.now += 9 * MINUTE;
    const control = signRecall(A1, { chatId: DIRECT_CHAT, messageId });
    const res = await postRecall(h, A1, control);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ messageId, recalledAt: h.clock.now, idempotent: false });

    // GET serves the stored signed control instead of the envelope; recipients verify it.
    const recalled = await getMessage(h, B, DIRECT_CHAT, messageId);
    expect(recalled.statusCode).toBe(200);
    const body = recalled.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['createdAt', 'recallControl', 'recalledAt', 'seq']);
    expect(body).toMatchObject({ seq: '1', recalledAt: h.clock.now, recallControl: control });
    expect(verifyRecallSignature(body.recallControl as RecallControl, A1.bundle.ed25519Public)).toBe(true);
    expect(await history(h, B, DIRECT_CHAT)).not.toContain(messageId);
    // Not in the audience / hidden: still 404.
    expect((await getMessage(h, D, DIRECT_CHAT, messageId)).statusCode).toBe(404);
    expect(h.messages.jobs.filter((j) => j.kind === 'push.recall' && j.idempotencyKey === `push.recall:${messageId}`)).toHaveLength(1);

    const bEvents = await syncKinds(h, B);
    expect(bEvents.map((e) => e.kind)).toEqual(['message', 'recall']);
    expect(bEvents[1]).toMatchObject({ kind: 'recall', objectId: messageId, revision: 1 });
    expect((await syncKinds(h, A2)).some((e) => e.kind === 'recall')).toBe(true);
    expect((await syncKinds(h, A1)).some((e) => e.kind === 'recall')).toBe(false); // issuing device

    // Same control again, even after the window: idempotent, no new events.
    h.clock.now += 30 * MINUTE;
    const again = await postRecall(h, A1, control);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ messageId, recalledAt: h.clock.now - 30 * MINUTE, idempotent: true });
    expect((await syncKinds(h, B)).length).toBe(2);

    // A different control for an already recalled message.
    const other = await postRecall(h, A2, signRecall(A2, { chatId: DIRECT_CHAT, messageId }));
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ code: 'ALREADY_RECALLED' });
  });

  it('hides a recalled message (and its control) from a user who deleted it for themselves', async () => {
    const messageId = await send(h, A1);
    expect((await postRecall(h, A1, signRecall(A1, { chatId: DIRECT_CHAT, messageId }))).statusCode).toBe(200);
    const hide = await h.app.inject({ method: 'DELETE', url: `/v1/chats/${DIRECT_CHAT}/messages/${messageId}/local`, headers: auth(B) });
    expect(hide.statusCode).toBe(204);
    expect((await getMessage(h, B, DIRECT_CHAT, messageId)).statusCode).toBe(404);
    expect((await getMessage(h, A2, DIRECT_CHAT, messageId)).statusCode).toBe(200);
  });

  it('allows any device of the original sender (actor = authenticated device)', async () => {
    const messageId = await send(h, A1);
    const res = await postRecall(h, A2, signRecall(A2, { chatId: DIRECT_CHAT, messageId }));
    expect(res.statusCode).toBe(200);
  });

  it('rejects recall after 10 minutes of server createdAt', async () => {
    const messageId = await send(h, A1);
    h.clock.now += 10 * MINUTE + 1;
    // A backdated issuedAt does not help: the server clock decides.
    const res = await postRecall(h, A1, signRecall(A1, { chatId: DIRECT_CHAT, messageId, issuedAt: h.clock.now - 11 * MINUTE }));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'RECALL_WINDOW_EXPIRED' });
    expect((await getMessage(h, B, DIRECT_CHAT, messageId)).statusCode).toBe(200);
  });

  it('rejects another member recalling someone else\'s message', async () => {
    const messageId = await send(h, A1, GROUP_CHAT);
    const res = await postRecall(h, B, signRecall(B, { chatId: GROUP_CHAT, messageId }));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'NOT_ORIGINAL_SENDER' });
    expect((await getMessage(h, C, GROUP_CHAT, messageId)).statusCode).toBe(200);
  });

  it('rejects a bad signature, a foreign key and an actor that is not the caller', async () => {
    const messageId = await send(h, A1);
    const tampered = { ...signRecall(A1, { chatId: DIRECT_CHAT, messageId }), issuedAt: 1 };
    const bad = await postRecall(h, A1, tampered);
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ code: 'E2EE_VERIFICATION_FAILED' });

    // Claims to be A1 but signed with B's key.
    const forged = signRecall(B, { chatId: DIRECT_CHAT, messageId, actorUid: A1.userId, actorDid: A1.deviceId });
    const forgedRes = await postRecall(h, A1, forged);
    expect(forgedRes.statusCode).toBe(400);
    expect(forgedRes.json()).toMatchObject({ code: 'E2EE_VERIFICATION_FAILED' });

    // Valid A1 control replayed through A2's session.
    const replay = await postRecall(h, A2, signRecall(A1, { chatId: DIRECT_CHAT, messageId }));
    expect(replay.statusCode).toBe(403);

    // Unknown key version.
    const wrongVersion = await postRecall(h, A1, signRecall(A1, { chatId: DIRECT_CHAT, messageId, actorKeyVersion: 7 }));
    expect(wrongVersion.statusCode).toBe(400);

    expect((await getMessage(h, B, DIRECT_CHAT, messageId)).statusCode).toBe(200);
  });

  it('rejects malformed controls, path mismatches, non-members and unknown messages', async () => {
    const messageId = await send(h, A1);
    const control = signRecall(A1, { chatId: DIRECT_CHAT, messageId });
    expect((await postRecall(h, A1, { ...control, extra: 1 })).statusCode).toBe(400);
    expect((await postRecall(h, A1, { ...control, domain: 'whisperchat/envelope/v1' })).statusCode).toBe(400);
    expect((await postRecall(h, A1, control, { chatId: DIRECT_CHAT, messageId: randomUUID() })).statusCode).toBe(400);
    const unknown = randomUUID();
    expect((await postRecall(h, A1, signRecall(A1, { chatId: DIRECT_CHAT, messageId: unknown }))).statusCode).toBe(404);
    expect((await postRecall(h, D, signRecall(D, { chatId: DIRECT_CHAT, messageId }))).statusCode).toBe(404);
    const dup = await h.app.inject({
      method: 'POST',
      url: `/v1/chats/${DIRECT_CHAT}/messages/${messageId}/recall`,
      headers: { ...auth(A1), 'content-type': 'application/json' },
      payload: '{"version":"wc-e2ee-v1","version":"wc-e2ee-v1"}'
    });
    expect(dup.statusCode).toBe(400);
  });

  it('rejects reusing a controlId for another message', async () => {
    const m1 = await send(h, A1);
    const m2 = await send(h, A1);
    const controlId = randomUUID();
    expect((await postRecall(h, A1, signRecall(A1, { chatId: DIRECT_CHAT, messageId: m1, controlId }))).statusCode).toBe(200);
    const res = await postRecall(h, A1, signRecall(A1, { chatId: DIRECT_CHAT, messageId: m2, controlId }));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'CONTROL_ID_REUSED' });
  });
});

describe('delete-for-me and clear chat', () => {
  let h: FilesHarness;
  beforeEach(async () => {
    h = await createFilesHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  const hide = (d: VectorDevice, chatId: string, messageId: string) =>
    h.app.inject({ method: 'DELETE', url: `/v1/chats/${chatId}/messages/${messageId}/local`, headers: auth(d) });
  const clear = (d: VectorDevice, chatId: string) =>
    h.app.inject({ method: 'POST', url: `/v1/chats/${chatId}/clear`, headers: auth(d) });

  it('hides a message only for the calling user (all of their devices)', async () => {
    const m1 = await send(h, A1);
    const m2 = await send(h, B);
    expect((await hide(B, DIRECT_CHAT, m1)).statusCode).toBe(204);
    expect((await hide(B, DIRECT_CHAT, m1)).statusCode).toBe(204); // idempotent
    expect(await history(h, B, DIRECT_CHAT)).toEqual([m2]);
    expect((await getMessage(h, B, DIRECT_CHAT, m1)).statusCode).toBe(404);
    expect(await history(h, A1, DIRECT_CHAT)).toEqual([m2, m1]);
    expect(await history(h, A2, DIRECT_CHAT)).toEqual([m2, m1]);

    expect((await hide(A2, DIRECT_CHAT, m2)).statusCode).toBe(204);
    expect(await history(h, A1, DIRECT_CHAT)).toEqual([m1]); // same user, other device
    expect(await history(h, B, DIRECT_CHAT)).toEqual([m2]);
  });

  it('refuses to hide for non-members or unknown messages', async () => {
    const m1 = await send(h, A1);
    expect((await hide(C, DIRECT_CHAT, m1)).statusCode).toBe(404);
    expect((await hide(B, DIRECT_CHAT, randomUUID())).statusCode).toBe(404);
    expect((await hide(B, GROUP_CHAT, m1)).statusCode).toBe(404);
    expect((await h.app.inject({ method: 'DELETE', url: `/v1/chats/${DIRECT_CHAT}/messages/${m1}/local` })).statusCode).toBe(401);
  });

  it('clears every message up to the current seq for the calling user only', async () => {
    const m1 = await send(h, A1, GROUP_CHAT);
    const m2 = await send(h, B, GROUP_CHAT);
    const m3 = await send(h, C, GROUP_CHAT);
    const res = await clear(B, GROUP_CHAT);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ clearedThroughSeq: '3' });
    expect(await history(h, B, GROUP_CHAT)).toEqual([]);
    expect(await history(h, A1, GROUP_CHAT)).toEqual([m3, m2, m1]);
    expect(await history(h, C, GROUP_CHAT)).toEqual([m3, m2, m1]);

    const m4 = await send(h, C, GROUP_CHAT);
    expect(await history(h, B, GROUP_CHAT)).toEqual([m4]);
    expect((await clear(D, GROUP_CHAT)).statusCode).toBe(404);
  });
});

describe('control routes without dependencies', () => {
  it('are fail-closed (401)', async () => {
    const gateway = createGateway();
    await gateway.app.ready();
    try {
      const res = await gateway.app.inject({
        method: 'POST',
        url: `/v1/chats/${DIRECT_CHAT}/messages/${randomUUID()}/recall`,
        headers: { authorization: `Bearer ${tokenFor(A1)}`, 'content-type': 'application/json' },
        payload: '{}'
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await closeGateway(gateway);
    }
  });
});
