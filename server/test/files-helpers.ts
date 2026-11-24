/*
 * Harness for the attachment / message-control tests: the messaging slice plus the files slice
 * over one in-memory store, a temp file volume and a controllable server clock. Jobs are not
 * started on a timer; tests call runExpiry/runOrphans explicitly.
 */
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { Server as SocketServer } from 'socket.io';
import { ed25519 } from '@noble/curves/ed25519.js';
import { fromBase64Url, toBase64Url } from '../src/crypto-verification/index.js';
import {
  FileVolume,
  InMemoryControlStore,
  InMemoryFileStore,
  registerFilesSlice,
  type FilesSlice
} from '../src/files/index.js';
import { InMemoryMessageStore, registerMessaging } from '../src/messages/index.js';
import { controlSigningBytes, type RecallControl } from '../src/messages/control-crypto.js';
import {
  buildEnvelope,
  DIRECT_CHAT,
  FixtureDirectory,
  postEnvelope,
  tokenFor,
  type Harness,
  type VectorDevice
} from './message-helpers.js';

export interface FilesHarness {
  app: FastifyInstance;
  directory: FixtureDirectory;
  messages: InMemoryMessageStore;
  files: InMemoryFileStore;
  volume: FileVolume;
  slice: FilesSlice;
  clock: { now: number };
  close(): Promise<void>;
}

export async function createFilesHarness(): Promise<FilesHarness> {
  const app = Fastify({ bodyLimit: 256 * 1024, logger: false });
  const io = new SocketServer(app.server, { transports: ['websocket'], serveClient: false });
  const directory = new FixtureDirectory();
  const messages = new InMemoryMessageStore(async (chatId) => {
    const roster = await directory.getRoster(chatId);
    return roster ? { membershipVersion: roster.membershipVersion, deviceVersions: roster.deviceVersions } : null;
  });
  const files = new InMemoryFileStore(messages);
  const root = await mkdtemp(join(tmpdir(), 'wc-files-test-'));
  const volume = new FileVolume(root);
  const clock = { now: Date.now() };
  const now = (): Date => new Date(clock.now);
  const messaging = registerMessaging(app, io, { tokens: directory, deviceKeys: directory, chats: directory, store: messages, now });
  const slice = registerFilesSlice(app, {
    tokens: directory,
    deviceKeys: directory,
    chats: directory,
    files,
    controls: new InMemoryControlStore(messages),
    volume,
    notifier: { notify: (events) => messaging.notify(events) },
    now,
    startJobs: false
  });
  await app.ready();
  return {
    app,
    directory,
    messages,
    files,
    volume,
    slice,
    clock,
    close: async () => {
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

export const auth = (d: VectorDevice): Record<string, string> => ({ authorization: `Bearer ${tokenFor(d)}` });

export const sha256B64 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('base64url');

/** Client-side WCFILE1 blob: "WCFILE1" || nonce12 || AES-256-GCM(ciphertext) || tag16. */
export function encryptBlob(plaintext: string): Buffer {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ct = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  return Buffer.concat([Buffer.from('WCFILE1', 'ascii'), nonce, ct, cipher.getAuthTag()]);
}

export function reserve(
  h: FilesHarness,
  d: VectorDevice,
  body: { messageId: string; ciphertextBytes: number; ciphertextSha256: string },
  chatId = DIRECT_CHAT
) {
  return h.app.inject({
    method: 'POST',
    url: `/v1/chats/${chatId}/uploads`,
    headers: { ...auth(d), 'content-type': 'application/json' },
    payload: JSON.stringify(body)
  });
}

export function putBlob(h: FilesHarness, d: VectorDevice, uploadId: string, blob: Buffer | NodeJS.ReadableStream) {
  return h.app.inject({
    method: 'PUT',
    url: `/v1/uploads/${uploadId}`,
    headers: { ...auth(d), 'content-type': 'application/octet-stream' },
    payload: blob as Buffer
  });
}

export function getAttachment(h: FilesHarness, d: VectorDevice, attachmentId: string) {
  return h.app.inject({ method: 'GET', url: `/v1/attachments/${attachmentId}`, headers: auth(d) });
}

export interface UploadedAttachment {
  messageId: string;
  attachmentId: string;
  uploadId: string;
  blob: Buffer;
}

/** Reserve + upload a blob for a fresh messageId (no message committed yet). */
export async function uploadFor(h: FilesHarness, sender: VectorDevice, plaintext: string, chatId = DIRECT_CHAT): Promise<UploadedAttachment> {
  const blob = encryptBlob(plaintext);
  const messageId = randomUUID();
  const res = await reserve(h, sender, { messageId, ciphertextBytes: blob.length, ciphertextSha256: sha256B64(blob) }, chatId);
  if (res.statusCode !== 201) throw new Error(`reserve failed ${res.statusCode} ${res.body}`);
  const { uploadId, attachmentId } = res.json() as { uploadId: string; attachmentId: string };
  const put = await putBlob(h, sender, uploadId, blob);
  if (put.statusCode !== 201) throw new Error(`upload failed ${put.statusCode} ${put.body}`);
  return { messageId, attachmentId, uploadId, blob };
}

/** Commits an attachment-type message (server sees only random ciphertext) under messageId. */
export async function sendAttachmentMessage(
  h: FilesHarness,
  sender: VectorDevice,
  messageId: string,
  options: { chatId?: string; expiresAt?: number | null } = {}
): Promise<void> {
  const env = await buildEnvelope(h.directory, sender, {
    messageId,
    chatId: options.chatId ?? DIRECT_CHAT,
    expiresAt: options.expiresAt ?? null,
    mutate: (e) => {
      e.header.type = 'attachment';
      e.header.clientSentAt = h.clock.now;
    }
  });
  const res = await postEnvelope({ app: h.app } as Harness, sender, env);
  if (res.statusCode !== 201) throw new Error(`send failed ${res.statusCode} ${res.body}`);
}

export async function objectFiles(h: FilesHarness): Promise<string[]> {
  return readdir(h.volume.objectsDir);
}

export function signRecall(actor: VectorDevice, fields: Partial<RecallControl> & { chatId: string; messageId: string }): RecallControl {
  const control: RecallControl = {
    version: 'wc-e2ee-v1',
    domain: 'whisperchat/control/v1',
    action: 'recall',
    actorUid: actor.userId,
    actorDid: actor.deviceId,
    actorKeyVersion: actor.keyVersion,
    controlId: randomUUID(),
    issuedAt: Date.now(),
    signature: '',
    ...fields
  };
  control.signature = toBase64Url(ed25519.sign(controlSigningBytes(control), fromBase64Url(actor.ed25519Seed, 32)));
  return control;
}

export function postRecall(h: FilesHarness, d: VectorDevice, control: unknown, path?: { chatId: string; messageId: string }) {
  const c = control as RecallControl;
  const chatId = path?.chatId ?? c.chatId;
  const messageId = path?.messageId ?? c.messageId;
  return h.app.inject({
    method: 'POST',
    url: `/v1/chats/${chatId}/messages/${messageId}/recall`,
    headers: { ...auth(d), 'content-type': 'application/json' },
    payload: JSON.stringify(control)
  });
}
