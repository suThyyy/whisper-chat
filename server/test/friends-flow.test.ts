import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAccessHarness, type AccessHarness } from './chats-helpers.js';

describe('user search, friend requests and blocks', () => {
  let h: AccessHarness;
  beforeEach(async () => {
    h = await createAccessHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  describe('GET /users', () => {
    it('finds a user by name prefix and never returns an e-mail address', async () => {
      const reply = await h.call(h.an, 'GET', '/v1/users?query=Bin');
      expect(reply.status).toBe(200);
      expect(reply.body.items).toHaveLength(1);
      const [item] = reply.body.items;
      expect(Object.keys(item).sort()).toEqual(['about', 'createdAt', 'displayName', 'id']);
      expect(item.id).toBe(h.binh.userId);
      expect(reply.raw).not.toMatch(/@|email|passwordHash/i);
    });

    it('matches case-insensitively and only on the start of the name', async () => {
      expect((await h.call(h.an, 'GET', '/v1/users?query=bINh')).body.items).toHaveLength(1);
      expect((await h.call(h.an, 'GET', '/v1/users?query=Tran')).body.items).toHaveLength(0);
    });

    it('rejects queries shorter than 3 characters or missing', async () => {
      expect((await h.call(h.an, 'GET', '/v1/users?query=Bi')).status).toBe(400);
      expect((await h.call(h.an, 'GET', '/v1/users?query=%20%20Bi%20')).status).toBe(400);
      expect((await h.call(h.an, 'GET', '/v1/users')).status).toBe(400);
    });

    it('does not return the caller, disabled users or users who blocked the caller', async () => {
      expect((await h.call(h.an, 'GET', '/v1/users?query=An%20N')).body.items).toHaveLength(0);
      h.store.setUserActive(h.dung.userId, false);
      expect((await h.call(h.an, 'GET', '/v1/users?query=Dun')).body.items).toHaveLength(0);
      await h.call(h.binh, 'PUT', `/v1/blocks/${h.an.userId}`);
      expect((await h.call(h.an, 'GET', '/v1/users?query=Bin')).body.items).toHaveLength(0);
      expect((await h.call(h.chi, 'GET', '/v1/users?query=Bin')).body.items).toHaveLength(1);
    });

    it('caps a page at 20 and pages with an opaque cursor', async () => {
      for (let i = 0; i < 25; i += 1) h.addUser(`Zed ${String(i).padStart(2, '0')}`);
      const first = await h.call(h.an, 'GET', '/v1/users?query=Zed');
      expect(first.body.items).toHaveLength(20);
      expect(first.body.nextCursor).toEqual(expect.any(String));
      const second = await h.call(h.an, 'GET', `/v1/users?query=Zed&cursor=${encodeURIComponent(first.body.nextCursor)}`);
      expect(second.body.items).toHaveLength(5);
      expect(second.body.nextCursor).toBeNull();
      const ids = new Set([...first.body.items, ...second.body.items].map((u: { id: string }) => u.id));
      expect(ids.size).toBe(25);
      expect((await h.call(h.an, 'GET', '/v1/users?query=Zed&cursor=garbage')).status).toBe(400);
    });

    it('treats LIKE wildcards in the query literally', async () => {
      expect((await h.call(h.an, 'GET', '/v1/users?query=%25%25%25')).body.items).toHaveLength(0);
      expect((await h.call(h.an, 'GET', '/v1/users?query=___')).body.items).toHaveLength(0);
    });
  });

  describe('friend requests', () => {
    it('create, accept and list friends on both sides', async () => {
      const request = await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: h.binh.userId });
      expect(request.status).toBe(201);
      expect(request.body).toMatchObject({ requesterId: h.an.userId, recipientId: h.binh.userId, status: 'pending' });

      const incoming = await h.call(h.binh, 'GET', '/v1/friend-requests?direction=incoming');
      expect(incoming.body.items.map((r: { id: string }) => r.id)).toEqual([request.body.id]);
      expect(incoming.body.items[0].user).toEqual({ id: h.an.userId, displayName: 'An Nguyen', about: 'about An Nguyen', createdAt: expect.any(Number) });
      expect(incoming.raw).not.toMatch(/@|email/i);
      expect((await h.call(h.an, 'GET', '/v1/friend-requests')).body.items).toHaveLength(0);
      const outgoing = await h.call(h.an, 'GET', '/v1/friend-requests?direction=outgoing');
      expect(outgoing.body.items.map((r: { user: { id: string } }) => r.user.id)).toEqual([h.binh.userId]);
      expect((await h.call(h.an, 'GET', '/v1/friend-requests?direction=sideways')).status).toBe(400);

      const accepted = await h.call(h.binh, 'POST', `/v1/friend-requests/${request.body.id}/accept`);
      expect(accepted.status).toBe(200);
      expect(accepted.body).toMatchObject({ userId: h.binh.userId, friendUserId: h.an.userId });

      expect((await h.call(h.an, 'GET', '/v1/friends')).body.items.map((u: { id: string }) => u.id)).toEqual([h.binh.userId]);
      expect((await h.call(h.binh, 'GET', '/v1/friends')).body.items.map((u: { id: string }) => u.id)).toEqual([h.an.userId]);
    });

    it('only the recipient may accept or reject: the requester gets 403, a stranger 404', async () => {
      const request = await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: h.binh.userId });
      const id = request.body.id as string;
      expect((await h.call(h.an, 'POST', `/v1/friend-requests/${id}/accept`)).status).toBe(403);
      expect((await h.call(h.an, 'POST', `/v1/friend-requests/${id}/reject`)).status).toBe(403);
      expect((await h.call(h.chi, 'POST', `/v1/friend-requests/${id}/accept`)).status).toBe(404);
      expect((await h.call(h.chi, 'POST', `/v1/friend-requests/${id}/reject`)).status).toBe(404);
      expect((await h.call(h.binh, 'GET', '/v1/friends')).body.items).toHaveLength(0);
    });

    it('rejects, answers once, and allows a fresh request after a rejection', async () => {
      const first = await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: h.binh.userId });
      expect((await h.call(h.binh, 'POST', `/v1/friend-requests/${first.body.id}/reject`)).status).toBe(204);
      expect((await h.call(h.binh, 'POST', `/v1/friend-requests/${first.body.id}/accept`)).status).toBe(409);
      const again = await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: h.binh.userId });
      expect(again.status).toBe(201);
      expect((await h.call(h.binh, 'POST', `/v1/friend-requests/${again.body.id}/accept`)).status).toBe(200);
    });

    it('answers duplicates, existing friends, self, unknown and malformed targets', async () => {
      await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: h.binh.userId });
      expect((await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: h.binh.userId })).body.code).toBe('REQUEST_PENDING');
      expect((await h.call(h.binh, 'POST', '/v1/friend-requests', { targetUserId: h.an.userId })).status).toBe(409);
      await h.befriend(h.an, h.chi);
      expect((await h.call(h.chi, 'POST', '/v1/friend-requests', { targetUserId: h.an.userId })).body.code).toBe('ALREADY_FRIENDS');
      expect((await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: h.an.userId })).status).toBe(400);
      expect((await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: '30000000-0000-4000-8000-0000000000ff' })).status).toBe(404);
      expect((await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: 'not-a-uuid' })).status).toBe(400);
      expect((await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: h.dung.userId, extra: 1 })).status).toBe(400);
      expect((await h.call(h.an, 'POST', `/v1/friend-requests/${'0'.repeat(8)}-0000-4000-8000-000000000000/accept`)).status).toBe(404);
    });

    it('either friend can remove the friendship, a second removal is 404', async () => {
      await h.befriend(h.an, h.binh);
      expect((await h.call(h.binh, 'DELETE', `/v1/friends/${h.an.userId}`)).status).toBe(204);
      expect((await h.call(h.an, 'GET', '/v1/friends')).body.items).toHaveLength(0);
      expect((await h.call(h.an, 'DELETE', `/v1/friends/${h.binh.userId}`)).status).toBe(404);
      expect((await h.call(h.chi, 'DELETE', `/v1/friends/${h.an.userId}`)).status).toBe(404);
    });
  });

  describe('blocks', () => {
    it('a blocked user cannot send a request, and the block is not revealed', async () => {
      expect((await h.call(h.an, 'PUT', `/v1/blocks/${h.chi.userId}`)).status).toBe(204);
      const blockedSide = await h.call(h.chi, 'POST', '/v1/friend-requests', { targetUserId: h.an.userId });
      expect(blockedSide.status).toBe(404);
      const unknown = await h.call(h.chi, 'POST', '/v1/friend-requests', { targetUserId: '30000000-0000-4000-8000-0000000000ff' });
      expect(blockedSide.body.code).toBe(unknown.body.code);
    });

    it('the blocker cannot send a request until unblocking', async () => {
      await h.call(h.an, 'PUT', `/v1/blocks/${h.chi.userId}`);
      expect((await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: h.chi.userId })).status).toBe(403);
      expect((await h.call(h.an, 'DELETE', `/v1/blocks/${h.chi.userId}`)).status).toBe(204);
      expect((await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: h.chi.userId })).status).toBe(201);
    });

    it('blocking removes an existing friendship and a pending request, and stops direct chats', async () => {
      await h.befriend(h.an, h.binh);
      const pending = await h.call(h.dung, 'POST', '/v1/friend-requests', { targetUserId: h.an.userId });
      await h.call(h.an, 'PUT', `/v1/blocks/${h.binh.userId}`);
      await h.call(h.an, 'PUT', `/v1/blocks/${h.dung.userId}`);
      expect((await h.call(h.an, 'GET', '/v1/friends')).body.items).toHaveLength(0);
      expect((await h.call(h.an, 'POST', `/v1/friend-requests/${pending.body.id}/accept`)).status).toBe(404);
      expect((await h.call(h.binh, 'POST', '/v1/chats/direct', { otherUserId: h.an.userId })).status).toBe(403);
      expect((await h.call(h.an, 'POST', '/v1/chats/direct', { otherUserId: h.binh.userId })).status).toBe(403);
    });

    it('block and unblock are idempotent, lists show only own blocks, self and unknown are refused', async () => {
      expect((await h.call(h.an, 'PUT', `/v1/blocks/${h.chi.userId}`)).status).toBe(204);
      expect((await h.call(h.an, 'PUT', `/v1/blocks/${h.chi.userId}`)).status).toBe(204);
      expect((await h.call(h.an, 'GET', '/v1/blocks')).body.items.map((u: { id: string }) => u.id)).toEqual([h.chi.userId]);
      expect((await h.call(h.chi, 'GET', '/v1/blocks')).body.items).toHaveLength(0);
      expect((await h.call(h.chi, 'DELETE', `/v1/blocks/${h.an.userId}`)).status).toBe(204);
      expect((await h.call(h.an, 'GET', '/v1/blocks')).body.items).toHaveLength(1);
      expect((await h.call(h.an, 'PUT', `/v1/blocks/${h.an.userId}`)).status).toBe(400);
      expect((await h.call(h.an, 'PUT', '/v1/blocks/30000000-0000-4000-8000-0000000000ff')).status).toBe(404);
    });
  });

  it('every route refuses a missing or unknown token', async () => {
    for (const [method, url] of [
      ['GET', '/v1/users?query=Bin'],
      ['GET', '/v1/friends'],
      ['POST', '/v1/friend-requests'],
      ['PUT', `/v1/blocks/${h.binh.userId}`]
    ] as const) {
      expect((await h.call(null, method, url)).status).toBe(401);
      expect((await h.call({ ...h.an, token: 'access-token-not-issued-0000' }, method, url)).status).toBe(401);
    }
  });
});
