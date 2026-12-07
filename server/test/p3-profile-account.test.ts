import { afterEach, describe, expect, it } from 'vitest';
import { io as createClient, type Socket } from 'socket.io-client';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import { InMemoryAuthStore, type AuthTokensWire, type MeProfileWire } from '../src/auth/index.js';
import {
  makeTestDevice,
  registerUser,
  requestChallenge,
  signedAuthProof,
  signedDeviceBundle,
  type TestDeviceKeys
} from './auth-helpers.js';

describe('P3-1: PATCH /me, POST /me/password, POST /me/delete', () => {
  let gateway: Gateway | undefined;
  const clients: Socket[] = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    if (gateway) await closeGateway(gateway);
    gateway = undefined;
  });

  const listen = async (gw: Gateway): Promise<number> => {
    await gw.app.listen({ host: '127.0.0.1', port: 0 });
    const address = gw.app.server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    return address.port;
  };

  const connectSocket = (port: number, accessToken: string): Promise<Socket> =>
    new Promise((resolve, reject) => {
      const client = createClient(`http://127.0.0.1:${port}`, {
        transports: ['websocket'],
        reconnection: false,
        timeout: 2_000,
        auth: { accessToken, protocolVersion: 1 }
      });
      clients.push(client);
      const timer = setTimeout(() => reject(new Error('connect timeout')), 3_000);
      client.once('connect', () => {
        clearTimeout(timer);
        resolve(client);
      });
      client.once('connect_error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

  const obtainReauth = async (
    gw: Gateway,
    accessToken: string,
    password: string,
    device: TestDeviceKeys
  ): Promise<string> => {
    const ch = await requestChallenge(gw.app, 'reauth');
    const res = await gw.app.inject({
      method: 'POST',
      url: '/v1/auth/reauth',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { password, proof: signedAuthProof(device, ch, 'reauth') }
    });
    expect(res.statusCode).toBe(200);
    return res.json<{ reauthToken: string }>().reauthToken;
  };

  it('updates displayName/about via PATCH /me and rejects unknown fields including globalRole', async () => {
    gateway = createGateway();
    const { tokens } = await registerUser(gateway.app, {
      email: 'patch-me@example.invalid',
      password: 'Patch-Me-Password-2026!',
      displayName: 'Original Name'
    });

    const badEmpty = await gateway.app.inject({
      method: 'PATCH',
      url: '/v1/me',
      headers: { authorization: `Bearer ${tokens.accessToken}` },
      payload: {}
    });
    expect(badEmpty.statusCode).toBe(400);

    const badRole = await gateway.app.inject({
      method: 'PATCH',
      url: '/v1/me',
      headers: { authorization: `Bearer ${tokens.accessToken}` },
      payload: { displayName: 'Hacked', globalRole: 'admin' }
    });
    expect(badRole.statusCode).toBe(400);

    const patched = await gateway.app.inject({
      method: 'PATCH',
      url: '/v1/me',
      headers: { authorization: `Bearer ${tokens.accessToken}` },
      payload: { displayName: 'Updated Name', about: 'Encrypted chatter' }
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json<MeProfileWire>()).toMatchObject({
      displayName: 'Updated Name',
      about: 'Encrypted chatter',
      globalRole: 'user'
    });

    const getMe = await gateway.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${tokens.accessToken}` }
    });
    expect(getMe.statusCode).toBe(200);
    expect(getMe.json<MeProfileWire>().displayName).toBe('Updated Name');
    expect(getMe.json<MeProfileWire>().about).toBe('Encrypted chatter');
  });

  it('changes password with reauth+currentPassword, revokes other sessions and disconnects their sockets', async () => {
    let nowMs = 1_800_000_000_000;
    gateway = createGateway({ now: () => new Date(nowMs) });
    const port = await listen(gateway);
    const oldPw = 'Old-Password-P3-2026!';
    const newPw = 'New-Password-P3-2026!';
    const email = 'pw-change@example.invalid';

    const s1 = await registerUser(gateway.app, { email, password: oldPw, displayName: 'PW User' });

    // Second session S2 on same device.
    const cLogin2 = await requestChallenge(gateway.app, 'login');
    const login2 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email,
        password: oldPw,
        deviceBundle: signedDeviceBundle(s1.device),
        proof: signedAuthProof(s1.device, cLogin2, 'login')
      }
    });
    expect(login2.statusCode).toBe(200);
    const s2 = login2.json<AuthTokensWire>();

    const sock1 = await connectSocket(port, s1.tokens.accessToken);
    const sock2 = await connectSocket(port, s2.accessToken);

    // Using accessToken as reauthToken -> 403 REAUTH_REQUIRED.
    const badReauth = await gateway.app.inject({
      method: 'POST',
      url: '/v1/me/password',
      headers: { authorization: `Bearer ${s1.tokens.accessToken}` },
      payload: { currentPassword: oldPw, newPassword: newPw, reauthToken: s1.tokens.accessToken }
    });
    expect(badReauth.statusCode).toBe(403);
    expect(badReauth.json<{ code: string }>().code).toBe('REAUTH_REQUIRED');

    const reauthToken = await obtainReauth(gateway, s1.tokens.accessToken, oldPw, s1.device);

    // Wrong currentPassword -> 401.
    const wrongCurrent = await gateway.app.inject({
      method: 'POST',
      url: '/v1/me/password',
      headers: { authorization: `Bearer ${s1.tokens.accessToken}` },
      payload: { currentPassword: 'Wrong-Password-2026!', newPassword: newPw, reauthToken }
    });
    expect(wrongCurrent.statusCode).toBe(401);

    const s2RevokedEvent = new Promise<{ sessionId: string; reason: string }>((resolve) =>
      sock2.once('session.revoked', resolve)
    );
    const s2Disconnected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('sock2 not disconnected <=1s')), 1_000);
      sock2.once('disconnect', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    const changed = await gateway.app.inject({
      method: 'POST',
      url: '/v1/me/password',
      headers: { authorization: `Bearer ${s1.tokens.accessToken}` },
      payload: { currentPassword: oldPw, newPassword: newPw, reauthToken }
    });
    expect(changed.statusCode).toBe(204);

    await s2Disconnected;
    expect(await s2RevokedEvent).toEqual({ sessionId: s2.sessionId, reason: 'password_changed' });
    expect(sock1.connected).toBe(true);
    expect(sock2.connected).toBe(false);

    // S1 stays alive, S2 is revoked.
    expect(
      (await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${s1.tokens.accessToken}` } }))
        .statusCode
    ).toBe(200);
    expect(
      (await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${s2.accessToken}` } }))
        .statusCode
    ).toBe(401);

    // Old password rejected, new password accepted.
    const cOld = await requestChallenge(gateway.app, 'login');
    const loginOld = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email,
        password: oldPw,
        deviceBundle: signedDeviceBundle(s1.device),
        proof: signedAuthProof(s1.device, cOld, 'login')
      }
    });
    expect(loginOld.statusCode).toBe(401);

    nowMs += 2_000;
    const cNew = await requestChallenge(gateway.app, 'login');
    const loginNew = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email,
        password: newPw,
        deviceBundle: signedDeviceBundle(s1.device),
        proof: signedAuthProof(s1.device, cNew, 'login')
      }
    });
    expect(loginNew.statusCode).toBe(200);
  });

  it('blocks delete when owning a group (409), then deletes/anonymizes account after dissolve and isolates re-registered email', async () => {
    gateway = createGateway();
    const port = await listen(gateway);
    const pw = 'Delete-Account-Password-2026!';
    const email = 'delete-me@example.invalid';

    const alice = await registerUser(gateway.app, { email, password: pw, displayName: 'Alice Delete' });
    const bob = await registerUser(gateway.app, {
      email: 'bob-peer@example.invalid',
      password: pw,
      displayName: 'Bob Peer'
    });

    const aliceId = (
      await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${alice.tokens.accessToken}` } })
    ).json<{ id: string }>().id;
    const bobId = (
      await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${bob.tokens.accessToken}` } })
    ).json<{ id: string }>().id;

    // Make Alice & Bob friends and create a direct chat so we can observe roster version bump on delete.
    const fr = await gateway.app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { targetUserId: bobId }
    });
    await gateway.app.inject({
      method: 'POST',
      url: `/v1/friend-requests/${fr.json<{ id: string }>().id}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
    });
    const dc = await gateway.app.inject({
      method: 'POST',
      url: '/v1/chats/direct',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { otherUserId: bobId }
    });
    const directChatId = dc.json<{ id: string }>().id;
    const rosterBefore = (
      await gateway.app.inject({
        method: 'GET',
        url: `/v1/chats/${directChatId}/roster`,
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
      })
    ).json<{ rosterRevision: { deviceVersions: Array<{ userId: string; version: number }> } }>();
    const aliceVerBefore = rosterBefore.rosterRevision.deviceVersions.find((v) => v.userId === aliceId)?.version ?? 1;

    // Alice creates a group and owns it.
    const grp = await gateway.app.inject({
      method: 'POST',
      url: '/v1/groups',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { name: 'Owned Group' }
    });
    const groupId = grp.json<{ id: string }>().id;

    const reauthToken = await obtainReauth(gateway, alice.tokens.accessToken, pw, alice.device);

    // Deleting while owning an active group -> 409.
    const blocked = await gateway.app.inject({
      method: 'POST',
      url: '/v1/me/delete',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { reauthToken, confirmation: 'DELETE_MY_ACCOUNT' }
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json<{ code: string }>().code).toBe('GROUP_OWNER_MUST_TRANSFER');

    // Dissolve the owned group, then delete succeeds (202).
    const dissolved = await gateway.app.inject({
      method: 'DELETE',
      url: `/v1/groups/${groupId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}`, 'x-reauth-token': reauthToken }
    });
    expect(dissolved.statusCode).toBe(204);

    const sock = await connectSocket(port, alice.tokens.accessToken);
    const sockDisconnected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('socket not disconnected on delete')), 1_000);
      sock.once('disconnect', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    const deleted = await gateway.app.inject({
      method: 'POST',
      url: '/v1/me/delete',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { reauthToken, confirmation: 'DELETE_MY_ACCOUNT' }
    });
    expect(deleted.statusCode).toBe(202);
    expect(deleted.json()).toMatchObject({ status: 'accepted' });

    await sockDisconnected;

    // Access token & login are rejected immediately.
    expect(
      (await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${alice.tokens.accessToken}` } }))
        .statusCode
    ).toBe(401);

    // Direct chat roster reflects bumped deviceRosterVersion and 0 devices for deleted user.
    const rosterAfter = (
      await gateway.app.inject({
        method: 'GET',
        url: `/v1/chats/${directChatId}/roster`,
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
      })
    ).json<{ devices: Array<{ userId: string }>; rosterRevision: { deviceVersions: Array<{ userId: string; version: number }> } }>();
    const aliceVerAfter = rosterAfter.rosterRevision.deviceVersions.find((v) => v.userId === aliceId)?.version ?? 0;
    expect(aliceVerAfter).toBeGreaterThan(aliceVerBefore);
    expect(rosterAfter.devices.some((d) => d.userId === aliceId)).toBe(false);

    // Re-registering with the SAME email gives a fresh UID and no old chats/friends.
    const reReg = await registerUser(gateway.app, {
      email,
      password: 'Brand-New-Password-2026!',
      displayName: 'Alice Fresh',
      device: makeTestDevice()
    });
    const newId = (
      await gateway.app.inject({
        method: 'GET',
        url: '/v1/me',
        headers: { authorization: `Bearer ${reReg.tokens.accessToken}` }
      })
    ).json<{ id: string }>().id;
    expect(newId).not.toBe(aliceId);

    const chats = (
      await gateway.app.inject({
        method: 'GET',
        url: '/v1/chats',
        headers: { authorization: `Bearer ${reReg.tokens.accessToken}` }
      })
    ).json<{ items: unknown[] }>();
    expect(chats.items).toEqual([]);
  });

  it('leaves active groups (freeing 10-seat cap, bumping membershipVersion, emitting inbox.changed) and removes friendships/invites on delete', async () => {
    const authStore = new InMemoryAuthStore();
    gateway = createGateway({ authStore });
    const port = await listen(gateway);
    const pw = 'Social-Delete-Password-2026!';

    const owner = await registerUser(gateway.app, { email: 'own-social@example.invalid', password: pw, displayName: 'Owner S', ip: '10.60.0.1' });
    const alice = await registerUser(gateway.app, { email: 'alice-social@example.invalid', password: pw, displayName: 'Alice S', ip: '10.60.0.2' });
    const carol = await registerUser(gateway.app, { email: 'carol-social@example.invalid', password: pw, displayName: 'Carol S', ip: '10.60.0.3' });
    const dave = await registerUser(gateway.app, { email: 'dave-social@example.invalid', password: pw, displayName: 'Dave S', ip: '10.60.0.4' });

    const uidOf = async (token: string): Promise<string> =>
      (await gateway!.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${token}` } })).json<{ id: string }>().id;

    const ownerId = await uidOf(owner.tokens.accessToken);
    const aliceId = await uidOf(alice.tokens.accessToken);
    const carolId = await uidOf(carol.tokens.accessToken);
    const daveId = await uidOf(dave.tokens.accessToken);

    const befriend = async (aToken: string, bToken: string, bId: string) => {
      const fr = await gateway!.app.inject({
        method: 'POST',
        url: '/v1/friend-requests',
        headers: { authorization: `Bearer ${aToken}` },
        payload: { targetUserId: bId }
      });
      expect(fr.statusCode).toBe(201);
      expect(
        (
          await gateway!.app.inject({
            method: 'POST',
            url: `/v1/friend-requests/${fr.json<{ id: string }>().id}/accept`,
            headers: { authorization: `Bearer ${bToken}` }
          })
        ).statusCode
      ).toBe(200);
    };

    // Owner and Alice are accepted friends; Carol sent pending request to Alice; Alice sent pending request to Dave.
    await befriend(owner.tokens.accessToken, alice.tokens.accessToken, aliceId);
    expect(
      (
        await gateway.app.inject({
          method: 'POST',
          url: '/v1/friend-requests',
          headers: { authorization: `Bearer ${carol.tokens.accessToken}` },
          payload: { targetUserId: aliceId }
        })
      ).statusCode
    ).toBe(201);
    expect(
      (
        await gateway.app.inject({
          method: 'POST',
          url: '/v1/friend-requests',
          headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
          payload: { targetUserId: daveId }
        })
      ).statusCode
    ).toBe(201);

    // Create a full 10-member group (owner + alice + 8 extra users) + one extra friend (spare) waiting outside.
    const grpRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/groups',
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { name: 'Ten Seat Group' }
    });
    const groupId = grpRes.json<{ id: string }>().id;

    const joinGroup = async (memberToken: string, memberId: string) => {
      const inv = await gateway!.app.inject({
        method: 'POST',
        url: `/v1/groups/${groupId}/invites`,
        headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
        payload: { userId: memberId }
      });
      expect(inv.statusCode).toBe(201);
      expect(
        (
          await gateway!.app.inject({
            method: 'POST',
            url: `/v1/group-invites/${inv.json<{ id: string }>().id}/accept`,
            headers: { authorization: `Bearer ${memberToken}` }
          })
        ).statusCode
      ).toBe(200);
    };

    await joinGroup(alice.tokens.accessToken, aliceId);

    for (let i = 0; i < 8; i += 1) {
      const u = await registerUser(gateway.app, {
        email: `extra-${i}@example.invalid`,
        password: pw,
        displayName: `Extra ${i}`,
        ip: `10.61.0.${i + 1}`
      });
      const uId = await uidOf(u.tokens.accessToken);
      await befriend(owner.tokens.accessToken, u.tokens.accessToken, uId);
      await joinGroup(u.tokens.accessToken, uId);
    }

    const spare = await registerUser(gateway.app, { email: 'spare@example.invalid', password: pw, displayName: 'Spare User', ip: '10.62.0.1' });
    const spareId = await uidOf(spare.tokens.accessToken);
    await befriend(owner.tokens.accessToken, spare.tokens.accessToken, spareId);

    // Group is at 10/10 capacity; inviting spare fails with 409 GROUP_FULL.
    const fullInvite = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${groupId}/invites`,
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { userId: spareId }
    });
    expect(fullInvite.statusCode).toBe(409);

    // Second group where Alice has a PENDING group invite (should be removed when Alice deletes account).
    const grp2Res = await gateway.app.inject({
      method: 'POST',
      url: '/v1/groups',
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { name: 'Pending Invite Group' }
    });
    const group2Id = grp2Res.json<{ id: string }>().id;
    const inv2 = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${group2Id}/invites`,
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { userId: aliceId }
    });
    expect(inv2.statusCode).toBe(201);

    const rosterBefore = (
      await gateway.app.inject({
        method: 'GET',
        url: `/v1/chats/${groupId}/roster`,
        headers: { authorization: `Bearer ${owner.tokens.accessToken}` }
      })
    ).json<{ membershipRevision: number }>();

    const ownerSock = await connectSocket(port, owner.tokens.accessToken);
    const groupEventPromise = new Promise<{ kind: string; chatId: string | null; objectId: string; revision: number }>((resolve) => {
      ownerSock.on('inbox.changed', (ev: { kind: string; chatId: string | null; objectId: string; revision: number }) => {
        if (ev.kind === 'group' && ev.chatId === groupId) resolve(ev);
      });
    });

    const aliceReauth = await obtainReauth(gateway, alice.tokens.accessToken, pw, alice.device);
    const delRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/me/delete',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { reauthToken: aliceReauth, confirmation: 'DELETE_MY_ACCOUNT' }
    });
    expect(delRes.statusCode).toBe(202);

    // Owner receives real-time inbox.changed kind=group with bumped membershipVersion and durable /v1/sync entry.
    const ev = await groupEventPromise;
    expect(ev).toMatchObject({
      kind: 'group',
      chatId: groupId,
      objectId: aliceId,
      revision: rosterBefore.membershipRevision + 1
    });

    const syncRes = await gateway.app.inject({
      method: 'GET',
      url: '/v1/sync?after=0&limit=100',
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` }
    });
    expect(syncRes.statusCode).toBe(200);
    expect(
      syncRes.json<{ items: Array<{ kind: string; chatId: string | null; objectId: string }> }>().items.some(
        (item) => item.kind === 'group' && item.chatId === groupId && item.objectId === aliceId
      )
    ).toBe(true);

    // Alice left groupId, freeing the 10th seat for spare!
    const membersAfter = (
      await gateway.app.inject({
        method: 'GET',
        url: `/v1/groups/${groupId}/members`,
        headers: { authorization: `Bearer ${owner.tokens.accessToken}` }
      })
    ).json<{ members: Array<{ userId: string }> }>();
    expect(membersAfter.members).toHaveLength(9);
    expect(membersAfter.members.some((m) => m.userId === aliceId)).toBe(false);

    await joinGroup(spare.tokens.accessToken, spareId);

    // Owner's friends list, Carol's outgoing requests, Dave's incoming requests no longer contain Alice.
    const ownerFriends = (
      await gateway.app.inject({ method: 'GET', url: '/v1/friends', headers: { authorization: `Bearer ${owner.tokens.accessToken}` } })
    ).json<{ items: Array<{ id: string }> }>();
    expect(ownerFriends.items.some((u) => u.id === aliceId)).toBe(false);

    const carolOutgoing = (
      await gateway.app.inject({
        method: 'GET',
        url: '/v1/friend-requests?direction=outgoing',
        headers: { authorization: `Bearer ${carol.tokens.accessToken}` }
      })
    ).json<{ items: Array<{ recipientId: string }> }>();
    expect(carolOutgoing.items.some((r) => r.recipientId === aliceId)).toBe(false);

    const daveIncoming = (
      await gateway.app.inject({
        method: 'GET',
        url: '/v1/friend-requests?direction=incoming',
        headers: { authorization: `Bearer ${dave.tokens.accessToken}` }
      })
    ).json<{ items: Array<{ requesterId: string }> }>();
    expect(daveIncoming.items.some((r) => r.requesterId === aliceId)).toBe(false);

    // Transfer-owner to deleted user is rejected (409).
    const ownerReauth = await obtainReauth(gateway, owner.tokens.accessToken, pw, owner.device);
    const badTransfer = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${groupId}/transfer-owner`,
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { newOwnerUserId: aliceId, reauthToken: ownerReauth }
    });
    expect(badTransfer.statusCode).toBe(409);

    // Transfer-owner to a disabled user is also rejected (409), and accepting an invite from a disabled inviter is rejected (409).
    const invSpare = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${group2Id}/invites`,
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { userId: spareId }
    });
    expect(invSpare.statusCode).toBe(201);
    const invSpareId = invSpare.json<{ id: string }>().id;

    await authStore.disableUser(spareId, 'test_disable', new Date(), {
      action: 'admin.user_disable',
      outcome: 'ALLOWED',
      requestId: 'req-disable-spare',
      actorUserId: ownerId,
      targetType: 'user',
      targetId: spareId
    });
    const transferDisabled = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${groupId}/transfer-owner`,
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { newOwnerUserId: spareId, reauthToken: ownerReauth }
    });
    expect(transferDisabled.statusCode).toBe(409);

    // Disable owner -> dave cannot accept invDave (409 INVITE_INVALID).
    await befriend(dave.tokens.accessToken, owner.tokens.accessToken, ownerId);
    const invDave = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${group2Id}/invites`,
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { userId: daveId }
    });
    expect(invDave.statusCode).toBe(201);
    const invDaveId = invDave.json<{ id: string }>().id;

    await authStore.disableUser(ownerId, 'test_disable_owner', new Date(), {
      action: 'admin.user_disable',
      outcome: 'ALLOWED',
      requestId: 'req-disable-owner',
      actorUserId: ownerId,
      targetType: 'user',
      targetId: ownerId
    });
    const acceptDisabledInviter = await gateway.app.inject({
      method: 'POST',
      url: `/v1/group-invites/${invDaveId}/accept`,
      headers: { authorization: `Bearer ${dave.tokens.accessToken}` }
    });
    expect(acceptDisabledInviter.statusCode).toBe(409);
    expect(carolId).toBeDefined();
    expect(invSpareId).toBeDefined();
  });
});
