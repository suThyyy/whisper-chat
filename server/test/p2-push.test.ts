import { randomBytes, randomUUID } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import type { ExpoPushMessage } from 'expo-server-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { closeGateway, createGateway, type Gateway } from '../src/app.js';
import { canonicalBytes, concatBytes, toBase64Url, utf8Encode } from '../src/crypto-verification/index.js';
import { DOMAIN_CONTROL } from '../src/messages/control-crypto.js';
import {
  buildGenericPushMessages,
  ExpoPushSender,
  GENERIC_PUSH_BODY,
  type ExpoClientLike
} from '../src/push/index.js';
import { registerUser, type TestDeviceKeys } from './auth-helpers.js';

describe('P2-6: Push token routes and generic outbox push worker', () => {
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

  interface RosterJson {
    chatId: string;
    rosterRevision: { membershipVersion: number; deviceVersions: Array<{ userId: string; version: number }> };
    rosterHash: string;
    devices: Array<{ userId: string; deviceId: string; keyVersion: number }>;
  }

  function signEnvelope(
    sender: TestDeviceKeys,
    senderUserId: string,
    roster: RosterJson,
    messageId: string,
    counter: string,
    nowMs: number
  ) {
    const recipients = roster.devices
      .map((d) => ({ userId: d.userId, deviceId: d.deviceId, keyVersion: d.keyVersion }))
      .sort((a, b) =>
        a.userId < b.userId
          ? -1
          : a.userId > b.userId
            ? 1
            : a.deviceId < b.deviceId
              ? -1
              : a.deviceId > b.deviceId
                ? 1
                : a.keyVersion - b.keyVersion
      );
    const unsigned = {
      version: 'wc-e2ee-v1',
      suite: 'X25519-HKDFSHA256-A256GCM-Ed25519',
      header: {
        chatId: roster.chatId,
        messageId,
        senderUserId,
        senderDeviceId: sender.deviceId,
        senderKeyVersion: sender.keyVersion,
        senderCounter: counter,
        type: 'text',
        clientSentAt: nowMs,
        expiresAt: null,
        rosterRevision: roster.rosterRevision,
        rosterHash: roster.rosterHash
      },
      recipients,
      payload: {
        nonce: toBase64Url(randomBytes(12)),
        ciphertext: toBase64Url(utf8Encode('TOP-SECRET-CIPHERTEXT-NEVER-IN-PUSH')),
        tag: toBase64Url(randomBytes(16))
      },
      wraps: recipients.map((r) => ({
        userId: r.userId,
        deviceId: r.deviceId,
        keyVersion: r.keyVersion,
        salt: toBase64Url(randomBytes(32)),
        nonce: toBase64Url(randomBytes(12)),
        ciphertext: toBase64Url(randomBytes(32)),
        tag: toBase64Url(randomBytes(16))
      }))
    };
    const signingBytes = concatBytes(utf8Encode('whisperchat/envelope/v1'), Uint8Array.of(0), canonicalBytes(unsigned));
    return {
      ...unsigned,
      signature: toBase64Url(ed25519.sign(signingBytes, sender.ed25519Seed))
    };
  }

  function signRecall(
    sender: TestDeviceKeys,
    senderUserId: string,
    chatId: string,
    messageId: string,
    nowMs: number
  ) {
    const unsigned = {
      version: 'wc-e2ee-v1',
      domain: DOMAIN_CONTROL,
      action: 'recall',
      chatId,
      messageId,
      actorUid: senderUserId,
      actorDid: sender.deviceId,
      actorKeyVersion: sender.keyVersion,
      controlId: randomUUID(),
      issuedAt: nowMs
    };
    const signingBytes = concatBytes(utf8Encode(DOMAIN_CONTROL), Uint8Array.of(0), canonicalBytes(unsigned));
    return {
      ...unsigned,
      signature: toBase64Url(ed25519.sign(signingBytes, sender.ed25519Seed))
    };
  }

  it('stores/deletes push tokens only on own devices and sends strictly generic "Có tin nhắn mới" payloads for push.message and push.recall', async () => {
    const sentMessages: ExpoPushMessage[] = [];
    const mockExpoClient: ExpoClientLike = {
      chunkPushNotifications: (msgs) => (msgs.length > 0 ? [msgs] : []),
      sendPushNotificationsAsync: async (chunk) => {
        sentMessages.push(...chunk);
        return chunk.map(() => ({ status: 'ok', id: randomUUID() }));
      }
    };
    const sender = new ExpoPushSender({ client: mockExpoClient, enabled: true });

    const nowMs = 1_800_000_000_000;
    gateway = createGateway({ pushSender: sender, now: () => new Date(nowMs) });

    const alice = await registerUser(gateway.app, {
      email: 'push-alice@example.invalid',
      password: 'Push-Strong-Password-2026!',
      displayName: 'Alice SecretName',
      ip: '10.3.0.1'
    });
    const bob = await registerUser(gateway.app, {
      email: 'push-bob@example.invalid',
      password: 'Push-Strong-Password-2026!',
      displayName: 'Bob SecretName',
      ip: '10.3.0.2'
    });

    const aliceId = await getUserId(gateway, alice.tokens.accessToken);
    const bobId = await getUserId(gateway, bob.tokens.accessToken);

    const bobExpoToken = 'ExponentPushToken[abcdefghijklmnopqrstuv]';
    const aliceExpoToken = 'ExponentPushToken[zyxwvutsrqponmlkjihgfe]';

    // Alice cannot set or delete Bob's device push token -> 404.
    const foreignPut = await gateway.app.inject({
      method: 'PUT',
      url: `/v1/devices/${bob.device.deviceId}/push-token`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { provider: 'expo', token: bobExpoToken }
    });
    expect(foreignPut.statusCode).toBe(404);

    // Invalid body -> 400.
    const badPut = await gateway.app.inject({
      method: 'PUT',
      url: `/v1/devices/${bob.device.deviceId}/push-token`,
      headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
      payload: { provider: 'expo', token: 'short' }
    });
    expect(badPut.statusCode).toBe(400);

    // Both register push tokens on their own devices -> 204.
    expect(
      (
        await gateway.app.inject({
          method: 'PUT',
          url: `/v1/devices/${bob.device.deviceId}/push-token`,
          headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
          payload: { provider: 'expo', token: bobExpoToken }
        })
      ).statusCode
    ).toBe(204);
    expect(
      (
        await gateway.app.inject({
          method: 'PUT',
          url: `/v1/devices/${alice.device.deviceId}/push-token`,
          headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
          payload: { provider: 'expo', token: aliceExpoToken }
        })
      ).statusCode
    ).toBe(204);

    // Befriend Alice & Bob and open direct chat.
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
    const chatRes = await gateway.app.inject({
      method: 'POST',
      url: '/v1/chats/direct',
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: { otherUserId: bobId }
    });
    const chatId = chatRes.json<{ id: string }>().id;
    const roster = (
      await gateway.app.inject({
        method: 'GET',
        url: `/v1/chats/${chatId}/roster`,
        headers: { authorization: `Bearer ${alice.tokens.accessToken}` }
      })
    ).json<RosterJson>();

    // Alice sends a message -> outbox PUSH_MESSAGE_JOB runs -> Bob gets generic push, Alice (sender) does NOT.
    const messageId = randomUUID();
    const env = signEnvelope(alice.device, aliceId, roster, messageId, '1', nowMs);
    const sendRes = await gateway.app.inject({
      method: 'POST',
      url: `/v1/chats/${chatId}/messages`,
      headers: {
        authorization: `Bearer ${alice.tokens.accessToken}`,
        'idempotency-key': messageId
      },
      payload: env
    });
    expect(sendRes.statusCode).toBe(201);

    const processedMsg = await gateway.outbox.runOnce();
    expect(processedMsg).toBe(1);
    expect(sentMessages).toHaveLength(1);

    const msgPush = sentMessages[0]!;
    expect(msgPush.to).toBe(bobExpoToken);
    expect(msgPush.body).toBe(GENERIC_PUSH_BODY);
    const serialized = JSON.stringify(msgPush);
    expect(serialized).not.toContain('TOP-SECRET');
    expect(serialized).not.toContain(chatId);
    expect(serialized).not.toContain(messageId);
    expect(serialized).not.toContain('Alice');
    expect(serialized).not.toContain('Bob');

    // Alice recalls the message -> outbox push.recall runs -> Bob gets generic push without leaking chatId/messageId.
    const recallBody = signRecall(alice.device, aliceId, chatId, messageId, nowMs);
    const recallRes = await gateway.app.inject({
      method: 'POST',
      url: `/v1/chats/${chatId}/messages/${messageId}/recall`,
      headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
      payload: recallBody
    });
    expect(recallRes.statusCode).toBe(200);

    const processedRecall = await gateway.outbox.runOnce();
    expect(processedRecall).toBe(1);
    expect(sentMessages).toHaveLength(2);
    const recallPush = sentMessages[1]!;
    expect(recallPush.to).toBe(bobExpoToken);
    expect(recallPush.body).toBe(GENERIC_PUSH_BODY);
    expect(JSON.stringify(recallPush)).not.toContain(chatId);
    expect(JSON.stringify(recallPush)).not.toContain(messageId);

    // Bob deletes push token -> next message outbox job completes cleanly with NO push sent and NO error.
    expect(
      (
        await gateway.app.inject({
          method: 'DELETE',
          url: `/v1/devices/${bob.device.deviceId}/push-token`,
          headers: { authorization: `Bearer ${bob.tokens.accessToken}` }
        })
      ).statusCode
    ).toBe(204);

    const messageId2 = randomUUID();
    const env2 = signEnvelope(alice.device, aliceId, roster, messageId2, '2', nowMs);
    expect(
      (
        await gateway.app.inject({
          method: 'POST',
          url: `/v1/chats/${chatId}/messages`,
          headers: {
            authorization: `Bearer ${alice.tokens.accessToken}`,
            'idempotency-key': messageId2
          },
          payload: env2
        })
      ).statusCode
    ).toBe(201);

    expect(await gateway.outbox.runOnce()).toBe(1);
    expect(sentMessages).toHaveLength(2);
  });

  it('safely skips sending without errors when credentials are absent or tokens are non-Expo', async () => {
    const disabledSender = new ExpoPushSender({ enabled: false });
    const msgs = buildGenericPushMessages(['not-an-expo-token', 'ExponentPushToken[validtoken1234567890]'], 'message');
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.body).toBe('Có tin nhắn mới');
    await expect(disabledSender.send(msgs)).resolves.toBeUndefined();
  });
});
