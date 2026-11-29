import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  canChangeRole,
  canDissolve,
  canInvite,
  canRemoveMember,
  canRename,
  canTransferOwner,
  directPairKey,
  exactBody,
  mustTransferBeforeLeave,
  normalizeUuid,
  type GroupRole
} from '../src/policy/index.js';
import { createAccessHarness, type AccessHarness } from './chats-helpers.js';

const ROLES: GroupRole[] = ['owner', 'admin', 'member'];
const U1 = '10000000-0000-4000-8000-000000000001';
const U2 = '10000000-0000-4000-8000-000000000002';

describe('policy matrix (pure rules)', () => {
  it('rename and invite: owner and admin only', () => {
    expect(ROLES.map(canRename)).toEqual([true, true, false]);
    expect(ROLES.map(canInvite)).toEqual([true, true, false]);
  });

  it('remove: owner anyone but self, admin plain members only, member nobody', () => {
    const table = ROLES.flatMap((actorRole) =>
      ROLES.map((targetRole) => `${actorRole}->${targetRole}:${canRemoveMember({ userId: U1, role: actorRole }, { userId: U2, role: targetRole })}`)
    );
    expect(table).toEqual([
      'owner->owner:true',
      'owner->admin:true',
      'owner->member:true',
      'admin->owner:false',
      'admin->admin:false',
      'admin->member:true',
      'member->owner:false',
      'member->admin:false',
      'member->member:false'
    ]);
    for (const role of ROLES) expect(canRemoveMember({ userId: U1, role }, { userId: U1, role })).toBe(false);
  });

  it('role change, transfer, dissolve: owner only, never on the owner seat', () => {
    expect(canChangeRole({ userId: U1, role: 'owner' }, { userId: U2, role: 'member' })).toBe(true);
    expect(canChangeRole({ userId: U1, role: 'owner' }, { userId: U2, role: 'admin' })).toBe(true);
    expect(canChangeRole({ userId: U1, role: 'owner' }, { userId: U1, role: 'owner' })).toBe(false);
    expect(canChangeRole({ userId: U1, role: 'admin' }, { userId: U2, role: 'member' })).toBe(false);
    expect(canChangeRole({ userId: U1, role: 'member' }, { userId: U1, role: 'member' })).toBe(false);
    expect(ROLES.map(canTransferOwner)).toEqual([true, false, false]);
    expect(ROLES.map(canDissolve)).toEqual([true, false, false]);
    expect(ROLES.map(mustTransferBeforeLeave)).toEqual([true, false, false]);
  });

  it('ids are canonical lowercase UUIDs and the pair key does not depend on order', () => {
    expect(normalizeUuid(U1.toUpperCase())).toBe(U1);
    for (const bad of ['', 'x', 5, null, undefined, `${U1}0`, ' ' + U1]) expect(normalizeUuid(bad)).toBeNull();
    expect(directPairKey(U2, U1)).toBe(`${U1}:${U2}`);
    expect(directPairKey(U1, U2)).toBe(directPairKey(U2, U1));
  });

  it('request bodies are closed objects', () => {
    expect(exactBody({ a: 1 }, ['a'])).toEqual({ a: 1 });
    for (const bad of [null, [], 'x', {}, { a: 1, b: 2 }, { b: 1 }]) expect(() => exactBody(bad, ['a'])).toThrow();
    expect(exactBody({ a: 1 }, [], ['a', 'b'])).toEqual({ a: 1 });
  });
});

describe('IDOR: user C against the chats, groups and invites of A and B', () => {
  let h: AccessHarness;
  let direct: string;
  let group: string;
  let invite: string;
  beforeEach(async () => {
    h = await createAccessHarness();
    await h.befriend(h.an, h.binh);
    direct = await h.directChat(h.an, h.binh);
    group = await h.group(h.an, 'Private', [{ actor: h.binh, role: 'admin' }]);
    await h.befriend(h.an, h.dung);
    invite = (await h.call(h.an, 'POST', `/v1/groups/${group}/invites`, { userId: h.dung.userId })).body.id;
  });
  afterEach(async () => {
    await h.close();
  });

  it('reads of foreign chats look exactly like reads of ids that do not exist', async () => {
    const ghost = '30000000-0000-4000-8000-0000000000ff';
    const calls: Array<[string, string]> = [
      ['GET', `/v1/chats/${direct}/roster`],
      ['GET', `/v1/chats/${group}/roster`],
      ['GET', `/v1/groups/${group}/members`]
    ];
    for (const [method, url] of calls) {
      const foreign = await h.call(h.chi, method as 'GET', url);
      const missing = await h.call(h.chi, method as 'GET', url.replace(url.includes(group) ? group : direct, ghost));
      expect(foreign.status).toBe(404);
      expect({ ...foreign.body, requestId: '' }).toEqual({ ...missing.body, requestId: '' });
    }
    expect((await h.call(h.chi, 'GET', '/v1/chats')).body.items).toHaveLength(0);
  });

  it('writes on a foreign group are 404 (not 403) and change nothing', async () => {
    const revisionBefore = (await h.call(h.an, 'GET', `/v1/chats/${group}/roster`)).body.membershipRevision;
    const attempts: Array<[string, string, unknown?]> = [
      ['PATCH', `/v1/groups/${group}`, { name: 'pwn' }],
      ['POST', `/v1/groups/${group}/invites`, { userId: h.chi.userId }],
      ['DELETE', `/v1/groups/${group}/members/${h.binh.userId}`],
      ['DELETE', `/v1/groups/${group}/members/${h.chi.userId}`],
      ['POST', `/v1/groups/${group}/leave`],
      ['PATCH', `/v1/groups/${group}/members/${h.binh.userId}/role`, { role: 'member' }],
      ['PATCH', `/v1/groups/${group}/members/${h.chi.userId}/role`, { role: 'admin' }],
      ['POST', `/v1/groups/${group}/transfer-owner`, { newOwnerUserId: h.chi.userId, reauthToken: 'fresh-reauth-token-0000' }],
      ['DELETE', `/v1/groups/${group}`],
      ['POST', `/v1/group-invites/${invite}/accept`],
      ['POST', `/v1/group-invites/${invite}/reject`]
    ];
    for (const [method, url, body] of attempts) {
      const reply = await h.call(h.chi, method as 'GET', url, body, { 'x-reauth-token': 'fresh-reauth-token-0000' });
      expect([method, url, reply.status]).toEqual([method, url, 404]);
    }
    const after = (await h.call(h.an, 'GET', `/v1/chats/${group}/roster`)).body;
    expect(after.membershipRevision).toBe(revisionBefore);
    expect((await h.call(h.an, 'GET', '/v1/chats')).body.items.find((c: { id: string }) => c.id === group).name).toBe('Private');
    expect((await h.call(h.dung, 'GET', '/v1/group-invites')).body.items).toHaveLength(1);
  });

  it('a user cannot read or answer someone else\'s friend request or invite', async () => {
    const request = await h.call(h.dung, 'POST', '/v1/friend-requests', { targetUserId: h.binh.userId });
    expect((await h.call(h.chi, 'GET', '/v1/friend-requests')).body.items).toHaveLength(0);
    expect((await h.call(h.chi, 'POST', `/v1/friend-requests/${request.body.id}/accept`)).status).toBe(404);
    expect((await h.call(h.an, 'POST', `/v1/friend-requests/${request.body.id}/accept`)).status).toBe(404);
    expect((await h.call(h.chi, 'GET', '/v1/group-invites')).body.items).toHaveLength(0);
  });

  it('every access route refuses requests without a valid token', async () => {
    const routes: Array<[string, string]> = [
      ['GET', '/v1/chats'],
      ['POST', '/v1/chats/direct'],
      ['GET', `/v1/chats/${direct}/roster`],
      ['POST', '/v1/groups'],
      ['PATCH', `/v1/groups/${group}`],
      ['DELETE', `/v1/groups/${group}`],
      ['POST', `/v1/groups/${group}/invites`],
      ['POST', `/v1/group-invites/${invite}/accept`],
      ['DELETE', `/v1/groups/${group}/members/${h.binh.userId}`],
      ['POST', `/v1/groups/${group}/leave`],
      ['PATCH', `/v1/groups/${group}/members/${h.binh.userId}/role`],
      ['POST', `/v1/groups/${group}/transfer-owner`]
    ];
    for (const [method, url] of routes) {
      const reply = await h.call(null, method as 'GET', url);
      expect([method, url, reply.status]).toEqual([method, url, 401]);
      expect(reply.body.code).toBe('UNAUTHORIZED');
    }
  });

  it('error bodies carry the contract envelope and no internals', async () => {
    const reply = await h.call(h.chi, 'GET', `/v1/chats/${direct}/roster`);
    expect(Object.keys(reply.body).sort()).toEqual(['code', 'message', 'requestId']);
    expect(reply.raw).not.toMatch(/stack|prisma|SELECT|at \w+ \(/i);
    const malformed = await h.app.inject({
      method: 'POST',
      url: '/v1/groups',
      headers: { authorization: `Bearer ${h.an.token}`, 'content-type': 'application/json' },
      payload: '{"name":'
    });
    expect(malformed.statusCode).toBe(400);
  });
});
