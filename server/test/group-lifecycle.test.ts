import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAccessHarness, type AccessHarness } from './chats-helpers.js';

const REAUTH = 'fresh-reauth-token-0000';
const DAY = 24 * 60 * 60 * 1000;

describe('group creation, invites, leave, transfer and dissolve', () => {
  let h: AccessHarness;
  beforeEach(async () => {
    h = await createAccessHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  describe('create and rename', () => {
    it('the creator becomes the only owner and a group chat appears in their list', async () => {
      const created = await h.call(h.an, 'POST', '/v1/groups', { name: '  Nhóm demo  ' });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ type: 'group', name: 'Nhóm demo', membershipRevision: 1 });
      const members = await h.call(h.an, 'GET', `/v1/groups/${created.body.id}/members`);
      expect(members.body.members).toEqual([expect.objectContaining({ userId: h.an.userId, role: 'owner' })]);
      expect(members.body).toMatchObject({ chatId: created.body.id, myRole: 'owner' });
      expect(Object.keys(members.body.members[0]).sort()).toEqual(['displayName', 'joinedAt', 'role', 'userId']);
      expect(members.raw).not.toMatch(/@|email/i);
      expect((await h.call(h.an, 'GET', '/v1/chats')).body.items.map((c: { id: string }) => c.id)).toContain(created.body.id);
    });

    it('rejects empty, oversize, control-character names and unknown fields', async () => {
      for (const body of [{ name: '' }, { name: '   ' }, { name: 'x'.repeat(101) }, { name: 'a\u0000b' }, { name: 5 }, {}, { name: 'ok', role: 'owner' }]) {
        expect((await h.call(h.an, 'POST', '/v1/groups', body)).status).toBe(400);
      }
      const chatId = await h.group(h.an, 'G');
      expect((await h.call(h.an, 'PATCH', `/v1/groups/${chatId}`, { name: '' })).status).toBe(400);
    });

    it('a direct chat is not a group', async () => {
      await h.befriend(h.an, h.binh);
      const direct = await h.directChat(h.an, h.binh);
      expect((await h.call(h.an, 'PATCH', `/v1/groups/${direct}`, { name: 'x' })).status).toBe(404);
      expect((await h.call(h.an, 'POST', `/v1/groups/${direct}/leave`)).status).toBe(404);
      expect((await h.call(h.an, 'GET', `/v1/groups/${direct}/members`)).status).toBe(404);
    });
  });

  describe('invites', () => {
    it('only accepted friends can be invited; the invitee decides', async () => {
      const chatId = await h.group(h.an, 'Team');
      const notFriend = await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.chi.userId });
      expect(notFriend.status).toBe(403);
      expect(notFriend.body.code).toBe('NOT_FRIENDS');

      await h.befriend(h.an, h.chi);
      const invite = await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.chi.userId });
      expect(invite.status).toBe(201);
      expect(invite.body).toMatchObject({ chatId, inviterId: h.an.userId, inviteeId: h.chi.userId, status: 'pending' });
      expect((await h.call(h.chi, 'GET', `/v1/chats/${chatId}/roster`)).status).toBe(404);

      const listed = await h.call(h.chi, 'GET', '/v1/group-invites');
      expect(listed.body.items.map((i: { id: string }) => i.id)).toEqual([invite.body.id]);
      expect(listed.body.items[0]).toMatchObject({ chatId, chatName: 'Team', inviterId: h.an.userId, inviterName: 'An Nguyen', status: 'pending' });
      expect((await h.call(h.an, 'GET', '/v1/group-invites')).body.items).toHaveLength(0);

      const before = (await h.call(h.an, 'GET', `/v1/chats/${chatId}/roster`)).body.membershipRevision;
      const accepted = await h.call(h.chi, 'POST', `/v1/group-invites/${invite.body.id}/accept`);
      expect(accepted.status).toBe(200);
      expect(accepted.body).toMatchObject({ id: chatId, type: 'group', membershipRevision: before + 1 });
      expect((await h.call(h.chi, 'GET', `/v1/chats/${chatId}/roster`)).status).toBe(200);
      expect((await h.call(h.chi, 'POST', `/v1/group-invites/${invite.body.id}/accept`)).status).toBe(409);
    });

    it('refuses a blocked pair, duplicates, existing members, self and unknown users', async () => {
      const chatId = await h.group(h.an, 'Team', [{ actor: h.binh }]);
      await h.befriend(h.an, h.chi);
      await h.call(h.chi, 'PUT', `/v1/blocks/${h.an.userId}`);
      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.chi.userId })).status).toBe(403);
      await h.call(h.chi, 'DELETE', `/v1/blocks/${h.an.userId}`);
      await h.befriend(h.an, h.chi);
      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.chi.userId })).status).toBe(201);
      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.chi.userId })).body.code).toBe('INVITE_EXISTS');
      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.binh.userId })).body.code).toBe('ALREADY_MEMBER');
      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.an.userId })).status).toBe(409);
      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: '30000000-0000-4000-8000-0000000000ff' })).status).toBe(404);
      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: 'nope' })).status).toBe(400);
    });

    it('an admin invites their own accepted friends only', async () => {
      const chatId = await h.group(h.an, 'Team', [{ actor: h.binh, role: 'admin' }]);
      await h.befriend(h.an, h.dung);
      expect((await h.call(h.binh, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.dung.userId })).status).toBe(403);
      await h.befriend(h.binh, h.dung);
      expect((await h.call(h.binh, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.dung.userId })).status).toBe(201);
    });

    it('only the invitee sees or answers an invite; a stranger gets 404', async () => {
      const chatId = await h.group(h.an, 'Team');
      await h.befriend(h.an, h.chi);
      const invite = await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.chi.userId });
      for (const who of [h.an, h.binh, h.dung]) {
        expect((await h.call(who, 'POST', `/v1/group-invites/${invite.body.id}/accept`)).status).toBe(404);
        expect((await h.call(who, 'POST', `/v1/group-invites/${invite.body.id}/reject`)).status).toBe(404);
      }
      expect((await h.call(h.chi, 'POST', `/v1/group-invites/${invite.body.id}/reject`)).status).toBe(204);
      expect((await h.call(h.chi, 'POST', `/v1/group-invites/${invite.body.id}/accept`)).status).toBe(409);
      expect((await h.call(h.chi, 'GET', `/v1/chats/${chatId}/roster`)).status).toBe(404);
    });

    it('an invite expires after 7 days and dies with its inviter\'s authority', async () => {
      const chatId = await h.group(h.an, 'Team', [{ actor: h.binh, role: 'admin' }]);
      await h.befriend(h.an, h.chi);
      await h.befriend(h.binh, h.dung);
      const old = await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.chi.userId });
      const byAdmin = await h.call(h.binh, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.dung.userId });
      await h.call(h.an, 'PATCH', `/v1/groups/${chatId}/members/${h.binh.userId}/role`, { role: 'member' });
      expect((await h.call(h.dung, 'POST', `/v1/group-invites/${byAdmin.body.id}/accept`)).body.code).toBe('INVITE_INVALID');
      h.clock.now += 8 * DAY;
      expect((await h.call(h.chi, 'GET', '/v1/group-invites')).body.items).toHaveLength(0);
      expect((await h.call(h.chi, 'POST', `/v1/group-invites/${old.body.id}/accept`)).body.code).toBe('INVITE_EXPIRED');
      expect((await h.call(h.chi, 'GET', `/v1/chats/${chatId}/roster`)).status).toBe(404);
    });

    it('caps a group at 10 active members, also when invites raced', async () => {
      const others = Array.from({ length: 9 }, (_, i) => h.addUser(`Member ${i}`));
      const chatId = await h.group(h.an, 'Big', others.slice(0, 8).map((actor) => ({ actor })));
      const [racerA, racerB] = [others[8] as (typeof others)[number], h.addUser('Racer B')];
      await h.befriend(h.an, racerA);
      await h.befriend(h.an, racerB);
      const inviteA = await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: racerA.userId });
      const inviteB = await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: racerB.userId });
      expect([inviteA.status, inviteB.status]).toEqual([201, 201]);
      expect((await h.call(racerA, 'POST', `/v1/group-invites/${inviteA.body.id}/accept`)).status).toBe(200);
      expect((await h.call(racerB, 'POST', `/v1/group-invites/${inviteB.body.id}/accept`)).body.code).toBe('GROUP_FULL');
      const extra = h.addUser('Eleventh');
      await h.befriend(h.an, extra);
      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: extra.userId })).body.code).toBe('GROUP_FULL');
      expect((await h.call(h.an, 'GET', `/v1/groups/${chatId}/members`)).body.members).toHaveLength(10);
    });
  });

  describe('leave', () => {
    it('a member leaves and loses access; the owner must transfer first', async () => {
      const chatId = await h.group(h.an, 'Team', [{ actor: h.binh }, { actor: h.chi }]);
      const before = (await h.call(h.an, 'GET', `/v1/chats/${chatId}/roster`)).body.membershipRevision;
      expect((await h.call(h.chi, 'POST', `/v1/groups/${chatId}/leave`)).status).toBe(204);
      expect((await h.call(h.chi, 'GET', `/v1/chats/${chatId}/roster`)).status).toBe(404);
      expect((await h.call(h.chi, 'POST', `/v1/groups/${chatId}/leave`)).status).toBe(404);
      expect((await h.call(h.chi, 'GET', '/v1/chats')).body.items).toHaveLength(0);
      expect((await h.call(h.an, 'GET', `/v1/chats/${chatId}/roster`)).body.membershipRevision).toBe(before + 1);
      const owner = await h.call(h.an, 'POST', `/v1/groups/${chatId}/leave`);
      expect(owner.status).toBe(409);
      expect(owner.body.code).toBe('OWNER_MUST_TRANSFER');
    });
  });

  describe('transfer owner and dissolve', () => {
    it('transfers atomically to an active member: one owner before and after', async () => {
      const chatId = await h.group(h.an, 'Team', [{ actor: h.binh, role: 'admin' }, { actor: h.chi }]);
      const countOwners = async (): Promise<string[]> =>
        (await h.call(h.an, 'GET', `/v1/groups/${chatId}/members`)).body.members.filter((m: { role: string }) => m.role === 'owner').map((m: { userId: string }) => m.userId);
      expect(await countOwners()).toEqual([h.an.userId]);

      const refused = await h.call(h.an, 'POST', `/v1/groups/${chatId}/transfer-owner`, { newOwnerUserId: h.binh.userId, reauthToken: 'stale-reauth-token-00000' });
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('REAUTH_REQUIRED');
      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/transfer-owner`, { newOwnerUserId: h.an.userId, reauthToken: REAUTH })).status).toBe(409);
      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/transfer-owner`, { newOwnerUserId: h.dung.userId, reauthToken: REAUTH })).status).toBe(409);
      expect(await countOwners()).toEqual([h.an.userId]);

      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/transfer-owner`, { newOwnerUserId: h.binh.userId, reauthToken: REAUTH })).status).toBe(204);
      expect(await countOwners()).toEqual([h.binh.userId]);
      const roles = (await h.call(h.binh, 'GET', `/v1/groups/${chatId}/members`)).body.members;
      expect(roles.find((m: { userId: string }) => m.userId === h.an.userId).role).toBe('admin');
      expect((await h.call(h.an, 'PATCH', `/v1/groups/${chatId}/members/${h.chi.userId}/role`, { role: 'admin' })).status).toBe(403);
      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/leave`)).status).toBe(204);
    });

    it('dissolve is owner-only with a fresh reauth, removes the chat for everyone and kills invites', async () => {
      const chatId = await h.group(h.an, 'Team', [{ actor: h.binh }]);
      await h.befriend(h.an, h.chi);
      const invite = await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.chi.userId });

      expect((await h.call(h.an, 'DELETE', `/v1/groups/${chatId}`)).status).toBe(403);
      expect((await h.call(h.an, 'DELETE', `/v1/groups/${chatId}`, undefined, { 'x-reauth-token': 'stale-reauth-token-00000' })).status).toBe(403);
      expect((await h.call(h.binh, 'DELETE', `/v1/groups/${chatId}`, undefined, { 'x-reauth-token': REAUTH })).status).toBe(403);
      expect((await h.call(h.an, 'DELETE', `/v1/groups/${chatId}`, undefined, { 'x-reauth-token': REAUTH })).status).toBe(204);

      for (const who of [h.an, h.binh]) {
        expect((await h.call(who, 'GET', `/v1/chats/${chatId}/roster`)).status).toBe(404);
        expect((await h.call(who, 'GET', '/v1/chats')).body.items).toHaveLength(0);
        expect((await h.call(who, 'PATCH', `/v1/groups/${chatId}`, { name: 'x' })).status).toBe(404);
      }
      expect(await h.slice.chats.isActiveMember(chatId, h.an.userId)).toBe(false);
      expect(await h.slice.chats.getRoster(chatId)).toBeNull();
      expect((await h.call(h.chi, 'POST', `/v1/group-invites/${invite.body.id}/accept`)).status).toBe(404);
    });

    it('transfer and dissolve stay closed when no reauth verifier is wired', async () => {
      h.reauthOk.value = false;
      const chatId = await h.group(h.an, 'Team', [{ actor: h.binh }]);
      expect((await h.call(h.an, 'POST', `/v1/groups/${chatId}/transfer-owner`, { newOwnerUserId: h.binh.userId, reauthToken: REAUTH })).status).toBe(403);
      expect((await h.call(h.an, 'DELETE', `/v1/groups/${chatId}`, undefined, { 'x-reauth-token': REAUTH })).status).toBe(403);
    });
  });
});
