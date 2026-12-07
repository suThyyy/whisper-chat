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
import AsyncStorage from '@react-native-async-storage/async-storage';

import { gcmOpen, gcmSeal } from '../security/primitives';
import { checkFile, IMAGE_MIME, extensionOf, contentMatchesMime } from './fileCheck';
import {
  utf8Decode,
  utf8Encode,
  decryptFile,
  encryptFile,
  toBase64Url,
  fromBase64Url,
  canonicalBytes,
  computeBlobHash,
  secureRandomBytes,
  E2EEVerificationError,
  makeAttachmentPlaintext,
} from '../security';

export const PENDING_UPLOAD_PREFIX = 'wc:pending-upload:v1';
export const PENDING_UPLOAD_SCHEMA = 'wc-pending-upload-v1';
const PENDING_UPLOAD_AAD_DOMAIN = 'whisperchat/pending-upload/v1';
const RECORD_KEY_BYTES = 32;
const RECORD_NONCE_BYTES = 12;
const RECORD_TAG_BYTES = 16;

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
    read: async (uri) => new File(uri).bytes(),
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

const PLAINTEXT_CACHE_DIRS = ['DocumentPicker', 'ImageManipulator', 'ImagePicker'];

/** Delete unencrypted leftovers; `all` also drops opened files. Encrypted uploads (.enc) stay. */
export const sweepPlaintextCache = ({ all = false, fileSystem } = {}) => {
  try {
    const { Directory, Paths } = fileSystem || require('expo-file-system');

    new Directory(Paths.cache).list().forEach((entry) => {
      const leftover =
        PLAINTEXT_CACHE_DIRS.includes(entry.name) ||
        (all && /^wc-[0-9a-f]+(\.[a-z0-9]+)?$/.test(entry.name) && !entry.name.endsWith('.enc'));

      if (leftover) {
        entry.delete();
      }
    });
  } catch (error) {
    // best effort; runs again on the next start
  }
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

  sweepPlaintextCache();

  return { bytes, declaredMime: 'image/jpeg', filename: `anh-${randomHex(4)}.jpg` };
};

/** Document picked with expo-document-picker -> bytes + declared metadata (checked later). */
export const prepareDocumentAsset = async (asset, deps = {}) => {
  const readBytes = deps.readBytes || defaultReadBytes;

  if (!asset || typeof asset.uri !== 'string') {
    throw makeError('FILE_EMPTY', 'No file selected');
  }

  const bytes = await readBytes(asset.uri);

  sweepPlaintextCache();

  return {
    bytes,
    declaredMime: asset.mimeType || '',
    filename: asset.name || '',
  };
};

const encodeKeyPart = (value) => encodeURIComponent(String(value));

const pendingUploadNamespace = (context) =>
  `${PENDING_UPLOAD_PREFIX}:${encodeKeyPart(context.uid)}:${encodeKeyPart(context.deviceId)}:`;

const pendingUploadKey = (context, chatId, messageId) =>
  `${pendingUploadNamespace(context)}${encodeKeyPart(chatId)}:${encodeKeyPart(messageId)}`;

const decodePendingUploadKey = (key, context) => {
  const remainder = key.slice(pendingUploadNamespace(context).length).split(':');

  if (remainder.length !== 2) {
    throw makeError('PENDING_UPLOAD_INTEGRITY_FAILED', 'Pending upload record is malformed');
  }

  return {
    chatId: decodeURIComponent(remainder[0]),
    messageId: decodeURIComponent(remainder[1]),
  };
};

const buildPendingAad = ({ uid, deviceId, chatId, messageId }) =>
  canonicalBytes({
    chatId,
    deviceId,
    domain: PENDING_UPLOAD_AAD_DOMAIN,
    messageId,
    schema: PENDING_UPLOAD_SCHEMA,
    uid,
  });

/**
 * Persists encrypted attachment upload state at rest:
 * - Metadata (fileKey, filename, mime, size, reservation) is sealed with AES-256-GCM.
 * - File bytes on disk are ALWAYS WCFILE1 ciphertext (.enc), never plaintext.
 */
export const createPendingUploadStore = ({
  getDeviceContext,
  getRecordKey,
  storage = AsyncStorage,
  blobStore,
  now = () => Date.now(),
} = {}) => {
  let resolvedBlobStore = blobStore || null;
  const memoryBlobs = new Map();
  let writeChain = Promise.resolve();

  const getBlobStore = () => {
    if (!resolvedBlobStore) {
      resolvedBlobStore = createCacheStore();
    }

    return resolvedBlobStore;
  };

  const runWrite = (task) => {
    const next = writeChain.then(task, task);
    writeChain = next.then(
      () => undefined,
      () => undefined
    );

    return next;
  };

  const getContext = async () => {
    const context = await getDeviceContext();

    if (!context || !context.uid || !context.deviceId) {
      throw makeError('OUTBOX_CONTEXT_MISSING', 'Pending upload requires uid and deviceId');
    }

    return { deviceId: String(context.deviceId), uid: String(context.uid) };
  };

  const loadKey = async () => {
    const key = await getRecordKey();

    if (!(key instanceof Uint8Array) || key.length !== RECORD_KEY_BYTES) {
      throw makeError('OUTBOX_KEY_UNAVAILABLE', 'Pending upload key is unavailable');
    }

    return key;
  };

  const seal = async (binding, payloadText) => {
    const key = await loadKey();
    const nonce = secureRandomBytes(RECORD_NONCE_BYTES);
    const { ciphertext, tag } = gcmSeal(
      key,
      nonce,
      utf8Encode(payloadText),
      buildPendingAad(binding)
    );

    return {
      alg: 'AES-256-GCM',
      ciphertext: toBase64Url(ciphertext),
      nonce: toBase64Url(nonce),
      tag: toBase64Url(tag),
      v: 1,
    };
  };

  const open = async (binding, sealed) => {
    const key = await loadKey();

    if (
      !sealed ||
      typeof sealed !== 'object' ||
      sealed.v !== 1 ||
      sealed.alg !== 'AES-256-GCM' ||
      typeof sealed.nonce !== 'string' ||
      typeof sealed.ciphertext !== 'string' ||
      typeof sealed.tag !== 'string'
    ) {
      throw makeError('PENDING_UPLOAD_INTEGRITY_FAILED', 'Pending upload failed verification');
    }

    try {
      const plaintext = gcmOpen(
        key,
        fromBase64Url(sealed.nonce, RECORD_NONCE_BYTES),
        fromBase64Url(sealed.ciphertext),
        fromBase64Url(sealed.tag, RECORD_TAG_BYTES),
        buildPendingAad(binding)
      );

      return utf8Decode(plaintext);
    } catch (error) {
      throw makeError('PENDING_UPLOAD_INTEGRITY_FAILED', 'Pending upload failed verification');
    }
  };

  const readRecord = async (key, binding) => {
    const raw = await storage.getItem(key);

    if (raw === null || raw === undefined) {
      return null;
    }

    let sealed;

    try {
      sealed = JSON.parse(raw);
    } catch (error) {
      throw makeError('PENDING_UPLOAD_INTEGRITY_FAILED', 'Pending upload failed verification');
    }

    const text = await open(binding, sealed);
    let record;

    try {
      record = JSON.parse(text);
    } catch (error) {
      throw makeError('PENDING_UPLOAD_INTEGRITY_FAILED', 'Pending upload failed verification');
    }

    if (
      !record ||
      record.schema !== PENDING_UPLOAD_SCHEMA ||
      record.uid !== binding.uid ||
      record.deviceId !== binding.deviceId ||
      record.chatId !== binding.chatId ||
      record.messageId !== binding.messageId
    ) {
      throw makeError('PENDING_UPLOAD_INTEGRITY_FAILED', 'Pending upload failed verification');
    }

    return record;
  };

  const writeRecord = async (key, record) => {
    const sealed = await seal(record, JSON.stringify(record));
    await storage.setItem(key, JSON.stringify(sealed));
  };

  const save = async ({
    chatId,
    messageId,
    blob,
    encrypted,
    checked,
    clientSentAt,
    expiresAt = null,
    reservation = null,
    uploaded = false,
    status = 'pending',
  }) => {
    const context = await getContext();
    const store = getBlobStore();
    const written = await store.write(blob, 'enc');
    memoryBlobs.set(written.uri, blob.slice());

    const timestamp = now();
    const record = {
      blobSize: encrypted.blobSize,
      blobUri: written.uri,
      chatId,
      ciphertextHash: encrypted.ciphertextHash,
      clientSentAt,
      createdAt: timestamp,
      deviceId: context.deviceId,
      expiresAt,
      fileKey: encrypted.fileKey,
      filename: checked.filename,
      messageId,
      mime: checked.mime,
      reservation,
      schema: PENDING_UPLOAD_SCHEMA,
      size: checked.size,
      status,
      uid: context.uid,
      updatedAt: timestamp,
      uploaded,
    };

    await runWrite(() => writeRecord(pendingUploadKey(context, chatId, messageId), record));

    return record;
  };

  const update = async ({ chatId, messageId, patch }) => {
    const context = await getContext();
    const key = pendingUploadKey(context, chatId, messageId);
    const binding = { ...context, chatId, messageId };

    return runWrite(async () => {
      const current = await readRecord(key, binding);

      if (!current) {
        return null;
      }

      const next = { ...current, ...patch, updatedAt: now() };
      await writeRecord(key, next);

      return next;
    });
  };

  const get = async ({ chatId, messageId }) => {
    const context = await getContext();

    return readRecord(pendingUploadKey(context, chatId, messageId), {
      ...context,
      chatId,
      messageId,
    });
  };

  const loadBlob = async (record) => {
    const store = getBlobStore();
    let blob = null;

    if (typeof store.read === 'function') {
      blob = await store.read(record.blobUri);
    } else if (memoryBlobs.has(record.blobUri)) {
      blob = memoryBlobs.get(record.blobUri);
    } else {
      blob = await defaultReadBytes(record.blobUri);
    }

    if (!(blob instanceof Uint8Array) || computeBlobHash(blob) !== record.ciphertextHash) {
      throw makeError('PENDING_UPLOAD_INTEGRITY_FAILED', 'Encrypted upload blob failed verification');
    }

    return blob;
  };

  const list = async ({ chatId } = {}) => {
    const context = await getContext();
    const namespace = pendingUploadNamespace(context);
    const prefix = chatId ? `${namespace}${encodeKeyPart(chatId)}:` : namespace;
    const keys = (await storage.getAllKeys()).filter((key) => key.startsWith(prefix));
    const records = await Promise.all(
      keys.map((key) => readRecord(key, { ...context, ...decodePendingUploadKey(key, context) }))
    );

    return records.filter(Boolean).sort((left, right) => right.createdAt - left.createdAt);
  };

  const remove = async ({ chatId, messageId }) => {
    const context = await getContext();
    const key = pendingUploadKey(context, chatId, messageId);
    const binding = { ...context, chatId, messageId };

    return runWrite(async () => {
      const existing = await readRecord(key, binding).catch(() => null);
      await storage.removeItem(key);

      if (existing && existing.blobUri) {
        memoryBlobs.delete(existing.blobUri);
        await getBlobStore()
          .remove(existing.blobUri)
          .catch(() => {});
      }
    });
  };

  return { get, list, loadBlob, remove, save, update };
};

/**
 * Reserve + upload an already-encrypted WCFILE1 blob idempotently.
 * Reuses a valid `reservation` when present and treats 409 UPLOAD_ALREADY_USED for a saved
 * reservation as completed upload so lost PUT responses recover cleanly.
 */
export const uploadEncryptedAttachment = async ({
  filesApi,
  chatId,
  messageId,
  blob,
  blobSize,
  ciphertextHash,
  fileKey,
  filename,
  mime,
  size,
  reservation: existingReservation = null,
  uploaded: alreadyUploaded = false,
  onReserve,
  onUploaded,
  now = () => Date.now(),
}) => {
  let activeReservation =
    existingReservation &&
    existingReservation.uploadId &&
    existingReservation.attachmentId &&
    (!existingReservation.expiresAt || existingReservation.expiresAt > now())
      ? existingReservation
      : null;

  if (!activeReservation) {
    const reservationResponse = await filesApi.reserveUpload({
      chatId,
      ciphertextBytes: blobSize,
      ciphertextSha256: ciphertextHash,
      messageId,
    });
    const reserved = reservationResponse && reservationResponse.data;

    if (!reserved || !reserved.uploadId || !reserved.attachmentId) {
      throw makeError('UPLOAD_FAILED', 'Upload reservation was not accepted');
    }

    activeReservation = {
      attachmentId: reserved.attachmentId,
      expiresAt: typeof reserved.expiresAt === 'number' ? reserved.expiresAt : null,
      uploadId: reserved.uploadId,
    };

    if (typeof onReserve === 'function') {
      await onReserve(activeReservation);
    }
  }

  if (!alreadyUploaded) {
    let uploadSucceeded = false;

    try {
      const uploaded = await filesApi.uploadCiphertext({
        bytes: blob,
        uploadId: activeReservation.uploadId,
      });
      const object = uploaded && uploaded.data;

      if (
        !object ||
        object.attachmentId !== activeReservation.attachmentId ||
        object.ciphertextSha256 !== ciphertextHash ||
        object.ciphertextBytes !== blobSize
      ) {
        throw makeError('UPLOAD_FAILED', 'Upload receipt does not match');
      }

      uploadSucceeded = true;
    } catch (error) {
      if (
        error &&
        error.status === 409 &&
        error.code === 'UPLOAD_ALREADY_USED' &&
        existingReservation &&
        existingReservation.uploadId === activeReservation.uploadId
      ) {
        uploadSucceeded = true;
      } else {
        throw error;
      }
    }

    if (uploadSucceeded && typeof onUploaded === 'function') {
      await onUploaded();
    }
  }

  return makeAttachmentPlaintext({
    attachmentId: activeReservation.attachmentId,
    ciphertextHash,
    fileKey,
    filename,
    mime,
    size,
  });
};

/**
 * Check, encrypt and upload one file. Returns the descriptor for the encrypted payload.
 * @param {{filesApi, chatId, messageId, file:{bytes, filename, declaredMime}}} p
 */
export const uploadAttachment = async ({ filesApi, chatId, messageId, file }) => {
  const checked = checkFile(file);
  const encrypted = encryptFile(file.bytes, { attachmentId: messageId, chatId, messageId });

  return uploadEncryptedAttachment({
    blob: encrypted.blob,
    blobSize: encrypted.blobSize,
    chatId,
    ciphertextHash: encrypted.ciphertextHash,
    fileKey: encrypted.fileKey,
    filename: checked.filename,
    filesApi,
    messageId,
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

const toDataUri = (mime, bytes) => {
  const base64 = toBase64Url(bytes).replace(/-/g, '+').replace(/_/g, '/');

  return `data:${mime};base64,${base64}${'='.repeat((4 - (base64.length % 4)) % 4)}`;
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
    const isImage = IMAGE_MIME.has(attachment.mime);
    let written = { uri: null };

    // Images and text stay in memory. Only files another app must open touch the disk.
    if (isImage) {
      written = { uri: toDataUri(attachment.mime, bytes) };
    } else if (attachment.mime !== 'text/plain') {
      written = await getStore().write(bytes, extensionOf(attachment.filename) || 'bin');
    }

    const entry = {
      contentUri: written.contentUri || null,
      filename: attachment.filename,
      isImage,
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

    if (entry.isImage || !entry.uri) {
      return true;
    }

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
