/*
 * Harness for the access-slice tests: Fastify + InMemoryAccessStore, users with fixed ids (device
 * keys from tests/security/vectors.json for the roster) and a token map standing in for the JWT
 * verifier.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { InMemoryAccessStore, registerAccessSlice, type AccessSlice } from '../src/chats/index.js';
import type { AccessTokenVerifier, AuthContext } from '../src/messages/ports.js';
import { A1, A2, B, C, D, type VectorDevice } from './message-helpers.js';

export { A1, A2, B, C, D };
export type { VectorDevice };

export interface Reply {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  raw: string;
}

export interface Actor {
  userId: string;
  name: string;
  token: string;
}

export class TokenMap implements AccessTokenVerifier {
  readonly contexts = new Map<string, AuthContext>();
  async verifyAccessToken(token: string): Promise<AuthContext | null> {
    return this.contexts.get(token) ?? null;
  }
}

export interface AccessHarness {
  app: FastifyInstance;
  store: InMemoryAccessStore;
  slice: AccessSlice;
  clock: { now: number };
  reauthOk: { value: boolean };
  an: Actor;
  binh: Actor;
  chi: Actor;
  dung: Actor;
  addUser(name: string): Actor;
  call(actor: Actor | null, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown, headers?: Record<string, string>): Promise<Reply>;
  befriend(a: Actor, b: Actor): Promise<void>;
  directChat(a: Actor, b: Actor): Promise<string>;
  group(owner: Actor, name: string, members?: Array<{ actor: Actor; role?: 'admin' | 'member' }>): Promise<string>;
  close(): Promise<void>;
}

export async function createAccessHarness(): Promise<AccessHarness> {
  const app = Fastify({ bodyLimit: 256 * 1024, logger: false, genReqId: () => randomUUID() });
  const store = new InMemoryAccessStore();
  const tokens = new TokenMap();
  const clock = { now: Date.UTC(2026, 10, 29, 8, 0, 0) };
  const reauthOk = { value: true };
  const slice = registerAccessSlice(app, {
    tokens,
    store,
    reauth: { verify: async (_auth, token) => reauthOk.value && token === 'fresh-reauth-token-0000' },
    now: () => new Date(clock.now)
  });

  const actors: Actor[] = [];
  const register = (userId: string, name: string, deviceId: string): Actor => {
    store.addUser({ id: userId, displayName: name, about: `about ${name}`, createdAt: new Date(clock.now - 86_400_000) });
    const token = `access-token-${userId}`;
    tokens.contexts.set(token, { userId, sessionId: randomUUID(), deviceId });
    const actor = { userId, name, token };
    actors.push(actor);
    return actor;
  };
  const an = register(A1.userId, 'An Nguyen', A1.deviceId);
  const binh = register(B.userId, 'Binh Tran', B.deviceId);
  const chi = register(C.userId, 'Chi Le', C.deviceId);
  const dung = register(D.userId, 'Dung Pham', D.deviceId);
  for (const d of [A1, A2, B, C, D]) {
    store.addDevice({
      userId: d.userId,
      deviceId: d.deviceId,
      keyVersion: d.keyVersion,
      x25519Public: d.bundle.x25519Public,
      ed25519Public: d.bundle.ed25519Public,
      bundleSignature: 'test-only-signature',
      displayName: 'Test device'
    });
  }

  const call: AccessHarness['call'] = async (actor, method, url, body, headers = {}) => {
    const response = await app.inject({
      method,
      url,
      headers: {
        ...(actor ? { authorization: `Bearer ${actor.token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {})
    });
    return { status: response.statusCode, raw: response.body, body: response.body ? safeJson(response.body) : null };
  };

  const must = (reply: Reply, status: number, what: string): void => {
    if (reply.status !== status) throw new Error(`${what}: expected ${status}, got ${reply.status} ${reply.raw}`);
  };

  const befriend = async (a: Actor, b: Actor): Promise<void> => {
    const request = await call(a, 'POST', '/v1/friend-requests', { targetUserId: b.userId });
    if (request.status === 409 && request.body.code === 'ALREADY_FRIENDS') return;
    must(request, 201, 'friend request');
    must(await call(b, 'POST', `/v1/friend-requests/${request.body.id}/accept`), 200, 'accept request');
  };

  const directChat = async (a: Actor, b: Actor): Promise<string> => {
    const reply = await call(a, 'POST', '/v1/chats/direct', { otherUserId: b.userId });
    must(reply, 200, 'direct chat');
    return reply.body.id as string;
  };

  const group = async (owner: Actor, name: string, members: Array<{ actor: Actor; role?: 'admin' | 'member' }> = []): Promise<string> => {
    const created = await call(owner, 'POST', '/v1/groups', { name });
    must(created, 201, 'create group');
    const chatId = created.body.id as string;
    for (const { actor, role } of members) {
      await befriend(owner, actor);
      const invite = await call(owner, 'POST', `/v1/groups/${chatId}/invites`, { userId: actor.userId });
      must(invite, 201, 'invite');
      must(await call(actor, 'POST', `/v1/group-invites/${invite.body.id}/accept`), 200, 'accept invite');
      if (role === 'admin') must(await call(owner, 'PATCH', `/v1/groups/${chatId}/members/${actor.userId}/role`, { role: 'admin' }), 200, 'promote');
    }
    return chatId;
  };

  await app.ready();
  return {
    app,
    store,
    slice,
    clock,
    reauthOk,
    an,
    binh,
    chi,
    dung,
    addUser: (name) => register(randomUUID(), name, randomUUID()),
    call,
    befriend,
    directChat,
    group,
    close: () => app.close()
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
