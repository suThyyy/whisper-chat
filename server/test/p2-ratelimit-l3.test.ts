import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import { registerUser } from './auth-helpers.js';

describe('P2-3: Rate limiting (429 + Retry-After) on L3 routes', () => {
  let gateway: Gateway | undefined;

  afterEach(async () => {
    if (gateway) await closeGateway(gateway);
    gateway = undefined;
  });

  const assertRateLimited = (res: { statusCode: number; headers: Record<string, unknown>; json: <T>() => T }) => {
    expect(res.statusCode).toBe(429);
    const retryAfter = Number(res.headers['retry-after']);
    expect(Number.isInteger(retryAfter) && retryAfter >= 1).toBe(true);
    const body = res.json<{ code: string; retryAfterSeconds: number; requestId: string }>();
    expect(body.code).toBe('RATE_LIMITED');
    expect(body.retryAfterSeconds).toBe(retryAfter);
    expect(body.requestId.length).toBeGreaterThanOrEqual(8);
  };

  it('enforces limits on /users search (20/m/uid), /blocks (10/m/uid), /chats/direct (10/m/uid), /groups (5/h/uid) and /groups/:id/invites (20/h/chat)', async () => {
    const nowMs = 1_800_000_000_000;
    gateway = createGateway({ now: () => new Date(nowMs) });

    const alice = await registerUser(gateway.app, {
      email: 'rl-alice@example.invalid',
      password: 'RateLimit-Password-2026!',
      displayName: 'Alice RL',
      ip: '10.0.0.1'
    });
    const bob = await registerUser(gateway.app, {
      email: 'rl-bob@example.invalid',
      password: 'RateLimit-Password-2026!',
      displayName: 'Bob RL',
      ip: '10.0.0.2'
    });
    const bobId = (
      await gateway.app.inject({
        method: 'GET',
        url: '/v1/me',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
      })
    ).json<{ id: string }>().id;

    // 1) GET /users: 20/min/uid -> 21st returns 429 + Retry-After.
    for (let i = 0; i < 20; i += 1) {
      const res = await gateway.app.inject({
        method: 'GET',
        url: '/v1/users?query=Bob',
        remoteAddress: '10.0.0.1',
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
      });
      expect(res.statusCode).toBe(200);
    }
    const search21 = await gateway.app.inject({
      method: 'GET',
      url: '/v1/users?query=Bob',
      remoteAddress: '10.0.0.1',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    assertRateLimited(search21);

    // 2) PUT /blocks/:id: 10/min/uid -> 11th returns 429.
    for (let i = 0; i < 10; i += 1) {
      const res = await gateway.app.inject({
        method: 'PUT',
        url: `/v1/blocks/${bobId}`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
      });
      expect(res.statusCode).toBe(204);
    }
    const block11 = await gateway.app.inject({
      method: 'PUT',
      url: `/v1/blocks/${bobId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    assertRateLimited(block11);

    // 3) POST /chats/direct: 10/min/uid -> 11th returns 429.
    for (let i = 0; i < 10; i += 1) {
      const res = await gateway.app.inject({
        method: 'POST',
        url: '/v1/chats/direct',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
        payload: { otherUserId: randomUUID() }
      });
      expect(res.statusCode).toBe(404);
    }
    const direct11 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/chats/direct',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { otherUserId: randomUUID() }
    });
    assertRateLimited(direct11);

    // 4) POST /groups: 5/hour/uid -> 6th returns 429.
    let chatId = '';
    for (let i = 0; i < 5; i += 1) {
      const res = await gateway.app.inject({
        method: 'POST',
        url: '/v1/groups',
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { name: `Group ${i}` }
      });
      expect(res.statusCode).toBe(201);
      chatId = res.json<{ id: string }>().id;
    }
    const group6 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/groups',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { name: 'Group 6' }
    });
    assertRateLimited(group6);

    // 5) POST /groups/:chatId/invites: 20/hour/chat -> 21st returns 429.
    for (let i = 0; i < 20; i += 1) {
      const res = await gateway.app.inject({
        method: 'POST',
        url: `/v1/groups/${chatId}/invites`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { userId: randomUUID() }
      });
      expect(res.statusCode).toBe(404);
    }
    const invite21 = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${chatId}/invites`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { userId: randomUUID() }
    });
    assertRateLimited(invite21);
  });

  it('enforces per-pair (3/day) and per-uid (10/hour) limits on POST /v1/friend-requests', async () => {
    const nowMs = 1_800_000_000_000;
    gateway = createGateway({ now: () => new Date(nowMs) });

    const alice = await registerUser(gateway.app, {
      email: 'fr-alice@example.invalid',
      password: 'RateLimit-Password-2026!',
      displayName: 'Alice FR',
      ip: '10.0.1.1'
    });
    const bob = await registerUser(gateway.app, {
      email: 'fr-bob@example.invalid',
      password: 'RateLimit-Password-2026!',
      displayName: 'Bob FR',
      ip: '10.0.1.2'
    });
    const bobId = (
      await gateway.app.inject({
        method: 'GET',
        url: '/v1/me',
        headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
      })
    ).json<{ id: string }>().id;

    // 3 attempts to the same pair succeed/conflict, 4th attempt hits 3/day/pair limit -> 429.
    for (let i = 0; i < 3; i += 1) {
      const res = await gateway.app.inject({
        method: 'POST',
        url: '/v1/friend-requests',
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { targetUserId: bobId }
      });
      expect([201, 409]).toContain(res.statusCode);
    }
    const pair4 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { targetUserId: bobId }
    });
    assertRateLimited(pair4);

    // 7 more distinct targets consume the remaining 10/hour/uid quota -> 11th overall hits 429.
    // Note: pair4 already consumed 1 uid token (total 4 so far), so 6 more reach 10.
    for (let i = 0; i < 6; i += 1) {
      const res = await gateway.app.inject({
        method: 'POST',
        url: '/v1/friend-requests',
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { targetUserId: randomUUID() }
      });
      expect(res.statusCode).toBe(404);
    }
    const uid11 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { targetUserId: randomUUID() }
    });
    assertRateLimited(uid11);
  });
});
