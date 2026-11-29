/*
 * Encrypted attachment blob, format WCFILE1:
 *   ASCII "WCFILE1" (7 bytes) || nonce (12) || ciphertext || tag (16)
 * FK = random(32) per file, AAD = UTF8(JCS({domain:"whisperchat/file/v1",chatId,messageId,attachmentId})).
 * ciphertextHash = b64url(SHA256(whole blob)) — what the server stores/compares; the FK travels
 * only inside the E2EE payload.
 */
import { isUuid } from './validate';
import { canonicalBytes } from './jcs';
import { resolveRandom } from './random';
import { formatFail, E2EEInputError, E2EEVerificationError } from './errors';
import { gcmOpen, gcmSeal, TAG_BYTES, KEY_BYTES, NONCE_BYTES, sha256Bytes } from './primitives';
import {
  wipe,
  isBytes,
  utf8Encode,
  equalBytes,
  concatBytes,
  toBase64Url,
  fromBase64Url,
} from './bytes';

export const FILE_MAGIC = utf8Encode('WCFILE1');
export const FILE_DOMAIN = 'whisperchat/file/v1';
export const FILE_OVERHEAD = FILE_MAGIC.length + NONCE_BYTES + TAG_BYTES; // 35 bytes

export function buildFileAad({ chatId, messageId, attachmentId }) {
  return canonicalBytes({ domain: FILE_DOMAIN, chatId, messageId, attachmentId });
}

function checkIds(ids) {
  if (!ids || !isUuid(ids.chatId) || !isUuid(ids.messageId) || !isUuid(ids.attachmentId)) {
    formatFail('chatId/messageId/attachmentId must be UUIDs');
  }
}

export const computeBlobHash = (blob) => toBase64Url(sha256Bytes(blob));

/**
 * @param {Uint8Array} bytes plaintext file content
 * @param {{chatId:string,messageId:string,attachmentId:string}} ids
 * @param {object} [options] { randomBytes } — TESTS ONLY
 * @returns {{blob:Uint8Array,fileKey:string,ciphertextHash:string,size:number,blobSize:number}}
 *          fileKey is base64url (goes into the E2EE attachment plaintext, never to the server)
 */
export function encryptFile(bytes, ids, options) {
  const random = resolveRandom(options);
  if (!isBytes(bytes)) throw new E2EEInputError('file bytes must be a Uint8Array');
  try {
    checkIds(ids);
  } catch (e) {
    throw new E2EEInputError(e.message);
  }
  const fk = random(KEY_BYTES);
  const nonce = random(NONCE_BYTES);
  try {
    const { ciphertext, tag } = gcmSeal(fk, nonce, bytes, buildFileAad(ids));
    const blob = concatBytes(FILE_MAGIC, nonce, ciphertext, tag);
    return {
      blob,
      fileKey: toBase64Url(fk),
      ciphertextHash: computeBlobHash(blob),
      size: bytes.length,
      blobSize: blob.length,
    };
  } finally {
    wipe(fk);
  }
}

/**
 * @param {Uint8Array} blob WCFILE1 bytes downloaded from the server
 * @param {{fileKey:string,chatId:string,messageId:string,attachmentId:string,ciphertextHash?:string}} p
 * @returns {Uint8Array} plaintext
 * @throws {E2EEVerificationError} on any failure
 */
export function decryptFile(blob, p) {
  let fk;
  try {
    if (!isBytes(blob) || blob.length < FILE_OVERHEAD) formatFail('blob');
    checkIds(p);
    if (p.ciphertextHash !== undefined) {
      const expected = fromBase64Url(p.ciphertextHash, 32);
      if (!equalBytes(sha256Bytes(blob), expected)) formatFail('hash');
    }
    if (!equalBytes(blob.subarray(0, FILE_MAGIC.length), FILE_MAGIC)) formatFail('magic');
    fk = fromBase64Url(p.fileKey, KEY_BYTES);
    const nonceEnd = FILE_MAGIC.length + NONCE_BYTES;
    return gcmOpen(
      fk,
      blob.slice(FILE_MAGIC.length, nonceEnd),
      blob.slice(nonceEnd, blob.length - TAG_BYTES),
      blob.slice(blob.length - TAG_BYTES),
      buildFileAad(p)
    );
  } catch (e) {
    throw new E2EEVerificationError();
  } finally {
    wipe(fk);
  }
}
