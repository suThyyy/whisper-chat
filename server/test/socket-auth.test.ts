import { afterEach, describe, expect, it } from 'vitest';
import { io as createClient, type Socket } from 'socket.io-client';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import { registerUser, requestChallenge, signedAuthProof } from './auth-helpers.js';

describe('Socket.IO JWT handshake authentication', () => {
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

  const openClient = (port: number, auth: Record<string, unknown>): Socket => {
    const client = createClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      reconnection: false,
      timeout: 2_000,
      auth
    });
    clients.push(client);
    return client;
  };

  const expectRejected = (client: Socket): Promise<Error & { data?: { code?: string } }> =>
    new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('connect_error timeout')), 3_000);
      client.once('connect', () => {
        clearTimeout(timeout);
        reject(new Error('unexpectedly connected'));
      });
      client.once('connect_error', (err) => {
        clearTimeout(timeout);
        resolve(err);
      });
    });

  const expectConnected = (client: Socket): Promise<void> =>
    new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('connect timeout')), 3_000);
      client.once('connect', () => {
        clearTimeout(timeout);
        resolve();
      });
      client.once('connect_error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

  it('rejects handshakes with missing, wrong, extra-field or expired access tokens', async () => {
    let nowMs = 1_800_000_000_000;
    gateway = createGateway({ now: () => new Date(nowMs) });
    const port = await listen(gateway);

    const { tokens } = await registerUser(gateway.app, {
      email: 'sock-reject@example.invalid',
      password: 'Correct-Horse-Socket-2026',
      displayName: 'Socket Reject'
    });

    for (const badAuth of [
      { protocolVersion: 1 },
      { accessToken: 'not-a-valid-jwt-token-at-all', protocolVersion: 1 },
      { accessToken: tokens.accessToken, protocolVersion: 2 },
      { accessToken: tokens.accessToken, protocolVersion: 1, extra: 'nope' }
    ]) {
      const client = openClient(port, badAuth);
      const err = await expectRejected(client);
      expect(err.message).toBe('unauthorized');
      expect(err.data?.code).toBe('UNAUTHORIZED');
      expect(client.connected).toBe(false);
    }

    // Advance past the 15-minute access token TTL -> expired token is rejected.
    nowMs += 16 * 60 * 1000;
    const expiredClient = openClient(port, { accessToken: tokens.accessToken, protocolVersion: 1 });
    const expiredErr = await expectRejected(expiredClient);
    expect(expiredErr.data?.code).toBe('UNAUTHORIZED');
  });

  it('accepts a valid ES256 token and disconnects immediately when the session is revoked', async () => {
    gateway = createGateway();
    const port = await listen(gateway);

    const { device, tokens } = await registerUser(gateway.app, {
      email: 'sock-ok@example.invalid',
      password: 'Correct-Horse-Socket-2026',
      displayName: 'Socket OK'
    });

    const client = openClient(port, { accessToken: tokens.accessToken, protocolVersion: 1 });
    const expiringPromise = new Promise<{ expiresAt: number }>((resolve) => client.once('session.expiring', resolve));
    await expectConnected(client);
    const expiring = await expiringPromise;
    expect(expiring.expiresAt).toBe(tokens.accessExpiresAt);

    // Rotate R1 -> R2, then replay R1 to trigger reuse revocation; socket must disconnect.
    const c1 = await requestChallenge(gateway.app, 'refresh');
    const r2 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: tokens.refreshToken, proof: signedAuthProof(device, c1, 'refresh') }
    });
    expect(r2.statusCode).toBe(200);

    const disconnected = new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('disconnect timeout')), 2_000);
      client.once('disconnect', (reason) => {
        clearTimeout(timeout);
        resolve(reason);
      });
    });

    const c2 = await requestChallenge(gateway.app, 'refresh');
    const replay = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: tokens.refreshToken, proof: signedAuthProof(device, c2, 'refresh') }
    });
    expect(replay.statusCode).toBe(401);

    await disconnected;
    expect(client.connected).toBe(false);

    // Reconnecting with the revoked session's access token is also rejected.
    const reconnect = openClient(port, { accessToken: tokens.accessToken, protocolVersion: 1 });
    const err = await expectRejected(reconnect);
    expect(err.data?.code).toBe('UNAUTHORIZED');
  });
});
