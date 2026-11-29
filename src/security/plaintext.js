/*
 * Plaintext shapes carried inside the E2EE payload. Only the receiver ever sees these.
 *   text:       {text}
 *   attachment: {attachmentId, fileKey, ciphertextHash, size, filename, mime}
 * Plaintext is validated only AFTER signature + GCM succeed (decryptMessage), then here.
 */
import { formatFail, E2EEInputError } from './errors';
import { expectB64, expectInt, expectUuid, expectExactKeys } from './validate';

export const MAX_TEXT_CHARS = 4000;

const fail = (e) => {
  throw new E2EEInputError(e.message);
};

export function makeTextPlaintext(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TEXT_CHARS) {
    throw new E2EEInputError(`text must be 1..${MAX_TEXT_CHARS} characters`);
  }
  return { text };
}

export function makeAttachmentPlaintext(a) {
  const out = {
    attachmentId: a.attachmentId,
    fileKey: a.fileKey,
    ciphertextHash: a.ciphertextHash,
    size: a.size,
    filename: a.filename,
    mime: a.mime,
  };
  try {
    parseAttachmentPlaintext(out);
  } catch (e) {
    fail(e);
  }
  return out;
}

/** Validates a decrypted text plaintext; throws on mismatch. */
export function parseTextPlaintext(pt) {
  expectExactKeys(pt, ['text'], 'text plaintext');
  if (typeof pt.text !== 'string' || pt.text.length > MAX_TEXT_CHARS) formatFail('text');
  return pt;
}

/** Validates a decrypted attachment plaintext; throws on mismatch. */
export function parseAttachmentPlaintext(pt) {
  expectExactKeys(
    pt,
    ['attachmentId', 'fileKey', 'ciphertextHash', 'size', 'filename', 'mime'],
    'attachment plaintext'
  );
  expectUuid(pt.attachmentId, 'attachmentId');
  expectB64(pt.fileKey, 32, 'fileKey');
  expectB64(pt.ciphertextHash, 32, 'ciphertextHash');
  expectInt(pt.size, 0, 'size');
  if (typeof pt.filename !== 'string' || pt.filename.length === 0 || pt.filename.length > 255) {
    formatFail('filename');
  }
  if (typeof pt.mime !== 'string' || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(pt.mime)) {
    formatFail('mime');
  }
  return pt;
}
