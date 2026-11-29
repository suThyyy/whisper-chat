import { afterEach, describe, expect, it } from 'vitest';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import { InMemoryAuthStore } from '../src/auth/index.js';
import { registerUser } from './auth-helpers.js';

describe('Contract 1.4.0: GET /v1/me returns MeProfile with DB globalRole', () => {
  let gateway: Gateway | undefined;

  afterEach(async () => {
    if (gateway) await closeGateway(gateway);
    gateway = undefined;
  });

  it('returns globalRole "user" by default, reflects DB promotion/demotion without token re-issue, and keeps /users free of globalRole', async () => {
    const authStore = new InMemoryAuthStore();
    gateway = createGateway({ authStore });

    const password = 'Strong-MeProfile-Password-2026!';
    const alice = await registerUser(gateway.app, {
      email: 'alice.role@example.invalid',
      password,
      displayName: 'Alice Role',
      ip: '10.4.0.1'
    });
    const bob = await registerUser(gateway.app, {
      email: 'bob.role@example.invalid',
      password,
      displayName: 'Bob Role',
      ip: '10.4.0.2'
    });

    const userMe = await gateway.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    expect(userMe.statusCode).toBe(200);
    const userMeBody = userMe.json<Record<string, unknown>>();
    expect(Object.keys(userMeBody).sort()).toEqual(['about', 'createdAt', 'displayName', 'globalRole', 'id']);
    expect(userMeBody.globalRole).toBe('user');

    const aliceId = userMeBody.id as string;

    authStore.setGlobalRole(aliceId, 'ADMIN');

    const adminMe = await gateway.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    expect(adminMe.statusCode).toBe(200);
    const adminMeBody = adminMe.json<Record<string, unknown>>();
    expect(Object.keys(adminMeBody).sort()).toEqual(['about', 'createdAt', 'displayName', 'globalRole', 'id']);
    expect(adminMeBody.globalRole).toBe('admin');

    // Other users' profiles (UserProfile) must not expose globalRole.
    const searchRes = await gateway.app.inject({
      method: 'GET',
      url: '/v1/users?query=Alice',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
    });
    expect(searchRes.statusCode).toBe(200);
    const searchItems = searchRes.json<{ items: Array<Record<string, unknown>> }>().items;
    expect(searchItems.length).toBe(1);
    expect(Object.keys(searchItems[0]!).sort()).toEqual(['about', 'createdAt', 'displayName', 'id']);
    expect(searchItems[0]!.globalRole).toBeUndefined();

    // Demoting back in DB immediately returns "user" on GET /v1/me.
    authStore.setGlobalRole(aliceId, 'USER');

    const demotedMe = await gateway.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    expect(demotedMe.statusCode).toBe(200);
    expect(demotedMe.json<{ globalRole: string }>().globalRole).toBe('user');
  }, 15_000);
});
