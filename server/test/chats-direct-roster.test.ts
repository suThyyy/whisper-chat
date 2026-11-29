import { randomBytes, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { Server as SocketServer } from 'socket.io';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeRosterHash, checkExactRoster, toBase64Url, type Envelope } from '../src/crypto-verification/index.js';
import { InMemoryAccessStore, registerAccessSlice } from '../src/chats/index.js';
import { InMemoryMessageStore, registerMessaging } from '../src/messages/index.js';
import { A1, A2, B, C, createAccessHarness, type AccessHarness } from './chats-helpers.js';
import { FixtureDirectory, nextCounter, sign, tokenFor, type VectorDevice } from './message-helpers.js';

describe('direct chats, chat list and roster', () => {
  let h: AccessHarness;
  beforeEach(async () => {
    h = await createAccessHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  describe('POST /chats/direct', () => {
    it('refuses to create a chat with a user who is not an accepted friend', async () => {
      const reply = await h.call(h.an, 'POST', '/v1/chats/direct', { otherUserId: h.chi.userId });
      expect(reply.status).toBe(403);
      expect(reply.body.code).toBe('NOT_FRIENDS');
      await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: h.chi.userId });
      expect((await h.call(h.an, 'POST', '/v1/chats/direct', { otherUserId: h.chi.userId })).status).toBe(403);
      expect((await h.call(h.an, 'GET', '/v1/chats')).body.items).toHaveLength(0);
    });

    it('creates one chat per user pair, whichever side asks, and lists it for both', async () => {
      await h.befriend(h.an, h.binh);
      const first = await h.call(h.an, 'POST', '/v1/chats/direct', { otherUserId: h.binh.userId });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ type: 'direct', name: null, membershipRevision: 1 });
      expect(Object.keys(first.body).sort()).toEqual(['createdAt', 'id', 'membershipRevision', 'name', 'type']);
      const second = await h.call(h.binh, 'POST', '/v1/chats/direct', { otherUserId: h.an.userId });
      const third = await h.call(h.an, 'POST', '/v1/chats/direct', { otherUserId: h.binh.userId });
      expect(second.body.id).toBe(first.body.id);
      expect(third.body.id).toBe(first.body.id);
      expect((await h.call(h.an, 'GET', '/v1/chats')).body.items.map((c: { id: string }) => c.id)).toEqual([first.body.id]);
      expect((await h.call(h.binh, 'GET', '/v1/chats')).body.items.map((c: { id: string }) => c.id)).toEqual([first.body.id]);
    });

    it('does not list the chat for an outsider and validates the body', async () => {
      await h.befriend(h.an, h.binh);
      await h.directChat(h.an, h.binh);
      expect((await h.call(h.chi, 'GET', '/v1/chats')).body.items).toHaveLength(0);
      expect((await h.call(h.an, 'POST', '/v1/chats/direct', { otherUserId: h.an.userId })).status).toBe(400);
      expect((await h.call(h.an, 'POST', '/v1/chats/direct', { otherUserId: 'x' })).status).toBe(400);
      expect((await h.call(h.an, 'POST', '/v1/chats/direct', {})).status).toBe(400);
      expect((await h.call(h.an, 'POST', '/v1/chats/direct', { otherUserId: '30000000-0000-4000-8000-0000000000ff' })).status).toBe(404);
    });

    it('lists chats newest first and pages with a cursor', async () => {
      const ids: string[] = [];
      for (const other of [h.binh, h.chi, h.dung]) {
        await h.befriend(h.an, other);
        h.clock.now += 1000;
        ids.unshift(await h.directChat(h.an, other));
      }
      const list = await h.call(h.an, 'GET', '/v1/chats');
      expect(list.body.items.map((c: { id: string }) => c.id)).toEqual(ids);
      expect(list.body.nextCursor).toBeNull();
      expect((await h.call(h.an, 'GET', '/v1/chats?cursor=bogus')).status).toBe(400);
    });
  });

  describe('GET /chats/:id/roster', () => {
    it('returns revision, hash and devices from one snapshot; the hash is computeRosterHash', async () => {
      await h.befriend(h.an, h.binh);
      const chatId = await h.directChat(h.an, h.binh);
      const reply = await h.call(h.an, 'GET', `/v1/chats/${chatId}/roster`);
      expect(reply.status).toBe(200);
      const roster = reply.body;
      expect(roster.chatId).toBe(chatId);
      expect(roster.membershipRevision).toBe(1);
      expect(roster.rosterRevision).toEqual({
        membershipVersion: 1,
        deviceVersions: [A1.userId, B.userId].sort().map((userId) => ({ userId, version: 1 }))
      });
      expect(roster.devices).toHaveLength(3);
      for (const device of roster.devices) {
        expect(Object.keys(device).sort()).toEqual(['bundleSignature', 'deviceId', 'displayName', 'ed25519Public', 'keyVersion', 'userId', 'x25519Public']);
      }
      expect(roster.rosterHash).toBe(computeRosterHash(roster.devices));
      expect(new Set(roster.devices.map((d: { deviceId: string }) => d.deviceId))).toEqual(
        new Set([A1.deviceId, A2.deviceId, B.deviceId])
      );
    });

    it('is the same snapshot the send path sees through ChatDirectory', async () => {
      await h.befriend(h.an, h.binh);
      const chatId = await h.directChat(h.an, h.binh);
      const roster = (await h.call(h.binh, 'GET', `/v1/chats/${chatId}/roster`)).body;
      const current = await h.slice.chats.getRoster(chatId);
      expect(current).not.toBeNull();
      expect(current?.membershipVersion).toBe(roster.rosterRevision.membershipVersion);
      expect(current?.deviceVersions).toEqual(roster.rosterRevision.deviceVersions);
      expect(computeRosterHash(current?.devices ?? [])).toBe(roster.rosterHash);
      const envelopeLike = {
        header: { rosterRevision: roster.rosterRevision, rosterHash: roster.rosterHash },
        recipients: roster.devices.map((d: { userId: string; deviceId: string; keyVersion: number }) => ({
          userId: d.userId,
          deviceId: d.deviceId,
          keyVersion: d.keyVersion
        }))
      };
      expect(checkExactRoster(envelopeLike as never, current as never)).toBe('ok');
      expect(await h.slice.chats.isActiveMember(chatId, h.an.userId)).toBe(true);
      expect(await h.slice.chats.isActiveMember(chatId, h.chi.userId)).toBe(false);
      expect(await h.slice.chats.isActiveMember('not-a-uuid', h.an.userId)).toBe(false);
      expect(await h.slice.chats.getRoster('not-a-uuid')).toBeNull();
    });

    it('answers 404 for a user outside the chat, an unknown chat and a malformed id (no IDOR)', async () => {
      await h.befriend(h.an, h.binh);
      const chatId = await h.directChat(h.an, h.binh);
      const outsider = await h.call(h.chi, 'GET', `/v1/chats/${chatId}/roster`);
      const unknown = await h.call(h.chi, 'GET', '/v1/chats/30000000-0000-4000-8000-0000000000ff/roster');
      expect(outsider.status).toBe(404);
      expect(outsider.body.code).toBe(unknown.body.code);
      expect(outsider.raw).not.toContain(A1.deviceId);
      expect((await h.call(h.chi, 'GET', '/v1/chats/not-a-uuid/roster')).status).toBe(404);
      expect((await h.call(null, 'GET', `/v1/chats/${chatId}/roster`)).status).toBe(401);
    });

    it('moves rosterRevision.deviceVersions when a device changes and drops revoked devices', async () => {
      await h.befriend(h.an, h.binh);
      const chatId = await h.directChat(h.an, h.binh);
      const before = (await h.call(h.an, 'GET', `/v1/chats/${chatId}/roster`)).body;
      h.store.removeDevice(A2.deviceId);
      h.store.bumpDeviceVersion(A1.userId);
      const after = (await h.call(h.an, 'GET', `/v1/chats/${chatId}/roster`)).body;
      expect(after.devices).toHaveLength(2);
      expect(after.rosterHash).not.toBe(before.rosterHash);
      expect(after.rosterRevision.deviceVersions.find((d: { userId: string }) => d.userId === A1.userId).version).toBe(2);
      expect(after.rosterRevision.membershipVersion).toBe(before.rosterRevision.membershipVersion);
    });

    it('answers 409 instead of a hash when no member has an approved device', async () => {
      const lonely = h.addUser('Lonely One');
      await h.befriend(h.an, lonely);
      const chatId = await h.directChat(h.an, lonely);
      for (const d of [A1, A2]) h.store.removeDevice(d.deviceId);
      expect((await h.call(h.an, 'GET', `/v1/chats/${chatId}/roster`)).status).toBe(409);
    });

    it('uses members of the chat only: a third user is not part of the roster', async () => {
      await h.befriend(h.an, h.binh);
      const chatId = await h.directChat(h.an, h.binh);
      const roster = (await h.call(h.an, 'GET', `/v1/chats/${chatId}/roster`)).body;
      expect(roster.devices.some((d: { userId: string }) => d.userId === C.userId)).toBe(false);
    });
  });

  describe('blocking in direct chats (ChatDirectory.isActiveMember)', () => {
    it('returns false for both parties in a direct chat while blocked, restores on unblock, and leaves group chats unaffected', async () => {
      await h.befriend(h.an, h.binh);
      const directId = await h.directChat(h.an, h.binh);
      const groupId = await h.group(h.an, 'Still Shared', [{ actor: h.binh }]);

      expect(await h.slice.chats.isActiveMember(directId, h.an.userId)).toBe(true);
      expect(await h.slice.chats.isActiveMember(directId, h.binh.userId)).toBe(true);
      expect(await h.slice.chats.isActiveMember(groupId, h.an.userId)).toBe(true);
      expect(await h.slice.chats.isActiveMember(groupId, h.binh.userId)).toBe(true);

      expect((await h.call(h.an, 'PUT', `/v1/blocks/${h.binh.userId}`)).status).toBe(204);
      expect(await h.slice.chats.isActiveMember(directId, h.an.userId)).toBe(false);
      expect(await h.slice.chats.isActiveMember(directId, h.binh.userId)).toBe(false);
      expect(await h.slice.chats.isActiveMember(groupId, h.an.userId)).toBe(true);
      expect(await h.slice.chats.isActiveMember(groupId, h.binh.userId)).toBe(true);

      expect((await h.call(h.an, 'DELETE', `/v1/blocks/${h.binh.userId}`)).status).toBe(204);
      expect(await h.slice.chats.isActiveMember(directId, h.an.userId)).toBe(true);
      expect(await h.slice.chats.isActiveMember(directId, h.binh.userId)).toBe(true);
    });

    it('makes POST /chats/:chatId/messages answer 404 when either side of a direct chat blocks the other', async () => {
      const app = Fastify({ bodyLimit: 256 * 1024, logger: false });
      const io = new SocketServer(app.server, { transports: ['websocket'] });
      const store = new InMemoryAccessStore();
      const directory = new FixtureDirectory();
      const clock = { now: Date.UTC(2026, 10, 29, 9, 0, 0) };

      for (const [id, name] of [
        [A1.userId, 'An Nguyen'],
        [B.userId, 'Binh Tran']
      ] as const) {
        store.addUser({ id, displayName: name, createdAt: new Date(clock.now - 86_400_000) });
      }
      for (const d of [A1, A2, B]) {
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

      const slice = registerAccessSlice(app, { tokens: directory, store, now: () => new Date(clock.now) });
      registerMessaging(app, io, {
        tokens: directory,
        deviceKeys: directory,
        chats: slice.chats,
        store: new InMemoryMessageStore((chatId) => slice.chats.getRoster(chatId)),
        now: () => new Date(clock.now)
      });
      await app.ready();

      try {
        const call = async (
          who: VectorDevice,
          method: 'GET' | 'POST' | 'PUT' | 'DELETE',
          url: string,
          body?: unknown,
          headers: Record<string, string> = {}
        ) => {
          const res = await app.inject({
            method,
            url,
            headers: {
              authorization: `Bearer ${tokenFor(who)}`,
              ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
              ...headers
            },
            ...(body !== undefined ? { payload: JSON.stringify(body) } : {})
          });
          return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
        };

        const req = await call(A1, 'POST', '/v1/friend-requests', { targetUserId: B.userId });
        expect(req.status).toBe(201);
        expect((await call(B, 'POST', `/v1/friend-requests/${req.body.id}/accept`)).status).toBe(200);
        const direct = await call(A1, 'POST', '/v1/chats/direct', { otherUserId: B.userId });
        expect(direct.status).toBe(200);
        const chatId = direct.body.id as string;

        const buildFor = async (sender: VectorDevice): Promise<Envelope> => {
          const roster = (await call(sender, 'GET', `/v1/chats/${chatId}/roster`)).body;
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
                clientSentAt: clock.now,
                expiresAt: null,
                rosterRevision: roster.rosterRevision,
                rosterHash: roster.rosterHash
              },
              recipients: roster.devices.map((d: { userId: string; deviceId: string; keyVersion: number }) => ({
                userId: d.userId,
                deviceId: d.deviceId,
                keyVersion: d.keyVersion
              })),
              payload: { nonce: b64(12), ciphertext: b64(48), tag: b64(16) },
              wraps: roster.devices.map((d: { userId: string; deviceId: string; keyVersion: number }) => ({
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

        const beforeBlock = await buildFor(B);
        expect(
          (await call(B, 'POST', `/v1/chats/${chatId}/messages`, beforeBlock, { 'idempotency-key': beforeBlock.header.messageId }))
            .status
        ).toBe(201);

        expect((await call(A1, 'PUT', `/v1/blocks/${B.userId}`)).status).toBe(204);

        const blockedB = await buildFor(B);
        expect(
          (await call(B, 'POST', `/v1/chats/${chatId}/messages`, blockedB, { 'idempotency-key': blockedB.header.messageId }))
            .status
        ).toBe(404);

        const blockedA = await buildFor(A1);
        expect(
          (await call(A1, 'POST', `/v1/chats/${chatId}/messages`, blockedA, { 'idempotency-key': blockedA.header.messageId }))
            .status
        ).toBe(404);

        expect((await call(A1, 'DELETE', `/v1/blocks/${B.userId}`)).status).toBe(204);

        const afterUnblock = await buildFor(B);
        expect(
          (await call(B, 'POST', `/v1/chats/${chatId}/messages`, afterUnblock, { 'idempotency-key': afterUnblock.header.messageId }))
            .status
        ).toBe(201);
      } finally {
        await new Promise<void>((resolve) => io.close(() => resolve()));
        await app.close();
      }
    });
  });
});
