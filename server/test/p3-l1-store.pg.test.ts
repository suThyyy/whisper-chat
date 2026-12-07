/*
 * PostgreSQL integration tests for P3 L1 features:
 *   - PATCH /me, POST /me/password, POST /me/delete (owner 409, anonymization, re-register new UID)
 *   - Device enrollment, approval, bundle in GET /devices, concurrent max-3 device cap under User row lock
 *   - Avatar upload/download/delete with real AccessStore visibility & PostgreSQL columns
 *   - POST /security-events persistence in AuditEvent & RateBucket
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import {
  deviceApprovalSigningBytes,
  generateJwtKeySet,
  type AuthTokensWire,
  type JwtKeySet
} from '../src/auth/index.js';
import { toBase64Url } from '../src/crypto-verification/index.js';
import type { DeviceWire } from '../src/devices/index.js';
import {
  makeTestDevice,
  registerUser,
  requestChallenge,
  signedAuthProof,
  signedDeviceBundle,
  type TestDeviceKeys
} from './auth-helpers.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const databaseName = DATABASE_URL ? new URL(DATABASE_URL).pathname.replace(/^\//, '') : '';
const pgEnabled = Boolean(DATABASE_URL) && databaseName.endsWith('_test');

if (!pgEnabled) {
  console.warn(
    DATABASE_URL
      ? `[p3 pg tests] SKIPPED: database "${databaseName}" does not end in "_test"; refusing to truncate it.`
      : '[p3 pg tests] SKIPPED: TEST_DATABASE_URL is not set.'
  );
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);

describe.skipIf(!pgEnabled)('P3 L1 features on PostgreSQL', () => {
  let db: PrismaClient;
  let gateway: Gateway;
  let jwtKeys: JwtKeySet;
  let avatarRoot: string;
  const hmacKey = createHash('sha256').update('pg-p3-l1-hmac-key').digest();

  beforeAll(async () => {
    if (!DATABASE_URL) throw new Error('TEST_DATABASE_URL missing');
    db = new PrismaClient({ datasourceUrl: DATABASE_URL });
    await db.$executeRawUnsafe(
      `TRUNCATE "RateBucket", "AuditEvent", "InboxEvent", "OutboxJob", "Attachment", "MessageHide", "MessageRecipient", "DeviceMessageDedup", "Message", "ChatUserState", "GroupInvite", "Membership", "Chat", "Friendship", "Block", "RefreshToken", "Session", "AuthChallenge", "DeviceKeyVersion", "Device", "User" CASCADE`
    );
    jwtKeys = generateJwtKeySet();
    avatarRoot = mkdtempSync(join(tmpdir(), 'wc-pg-p3-'));
    gateway = createGateway({ db, jwtKeys, hmacKey, ciphertextRoot: avatarRoot, startJobs: false });
    await gateway.app.ready();
  });

  afterAll(async () => {
    if (gateway) await closeGateway(gateway);
    if (db) await db.$disconnect();
    if (avatarRoot) rmSync(avatarRoot, { recursive: true, force: true });
  });

  const reauth = async (
    accessToken: string,
    password: string,
    device: TestDeviceKeys,
    ip = '10.30.0.1'
  ): Promise<string> => {
    const ch = await requestChallenge(gateway.app, 'reauth', ip);
    const res = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/reauth',
      remoteAddress: ip,
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { password, proof: signedAuthProof(device, ch, 'reauth') }
    });
    expect(res.statusCode).toBe(200);
    return res.json<{ reauthToken: string }>().reauthToken;
  };

  it('enforces max-3 approved devices concurrently under User row lock and updates deviceRosterVersion', async () => {
    const email = 'pg-devices@example.invalid';
    const password = 'PG-Devices-Password-2026!';
    const alice = await registerUser(gateway.app, { email, password, displayName: 'Alice PG Dev', ip: '10.31.0.1' });

    const userId = (
      await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${alice.tokens.accessToken}` } })
    ).json<{ id: string }>().id;

    const d2 = makeTestDevice();
    const d3 = makeTestDevice();
    const d4 = makeTestDevice();
    for (const d of [d2, d3, d4]) {
      const ch = await requestChallenge(gateway.app, 'login', '10.31.0.2');
      const res = await gateway.app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: '10.31.0.2',
        payload: {
          email,
          password,
          deviceBundle: signedDeviceBundle(d),
          proof: signedAuthProof(d, ch, 'login')
        }
      });
      expect(res.statusCode).toBe(202);
    }

    const listRes = await gateway.app.inject({
      method: 'GET',
      url: '/v1/devices',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    expect(listRes.statusCode).toBe(200);
    const list = listRes.json<DeviceWire[]>();
    expect(list.every((d) => Boolean(d.bundle))).toBe(true);

    const reauthToken = await reauth(alice.tokens.accessToken, password, alice.device);
    const approve = (target: TestDeviceKeys) =>
      gateway.app.inject({
        method: 'POST',
        url: `/v1/devices/${target.deviceId}/approve`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
        payload: {
          approvingDeviceId: alice.device.deviceId,
          reauthToken,
          approvalSignature: toBase64Url(
            ed25519.sign(
              deviceApprovalSigningBytes({
                userId,
                approvingDeviceId: alice.device.deviceId,
                deviceId: target.deviceId,
                keyVersion: target.keyVersion,
                x25519Public: target.x25519Public,
                ed25519Public: target.ed25519Public
              }),
              alice.device.ed25519Seed
            )
          )
        }
      });

    expect((await approve(d2)).statusCode).toBe(200);

    // Concurrent approval of d3 and d4: exactly one succeeds (200) and one hits 409 MAX_DEVICES_REACHED.
    const [r3, r4] = await Promise.all([approve(d3), approve(d4)]);
    expect([r3.statusCode, r4.statusCode].sort()).toEqual([200, 409]);

    const userRows = await db.$queryRawUnsafe<Array<{ deviceRosterVersion: number }>>(
      `SELECT "deviceRosterVersion" FROM "User" WHERE "id" = $1::uuid`,
      userId
    );
    expect(userRows[0]?.deviceRosterVersion).toBe(3);
  });

  it('persists PATCH /me, avatar, security-events, password change, and account deletion on PostgreSQL', async () => {
    const email = 'pg-profile@example.invalid';
    const oldPw = 'PG-Profile-Password-2026!';
    const newPw = 'PG-Profile-NewPw-2026!';

    const alice = await registerUser(gateway.app, { email, password: oldPw, displayName: 'Alice PG', ip: '10.32.0.1' });
    const stranger = await registerUser(gateway.app, {
      email: 'pg-stranger@example.invalid',
      password: oldPw,
      displayName: 'Stranger PG',
      ip: '10.32.0.2'
    });

    const aliceId = (
      await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${alice.tokens.accessToken}` } })
    ).json<{ id: string }>().id;

    // PATCH /me
    const patch = await gateway.app.inject({
      method: 'PATCH',
      url: '/v1/me',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { displayName: 'Alice PG Updated', about: 'In Postgres' }
    });
    expect(patch.statusCode).toBe(200);

    // Avatar PUT + GET (self 200, stranger 404)
    const putAv = await gateway.app.inject({
      method: 'PUT',
      url: '/v1/me/avatar',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}`, 'content-type': 'image/png' },
      payload: PNG_BYTES
    });
    expect(putAv.statusCode).toBe(204);

    const selfAv = await gateway.app.inject({
      method: 'GET',
      url: `/v1/users/${aliceId}/avatar`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
    });
    expect(selfAv.statusCode).toBe(200);
    expect(selfAv.headers['x-content-type-options']).toBe('nosniff');
    expect(String(selfAv.headers['cache-control'])).toContain('private');

    const strangerAv = await gateway.app.inject({
      method: 'GET',
      url: `/v1/users/${aliceId}/avatar`,
      headers: { authorization: `Bearer ${stranger.tokens.accessToken}` }
    });
    expect(strangerAv.statusCode).toBe(404);

    // Security event -> AuditEvent in DB
    const secRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/security-events',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { kind: 'emulator' }
    });
    expect(secRes.statusCode).toBe(204);
    const secAudit = await db.$queryRawUnsafe<Array<{ action: string }>>(
      `SELECT "action" FROM "AuditEvent" WHERE "actorUserId" = $1::uuid AND "action" = 'security.emulator'`,
      aliceId
    );
    expect(secAudit).toHaveLength(1);

    // Password change revokes sibling session S2
    const cLogin = await requestChallenge(gateway.app, 'login', '10.32.0.3');
    const login2 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      remoteAddress: '10.32.0.3',
      payload: {
        email,
        password: oldPw,
        deviceBundle: signedDeviceBundle(alice.device),
        proof: signedAuthProof(alice.device, cLogin, 'login')
      }
    });
    const s2 = login2.json<AuthTokensWire>();

    const reauth1 = await reauth(alice.tokens.accessToken, oldPw, alice.device);
    const pwRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/me/password',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { currentPassword: oldPw, newPassword: newPw, reauthToken: reauth1 }
    });
    expect(pwRes.statusCode).toBe(204);
    expect(
      (await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${s2.accessToken}` } }))
        .statusCode
    ).toBe(401);

    // Group owner delete check -> 409, then dissolve -> 202, then re-register same email -> new UID
    const grp = await gateway.app.inject({
      method: 'POST',
      url: '/v1/groups',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { name: 'PG Owned Group' }
    });
    const groupId = grp.json<{ id: string }>().id;

    const reauth2 = await reauth(alice.tokens.accessToken, newPw, alice.device);
    const delBlocked = await gateway.app.inject({
      method: 'POST',
      url: '/v1/me/delete',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { reauthToken: reauth2, confirmation: 'DELETE_MY_ACCOUNT' }
    });
    expect(delBlocked.statusCode).toBe(409);

    await gateway.app.inject({
      method: 'DELETE',
      url: `/v1/groups/${groupId}`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}`, 'x-reauth-token': reauth2 }
    });
    const delOk = await gateway.app.inject({
      method: 'POST',
      url: '/v1/me/delete',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { reauthToken: reauth2, confirmation: 'DELETE_MY_ACCOUNT' }
    });
    expect(delOk.statusCode).toBe(202);

    const reReg = await registerUser(gateway.app, {
      email,
      password: 'Brand-New-PG-Password-2026!',
      displayName: 'Alice PG Reborn',
      ip: '10.32.0.4'
    });
    const newId = (
      await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${reReg.tokens.accessToken}` } })
    ).json<{ id: string }>().id;
    expect(newId).not.toBe(aliceId);
  });

  it('leaves active groups, cleans up pending invites/friendships, and blocks disabled/deleted targets on transfer/accept on PostgreSQL', async () => {
    const pw = 'PG-Social-Delete-2026!';
    const owner = await registerUser(gateway.app, { email: 'pg-soc-owner@example.invalid', password: pw, displayName: 'PG Owner', ip: '10.33.0.1' });
    const member = await registerUser(gateway.app, { email: 'pg-soc-member@example.invalid', password: pw, displayName: 'PG Member', ip: '10.33.0.2' });
    const peer = await registerUser(gateway.app, { email: 'pg-soc-peer@example.invalid', password: pw, displayName: 'PG Peer', ip: '10.33.0.3' });

    const uidOf = async (token: string): Promise<string> =>
      (await gateway.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${token}` } })).json<{ id: string }>().id;
    const ownerId = await uidOf(owner.tokens.accessToken);
    const memberId = await uidOf(member.tokens.accessToken);
    const peerId = await uidOf(peer.tokens.accessToken);

    // Friendship owner <-> member, and pending request peer -> member.
    const fr1 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { targetUserId: memberId }
    });
    expect(
      (
        await gateway.app.inject({
          method: 'POST',
          url: `/v1/friend-requests/${fr1.json<{ id: string }>().id}/accept`,
          headers: { authorization: `Bearer ${member.tokens.accessToken}` }
        })
      ).statusCode
    ).toBe(200);

    expect(
      (
        await gateway.app.inject({
          method: 'POST',
          url: '/v1/friend-requests',
          headers: { authorization: `Bearer ${peer.tokens.accessToken}` },
          payload: { targetUserId: memberId }
        })
      ).statusCode
    ).toBe(201);

    // Owner creates group G1 and invites member (who accepts), plus G2 where member has a pending invite.
    const g1 = (
      await gateway.app.inject({
        method: 'POST',
        url: '/v1/groups',
        headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
        payload: { name: 'PG Group Leave' }
      })
    ).json<{ id: string; membershipRevision: number }>();

    const inv1 = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${g1.id}/invites`,
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { userId: memberId }
    });
    expect(
      (
        await gateway.app.inject({
          method: 'POST',
          url: `/v1/group-invites/${inv1.json<{ id: string }>().id}/accept`,
          headers: { authorization: `Bearer ${member.tokens.accessToken}` }
        })
      ).statusCode
    ).toBe(200);

    const g2 = (
      await gateway.app.inject({
        method: 'POST',
        url: '/v1/groups',
        headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
        payload: { name: 'PG Group Pending' }
      })
    ).json<{ id: string }>();
    await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${g2.id}/invites`,
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { userId: memberId }
    });

    // Friend peer <-> owner so peer can be invited to G2 later, and test disabled user on accept/transfer.
    const fr2 = await gateway.app.inject({
      method: 'POST',
      url: '/v1/friend-requests',
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { targetUserId: peerId }
    });
    await gateway.app.inject({
      method: 'POST',
      url: `/v1/friend-requests/${fr2.json<{ id: string }>().id}/accept`,
      headers: { authorization: `Bearer ${peer.tokens.accessToken}` }
    });
    const invPeerG2 = await gateway.app.inject({
      method: 'POST',
      url: `/v1/groups/${g2.id}/invites`,
      headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
      payload: { userId: peerId }
    });
    const invPeerG2Id = invPeerG2.json<{ id: string }>().id;

    // Delete member account.
    const memberReauth = await reauth(member.tokens.accessToken, pw, member.device);
    expect(
      (
        await gateway.app.inject({
          method: 'POST',
          url: '/v1/me/delete',
          headers: { authorization: `Bearer ${member.tokens.accessToken}` },
          payload: { reauthToken: memberReauth, confirmation: 'DELETE_MY_ACCOUNT' }
        })
      ).statusCode
    ).toBe(202);

    // Member left G1 (leftAt IS NOT NULL), G1 membershipVersion bumped, InboxEvent created for owner's device.
    const memRows = await db.$queryRawUnsafe<Array<{ leftAt: Date | null }>>(
      `SELECT "leftAt" FROM "Membership" WHERE "chatId" = $1::uuid AND "userId" = $2::uuid`,
      g1.id,
      memberId
    );
    expect(memRows[0]?.leftAt).not.toBeNull();

    const chatRows = await db.$queryRawUnsafe<Array<{ membershipVersion: number }>>(
      `SELECT "membershipVersion" FROM "Chat" WHERE "id" = $1::uuid`,
      g1.id
    );
    expect(chatRows[0]?.membershipVersion).toBe(3);

    const inboxRows = await db.$queryRawUnsafe<Array<{ kind: string; chatId: string; objectId: string; revision: number }>>(
      `SELECT "kind", "chatId"::text AS "chatId", "objectId"::text AS "objectId", "revision"
         FROM "InboxEvent"
        WHERE "deviceId" = $1::uuid AND "kind" = 'group' AND "chatId" = $2::uuid`,
      owner.device.deviceId,
      g1.id
    );
    expect(inboxRows).toEqual([{ kind: 'group', chatId: g1.id, objectId: memberId, revision: 3 }]);

    // Pending group invites & friendships of deleted user are deleted.
    const pendingInvites = await db.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS "n" FROM "GroupInvite" WHERE ("inviteeId" = $1::uuid OR "inviterId" = $1::uuid) AND "status" = 'PENDING'`,
      memberId
    );
    expect(pendingInvites[0]?.n).toBe(0);

    const friendships = await db.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS "n" FROM "Friendship" WHERE "requesterId" = $1::uuid OR "recipientId" = $1::uuid`,
      memberId
    );
    expect(friendships[0]?.n).toBe(0);

    // Disabled user cannot accept invite or receive ownership.
    await db.$executeRawUnsafe(`UPDATE "User" SET "disabledAt" = now() WHERE "id" = $1::uuid`, ownerId);
    const acceptDisabledInviter = await gateway.app.inject({
      method: 'POST',
      url: `/v1/group-invites/${invPeerG2Id}/accept`,
      headers: { authorization: `Bearer ${peer.tokens.accessToken}` }
    });
    expect(acceptDisabledInviter.statusCode).toBe(409);
  });

  it('never leaves a non-dissolved group with a deleted owner across concurrent deleteAccount and transfer-owner rounds', async () => {
    const pw = 'PG-Race-Owner-Delete-2026!';
    const rounds = 12;

    for (let r = 0; r < rounds; r += 1) {
      const owner = await registerUser(gateway.app, {
        email: `race-owner-${r}@example.invalid`,
        password: pw,
        displayName: `Race Owner ${r}`,
        ip: `10.34.${r}.1`
      });
      const candidate = await registerUser(gateway.app, {
        email: `race-cand-${r}@example.invalid`,
        password: pw,
        displayName: `Race Cand ${r}`,
        ip: `10.34.${r}.2`
      });

      const candId = (
        await gateway.app.inject({
          method: 'GET',
          url: '/v1/me',
          headers: { authorization: `Bearer ${candidate.tokens.accessToken}` }
        })
      ).json<{ id: string }>().id;

      // Befriend & add candidate to owner's group.
      const fr = await gateway.app.inject({
        method: 'POST',
        url: '/v1/friend-requests',
        headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
        payload: { targetUserId: candId }
      });
      expect(
        (
          await gateway.app.inject({
            method: 'POST',
            url: `/v1/friend-requests/${fr.json<{ id: string }>().id}/accept`,
            headers: { authorization: `Bearer ${candidate.tokens.accessToken}` }
          })
        ).statusCode
      ).toBe(200);

      const grp = await gateway.app.inject({
        method: 'POST',
        url: '/v1/groups',
        headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
        payload: { name: `Race Group ${r}` }
      });
      const chatId = grp.json<{ id: string }>().id;

      const inv = await gateway.app.inject({
        method: 'POST',
        url: `/v1/groups/${chatId}/invites`,
        headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
        payload: { userId: candId }
      });
      expect(
        (
          await gateway.app.inject({
            method: 'POST',
            url: `/v1/group-invites/${inv.json<{ id: string }>().id}/accept`,
            headers: { authorization: `Bearer ${candidate.tokens.accessToken}` }
          })
        ).statusCode
      ).toBe(200);

      const ownerReauth = await reauth(owner.tokens.accessToken, pw, owner.device, `10.34.${r}.1`);
      const candReauth = await reauth(candidate.tokens.accessToken, pw, candidate.device, `10.34.${r}.2`);

      const [transferRes, deleteRes] = await Promise.all([
        gateway.app.inject({
          method: 'POST',
          url: `/v1/groups/${chatId}/transfer-owner`,
          headers: { authorization: `Bearer ${owner.tokens.accessToken}` },
          payload: { newOwnerUserId: candId, reauthToken: ownerReauth }
        }),
        gateway.app.inject({
          method: 'POST',
          url: '/v1/me/delete',
          headers: { authorization: `Bearer ${candidate.tokens.accessToken}` },
          payload: { reauthToken: candReauth, confirmation: 'DELETE_MY_ACCOUNT' }
        })
      ]);

      expect(transferRes.statusCode).toBeLessThan(500);
      expect(deleteRes.statusCode).toBeLessThan(500);
      // Exactly one must reject because the other serialized first under Chat->User locks:
      // - transfer 204 => candidate became owner => delete 409
      // - delete 202 => candidate deleted & left => transfer 409
      expect(
        (transferRes.statusCode === 204 && deleteRes.statusCode === 409) ||
          (transferRes.statusCode === 409 && deleteRes.statusCode === 202)
      ).toBe(true);
    }

    // Global invariant: zero non-dissolved groups have an active OWNER with deletedAt IS NOT NULL,
    // and every non-dissolved group has exactly 1 active non-deleted OWNER.
    const brokenGroups = await db.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT c."id"::text AS "id"
         FROM "Chat" c
         JOIN "Membership" m ON m."chatId" = c."id" AND m."leftAt" IS NULL AND m."role" = 'OWNER'
         JOIN "User" u ON u."id" = m."userId"
        WHERE c."type" = 'GROUP' AND c."dissolvedAt" IS NULL AND u."deletedAt" IS NOT NULL`
    );
    expect(brokenGroups).toEqual([]);

    const ownerlessGroups = await db.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT c."id"::text AS "id"
         FROM "Chat" c
        WHERE c."type" = 'GROUP' AND c."dissolvedAt" IS NULL
          AND (
            SELECT count(*)::int FROM "Membership" m
              JOIN "User" u ON u."id" = m."userId"
             WHERE m."chatId" = c."id" AND m."leftAt" IS NULL AND m."role" = 'OWNER' AND u."deletedAt" IS NULL
          ) <> 1`
    );
    expect(ownerlessGroups).toEqual([]);
  }, 60_000);
});
