import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { io as createClient, type Socket } from 'socket.io-client';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import type { PresenceWire } from '../src/presence/index.js';
import { registerUser } from './auth-helpers.js';

describe('P2-4: Presence tracking, friend/co-member visibility, grace period and GET /v1/presence', () => {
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

  it('configures Socket.IO pingInterval=10s and pingTimeout=10s', () => {
    gateway = createGateway();
    expect(gateway.io.engine.opts.pingInterval).toBe(10_000);
    expect(gateway.io.engine.opts.pingTimeout).toBe(10_000);
  });

  it('emits presence.changed ONLY to accepted friends / shared-chat members, honors disconnect grace, and filters GET /v1/presence', async () => {
    gateway = createGateway({ presenceGraceMs: 120 });
    const port = await listen(gateway);

    const alice = await registerUser(gateway.app, {
      email: 'pres-alice@example.invalid',
      password: 'Presence-Password-2026!',
      displayName: 'Alice Presence',
      ip: '10.1.0.1'
    });
    const bob = await registerUser(gateway.app, {
      email: 'pres-bob@example.invalid',
      password: 'Presence-Password-2026!',
      displayName: 'Bob Friend',
      ip: '10.1.0.2'
    });
    const mallory = await registerUser(gateway.app, {
      email: 'pres-mallory@example.invalid',
      password: 'Presence-Password-2026!',
      displayName: 'Mallory Stranger',
      ip: '10.1.0.3'
    });

    const aliceId = await getUserId(gateway, alice.tokens.accessToken);
    const bobId = await getUserId(gateway, bob.tokens.accessToken);
    const malloryId = await getUserId(gateway, mallory.tokens.accessToken);

    // Alice & Bob become accepted friends; Mallory is a stranger.
    const fr = await gateway.app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { targetUserId: bobId }
    });
    expect(fr.statusCode).toBe(201);
    const acc = await gateway.app.inject({
      method: 'POST',
      url: `/v1/friend-requests/${fr.json<{ id: string }>().id}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
    });
    expect(acc.statusCode).toBe(200);

    // Connect Bob (friend) and Mallory (stranger) first to listen for presence.changed.
    const bobSock = await connectSocket(port, bob.tokens.accessToken);
    const mallorySock = await connectSocket(port, mallory.tokens.accessToken);

    const bobEvents: PresenceWire[] = [];
    const malloryEvents: PresenceWire[] = [];
    bobSock.on('presence.changed', (e: PresenceWire) => bobEvents.push(e));
    mallorySock.on('presence.changed', (e: PresenceWire) => malloryEvents.push(e));

    const bobSeesAliceOnline = new Promise<PresenceWire>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Bob did not receive presence.changed online')), 2_000);
      bobSock.on('presence.changed', (e: PresenceWire) => {
        if (e.userId === aliceId && e.online) {
          clearTimeout(timer);
          resolve(e);
        }
      });
    });

    // Alice connects -> Bob receives online=true; Mallory receives NOTHING.
    const aliceSock = await connectSocket(port, alice.tokens.accessToken);
    const onlineEvt = await bobSeesAliceOnline;
    expect(onlineEvt.userId).toBe(aliceId);
    expect(onlineEvt.online).toBe(true);
    expect(onlineEvt.lastSeen).toBeGreaterThan(0);

    // Give a brief moment to verify Mallory never receives Alice's presence.
    await new Promise((r) => setTimeout(r, 80));
    expect(malloryEvents.some((e) => e.userId === aliceId)).toBe(false);

    // GET /v1/presence?userIds=... checks permission per target.
    const bobQuery = await gateway.app.inject({
      method: 'GET',
      url: `/v1/presence?userIds=${aliceId},${malloryId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
    });
    expect(bobQuery.statusCode).toBe(200);
    const bobPresence = bobQuery.json<PresenceWire[]>();
    expect(bobPresence).toHaveLength(1);
    expect(bobPresence[0]?.userId).toBe(aliceId);
    expect(bobPresence[0]?.online).toBe(true);

    // Mallory querying Alice gets empty list (no leakage).
    const malloryQuery = await gateway.app.inject({
      method: 'GET',
      url: `/v1/presence?userIds=${aliceId}`,
      headers: { authorization: `Bearer ${mallory.tokens.accessToken}` }
    });
    expect(malloryQuery.statusCode).toBe(200);
    expect(malloryQuery.json<PresenceWire[]>()).toEqual([]);

    // >10 userIds rejected -> 400.
    const eleven = Array.from({ length: 11 }, () => randomUUID()).join(',');
    const tooMany = await gateway.app.inject({
      method: 'GET',
      url: `/v1/presence?userIds=${eleven}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
    });
    expect(tooMany.statusCode).toBe(400);

    // Disconnect Alice and reconnect within grace period -> stays online, NO offline event emitted.
    aliceSock.close();
    await new Promise((r) => setTimeout(r, 40));
    expect(gateway.presence.isOnline(aliceId)).toBe(true);
    const aliceSock2 = await connectSocket(port, alice.tokens.accessToken);
    await new Promise((r) => setTimeout(r, 150));
    expect(bobEvents.some((e) => e.userId === aliceId && e.online === false)).toBe(false);
    expect(gateway.presence.isOnline(aliceId)).toBe(true);

    // Now disconnect Alice and wait past grace period -> Bob receives online=false; Mallory still gets nothing.
    const bobSeesAliceOffline = new Promise<PresenceWire>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Bob did not receive presence.changed offline')), 2_000);
      bobSock.on('presence.changed', (e: PresenceWire) => {
        if (e.userId === aliceId && !e.online) {
          clearTimeout(timer);
          resolve(e);
        }
      });
    });

    aliceSock2.close();
    const offlineEvt = await bobSeesAliceOffline;
    expect(offlineEvt.userId).toBe(aliceId);
    expect(offlineEvt.online).toBe(false);
    expect(offlineEvt.lastSeen).toBeGreaterThanOrEqual(onlineEvt.lastSeen);
    expect(malloryEvents.some((e) => e.userId === aliceId)).toBe(false);
  });
});
