/*
 * Attachment limits (plan sections 4-6, contracts/openapi.yaml UploadReservationRequest).
 * Upload body: ASCII "WCFILE1" (7 bytes) || nonce (12) || ciphertext || tag (16).
 */
import { randomBytes } from 'node:crypto';

export const FILE_MAGIC = Buffer.from('WCFILE1', 'ascii');
export const FILE_OVERHEAD = FILE_MAGIC.length + 12 + 16;
/** Smallest well-formed blob: magic, nonce and tag around an empty ciphertext. */
export const MIN_BLOB_BYTES = FILE_OVERHEAD;
/** Contract maximum for ciphertextBytes (plaintext cap + format overhead). */
export const MAX_BLOB_BYTES = 10_485_789;

/** A reservation must be uploaded within this window. */
export const UPLOAD_WINDOW_MS = 60 * 60 * 1000;
/** Reserved/uploaded objects never referenced by a committed message are removed after this age. */
export const ORPHAN_AGE_MS = 60 * 60 * 1000;
export const RESERVATIONS_PER_HOUR = 10;
export const DAILY_UPLOAD_BYTES = 100 * 1024 * 1024;
export const CONCURRENT_UPLOADS_PER_DEVICE = 2;

const OBJECT_KEY_RE = /^[0-9a-f]{32}$/;

/** Opaque random object key; the file is objects/<key>.bin. No user-supplied value reaches the file system. */
export function newObjectKey(): string {
  return randomBytes(16).toString('hex');
}

export const isObjectKey = (value: string): boolean => OBJECT_KEY_RE.test(value);
