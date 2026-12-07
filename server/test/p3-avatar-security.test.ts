import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import { InMemoryAuthStore } from '../src/auth/index.js';
import { MAX_AVATAR_BYTES } from '../src/users/index.js';
import { registerUser } from './auth-helpers.js';

const PNG_SAMPLE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_SAMPLE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

describe('P3-3 & P3-5: Avatar upload/download/delete and POST /security-events', () => {
  let gateway: Gateway | undefined;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (gateway) await closeGateway(gateway);
    gateway = undefined;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeTempRoot = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'wc-p3-avatar-'));
    tempDirs.push(dir);
    return dir;
  };

  it('validates MIME/magic/512KiB cap, stores random files on disk, and enforces friend/co-member visibility (404 for strangers/blocked)', async () => {
    const root = makeTempRoot();
    gateway = createGateway({ ciphertextRoot: root });
    const pw = 'Avatar-Test-Password-2026!';

    const alice = await registerUser(gateway.app, { email: 'av-alice@example.invalid', password: pw, displayName: 'Alice Av', ip: '10.50.0.1' });
    const friend = await registerUser(gateway.app, { email: 'av-friend@example.invalid', password: pw, displayName: 'Friend Av', ip: '10.50.0.2' });
    const coMember = await registerUser(gateway.app, { email: 'av-group@example.invalid', password: pw, displayName: 'Group Av', ip: '10.50.0.3' });
    const stranger = await registerUser(gateway.app, { email: 'av-stranger@example.invalid', password: pw, displayName: 'Stranger Av', ip: '10.50.0.4' });

    const uid = async (token: string): Promise<string> =>
      (await gateway!.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${token}` } })).json<{ id: string }>().id;

    const aliceId = await uid(alice.tokens.accessToken);
    const friendId = await uid(friend.tokens.accessToken);
    const coMemberId = await uid(coMember.tokens.accessToken);

    // Befriend alice & friend.
    const fr = await gateway.app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { targetUserId: friendId }
    });
    expect(
      (
        await gateway.app.inject({
          method: 'POST',
          url: `/v1/friend-requests/${fr.json<{ id: string }>().id}/accept`,
          headers: { authorization: `Bearer ${friend.tokens.accessToken}` }
        })
      ).statusCode
    ).toBe(200);

    // Put alice & coMember in a group (coMember is friend of friend; wait: invite requires accepted friend, so make friend invite or briefly friend then unfriend!).
    const frCo = await gateway.app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { targetUserId: coMemberId }
    });
    await gateway.app.inject({
      method: 'POST',
      url: `/v1/friend-requests/${frCo.json<{ id: string }>().id}/accept`,
      headers: { authorization: `Bearer ${coMember.tokens.accessToken}` }
    });
    const grp = await gateway.app.inject({
      method: 'POST',
      url: '/v1/groups',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { name: 'Avatar Group' }
    });
    const groupId = grp.json<{ id: string }>().id;
    const inv = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${groupId}/invites`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { userId: coMemberId }
    });
    await gateway.app.inject({
      method: 'POST',
      url: `/v1/group-invites/${inv.json<{ id: string }>().id}/accept`,
      headers: { authorization: `Bearer ${coMember.tokens.accessToken}` }
    });
    // Unfriend coMember so visibility depends ONLY on shared group membership.
    await gateway.app.inject({
      method: 'DELETE',
      url: `/v1/friends/${coMemberId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });

    // Pending request from stranger must NOT grant avatar access.
    await gateway.app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: { authorization: `Bearer ${stranger.tokens.accessToken}` },
      payload: { targetUserId: aliceId }
    });

    // DELETE before upload is idempotent 204.
    expect(
      (
        await gateway.app.inject({
          method: 'DELETE',
          url: '/v1/me/avatar',
          headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
        })
      ).statusCode
    ).toBe(204);

    // Reject wrong content-type, magic bytes mismatch, and >512 KiB.
    expect(
      (
        await gateway.app.inject({
          method: 'PUT',
          url: '/v1/me/avatar',
          headers: { authorization: `Bearer ${alice.tokens.accessToken}`, 'content-type': 'image/gif' },
          payload: Buffer.from('GIF89a')
        })
      ).statusCode
    ).toBe(400);

    expect(
      (
        await gateway.app.inject({
          method: 'PUT',
          url: '/v1/me/avatar',
          headers: { authorization: `Bearer ${alice.tokens.accessToken}`, 'content-type': 'image/jpeg' },
          payload: PNG_SAMPLE
        })
      ).statusCode
    ).toBe(400);

    expect(
      (
        await gateway.app.inject({
          method: 'PUT',
          url: '/v1/me/avatar',
          headers: { authorization: `Bearer ${alice.tokens.accessToken}`, 'content-type': 'image/png' },
          payload: Buffer.concat([PNG_SAMPLE, Buffer.alloc(MAX_AVATAR_BYTES + 1 - PNG_SAMPLE.length)])
        })
      ).statusCode
    ).toBe(413);

    // Valid PNG upload -> 204.
    expect(
      (
        await gateway.app.inject({
          method: 'PUT',
          url: '/v1/me/avatar',
          headers: { authorization: `Bearer ${alice.tokens.accessToken}`, 'content-type': 'image/png' },
          payload: PNG_SAMPLE
        })
      ).statusCode
    ).toBe(204);

    // Stored in volume with random hex filename (not userId).
    const files1 = readdirSync(join(root, 'avatars'));
    expect(files1).toHaveLength(1);
    expect(files1[0]).toMatch(/^[0-9a-f]{32}\.bin$/);
    expect(files1[0]).not.toContain(aliceId);

    // Replace with JPEG -> old file removed, new file stored.
    expect(
      (
        await gateway.app.inject({
          method: 'PUT',
          url: '/v1/me/avatar',
          headers: { authorization: `Bearer ${alice.tokens.accessToken}`, 'content-type': 'image/jpeg' },
          payload: JPEG_SAMPLE
        })
      ).statusCode
    ).toBe(204);
    const files2 = readdirSync(join(root, 'avatars'));
    expect(files2).toHaveLength(1);
    expect(files2[0]).not.toBe(files1[0]);

    // Self, accepted friend, and group co-member get 200 with nosniff + Cache-Control private.
    for (const token of [alice.tokens.accessToken, friend.tokens.accessToken, coMember.tokens.accessToken]) {
      const getRes = await gateway.app.inject({
        method: 'GET',
        url: `/v1/users/${aliceId}/avatar`,
        headers: { authorization: `Bearer ${token}` }
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.headers['content-type']).toBe('image/jpeg');
      expect(getRes.headers['x-content-type-options']).toBe('nosniff');
      expect(String(getRes.headers['cache-control'])).toContain('private');
      expect(getRes.rawPayload).toEqual(JPEG_SAMPLE);
    }

    // Stranger -> 404.
    const strangerGet = await gateway.app.inject({
      method: 'GET',
      url: `/v1/users/${aliceId}/avatar`,
      headers: { authorization: `Bearer ${stranger.tokens.accessToken}` }
    });
    expect(strangerGet.statusCode).toBe(404);

    // Blocking friend revokes friend's avatar access -> 404.
    await gateway.app.inject({
      method: 'PUT',
      url: `/v1/blocks/${friendId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    expect(
      (
        await gateway.app.inject({
          method: 'GET',
          url: `/v1/users/${aliceId}/avatar`,
          headers: { authorization: `Bearer ${friend.tokens.accessToken}` }
        })
      ).statusCode
    ).toBe(404);

    // DELETE /me/avatar removes file and returns 404 for self afterwards.
    expect(
      (
        await gateway.app.inject({
          method: 'DELETE',
          url: '/v1/me/avatar',
          headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
        })
      ).statusCode
    ).toBe(204);
    expect(readdirSync(join(root, 'avatars'))).toEqual([]);
    expect(
      (
        await gateway.app.inject({
          method: 'GET',
          url: `/v1/users/${aliceId}/avatar`,
          headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
        })
      ).statusCode
    ).toBe(404);
  });

  it('records POST /security-events (rooted|emulator) to AuditEvent and enforces 5/hour/device limit', async () => {
    const authStore = new InMemoryAuthStore();
    gateway = createGateway({ authStore });

    const alice = await registerUser(gateway.app, {
      email: 'sec-alice@example.invalid',
      password: 'Security-Events-Password-2026!',
      displayName: 'Alice Sec',
      ip: '10.51.0.1'
    });
    const bob = await registerUser(gateway.app, {
      email: 'sec-bob@example.invalid',
      password: 'Security-Events-Password-2026!',
      displayName: 'Bob Sec',
      ip: '10.51.0.2'
    });

    // Reject invalid kind and extra fields (tested on Bob's device).
    expect(
      (
        await gateway.app.inject({
          method: 'POST',
          url: '/v1/security-events',
          headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
          payload: { kind: 'jailbroken' }
        })
      ).statusCode
    ).toBe(400);

    expect(
      (
        await gateway.app.inject({
          method: 'POST',
          url: '/v1/security-events',
          headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
          payload: { kind: 'rooted', extra: 1 }
        })
      ).statusCode
    ).toBe(400);

    // First 5 requests on Alice's device succeed (204 with empty body).
    for (let i = 0; i < 5; i += 1) {
      const kind = i % 2 === 0 ? 'rooted' : 'emulator';
      const res = await gateway.app.inject({
        method: 'POST',
        url: '/v1/security-events',
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: { kind }
      });
      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
    }

    // 6th request on Alice's device in the same hour -> 429 + Retry-After.
    const limited = await gateway.app.inject({
      method: 'POST',
      url: '/v1/security-events',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { kind: 'rooted' }
    });
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Bob's device still has quota left (independent per-device bucket).
    expect(
      (
        await gateway.app.inject({
          method: 'POST',
          url: '/v1/security-events',
          headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
          payload: { kind: 'emulator' }
        })
      ).statusCode
    ).toBe(204);

    const secAudits = authStore.auditEvents.filter((e) => e.action.startsWith('security.'));
    expect(secAudits).toHaveLength(6);
    expect(secAudits[0]).toMatchObject({
      action: 'security.rooted',
      outcome: 'ALLOWED',
      targetType: 'device',
      targetId: alice.device.deviceId
    });
  });
});
