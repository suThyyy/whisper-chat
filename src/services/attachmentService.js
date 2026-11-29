/*
 * Encrypted attachments (WCFILE1) for the Lát 2 chat.
 *
 * Send:    pick -> (image) re-encode to JPEG + strip metadata segments -> checkFile ->
 *          encryptFile -> POST /chats/{c}/uploads -> PUT /uploads/{u} -> the attachment
 *          descriptor goes into the signed + encrypted message payload (one file per message).
 * Receive: only the attachmentId from the VERIFIED payload is downloaded; SHA-256 of the blob is
 *          compared with payload.ciphertextHash BEFORE decryptFile; the decrypted bytes must
 *          match the claimed MIME type. Plaintext is written only to the app cache under a random
 *          name and never to the gallery.
 *
 * Plan section 5 binds the server attachmentId into the file AAD, but the server only issues that
 * id after it has the ciphertext hash, so the AAD uses attachmentId = messageId instead.
 */
import { checkFile, IMAGE_MIME, extensionOf, contentMatchesMime } from './fileCheck';
import {
  utf8Decode,
  decryptFile,
  encryptFile,
  computeBlobHash,
  secureRandomBytes,
  E2EEVerificationError,
  makeAttachmentPlaintext,
} from '../security';

export const MAX_ATTACHMENTS_PER_MESSAGE = 1;
export const IMAGE_REENCODE_OPTIONS = Object.freeze({ base64: false, compress: 0.85, format: 'jpeg' });

const makeError = (code, message) => {
  const error = new Error(message);
  error.code = code;

  return error;
};

const verificationFailed = () => new E2EEVerificationError();

const randomHex = (bytes = 16) =>
  [...secureRandomBytes(bytes)].map((value) => value.toString(16).padStart(2, '0')).join('');

/*
 * Removes APP1 (EXIF/XMP, incl. GPS), APP13 (IPTC) and COM segments from a JPEG. The re-encode
 * already drops them on Android/iOS; this makes the guarantee independent of the platform codec.
 */
export const stripJpegMetadata = (bytes) => {
  if (!(bytes instanceof Uint8Array) || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return bytes;
  }

  const kept = [bytes.subarray(0, 2)];
  let offset = 2;

  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      return null;
    }

    const marker = bytes[offset + 1];

    if (marker === 0xda) {
      kept.push(bytes.subarray(offset));
      break;
    }

    const length = bytes[offset + 2] * 256 + bytes[offset + 3];
    const end = offset + 2 + length;

    if (length < 2 || end > bytes.length) {
      return null;
    }

    if (marker !== 0xe1 && marker !== 0xed && marker !== 0xfe) {
      kept.push(bytes.subarray(offset, end));
    }

    offset = end;
  }

  const total = kept.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let position = 0;
  kept.forEach((part) => {
    out.set(part, position);
    position += part.length;
  });

  return out;
};

export const hasJpegMetadata = (bytes) => {
  if (!(bytes instanceof Uint8Array) || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return false;
  }

  let offset = 2;

  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1];

    if (marker === 0xda) {
      return false;
    }

    if (marker === 0xe1 || marker === 0xed || marker === 0xfe) {
      return true;
    }

    offset += 2 + (bytes[offset + 2] * 256 + bytes[offset + 3]);
  }

  return false;
};

/* eslint-disable global-require -- native modules are loaded lazily so tests can inject fakes */
const defaultManipulator = () => require('expo-image-manipulator').ImageManipulator;

const defaultReadBytes = async (uri) => {
  const { File } = require('expo-file-system');

  return new File(uri).bytes();
};

export const createCacheStore = () => {
  const { File, Paths } = require('expo-file-system');

  return {
    remove: async (uri) => {
      const file = new File(uri);

      if (file.exists) {
        file.delete();
      }
    },
    write: async (bytes, extension) => {
      const file = new File(Paths.cache, `wc-${randomHex()}${extension ? `.${extension}` : ''}`);
      await file.write(bytes);

      return { contentUri: file.contentUri || null, uri: file.uri };
    },
  };
};
/* eslint-enable global-require */

/**
 * Image picked from the library/camera -> metadata-free JPEG bytes.
 * @param {{uri:string}} asset
 * @param {{manipulator?:object, readBytes?:Function}} [deps]
 */
export const prepareImageAsset = async (asset, deps = {}) => {
  const manipulator = deps.manipulator || defaultManipulator();
  const readBytes = deps.readBytes || defaultReadBytes;

  if (!asset || typeof asset.uri !== 'string') {
    throw makeError('FILE_EMPTY', 'No image selected');
  }

  const context = manipulator.manipulate(asset.uri);
  const rendered = await context.renderAsync();
  const saved = await rendered.saveAsync({ ...IMAGE_REENCODE_OPTIONS });
  const reencoded = await readBytes(saved.uri);
  const bytes = stripJpegMetadata(reencoded);

  if (!bytes || hasJpegMetadata(bytes)) {
    throw makeError('FILE_TYPE_MISMATCH', 'Image could not be cleaned');
  }

  return { bytes, declaredMime: 'image/jpeg', filename: `anh-${randomHex(4)}.jpg` };
};

/** Document picked with expo-document-picker -> bytes + declared metadata (checked later). */
export const prepareDocumentAsset = async (asset, deps = {}) => {
  const readBytes = deps.readBytes || defaultReadBytes;

  if (!asset || typeof asset.uri !== 'string') {
    throw makeError('FILE_EMPTY', 'No file selected');
  }

  return {
    bytes: await readBytes(asset.uri),
    declaredMime: asset.mimeType || '',
    filename: asset.name || '',
  };
};

/**
 * Check, encrypt and upload one file. Returns the descriptor for the encrypted payload.
 * @param {{filesApi, chatId, messageId, file:{bytes, filename, declaredMime}}} p
 */
export const uploadAttachment = async ({ filesApi, chatId, messageId, file }) => {
  const checked = checkFile(file);
  const encrypted = encryptFile(file.bytes, { attachmentId: messageId, chatId, messageId });
  const reservation = await filesApi.reserveUpload({
    chatId,
    ciphertextBytes: encrypted.blobSize,
    ciphertextSha256: encrypted.ciphertextHash,
    messageId,
  });
  const reserved = reservation && reservation.data;

  if (!reserved || !reserved.uploadId || !reserved.attachmentId) {
    throw makeError('UPLOAD_FAILED', 'Upload reservation was not accepted');
  }

  const uploaded = await filesApi.uploadCiphertext({
    bytes: encrypted.blob,
    uploadId: reserved.uploadId,
  });
  const object = uploaded && uploaded.data;

  if (
    !object ||
    object.attachmentId !== reserved.attachmentId ||
    object.ciphertextSha256 !== encrypted.ciphertextHash ||
    object.ciphertextBytes !== encrypted.blobSize
  ) {
    throw makeError('UPLOAD_FAILED', 'Upload receipt does not match');
  }

  return makeAttachmentPlaintext({
    attachmentId: reserved.attachmentId,
    ciphertextHash: encrypted.ciphertextHash,
    fileKey: encrypted.fileKey,
    filename: checked.filename,
    mime: checked.mime,
    size: checked.size,
  });
};

const toBytes = (data) => {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (data && data.buffer instanceof ArrayBuffer) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }

  return null;
};

/**
 * Download + verify + decrypt the attachment of a VERIFIED message item.
 * @param {{filesApi, chatId, messageId, attachment}} p attachment = verified payload descriptor
 * @returns {Promise<Uint8Array>}
 * @throws {E2EEVerificationError} on any integrity failure (generic, no detail)
 */
export const downloadAttachment = async ({ filesApi, chatId, messageId, attachment }) => {
  if (!attachment || typeof attachment.attachmentId !== 'string') {
    throw verificationFailed();
  }

  const response = await filesApi.downloadCiphertext({ attachmentId: attachment.attachmentId });
  const blob = toBytes(response && response.data);

  if (!blob || computeBlobHash(blob) !== attachment.ciphertextHash) {
    throw verificationFailed();
  }

  const plaintext = decryptFile(blob, {
    attachmentId: messageId,
    chatId,
    ciphertextHash: attachment.ciphertextHash,
    fileKey: attachment.fileKey,
    messageId,
  });

  if (plaintext.length !== attachment.size || !contentMatchesMime(plaintext, attachment.mime)) {
    throw verificationFailed();
  }

  return plaintext;
};

const decodeText = (bytes) => {
  const body = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;

  try {
    return utf8Decode(body);
  } catch (error) {
    return null;
  }
};

/** Per-runtime cache of decrypted files: messageId -> {uri}; purged on recall/expiry/hide/clear. */
export const createAttachmentCache = ({ store } = {}) => {
  const entries = new Map();
  let resolvedStore = store || null;

  const getStore = () => {
    if (!resolvedStore) {
      resolvedStore = createCacheStore();
    }

    return resolvedStore;
  };

  const put = async (messageId, bytes, attachment) => {
    const extension = extensionOf(attachment.filename) || 'bin';
    const written = await getStore().write(bytes, extension);
    const entry = {
      contentUri: written.contentUri || null,
      filename: attachment.filename,
      isImage: IMAGE_MIME.has(attachment.mime),
      mime: attachment.mime,
      text: attachment.mime === 'text/plain' ? decodeText(bytes) : null,
      uri: written.uri,
    };
    entries.set(messageId, entry);

    return entry;
  };

  const get = (messageId) => entries.get(messageId) || null;

  const purge = async (messageId) => {
    const entry = entries.get(messageId);

    if (!entry) {
      return false;
    }

    entries.delete(messageId);

    try {
      await getStore().remove(entry.uri);
    } catch (error) {
      // the OS may already have evicted the cache file
    }

    return true;
  };

  const purgeAll = async () => {
    await Promise.all([...entries.keys()].map(purge));
  };

  return { get, purge, purgeAll, put, size: () => entries.size };
};

export const attachmentErrorText = (error) => {
  if (error instanceof E2EEVerificationError) {
    return 'Không xác thực được tệp đính kèm.';
  }

  switch (error && error.code) {
    case 'PAYLOAD_TOO_LARGE':
      return 'Tệp vượt quá giới hạn của máy chủ.';
    case 'RATE_LIMITED':
      return 'Bạn đã gửi quá nhiều tệp. Vui lòng thử lại sau.';
    case 'NETWORK_ERROR':
      return 'Không kết nối được máy chủ.';
    default:
      return 'Không xử lý được tệp đính kèm.';
  }
};
