import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeRosterHash } from '../src/crypto-verification/index.js';
import { createAccessHarness, type AccessHarness } from './chats-helpers.js';

/** An owner, Binh admin, Chi and Dung plain members. */
async function team(h: AccessHarness): Promise<string> {
  return h.group(h.an, 'Team', [{ actor: h.binh, role: 'admin' }, { actor: h.chi }, { actor: h.dung }]);
}

const revision = async (h: AccessHarness, chatId: string): Promise<number> =>
  (await h.call(h.an, 'GET', `/v1/chats/${chatId}/roster`)).body.membershipRevision as number;

describe('group permissions (server-side RBAC)', () => {
  let h: AccessHarness;
  beforeEach(async () => {
    h = await createAccessHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it('a plain member cannot rename, kick, invite or change roles (403)', async () => {
    const chatId = await team(h);
    const before = await revision(h, chatId);
    expect((await h.call(h.chi, 'PATCH', `/v1/groups/${chatId}`, { name: 'Hijack' })).status).toBe(403);
    expect((await h.call(h.chi, 'DELETE', `/v1/groups/${chatId}/members/${h.dung.userId}`)).status).toBe(403);
    expect((await h.call(h.chi, 'DELETE', `/v1/groups/${chatId}/members/${h.an.userId}`)).status).toBe(403);
    expect((await h.call(h.chi, 'DELETE', `/v1/groups/${chatId}/members/${h.chi.userId}`)).status).toBe(403);
    const friend = h.addUser('Eve Friend');
    await h.befriend(h.chi, friend);
    expect((await h.call(h.chi, 'POST', `/v1/groups/${chatId}/invites`, { userId: friend.userId })).status).toBe(403);
    expect((await h.call(h.chi, 'PATCH', `/v1/groups/${chatId}/members/${h.dung.userId}/role`, { role: 'admin' })).status).toBe(403);
    expect((await h.call(h.chi, 'PATCH', `/v1/groups/${chatId}/members/${h.chi.userId}/role`, { role: 'admin' })).status).toBe(403);
    expect((await h.call(h.chi, 'POST', `/v1/groups/${chatId}/transfer-owner`, { newOwnerUserId: h.chi.userId, reauthToken: 'fresh-reauth-token-0000' })).status).toBe(403);
    expect((await h.call(h.chi, 'DELETE', `/v1/groups/${chatId}`, undefined, { 'x-reauth-token': 'fresh-reauth-token-0000' })).status).toBe(403);

    const name = (await h.call(h.an, 'GET', '/v1/chats')).body.items.find((c: { id: string }) => c.id === chatId).name;
    expect(name).toBe('Team');
    expect(await revision(h, chatId)).toBe(before);
    expect((await h.call(h.an, 'GET', `/v1/groups/${chatId}/members`)).body.members).toHaveLength(4);
    expect((await h.call(h.chi, 'GET', `/v1/groups/${chatId}/members`)).body.myRole).toBe('member');
    expect((await h.call(h.binh, 'GET', `/v1/groups/${chatId}/members`)).body.myRole).toBe('admin');
  });

  it('an admin renames and kicks a plain member, but not the owner or another admin', async () => {
    const chatId = await team(h);
    expect((await h.call(h.binh, 'PATCH', `/v1/groups/${chatId}`, { name: 'Renamed' })).body.name).toBe('Renamed');

    expect((await h.call(h.binh, 'DELETE', `/v1/groups/${chatId}/members/${h.an.userId}`)).status).toBe(403);
    await h.call(h.an, 'PATCH', `/v1/groups/${chatId}/members/${h.dung.userId}/role`, { role: 'admin' });
    expect((await h.call(h.binh, 'DELETE', `/v1/groups/${chatId}/members/${h.dung.userId}`)).status).toBe(403);
    expect((await h.call(h.binh, 'DELETE', `/v1/groups/${chatId}/members/${h.binh.userId}`)).status).toBe(403);

    const before = await revision(h, chatId);
    expect((await h.call(h.binh, 'DELETE', `/v1/groups/${chatId}/members/${h.chi.userId}`)).status).toBe(204);
    expect(await revision(h, chatId)).toBe(before + 1);
    expect((await h.call(h.chi, 'GET', `/v1/chats/${chatId}/roster`)).status).toBe(404);
    const roles = (await h.call(h.an, 'GET', `/v1/groups/${chatId}/members`)).body.members.map((m: { userId: string; role: string }) => [m.userId, m.role]);
    expect(Object.fromEntries(roles)).toEqual({ [h.an.userId]: 'owner', [h.binh.userId]: 'admin', [h.dung.userId]: 'admin' });
  });

  it('an admin cannot change roles, dissolve or transfer ownership', async () => {
    const chatId = await team(h);
    expect((await h.call(h.binh, 'PATCH', `/v1/groups/${chatId}/members/${h.chi.userId}/role`, { role: 'admin' })).status).toBe(403);
    expect((await h.call(h.binh, 'PATCH', `/v1/groups/${chatId}/members/${h.binh.userId}/role`, { role: 'admin' })).status).toBe(403);
    expect((await h.call(h.binh, 'PATCH', `/v1/groups/${chatId}/members/${h.an.userId}/role`, { role: 'member' })).status).toBe(403);
    expect((await h.call(h.binh, 'POST', `/v1/groups/${chatId}/transfer-owner`, { newOwnerUserId: h.binh.userId, reauthToken: 'fresh-reauth-token-0000' })).status).toBe(403);
    expect((await h.call(h.binh, 'DELETE', `/v1/groups/${chatId}`, undefined, { 'x-reauth-token': 'fresh-reauth-token-0000' })).status).toBe(403);
  });

  it('the owner kicks anyone but themselves and promotes or demotes members', async () => {
    const chatId = await team(h);
    expect((await h.call(h.an, 'DELETE', `/v1/groups/${chatId}/members/${h.an.userId}`)).status).toBe(403);
    expect((await h.call(h.an, 'DELETE', `/v1/groups/${chatId}/members/${h.binh.userId}`)).status).toBe(204);
    const promoted = await h.call(h.an, 'PATCH', `/v1/groups/${chatId}/members/${h.chi.userId}/role`, { role: 'admin' });
    expect(promoted.status).toBe(200);
    expect(promoted.body).toMatchObject({ userId: h.chi.userId, role: 'admin' });
    expect((await h.call(h.an, 'PATCH', `/v1/groups/${chatId}/members/${h.chi.userId}/role`, { role: 'member' })).body.role).toBe('member');
    expect((await h.call(h.an, 'PATCH', `/v1/groups/${chatId}/members/${h.an.userId}/role`, { role: 'member' })).status).toBe(403);
    expect((await h.call(h.an, 'PATCH', `/v1/groups/${chatId}/members/${h.chi.userId}/role`, { role: 'owner' })).status).toBe(400);
    expect((await h.call(h.an, 'PATCH', `/v1/groups/${chatId}/members/${h.binh.userId}/role`, { role: 'admin' })).status).toBe(404);
  });

  it('every membership or role change moves the roster revision, a rename does not', async () => {
    const chatId = await team(h);
    const start = await revision(h, chatId);
    await h.call(h.an, 'PATCH', `/v1/groups/${chatId}`, { name: 'Same roster' });
    expect(await revision(h, chatId)).toBe(start);
    await h.call(h.an, 'PATCH', `/v1/groups/${chatId}/members/${h.chi.userId}/role`, { role: 'admin' });
    expect(await revision(h, chatId)).toBe(start + 1);
    await h.call(h.an, 'PATCH', `/v1/groups/${chatId}/members/${h.chi.userId}/role`, { role: 'admin' });
    expect(await revision(h, chatId)).toBe(start + 1);
    await h.call(h.an, 'DELETE', `/v1/groups/${chatId}/members/${h.dung.userId}`);
    expect(await revision(h, chatId)).toBe(start + 2);
  });

  it('after a kick the roster hash and revision change and the kicked user is out of the roster', async () => {
    const chatId = await team(h);
    const before = (await h.call(h.an, 'GET', `/v1/chats/${chatId}/roster`)).body;
    expect(before.devices.map((d: { userId: string }) => d.userId)).toContain(h.chi.userId);
    await h.call(h.an, 'DELETE', `/v1/groups/${chatId}/members/${h.chi.userId}`);
    const after = (await h.call(h.an, 'GET', `/v1/chats/${chatId}/roster`)).body;
    expect(after.rosterRevision.membershipVersion).toBe(before.rosterRevision.membershipVersion + 1);
    expect(after.rosterRevision.deviceVersions.map((d: { userId: string }) => d.userId)).not.toContain(h.chi.userId);
    expect(after.devices.map((d: { userId: string }) => d.userId)).not.toContain(h.chi.userId);
    expect(after.rosterHash).not.toBe(before.rosterHash);
    expect(after.rosterHash).toBe(computeRosterHash(after.devices));
    expect(await h.slice.chats.isActiveMember(chatId, h.chi.userId)).toBe(false);
  });

  it('a kicked or departed member needs a new invite to come back', async () => {
    const chatId = await team(h);
    await h.call(h.an, 'DELETE', `/v1/groups/${chatId}/members/${h.chi.userId}`);
    expect((await h.call(h.chi, 'PATCH', `/v1/groups/${chatId}`, { name: 'x' })).status).toBe(404);
    const invite = await h.call(h.an, 'POST', `/v1/groups/${chatId}/invites`, { userId: h.chi.userId });
    expect(invite.status).toBe(201);
    expect((await h.call(h.chi, 'POST', `/v1/group-invites/${invite.body.id}/accept`)).status).toBe(200);
    const members = (await h.call(h.chi, 'GET', `/v1/groups/${chatId}/members`)).body.members;
    expect(members.find((m: { userId: string }) => m.userId === h.chi.userId).role).toBe('member');
  });
});
