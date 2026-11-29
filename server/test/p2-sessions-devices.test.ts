import { afterEach, describe, expect, it } from 'vitest';
import { io as createClient, type Socket } from 'socket.io-client';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import type { AuthTokensWire } from '../src/auth/index.js';
import type { DeviceWire, SessionWire } from '../src/devices/index.js';
import { registerUser, requestChallenge, signedAuthProof, signedDeviceBundle } from './auth-helpers.js';

describe('P2-2: GET/DELETE /devices and /sessions with <=1s socket disconnect', () => {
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

  it('lists only own devices/sessions and revoking a session disconnects its socket <=1s while keeping other sessions alive', async () => {
    gateway = createGateway();
    const port = await listen(gateway);
    const password = 'Session-Revoke-Password-2026!';

    const alice = await registerUser(gateway.app, {
      email: 'sess-alice@example.invalid',
      password,
      displayName: 'Alice Sessions'
    });
    const bob = await registerUser(gateway.app, {
      email: 'sess-bob@example.invalid',
      password: 'Other-Password-2026!',
      displayName: 'Bob Sessions'
    });

    // Open a second session S2 on Alice's same approved device.
    const cLogin = await requestChallenge(gateway.app, 'login');
    const login2 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email: 'sess-alice@example.invalid',
        password,
        deviceBundle: signedDeviceBundle(alice.device, 'Test Phone'),
        proof: signedAuthProof(alice.device, cLogin, 'login')
      }
    });
    expect(login2.statusCode).toBe(200);
    const s2 = login2.json<AuthTokensWire>();

    // GET /devices and GET /sessions return ONLY Alice's own items.
    const devRes = await gateway.app.inject({
      method: 'GET',
      url: '/v1/devices',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    expect(devRes.statusCode).toBe(200);
    const devices = devRes.json<DeviceWire[]>();
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({
      id: alice.device.deviceId,
      status: 'approved',
      keyVersion: 1,
      displayName: 'Test Phone',
      revokedAt: null
    });

    const sessRes = await gateway.app.inject({
      method: 'GET',
      url: '/v1/sessions',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    expect(sessRes.statusCode).toBe(200);
    const sessions = sessRes.json<SessionWire[]>();
    expect(sessions).toHaveLength(2);
    expect(sessions.every((s) => s.active && s.deviceId === alice.device.deviceId)).toBe(true);

    // Bob cannot revoke Alice's session or device -> 404.
    const bobRevokeSession = await gateway.app.inject({
      method: 'DELETE',
      url: `/v1/sessions/${alice.tokens.sessionId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
    });
    expect(bobRevokeSession.statusCode).toBe(404);

    const bobRevokeDevice = await gateway.app.inject({
      method: 'DELETE',
      url: `/v1/devices/${alice.device.deviceId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
    });
    expect(bobRevokeDevice.statusCode).toBe(404);

    // Connect sockets for both S1 and S2.
    const sock1 = await connectSocket(port, alice.tokens.accessToken);
    const sock2 = await connectSocket(port, s2.accessToken);

    const revokedEvent = new Promise<{ sessionId: string; reason: string }>((resolve) =>
      sock1.once('session.revoked', resolve)
    );
    const sock1Disconnected = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('sock1 did not disconnect in <=1s')), 1_000);
      sock1.once('disconnect', () => {
        clearTimeout(timer);
        resolve(Date.now());
      });
    });

    const startedAt = Date.now();
    // S2 revokes S1.
    const del = await gateway.app.inject({
      method: 'DELETE',
      url: `/v1/sessions/${alice.tokens.sessionId}`,
      headers: { authorization: `Bearer ${s2.accessToken}` }
    });
    expect(del.statusCode).toBe(204);

    const disconnectedAt = await sock1Disconnected;
    expect(disconnectedAt - startedAt).toBeLessThanOrEqual(1_000);
    expect(await revokedEvent).toEqual({ sessionId: alice.tokens.sessionId, reason: 'session_revoked' });
    expect(sock1.connected).toBe(false);
    expect(sock2.connected).toBe(true);

    // Old S1 access token is rejected immediately -> 401.
    const oldMe = await gateway.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    expect(oldMe.statusCode).toBe(401);

    // S2 remains usable -> 200.
    const s2Me = await gateway.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${s2.accessToken}` }
    });
    expect(s2Me.statusCode).toBe(200);
  });

  it('revoking a device invalidates all sessions of that device and disconnects its sockets <=1s', async () => {
    gateway = createGateway();
    const port = await listen(gateway);
    const password = 'Device-Revoke-Password-2026!';

    const alice = await registerUser(gateway.app, {
      email: 'dev-alice@example.invalid',
      password,
      displayName: 'Alice Device'
    });

    const cLogin = await requestChallenge(gateway.app, 'login');
    const login2 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: {
        email: 'dev-alice@example.invalid',
        password,
        deviceBundle: signedDeviceBundle(alice.device, 'Test Phone'),
        proof: signedAuthProof(alice.device, cLogin, 'login')
      }
    });
    expect(login2.statusCode).toBe(200);
    const s2 = login2.json<AuthTokensWire>();

    const sock1 = await connectSocket(port, alice.tokens.accessToken);
    const sock2 = await connectSocket(port, s2.accessToken);

    const waitDisconnect = (s: Socket): Promise<void> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('socket did not disconnect in <=1s')), 1_000);
        s.once('disconnect', () => {
          clearTimeout(timer);
          resolve();
        });
      });

    const d1 = waitDisconnect(sock1);
    const d2 = waitDisconnect(sock2);

    const delDev = await gateway.app.inject({
      method: 'DELETE',
      url: `/v1/devices/${alice.device.deviceId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    expect(delDev.statusCode).toBe(204);

    await Promise.all([d1, d2]);
    expect(sock1.connected).toBe(false);
    expect(sock2.connected).toBe(false);

    // Both S1 and S2 access tokens are rejected immediately -> 401.
    for (const token of [alice.tokens.accessToken, s2.accessToken]) {
      const res = await gateway.app.inject({
        method: 'GET',
        url: '/v1/me',
        headers: { authorization: `Bearer ${token}` }
      });
      expect(res.statusCode).toBe(401);
    }

    // Refreshing with S1 or S2 token also fails -> 401.
    const cRef = await requestChallenge(gateway.app, 'refresh');
    const ref = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: s2.refreshToken, proof: signedAuthProof(alice.device, cRef, 'refresh') }
    });
    expect(ref.statusCode).toBe(401);
  });
});
