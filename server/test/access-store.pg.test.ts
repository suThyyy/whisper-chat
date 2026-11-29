/*
 * PostgreSQL integration test for PrismaAccessStore (raw SQL, row/advisory locks) behind the real
 * routes, plus the roster -> message-send hand-off with the Lát 2 messaging slice.
 *
 * Runs only when TEST_DATABASE_URL points at a migrated database whose name ends in "_test"; it
 * TRUNCATEs the social, chat and message tables.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { Server as SocketServer } from 'socket.io';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { computeRosterHash, toBase64Url, type Envelope } from '../src/crypto-verification/index.js';
import { PrismaAccessStore, registerAccessSlice, type AccessSlice } from '../src/chats/index.js';
import { PrismaMessageStore, registerMessaging } from '../src/messages/index.js';
import type { AccessTokenVerifier, AuthContext } from '../src/messages/ports.js';
import { A1, A2, B, C, D, sign, tokenFor, type VectorDevice } from './message-helpers.js';
import { DATABASE_URL, PgDirectory, insertDevice, nextCounter, pgEnabled } from './pg-fixtures.js';

const REAUTH = 'fresh-reauth-token-0000';

interface Person {
  userId: string;
  token: string;
}

describe.skipIf(!pgEnabled)('PrismaAccessStore on PostgreSQL', () => {
  let db: PrismaClient;
  let app: FastifyInstance;
  let io: SocketServer;
  let slice: AccessSlice;
  const extra = new Map<string, AuthContext>();

  const an: Person = { userId: A1.userId, token: tokenFor(A1) };
  const binh: Person = { userId: B.userId, token: tokenFor(B) };
  const chi: Person = { userId: C.userId, token: tokenFor(C) };
  const dung: Person = { userId: D.userId, token: tokenFor(D) };

  const api = async (who: Person, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${who.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {})
    });
    return { status: response.statusCode, raw: response.body, body: (response.body ? JSON.parse(response.body) : null) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const count = async (table: string, where = 'TRUE', ...params: unknown[]): Promise<number> => {
    const rows = await db.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS "n" FROM "${table}" WHERE ${where}`, ...params);
    return rows[0]?.n ?? -1;
  };
  const befriend = async (a: Person, b: Person): Promise<void> => {
    const request = await api(a, 'POST', '/v1/friend-requests', { targetUserId: b.userId });
    expect(request.status).toBe(201);
    expect((await api(b, 'POST', `/v1/friend-requests/${request.body.id}/accept`)).status).toBe(200);
  };
  const ensureFriends = async (a: Person, b: Person): Promise<void> => {
    const friends = (await api(a, 'GET', '/v1/friends')).body.items as Array<{ id: string }>;
    if (friends.some((u) => u.id === b.userId)) return;
    const incoming = (await api(a, 'GET', '/v1/friend-requests?direction=incoming')).body.items as Array<{ id: string; requesterId: string }>;
    const theirs = incoming.find((r) => r.requesterId === b.userId);
    if (theirs) {
      expect((await api(a, 'POST', `/v1/friend-requests/${theirs.id}/accept`)).status).toBe(200);
      return;
    }
    const outgoing = (await api(a, 'GET', '/v1/friend-requests?direction=outgoing')).body.items as Array<{ id: string; recipientId: string }>;
    const mine = outgoing.find((r) => r.recipientId === b.userId);
    if (mine) {
      expect((await api(b, 'POST', `/v1/friend-requests/${mine.id}/accept`)).status).toBe(200);
      return;
    }
    await befriend(a, b);
  };
  const newPerson = async (name: string, friendOf?: Person): Promise<Person> => {
    const userId = randomUUID();
    await db.$executeRawUnsafe(
      `INSERT INTO "User" ("id","normalizedEmail","passwordHash","displayName","updatedAt") VALUES ($1::uuid,$2,'not-a-real-hash',$3,now())`,
      userId,
      `${userId}@example.invalid`,
      name
    );
    const token = `access-token-${userId}`;
    extra.set(token, { userId, sessionId: randomUUID(), deviceId: randomUUID() });
    const person = { userId, token };
    if (friendOf) await befriend(friendOf, person);
    return person;
  };
  const membersOf = async (who: Person, chatId: string): Promise<Record<string, string>> => {
    const reply = await api(who, 'GET', `/v1/groups/${chatId}/members`);
    return Object.fromEntries(reply.body.members.map((m: { userId: string; role: string }) => [m.userId, m.role]));
  };
  const chatRow = async (chatId: string) =>
    (await db.$queryRawUnsafe<Array<{ membershipVersion: number; dissolvedAt: Date | null; name: string | null }>>(
      `SELECT "membershipVersion", "dissolvedAt", "name" FROM "Chat" WHERE "id" = $1::uuid`,
      chatId
    ))[0];

  beforeAll(async () => {
    if (!DATABASE_URL) throw new Error('TEST_DATABASE_URL missing');
    db = new PrismaClient({ datasourceUrl: DATABASE_URL });
    await db.$executeRawUnsafe(
      `TRUNCATE "GroupInvite", "Block", "Friendship", "Attachment", "OutboxJob", "InboxEvent", "MessageHide", "DeviceMessageDedup",
                "MessageRecipient", "Message", "ChatUserState", "Membership", "Chat", "DeviceKeyVersion", "Device", "User" CASCADE`
    );
    const names = new Map([
      [A1.userId, 'An Nguyen'],
      [B.userId, 'Binh Tran'],
      [C.userId, 'Chi Le'],
      [D.userId, 'Dung Pham']
    ]);
    for (const [userId, name] of names) {
      await db.$executeRawUnsafe(
        `INSERT INTO "User" ("id","normalizedEmail","passwordHash","displayName","updatedAt") VALUES ($1::uuid,$2,'not-a-real-hash',$3,now())`,
        userId,
        `${name.split(' ')[0]?.toLowerCase()}@example.invalid`,
        name
      );
    }
    for (const d of [A1, A2, B, C, D]) await insertDevice(db, d);

    const directory = new PgDirectory(db);
    const tokens: AccessTokenVerifier = {
      verifyAccessToken: async (token) => extra.get(token) ?? directory.verifyAccessToken(token)
    };
    app = Fastify({ bodyLimit: 256 * 1024, logger: false });
    io = new SocketServer(app.server, { transports: ['websocket'] });
    slice = registerAccessSlice(app, {
      tokens,
      store: new PrismaAccessStore(db),
      reauth: { verify: async (_auth, token) => token === REAUTH }
    });
    registerMessaging(app, io, { tokens, deviceKeys: directory, chats: slice.chats, store: new PrismaMessageStore(db) });
    await app.ready();
  });

  afterAll(async () => {
    if (io) await new Promise<void>((resolve) => io.close(() => resolve()));
    if (app) await app.close();
    if (db) await db.$disconnect();
  });

  it('searches by name prefix without e-mail, escapes LIKE wildcards and pages with a cursor', async () => {
    const reply = await api(an, 'GET', '/v1/users?query=bin');
    expect(reply.status).toBe(200);
    expect(reply.body.items).toEqual([expect.objectContaining({ id: binh.userId, displayName: 'Binh Tran' })]);
    expect(reply.raw).not.toMatch(/@|email|password/i);
    expect((await api(an, 'GET', '/v1/users?query=%25%25%25')).body.items).toHaveLength(0);
    expect((await api(an, 'GET', '/v1/users?query=Bi')).status).toBe(400);

    for (let i = 0; i < 22; i += 1) await newPerson(`Zeta ${String(i).padStart(2, '0')}`);
    const first = await api(an, 'GET', '/v1/users?query=Zeta');
    expect(first.body.items).toHaveLength(20);
    const second = await api(an, 'GET', `/v1/users?query=Zeta&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    expect(second.body.items).toHaveLength(2);
    expect(new Set([...first.body.items, ...second.body.items].map((u: { id: string }) => u.id)).size).toBe(22);
  });

  it('runs the friend state machine and keeps one canonical row per pair', async () => {
    const request = await api(an, 'POST', '/v1/friend-requests', { targetUserId: binh.userId });
    expect(request.status).toBe(201);
    expect((await api(an, 'POST', `/v1/friend-requests/${request.body.id}/accept`)).status).toBe(403);
    expect((await api(chi, 'POST', `/v1/friend-requests/${request.body.id}/accept`)).status).toBe(404);
    expect((await api(an, 'POST', '/v1/friend-requests', { targetUserId: binh.userId })).status).toBe(409);
    expect((await api(binh, 'POST', '/v1/friend-requests', { targetUserId: an.userId })).status).toBe(409);
    const incoming = await api(binh, 'GET', '/v1/friend-requests?direction=incoming');
    expect(incoming.body.items.map((r: { id: string }) => r.id)).toEqual([request.body.id]);
    expect(incoming.body.items[0].user).toMatchObject({ id: an.userId, displayName: 'An Nguyen' });
    expect(incoming.raw).not.toMatch(/@|email/i);
    expect((await api(an, 'GET', '/v1/friend-requests?direction=outgoing')).body.items[0].user.id).toBe(binh.userId);
    expect((await api(binh, 'POST', `/v1/friend-requests/${request.body.id}/accept`)).status).toBe(200);
    expect(await count('Friendship', `"status" = 'ACCEPTED' AND "lowUserId" < "highUserId"`)).toBe(1);
    expect((await api(an, 'GET', '/v1/friends')).body.items.map((u: { id: string }) => u.id)).toEqual([binh.userId]);

    await befriend(an, chi);
    expect((await api(an, 'DELETE', `/v1/friends/${chi.userId}`)).status).toBe(204);
    expect((await api(an, 'DELETE', `/v1/friends/${chi.userId}`)).status).toBe(404);
    const rejected = await api(an, 'POST', '/v1/friend-requests', { targetUserId: chi.userId });
    expect((await api(chi, 'POST', `/v1/friend-requests/${rejected.body.id}/reject`)).status).toBe(204);
    expect((await api(an, 'POST', '/v1/friend-requests', { targetUserId: chi.userId })).status).toBe(201);
    expect(await count('Friendship', `"lowUserId" = ANY($1::uuid[]) AND "highUserId" = ANY($1::uuid[])`, [an.userId, chi.userId].sort())).toBe(1);
  });

  it('blocks: hides from search, refuses requests and direct chats, removes the friendship', async () => {
    await befriend(chi, dung);
    expect((await api(chi, 'PUT', `/v1/blocks/${dung.userId}`)).status).toBe(204);
    expect(await count('Block', `"ownerId" = $1::uuid AND "targetId" = $2::uuid`, chi.userId, dung.userId)).toBe(1);
    expect(await count('Friendship', `"lowUserId" = ANY($1::uuid[]) AND "highUserId" = ANY($1::uuid[])`, [chi.userId, dung.userId].sort())).toBe(0);
    expect((await api(dung, 'GET', '/v1/users?query=Chi')).body.items).toHaveLength(0);
    expect((await api(dung, 'POST', '/v1/friend-requests', { targetUserId: chi.userId })).status).toBe(404);
    expect((await api(chi, 'POST', '/v1/friend-requests', { targetUserId: dung.userId })).status).toBe(403);
    expect((await api(dung, 'POST', '/v1/chats/direct', { otherUserId: chi.userId })).status).toBe(403);
    expect((await api(chi, 'PUT', `/v1/blocks/${dung.userId}`)).status).toBe(204);
    expect((await api(chi, 'GET', '/v1/blocks')).body.items.map((u: { id: string }) => u.id)).toEqual([dung.userId]);
    expect((await api(chi, 'DELETE', `/v1/blocks/${dung.userId}`)).status).toBe(204);
    expect(await count('Block', `"ownerId" = $1::uuid`, chi.userId)).toBe(0);
  });

  it('creates exactly one direct chat per pair, even under concurrent requests', async () => {
    expect((await api(an, 'POST', '/v1/chats/direct', { otherUserId: dung.userId })).status).toBe(403);
    const replies = await Promise.all([
      api(an, 'POST', '/v1/chats/direct', { otherUserId: binh.userId }),
      api(binh, 'POST', '/v1/chats/direct', { otherUserId: an.userId }),
      api(an, 'POST', '/v1/chats/direct', { otherUserId: binh.userId }),
      api(binh, 'POST', '/v1/chats/direct', { otherUserId: an.userId })
    ]);
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const ids = new Set(replies.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    const chatId = [...ids][0] as string;
    expect(await count('Chat', `"type" = 'DIRECT' AND "directPairKey" = $1`, [an.userId, binh.userId].sort().join(':'))).toBe(1);
    expect(await count('Membership', `"chatId" = $1::uuid AND "leftAt" IS NULL`, chatId)).toBe(2);
    expect((await api(an, 'GET', '/v1/chats')).body.items.map((c: { id: string }) => c.id)).toContain(chatId);
    expect((await api(chi, 'GET', '/v1/chats')).body.items.map((c: { id: string }) => c.id)).not.toContain(chatId);
  });

  it('serves a roster whose hash is computeRosterHash and which equals the Lát 2 directory snapshot; outsiders get 404', async () => {
    const chatId = (await api(an, 'POST', '/v1/chats/direct', { otherUserId: binh.userId })).body.id as string;
    const reply = await api(binh, 'GET', `/v1/chats/${chatId}/roster`);
    expect(reply.status).toBe(200);
    const roster = reply.body;
    expect(roster.devices).toHaveLength(3);
    expect(roster.rosterHash).toBe(computeRosterHash(roster.devices));
    expect(roster.rosterRevision).toEqual({
      membershipVersion: roster.membershipRevision,
      deviceVersions: [A1.userId, B.userId].sort().map((userId) => ({ userId, version: 1 }))
    });
    const reference = await new PgDirectory(db).getRoster(chatId);
    expect(reference?.membershipVersion).toBe(roster.membershipRevision);
    expect(reference?.deviceVersions).toEqual(roster.rosterRevision.deviceVersions);
    expect(computeRosterHash(reference?.devices ?? [])).toBe(roster.rosterHash);
    expect(await slice.chats.getRoster(chatId)).toEqual(expect.objectContaining({ membershipVersion: roster.membershipRevision }));

    const outsider = await api(chi, 'GET', `/v1/chats/${chatId}/roster`);
    const missing = await api(chi, 'GET', `/v1/chats/${randomUUID()}/roster`);
    expect(outsider.status).toBe(404);
    expect(outsider.body.code).toBe(missing.body.code);
    expect(outsider.raw).not.toContain(A1.deviceId);
  });

  it('enforces the group matrix on real rows and bumps membershipVersion in the same transaction', async () => {
    const chatId = (await api(an, 'POST', '/v1/groups', { name: 'Demo' })).body.id as string;
    expect(await membersOf(an, chatId)).toEqual({ [an.userId]: 'owner' });
    expect((await api(an, 'GET', `/v1/groups/${chatId}/members`)).body.myRole).toBe('owner');
    for (const p of [binh, chi, dung]) {
      await ensureFriends(an, p);
      const invite = await api(an, 'POST', `/v1/groups/${chatId}/invites`, { userId: p.userId });
      expect(invite.status).toBe(201);
      expect((await api(p, 'GET', '/v1/group-invites')).body.items[0]).toMatchObject({ id: invite.body.id, chatName: 'Demo', inviterName: 'An Nguyen' });
      expect((await api(p, 'POST', `/v1/group-invites/${invite.body.id}/accept`)).status).toBe(200);
    }
    expect((await chatRow(chatId))?.membershipVersion).toBe(4);
    expect((await api(an, 'PATCH', `/v1/groups/${chatId}/members/${binh.userId}/role`, { role: 'admin' })).status).toBe(200);
    expect((await chatRow(chatId))?.membershipVersion).toBe(5);

    expect((await api(chi, 'PATCH', `/v1/groups/${chatId}`, { name: 'Hijack' })).status).toBe(403);
    expect((await api(chi, 'DELETE', `/v1/groups/${chatId}/members/${dung.userId}`)).status).toBe(403);
    expect((await api(binh, 'DELETE', `/v1/groups/${chatId}/members/${an.userId}`)).status).toBe(403);
    expect((await api(binh, 'PATCH', `/v1/groups/${chatId}/members/${chi.userId}/role`, { role: 'admin' })).status).toBe(403);
    expect((await chatRow(chatId))?.name).toBe('Demo');
    expect((await chatRow(chatId))?.membershipVersion).toBe(5);

    expect((await api(binh, 'PATCH', `/v1/groups/${chatId}`, { name: 'Renamed' })).status).toBe(200);
    expect((await api(binh, 'DELETE', `/v1/groups/${chatId}/members/${chi.userId}`)).status).toBe(204);
    expect((await chatRow(chatId))?.membershipVersion).toBe(6);
    expect((await chatRow(chatId))?.name).toBe('Renamed');
    expect((await api(chi, 'GET', `/v1/chats/${chatId}/roster`)).status).toBe(404);
    expect(await membersOf(an, chatId)).toEqual({ [an.userId]: 'owner', [binh.userId]: 'admin', [dung.userId]: 'member' });

    expect((await api(dung, 'POST', `/v1/groups/${chatId}/leave`)).status).toBe(204);
    expect((await api(an, 'POST', `/v1/groups/${chatId}/leave`)).body.code).toBe('OWNER_MUST_TRANSFER');
    expect((await api(an, 'POST', `/v1/groups/${chatId}/transfer-owner`, { newOwnerUserId: binh.userId, reauthToken: REAUTH })).status).toBe(204);
    expect(await membersOf(binh, chatId)).toEqual({ [an.userId]: 'admin', [binh.userId]: 'owner' });
    expect(await count('Membership', `"chatId" = $1::uuid AND "role" = 'OWNER' AND "leftAt" IS NULL`, chatId)).toBe(1);

    expect((await api(an, 'DELETE', `/v1/groups/${chatId}`, undefined, { 'x-reauth-token': REAUTH })).status).toBe(403);
    expect((await api(binh, 'DELETE', `/v1/groups/${chatId}`)).status).toBe(403);
    expect((await api(binh, 'DELETE', `/v1/groups/${chatId}`, undefined, { 'x-reauth-token': REAUTH })).status).toBe(204);
    expect((await chatRow(chatId))?.dissolvedAt).not.toBeNull();
    expect((await api(an, 'GET', `/v1/chats/${chatId}/roster`)).status).toBe(404);
    expect(await slice.chats.isActiveMember(chatId, binh.userId)).toBe(false);
  });

  it('keeps a group at 10 members when invites are accepted concurrently', async () => {
    const owner = await newPerson('Cap Owner');
    const chatId = (await api(owner, 'POST', '/v1/groups', { name: 'Cap' })).body.id as string;
    const joiners: Array<{ person: Person; inviteId: string }> = [];
    for (let i = 0; i < 11; i += 1) {
      const person = await newPerson(`Joiner ${i}`, owner);
      const invite = await api(owner, 'POST', `/v1/groups/${chatId}/invites`, { userId: person.userId });
      expect(invite.status).toBe(201);
      joiners.push({ person, inviteId: invite.body.id });
    }
    const results = await Promise.all(joiners.map((j) => api(j.person, 'POST', `/v1/group-invites/${j.inviteId}/accept`)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(9);
    expect(statuses.filter((s) => s === 409)).toHaveLength(2);
    expect(statuses.some((s) => s >= 500)).toBe(false);
    expect(await count('Membership', `"chatId" = $1::uuid AND "leftAt" IS NULL`, chatId)).toBe(10);
    expect((await chatRow(chatId))?.membershipVersion).toBe(10);
  });

  it('does not deadlock or 500 when kicks, leaves, accepts, renames and role changes race', async () => {
    const owner = await newPerson('Race Owner');
    const members: Person[] = [];
    for (let i = 0; i < 4; i += 1) members.push(await newPerson(`Racer ${i}`, owner));
    const chatId = (await api(owner, 'POST', '/v1/groups', { name: 'Race' })).body.id as string;
    for (const p of members.slice(0, 3)) {
      const invite = await api(owner, 'POST', `/v1/groups/${chatId}/invites`, { userId: p.userId });
      await api(p, 'POST', `/v1/group-invites/${invite.body.id}/accept`);
    }
    const pending = await api(owner, 'POST', `/v1/groups/${chatId}/invites`, { userId: (members[3] as Person).userId });
    const results = await Promise.all([
      api(owner, 'DELETE', `/v1/groups/${chatId}/members/${(members[0] as Person).userId}`),
      api(members[1] as Person, 'POST', `/v1/groups/${chatId}/leave`),
      api(members[3] as Person, 'POST', `/v1/group-invites/${pending.body.id}/accept`),
      api(owner, 'PATCH', `/v1/groups/${chatId}`, { name: 'Raced' }),
      api(owner, 'PATCH', `/v1/groups/${chatId}/members/${(members[2] as Person).userId}/role`, { role: 'admin' }),
      api(members[2] as Person, 'PATCH', `/v1/groups/${chatId}`, { name: 'Also' })
    ]);
    expect(results.some((r) => r.status >= 500)).toBe(false);
    const active = await count('Membership', `"chatId" = $1::uuid AND "leftAt" IS NULL`, chatId);
    const bumps = (await chatRow(chatId))?.membershipVersion ?? 0;
    expect(active).toBeGreaterThanOrEqual(2);
    expect(bumps).toBeGreaterThanOrEqual(5);
    expect(await count('Membership', `"chatId" = $1::uuid AND "role" = 'OWNER' AND "leftAt" IS NULL`, chatId)).toBe(1);
  });

  it('hands the roster to the send path: kick turns the old envelope into ROSTER_CHANGED, the new roster sends', async () => {
    const chatId = (await api(an, 'POST', '/v1/groups', { name: 'Send' })).body.id as string;
    for (const p of [binh, chi]) {
      await ensureFriends(an, p);
      const invite = await api(an, 'POST', `/v1/groups/${chatId}/invites`, { userId: p.userId });
      await api(p, 'POST', `/v1/group-invites/${invite.body.id}/accept`);
    }
    const build = async (sender: VectorDevice, who: Person): Promise<Envelope> => {
      const roster = (await api(who, 'GET', `/v1/chats/${chatId}/roster`)).body;
      const sorted = [...roster.devices].sort((a: { userId: string; deviceId: string }, b: { userId: string; deviceId: string }) =>
        a.userId !== b.userId ? (a.userId < b.userId ? -1 : 1) : a.deviceId < b.deviceId ? -1 : 1
      );
      const b64 = (n: number): string => toBase64Url(new Uint8Array(randomBytes(n)));
      return sign(
        {
          version: 'wc-e2ee-v1',
          suite: 'X25519-HKDFSHA256-A256GCM-Ed25519',
          header: {
            chatId,
            messageId: randomUUID(),
            senderUserId: sender.userId,
            senderDeviceId: sender.deviceId,
            senderKeyVersion: sender.keyVersion,
            senderCounter: nextCounter(),
            type: 'text',
            clientSentAt: Date.now(),
            expiresAt: null,
            rosterRevision: roster.rosterRevision,
            rosterHash: roster.rosterHash
          },
          recipients: sorted.map((d: { userId: string; deviceId: string; keyVersion: number }) => ({ userId: d.userId, deviceId: d.deviceId, keyVersion: d.keyVersion })),
          payload: { nonce: b64(12), ciphertext: b64(48), tag: b64(16) },
          wraps: sorted.map((d: { userId: string; deviceId: string; keyVersion: number }) => ({
            userId: d.userId,
            deviceId: d.deviceId,
            keyVersion: d.keyVersion,
            salt: b64(32),
            nonce: b64(12),
            ciphertext: b64(32),
            tag: b64(16)
          })),
          signature: ''
        },
        sender
      );
    };
    const send = (who: Person, env: Envelope) =>
      api(who, 'POST', `/v1/chats/${chatId}/messages`, env, { 'idempotency-key': env.header.messageId });

    const first = await build(A1, an);
    expect((await send(an, first)).status).toBe(201);

    const stale = await build(A1, an);
    const kickedEnvelope = await build(C, chi);
    expect((await api(an, 'DELETE', `/v1/groups/${chatId}/members/${chi.userId}`)).status).toBe(204);
    const rejected = await send(an, stale);
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('ROSTER_CHANGED');

    const fresh = await build(A1, an);
    expect(fresh.header.rosterRevision.membershipVersion).toBe(stale.header.rosterRevision.membershipVersion + 1);
    expect(fresh.recipients.some((r) => r.userId === chi.userId)).toBe(false);
    expect((await send(an, fresh)).status).toBe(201);

    const kickedSend = await send(chi, kickedEnvelope);
    expect(kickedSend.status, kickedSend.raw).toBe(404);
  });
});
