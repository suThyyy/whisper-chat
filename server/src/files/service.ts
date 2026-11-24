/*
 * Attachment upload/download rules (plan sections 4-6):
 *   reserve: member of chat -> request shape -> per-user hourly count / daily bytes -> one open
 *            reservation per (messageId, device) -> record bound to actor, chat and messageId.
 *   upload:  own reservation, still RESERVED and inside its window, member of chat -> exact
 *            Content-Length -> streamed to tmp with magic and size checks -> SHA-256 equals the
 *            reserved hash -> RESERVED->UPLOADED (one use) -> atomic rename into objects/.
 *   download: current member + uploaded object bound to a live message whose audience holds the
 *            device, not recalled/expired (server clock)/hidden. Everything else is 404.
 */
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { fromBase64Url, isPlainObject, isUuid } from '../crypto-verification/index.js';
import { badRequest, conflict, notFound } from '../messages/errors.js';
import type { AuthContext, ChatDirectory } from '../messages/ports.js';
import {
  CONCURRENT_UPLOADS_PER_DEVICE,
  DAILY_UPLOAD_BYTES,
  MAX_BLOB_BYTES,
  MIN_BLOB_BYTES,
  newObjectKey,
  RESERVATIONS_PER_HOUR,
  UPLOAD_WINDOW_MS
} from './constants.js';
import { payloadTooLarge, RateLimitError } from './http.js';
import type { AttachmentRecord, FileStore } from './store.js';
import { UploadBodyError, type FileVolume } from './volume.js';

export interface FileServiceDeps {
  store: FileStore;
  volume: FileVolume;
  chats: ChatDirectory;
  now?: () => Date;
}

export interface UploadReservation {
  uploadId: string;
  attachmentId: string;
  uploadPath: string;
  expiresAt: number;
  maxBytes: number;
}

export interface UploadedObject {
  attachmentId: string;
  ciphertextBytes: number;
  ciphertextSha256: string;
  state: 'uploaded';
}

export interface Download {
  stream: Readable;
  size: number;
}

const RESERVE_KEYS = ['ciphertextBytes', 'ciphertextSha256', 'messageId'];
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function parseReservation(body: unknown): { messageId: string; ciphertextBytes: number; ciphertextSha256: string } {
  if (!isPlainObject(body)) throw badRequest('BAD_REQUEST', 'Invalid upload reservation');
  const keys = Object.keys(body).sort();
  if (keys.length !== RESERVE_KEYS.length || keys.some((k, i) => k !== RESERVE_KEYS[i])) {
    throw badRequest('BAD_REQUEST', 'Invalid upload reservation');
  }
  const { messageId, ciphertextBytes, ciphertextSha256 } = body;
  if (!isUuid(messageId)) throw badRequest('BAD_REQUEST', 'Invalid messageId');
  if (typeof ciphertextBytes !== 'number' || !Number.isSafeInteger(ciphertextBytes)) {
    throw badRequest('BAD_REQUEST', 'Invalid ciphertextBytes');
  }
  if (ciphertextBytes > MAX_BLOB_BYTES) throw payloadTooLarge('PAYLOAD_TOO_LARGE', 'Attachment exceeds the size cap');
  if (ciphertextBytes < MIN_BLOB_BYTES) throw badRequest('BAD_REQUEST', 'ciphertextBytes below the WCFILE1 overhead');
  try {
    fromBase64Url(ciphertextSha256, 32);
  } catch {
    throw badRequest('BAD_REQUEST', 'Invalid ciphertextSha256');
  }
  return { messageId, ciphertextBytes, ciphertextSha256: ciphertextSha256 as string };
}

export class FileService {
  private readonly now: () => Date;
  private readonly inFlight = new Set<string>();
  private readonly perDevice = new Map<string, number>();

  constructor(private readonly deps: FileServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async reserve(auth: AuthContext, chatId: string, body: unknown): Promise<UploadReservation> {
    if (!isUuid(chatId)) throw notFound();
    if (!(await this.deps.chats.isActiveMember(chatId, auth.userId))) throw notFound();
    const request = parseReservation(body);
    const now = this.now();
    const record: AttachmentRecord = {
      id: randomUUID(),
      uploadId: randomUUID(),
      chatId,
      messageId: request.messageId,
      ownerUserId: auth.userId,
      ownerDeviceId: auth.deviceId,
      objectKey: newObjectKey(),
      expectedBytes: request.ciphertextBytes,
      actualBytes: null,
      ciphertextSha256: request.ciphertextSha256,
      state: 'RESERVED',
      expiresAt: new Date(now.getTime() + UPLOAD_WINDOW_MS),
      createdAt: now
    };
    const outcome = await this.deps.store.reserve(record, {
      hourStart: new Date(now.getTime() - HOUR_MS),
      dayStart: new Date(now.getTime() - DAY_MS),
      maxReservationsPerHour: RESERVATIONS_PER_HOUR,
      maxBytesPerDay: DAILY_UPLOAD_BYTES
    });
    switch (outcome) {
      case 'ok':
        return {
          uploadId: record.uploadId,
          attachmentId: record.id,
          uploadPath: `/v1/uploads/${record.uploadId}`,
          expiresAt: record.expiresAt.getTime(),
          maxBytes: record.expectedBytes
        };
      case 'RATE_LIMITED':
        throw new RateLimitError('Too many upload reservations', Math.ceil(HOUR_MS / 1000));
      case 'QUOTA_EXCEEDED':
        throw payloadTooLarge('QUOTA_EXCEEDED', 'Daily upload quota exceeded');
      case 'DUPLICATE':
        throw conflict('UPLOAD_ALREADY_RESERVED', 'An upload is already reserved for this message');
      default:
        throw conflict('MESSAGE_EXISTS', 'Message already committed');
    }
  }

  /** Checks that run before the body is read. Returns the reservation to upload into. */
  async authorizeUpload(auth: AuthContext, uploadId: string, contentLength: unknown): Promise<AttachmentRecord> {
    if (!isUuid(uploadId)) throw notFound();
    const record = await this.deps.store.findByUploadId(uploadId);
    if (!record || record.ownerUserId !== auth.userId || record.ownerDeviceId !== auth.deviceId) throw notFound();
    if (record.state !== 'RESERVED') throw conflict('UPLOAD_ALREADY_USED', 'Upload already completed');
    if (record.expiresAt.getTime() <= this.now().getTime()) throw conflict('UPLOAD_EXPIRED', 'Upload reservation expired');
    if (!(await this.deps.chats.isActiveMember(record.chatId, auth.userId))) throw notFound();
    if (contentLength !== undefined) {
      const declared = typeof contentLength === 'string' && /^[0-9]{1,12}$/.test(contentLength) ? Number(contentLength) : NaN;
      if (Number.isNaN(declared)) throw badRequest('BAD_REQUEST', 'Invalid Content-Length');
      if (declared > record.expectedBytes) throw payloadTooLarge('PAYLOAD_TOO_LARGE', 'Body exceeds the reserved size');
      if (declared !== record.expectedBytes) throw badRequest('SIZE_MISMATCH', 'Body size differs from the reservation');
    }
    return record;
  }

  async upload(auth: AuthContext, record: AttachmentRecord, body: Readable): Promise<UploadedObject> {
    if (this.inFlight.has(record.uploadId)) throw conflict('UPLOAD_ALREADY_USED', 'Upload already in progress');
    const active = this.perDevice.get(auth.deviceId) ?? 0;
    if (active >= CONCURRENT_UPLOADS_PER_DEVICE) throw new RateLimitError('Too many concurrent uploads', 5);
    this.inFlight.add(record.uploadId);
    this.perDevice.set(auth.deviceId, active + 1);
    try {
      return await this.receive(record, body);
    } finally {
      this.inFlight.delete(record.uploadId);
      const left = (this.perDevice.get(auth.deviceId) ?? 1) - 1;
      if (left > 0) this.perDevice.set(auth.deviceId, left);
      else this.perDevice.delete(auth.deviceId);
    }
  }

  private async receive(record: AttachmentRecord, body: Readable): Promise<UploadedObject> {
    const { volume, store } = this.deps;
    let received;
    try {
      received = await volume.receive(body, record.expectedBytes);
    } catch (error) {
      if (error instanceof UploadBodyError) {
        if (error.reason === 'TOO_LARGE') throw payloadTooLarge('PAYLOAD_TOO_LARGE', 'Body exceeds the reserved size');
        throw badRequest('INVALID_FILE_FORMAT', 'Body is not a WCFILE1 blob');
      }
      throw error;
    }
    try {
      if (received.bytes !== record.expectedBytes) throw badRequest('SIZE_MISMATCH', 'Body size differs from the reservation');
      if (received.sha256 !== record.ciphertextSha256) throw badRequest('HASH_MISMATCH', 'Ciphertext hash differs from the reservation');
      if (!(await store.markUploaded(record.uploadId, received.bytes, this.now()))) {
        throw conflict('UPLOAD_ALREADY_USED', 'Upload already completed');
      }
    } catch (error) {
      await volume.discard(received.tmpPath);
      throw error;
    }
    try {
      await volume.commit(received.tmpPath, record.objectKey);
    } catch (error) {
      await volume.discard(received.tmpPath);
      await store.markDeleted(record.id, this.now());
      throw error;
    }
    return { attachmentId: record.id, ciphertextBytes: received.bytes, ciphertextSha256: received.sha256, state: 'uploaded' };
  }

  async download(auth: AuthContext, attachmentId: string): Promise<Download> {
    if (!isUuid(attachmentId)) throw notFound();
    const record = await this.deps.store.findDownloadable({
      attachmentId,
      userId: auth.userId,
      deviceId: auth.deviceId,
      now: this.now()
    });
    if (!record) throw notFound();
    if (!(await this.deps.chats.isActiveMember(record.chatId, auth.userId))) throw notFound();
    const object = await this.deps.volume.openObject(record.objectKey);
    if (!object) throw notFound();
    return object;
  }
}
