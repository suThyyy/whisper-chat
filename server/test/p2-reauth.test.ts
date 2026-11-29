import { afterEach, describe, expect, it } from 'vitest';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import { registerUser, requestChallenge, signedAuthProof } from './auth-helpers.js';

describe('P2-1: POST /v1/auth/reauth and access slice reauth verification', () => {
  let gateway: Gateway | undefined;

  afterEach(async () => {
    if (gateway) await closeGateway(gateway);
    gateway = undefined;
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

  it('issues a 5-minute reauthToken without opening a new session and rejects invalid credentials/proofs', async () => {
    let nowMs = 1_800_000_000_000;
    gateway = createGateway({ now: () => new Date(nowMs) });
    const password = 'Reauth-Strong-Password-2026!';
    const { device, tokens } = await registerUser(gateway.app, {
      email: 'reauth-user@example.invalid',
      password,
      displayName: 'Reauth User'
    });

    const sessionsBefore = await gateway.app.inject({
      method: 'GET',
      url: '/v1/sessions',
      headers: { authorization: `Bearer ${tokens.accessToken}` }
    });
    expect(sessionsBefore.statusCode).toBe(200);
    expect(sessionsBefore.json<unknown[]>()).toHaveLength(1);

    // Wrong password -> 401
    const cBadPw = await requestChallenge(gateway.app, 'reauth');
    const badPw = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/reauth',
      headers: { authorization: `Bearer ${tokens.accessToken}` },
      payload: { password: 'Wrong-Password-2026!', proof: signedAuthProof(device, cBadPw, 'reauth') }
    });
    expect(badPw.statusCode).toBe(401);

    // Advance past 1s login delay before next attempt.
    nowMs += 2_000;

    // Wrong challenge purpose ('login' instead of 'reauth') -> 401
    const cWrongPurpose = await requestChallenge(gateway.app, 'login');
    const badPurpose = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/reauth',
      headers: { authorization: `Bearer ${tokens.accessToken}` },
      payload: { password, proof: signedAuthProof(device, cWrongPurpose, 'login') }
    });
    expect(badPurpose.statusCode).toBe(401);

    nowMs += 3_000;

    // Valid reauth -> 200 with 5-minute TTL and NO new session created.
    const cOk = await requestChallenge(gateway.app, 'reauth');
    const ok = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/reauth',
      headers: { authorization: `Bearer ${tokens.accessToken}` },
      payload: { password, proof: signedAuthProof(device, cOk, 'reauth') }
    });
    expect(ok.statusCode).toBe(200);
    const body = ok.json<{ reauthToken: string; expiresAt: number }>();
    expect(body.reauthToken.length).toBeGreaterThanOrEqual(20);
    expect(body.expiresAt).toBe(Math.floor(nowMs / 1000) * 1000 + 5 * 60 * 1000);

    // Still exactly 1 session (same sid).
    const sessionsAfter = await gateway.app.inject({
      method: 'GET',
      url: '/v1/sessions',
      headers: { authorization: `Bearer ${tokens.accessToken}` }
    });
    expect(sessionsAfter.statusCode).toBe(200);
    const list = sessionsAfter.json<Array<{ id: string }>>();
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(tokens.sessionId);

    // Reusing the same challenge fails.
    const replay = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/reauth',
      headers: { authorization: `Bearer ${tokens.accessToken}` },
      payload: { password, proof: signedAuthProof(device, cOk, 'reauth') }
    });
    expect(replay.statusCode).toBe(401);

    // Extra field rejected -> 400.
    const cExtra = await requestChallenge(gateway.app, 'reauth');
    const extra = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/reauth',
      headers: { authorization: `Bearer ${tokens.accessToken}` },
      payload: { password, proof: signedAuthProof(device, cExtra, 'reauth'), extra: true }
    });
    expect(extra.statusCode).toBe(400);
  });

  it('unlocks group transfer-owner and dissolve only with a fresh reauthToken (<=5m) and rejects access tokens', async () => {
    let nowMs = 1_800_000_000_000;
    gateway = createGateway({ now: () => new Date(nowMs) });
    const pwA = 'Owner-Password-2026!';
    const pwB = 'Member-Password-2026!';

    const alice = await registerUser(gateway.app, { email: 'alice@example.invalid', password: pwA, displayName: 'Alice Owner' });
    const bob = await registerUser(gateway.app, { email: 'bob@example.invalid', password: pwB, displayName: 'Bob Member' });
    const bobId = await getUserId(gateway, bob.tokens.accessToken);

    // Befriend Alice & Bob and create a group with both.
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

    const grp = await gateway.app.inject({
      method: 'POST',
      url: '/v1/groups',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { name: 'Reauth Group' }
    });
    expect(grp.statusCode).toBe(201);
    const chatId = grp.json<{ id: string }>().id;

    const inv = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${chatId}/invites`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { userId: bobId }
    });
    expect(inv.statusCode).toBe(201);
    const join = await gateway.app.inject({
      method: 'POST',
      url: `/v1/group-invites/${inv.json<{ id: string }>().id}/accept`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
    });
    expect(join.statusCode).toBe(200);

    // Access token CANNOT be used as reauthToken -> 403 REAUTH_REQUIRED.
    const transferWithAccess = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${chatId}/transfer-owner`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { newOwnerUserId: bobId, reauthToken: alice.tokens.accessToken }
    });
    expect(transferWithAccess.statusCode).toBe(403);
    expect(transferWithAccess.json<{ code: string }>().code).toBe('REAUTH_REQUIRED');

    // Obtain a real reauthToken for Alice.
    const cAlice = await requestChallenge(gateway.app, 'reauth');
    const reauthAlice = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/reauth',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { password: pwA, proof: signedAuthProof(alice.device, cAlice, 'reauth') }
    });
    expect(reauthAlice.statusCode).toBe(200);
    const aliceReauthToken = reauthAlice.json<{ reauthToken: string }>().reauthToken;

    // Advance past 5 minutes -> reauthToken expired -> 403 REAUTH_REQUIRED.
    nowMs += 5 * 60 * 1000 + 1_000;
    const transferExpired = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${chatId}/transfer-owner`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { newOwnerUserId: bobId, reauthToken: aliceReauthToken }
    });
    expect(transferExpired.statusCode).toBe(403);
    expect(transferExpired.json<{ code: string }>().code).toBe('REAUTH_REQUIRED');

    // Fresh reauthToken succeeds for transfer-owner (204).
    const cAlice2 = await requestChallenge(gateway.app, 'reauth');
    const reauthAlice2 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/reauth',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { password: pwA, proof: signedAuthProof(alice.device, cAlice2, 'reauth') }
    });
    expect(reauthAlice2.statusCode).toBe(200);

    const transferOk = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${chatId}/transfer-owner`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { newOwnerUserId: bobId, reauthToken: reauthAlice2.json<{ reauthToken: string }>().reauthToken }
    });
    expect(transferOk.statusCode).toBe(204);

    // Bob (now owner) cannot dissolve without X-Reauth-Token, and cannot use Alice's reauthToken.
    const dissolveNoHeader = await gateway.app.inject({
      method: 'DELETE',
      url: `/v1/groups/${chatId}`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
    });
    expect(dissolveNoHeader.statusCode).toBe(403);

    const dissolveWrongOwnerToken = await gateway.app.inject({
      method: 'DELETE',
      url: `/v1/groups/${chatId}`,
      headers: {
        authorization: `Bearer ${bob.tokens.accessToken}`,
        'x-reauth-token': reauthAlice2.json<{ reauthToken: string }>().reauthToken
      }
    });
    expect(dissolveWrongOwnerToken.statusCode).toBe(403);

    // Bob obtains his own reauthToken and dissolves the group (204).
    const cBob = await requestChallenge(gateway.app, 'reauth');
    const reauthBob = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/reauth',
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { password: pwB, proof: signedAuthProof(bob.device, cBob, 'reauth') }
    });
    expect(reauthBob.statusCode).toBe(200);

    const dissolveOk = await gateway.app.inject({
      method: 'DELETE',
      url: `/v1/groups/${chatId}`,
      headers: {
        authorization: `Bearer ${bob.tokens.accessToken}`,
        'x-reauth-token': reauthBob.json<{ reauthToken: string }>().reauthToken
      }
    });
    expect(dissolveOk.statusCode).toBe(204);
  });
});
