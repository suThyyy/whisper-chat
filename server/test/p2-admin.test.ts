import { afterEach, describe, expect, it } from 'vitest';
import { io as createClient, type Socket } from 'socket.io-client';
import type { AuditPageWire } from '../src/admin/index.js';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import { InMemoryAuthStore } from '../src/auth/index.js';
import { registerUser, requestChallenge, signedAuthProof, signedDeviceBundle } from './auth-helpers.js';

describe('P2-5: Admin RBAC (DB globalRole), /admin/audit and /admin/users/:id/disable', () => {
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

  const getUserId = async (gw: Gateway, accessToken: string): Promise<string> => {
    const res = await gw.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${accessToken}` }
    });
    expect(res.statusCode).toBe(200);
    return res.json<{ id: string }>().id;
  };

  const reauth = async (
    gw: Gateway,
    accessToken: string,
    password: string,
    device: Parameters<typeof signedAuthProof>[0]
  ): Promise<string> => {
    const c = await requestChallenge(gw.app, 'reauth');
    const res = await gw.app.inject({
      method: 'POST',
      url: '/v1/auth/reauth',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { password, proof: signedAuthProof(device, c, 'reauth') }
    });
    expect(res.statusCode).toBe(200);
    return res.json<{ reauthToken: string }>().reauthToken;
  };

  it('denies regular users with 403, enforces DB role + reauth, blocks sole-admin self-lockout, and disconnects disabled user sockets', async () => {
    const authStore = new InMemoryAuthStore();
    gateway = createGateway({ authStore });
    const port = await listen(gateway);

    const adminPw = 'Admin-Strong-Password-2026!';
    const userPw = 'Regular-Strong-Password-2026!';

    const admin = await registerUser(gateway.app, {
      email: 'admin@example.invalid',
      password: adminPw,
      displayName: 'Platform Admin',
      ip: '10.2.0.1'
    });
    const victim = await registerUser(gateway.app, {
      email: 'victim@example.invalid',
      password: userPw,
      displayName: 'Regular User',
      ip: '10.2.0.2'
    });
    const peer = await registerUser(gateway.app, {
      email: 'peer@example.invalid',
      password: userPw,
      displayName: 'Peer User',
      ip: '10.2.0.3'
    });

    const adminId = await getUserId(gateway, admin.tokens.accessToken);
    const victimId = await getUserId(gateway, victim.tokens.accessToken);
    const peerId = await getUserId(gateway, peer.tokens.accessToken);

    // Regular user gets 403 on both /admin/audit and /admin/users/:id/disable.
    const userAudit = await gateway.app.inject({
      method: 'GET',
      url: '/v1/admin/audit',
      headers: { authorization: `Bearer ${victim.tokens.accessToken}` }
    });
    expect(userAudit.statusCode).toBe(403);

    const userDisable = await gateway.app.inject({
      method: 'POST',
      url: `/v1/admin/users/${peerId}/disable`,
      headers: { authorization: `Bearer ${victim.tokens.accessToken}` },
      payload: { reason: 'unauthorized attempt', reauthToken: '01234567890123456789' }
    });
    expect(userDisable.statusCode).toBe(403);

    // Promote admin directly in DB (as make-admin.mjs does); existing JWT immediately works without re-issue.
    authStore.setGlobalRole(adminId, 'ADMIN');

    // Victim & Peer create a private direct chat -> Admin must NOT bypass membership (404).
    const fr = await gateway.app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: { authorization: `Bearer ${victim.tokens.accessToken}` },
      payload: { targetUserId: peerId }
    });
    expect(fr.statusCode).toBe(201);
    await gateway.app.inject({
      method: 'POST',
      url: `/v1/friend-requests/${fr.json<{ id: string }>().id}/accept`,
      headers: { authorization: `Bearer ${peer.tokens.accessToken}` }
    });
    const direct = await gateway.app.inject({
      method: 'POST',
      url: '/v1/chats/direct',
      headers: { authorization: `Bearer ${victim.tokens.accessToken}` },
      payload: { otherUserId: peerId }
    });
    expect(direct.statusCode).toBe(200);
    const privateChatId = direct.json<{ id: string }>().id;

    const adminReadRoster = await gateway.app.inject({
      method: 'GET',
      url: `/v1/chats/${privateChatId}/roster`,
      headers: { authorization: `Bearer ${admin.tokens.accessToken}` }
    });
    expect(adminReadRoster.statusCode).toBe(404);

    // Admin calls GET /v1/admin/audit -> 200 with redacted fields only.
    const auditRes = await gateway.app.inject({
      method: 'GET',
      url: '/v1/admin/audit',
      headers: { authorization: `Bearer ${admin.tokens.accessToken}` }
    });
    expect(auditRes.statusCode).toBe(200);
    const auditPage = auditRes.json<AuditPageWire>();
    expect(auditPage.items.length).toBeGreaterThan(0);
    for (const item of auditPage.items) {
      expect(Object.keys(item).sort()).toEqual([
        'action',
        'actorUserId',
        'createdAt',
        'id',
        'outcome',
        'requestId',
        'targetId',
        'targetType'
      ]);
      expect(['allowed', 'denied', 'failed']).toContain(item.outcome);
    }

    // Disable without valid reauthToken -> 403 REAUTH_REQUIRED.
    const noReauth = await gateway.app.inject({
      method: 'POST',
      url: `/v1/admin/users/${victimId}/disable`,
      headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
      payload: { reason: 'policy violation', reauthToken: admin.tokens.accessToken }
    });
    expect(noReauth.statusCode).toBe(403);
    expect(noReauth.json<{ code: string }>().code).toBe('REAUTH_REQUIRED');

    const adminReauth = await reauth(gateway, admin.tokens.accessToken, adminPw, admin.device);

    // Sole active admin CANNOT disable themselves -> 403 SOLE_ADMIN.
    const selfDisable = await gateway.app.inject({
      method: 'POST',
      url: `/v1/admin/users/${adminId}/disable`,
      headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
      payload: { reason: 'accidental self lock', reauthToken: adminReauth }
    });
    expect(selfDisable.statusCode).toBe(403);
    expect(selfDisable.json<{ code: string }>().code).toBe('SOLE_ADMIN');

    // Connect victim's socket, then disable victim -> socket disconnects <=1s & access/login rejected.
    const victimSock = await connectSocket(port, victim.tokens.accessToken);
    const disconnected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('victim socket did not disconnect in <=1s')), 1_000);
      victimSock.once('disconnect', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    const disableOk = await gateway.app.inject({
      method: 'POST',
      url: `/v1/admin/users/${victimId}/disable`,
      headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
      payload: { reason: 'compromised account', reauthToken: adminReauth }
    });
    expect(disableOk.statusCode).toBe(204);

    await disconnected;
    expect(victimSock.connected).toBe(false);

    const victimMe = await gateway.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${victim.tokens.accessToken}` }
    });
    expect(victimMe.statusCode).toBe(401);

    // Disabled user cannot log back in -> 401.
    const cLogin = await requestChallenge(gateway.app, 'login');
    const relogin = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email: 'victim@example.invalid',
        password: userPw,
        deviceBundle: signedDeviceBundle(victim.device, 'Test Phone'),
        proof: signedAuthProof(victim.device, cLogin, 'login')
      }
    });
    expect(relogin.statusCode).toBe(401);

    // Demoting admin in DB immediately revokes admin access (proves DB read, not JWT claim).
    authStore.setGlobalRole(adminId, 'USER');
    const afterDemote = await gateway.app.inject({
      method: 'GET',
      url: '/v1/admin/audit',
      headers: { authorization: `Bearer ${admin.tokens.accessToken}` }
    });
    expect(afterDemote.statusCode).toBe(403);
  });
});
