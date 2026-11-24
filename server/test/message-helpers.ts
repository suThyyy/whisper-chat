/*
 * Contract-shaped fixtures for the messaging tests: TEST-ONLY device keys from
 * tests/security/vectors.json, a fixture chat directory standing in for the chats/groups module
 * and a token map standing in for the JWT verifier.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import { Server as SocketServer } from 'socket.io';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  computeRosterHash,
  envelopeSigningBytes,
  fromBase64Url,
  toBase64Url,
  type CurrentRoster,
  type Envelope,
  type RosterDevice
} from '../src/crypto-verification/index.js';
import { InMemoryMessageStore, registerMessaging, type MessageService } from '../src/messages/index.js';
import type { AccessTokenVerifier, AuthContext, ChatDirectory, DeviceKeyDirectory } from '../src/messages/ports.js';

export interface VectorDevice {
  userId: string;
  deviceId: string;
  keyVersion: number;
  ed25519Seed: string;
  bundle: RosterDevice;
}

export interface Vectors {
  devices: VectorDevice[];
  messages: Array<{ id: string; envelope: Envelope; envelopeJcs: string; envelopeHash: string; signingInputHex: string; rosterHash: string; input: { roster: RosterDevice[]; plaintext: Record<string, unknown> } }>;
  negative: Array<{ id: string; rejectedAt: 'schema' | 'signature' | 'decrypt'; envelopeJcs: string }>;
}

export const vectors = JSON.parse(
  readFileSync(new URL('../../tests/security/vectors.json', import.meta.url), 'utf8')
) as Vectors;

const dev = (i: number): VectorDevice => {
  const d = vectors.devices[i];
  if (!d) throw new Error(`missing vector device ${i}`);
  return d;
};

/** A1, A2: user 1 (two devices); B: user 2; C: user 3; D: user 9. */
export const A1 = dev(0);
export const A2 = dev(1);
export const B = dev(2);
export const C = dev(3);
export const D = dev(4);

export const DIRECT_CHAT = '30000000-0000-4000-8000-000000000001';
export const GROUP_CHAT = '30000000-0000-4000-8000-000000000002';
export const UNKNOWN_CHAT = '30000000-0000-4000-8000-0000000000ff';

export const tokenFor = (d: VectorDevice): string => `test-token-${d.deviceId}`;
export const sessionFor = (d: VectorDevice): string => `5${d.deviceId.slice(1)}`;

interface FixtureChat {
  membershipVersion: number;
  members: string[];
}

export class FixtureDirectory implements ChatDirectory, DeviceKeyDirectory, AccessTokenVerifier {
  readonly chats = new Map<string, FixtureChat>([
    [DIRECT_CHAT, { membershipVersion: 1, members: [A1.userId, B.userId] }],
    [GROUP_CHAT, { membershipVersion: 1, members: [A1.userId, B.userId, C.userId] }]
  ]);
  readonly devices = [A1, A2, B, C, D];

  async verifyAccessToken(token: string): Promise<AuthContext | null> {
    const d = this.devices.find((x) => tokenFor(x) === token);
    return d ? { userId: d.userId, deviceId: d.deviceId, sessionId: sessionFor(d) } : null;
  }

  async getSigningKey(userId: string, deviceId: string, keyVersion: number) {
    const d = this.devices.find((x) => x.userId === userId && x.deviceId === deviceId && x.keyVersion === keyVersion);
    return d ? { ed25519Public: d.bundle.ed25519Public, approved: true, current: true } : null;
  }

  async isActiveMember(chatId: string, userId: string): Promise<boolean> {
    return this.chats.get(chatId)?.members.includes(userId) ?? false;
  }

  async getRoster(chatId: string): Promise<CurrentRoster | null> {
    const chat = this.chats.get(chatId);
    if (!chat) return null;
    const members = [...chat.members].sort();
    return {
      membershipVersion: chat.membershipVersion,
      deviceVersions: members.map((userId) => ({ userId, version: 1 })),
      devices: this.devices.filter((d) => members.includes(d.userId)).map((d) => ({ ...d.bundle }))
    };
  }

  addMember(chatId: string, userId: string): void {
    const chat = this.chats.get(chatId);
    if (!chat) throw new Error('unknown chat');
    chat.members.push(userId);
    chat.membershipVersion += 1;
  }
}

let counterSeq = 100n;
export const nextCounter = (): string => {
  counterSeq += 1n;
  return counterSeq.toString();
};

/**
 * Envelope for the current fixture roster with random ciphertext bytes and a real Ed25519
 * signature by the sender's TEST-ONLY key. The server never decrypts, so random payload bytes
 * exercise the same checks as a real client envelope.
 */
export async function buildEnvelope(
  directory: FixtureDirectory,
  sender: VectorDevice,
  options: { chatId?: string; messageId?: string; counter?: string; expiresAt?: number | null; mutate?: (env: Envelope) => void } = {}
): Promise<Envelope> {
  const chatId = options.chatId ?? DIRECT_CHAT;
  const roster = await directory.getRoster(chatId);
  if (!roster) throw new Error('unknown chat');
  const sorted = [...roster.devices].sort((a, b) =>
    a.userId !== b.userId ? (a.userId < b.userId ? -1 : 1) : a.deviceId < b.deviceId ? -1 : 1
  );
  const b64 = (n: number): string => toBase64Url(new Uint8Array(randomBytes(n)));
  const env: Envelope = {
    version: 'wc-e2ee-v1',
    suite: 'X25519-HKDFSHA256-A256GCM-Ed25519',
    header: {
      chatId,
      messageId: options.messageId ?? randomUUID(),
      senderUserId: sender.userId,
      senderDeviceId: sender.deviceId,
      senderKeyVersion: sender.keyVersion,
      senderCounter: options.counter ?? nextCounter(),
      type: 'text',
      clientSentAt: Date.now(),
      expiresAt: options.expiresAt ?? null,
      rosterRevision: { membershipVersion: roster.membershipVersion, deviceVersions: roster.deviceVersions },
      rosterHash: computeRosterHash(roster.devices)
    },
    recipients: sorted.map((d) => ({ userId: d.userId, deviceId: d.deviceId, keyVersion: d.keyVersion })),
    payload: { nonce: b64(12), ciphertext: b64(48), tag: b64(16) },
    wraps: sorted.map((d) => ({
      userId: d.userId,
      deviceId: d.deviceId,
      keyVersion: d.keyVersion,
      salt: b64(32),
      nonce: b64(12),
      ciphertext: b64(32),
      tag: b64(16)
    })),
    signature: ''
  };
  options.mutate?.(env);
  return sign(env, sender);
}

export function sign(env: Envelope, sender: VectorDevice): Envelope {
  env.signature = toBase64Url(ed25519.sign(envelopeSigningBytes(env), fromBase64Url(sender.ed25519Seed, 32)));
  return env;
}

export interface Harness {
  app: FastifyInstance;
  io: SocketServer;
  store: InMemoryMessageStore;
  directory: FixtureDirectory;
  service: MessageService;
  clock: { now: number };
  close(): Promise<void>;
}

export async function createHarness(): Promise<Harness> {
  const app = Fastify({ bodyLimit: 256 * 1024, logger: false });
  const io = new SocketServer(app.server, { transports: ['websocket'], serveClient: false, maxHttpBufferSize: 8 * 1024 });
  const directory = new FixtureDirectory();
  const store = new InMemoryMessageStore(async (chatId) => {
    const roster = await directory.getRoster(chatId);
    return roster ? { membershipVersion: roster.membershipVersion, deviceVersions: roster.deviceVersions } : null;
  });
  const clock = { now: Date.now() };
  const service = registerMessaging(app, io, {
    tokens: directory,
    deviceKeys: directory,
    chats: directory,
    store,
    now: () => new Date(clock.now)
  });
  await app.ready();
  return {
    app,
    io,
    store,
    directory,
    service,
    clock,
    close: async () => {
      await new Promise<void>((resolve) => io.close(() => resolve()));
      if (app.server.listening) await app.close();
    }
  };
}

export function postEnvelope(h: Harness, sender: VectorDevice, body: unknown, options: { chatId?: string; idempotencyKey?: string } = {}) {
  const env = body as Envelope;
  const chatId = options.chatId ?? env.header?.chatId ?? DIRECT_CHAT;
  return h.app.inject({
    method: 'POST',
    url: `/v1/chats/${chatId}/messages`,
    headers: {
      authorization: `Bearer ${tokenFor(sender)}`,
      'content-type': 'application/json',
      'idempotency-key': options.idempotencyKey ?? env.header?.messageId ?? randomUUID()
    },
    payload: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

export function getAs(h: Harness, reader: VectorDevice, url: string) {
  return h.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${tokenFor(reader)}` } });
}
