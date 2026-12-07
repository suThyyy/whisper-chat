/*
 * Adds the file and control routes (contracts v1.2.0) on top of helpers/fakeGateway:
 * POST /chats/{c}/uploads, PUT /uploads/{u}, GET /attachments/{a}, POST /chats/{c}/clear,
 * DELETE /chats/{c}/messages/{m}/local, POST /chats/{c}/messages/{m}/recall.
 * Contract-shaped data only; it does not re-implement server authorization or signature checks.
 */
const helpers = require('../security/e2ee-helpers');
const { BASE_URL, createFakeGateway } = require('./helpers/fakeGateway');

const { sec } = helpers;

const jsonResponse = (status, body) => ({
  headers: { get: () => null },
  ok: status >= 200 && status < 300,
  status,
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});

const binaryResponse = (bytes) => ({
  arrayBuffer: async () => bytes.slice().buffer,
  headers: { get: () => null },
  ok: true,
  status: 200,
  text: async () => '',
});

const createFileGateway = (options) => {
  const base = createFakeGateway(options);
  const { chatId } = options;
  const files = {
    blobs: new Map(), // attachmentId -> Uint8Array
    hidden: [],
    nextReserveAttachmentId: null, // test hook: server hands out a chosen attachmentId
    reservations: new Map(), // uploadId -> {attachmentId, messageId, ciphertextSha256, ciphertextBytes}
    serveOverride: null, // test hook: (attachmentId, blob) => blob actually served
  };
  let counter = 0;

  const handle = (method, path, init) => {
    const parts = new URL(`https://x${path}`).pathname.split('/').filter(Boolean);

    if (method === 'POST' && parts[0] === 'chats' && parts[1] === chatId && parts[2] === 'uploads') {
      const body = JSON.parse(init.body);
      counter += 1;
      const uploadId = helpers.uuid('a0000000', counter);
      const attachmentId = files.nextReserveAttachmentId || helpers.uuid('b0000000', counter);
      files.nextReserveAttachmentId = null;
      files.reservations.set(uploadId, { ...body, attachmentId });

      return jsonResponse(201, {
        attachmentId,
        expiresAt: 1794867600000,
        maxBytes: body.ciphertextBytes,
        uploadId,
        uploadPath: `/v1/uploads/${uploadId}`,
      });
    }

    if (method === 'PUT' && parts[0] === 'uploads') {
      const reservation = files.reservations.get(parts[1]);
      const bytes = new Uint8Array(init.body);

      if (!reservation || sec.computeBlobHash(bytes) !== reservation.ciphertextSha256) {
        return jsonResponse(409, { code: 'HASH_MISMATCH', message: 'x', requestId: null });
      }

      files.blobs.set(reservation.attachmentId, bytes);

      return jsonResponse(201, {
        attachmentId: reservation.attachmentId,
        ciphertextBytes: bytes.length,
        ciphertextSha256: reservation.ciphertextSha256,
        state: 'uploaded',
      });
    }

    if (method === 'GET' && parts[0] === 'attachments') {
      const blob = files.blobs.get(parts[1]);

      if (!blob) {
        return jsonResponse(404, { code: 'NOT_FOUND', message: 'x', requestId: null });
      }

      return binaryResponse(files.serveOverride ? files.serveOverride(parts[1], blob) : blob);
    }

    if (method === 'POST' && parts[2] === 'clear') {
      return jsonResponse(200, { clearedThroughSeq: String(base.state.messages.length) });
    }

    if (method === 'DELETE' && parts[4] === 'local') {
      files.hidden.push(parts[3]);
      return jsonResponse(204);
    }

    if (method === 'POST' && parts[4] === 'recall') {
      const message = base.findMessage(parts[3]);
      message.recallControl = JSON.parse(init.body);
      message.recalledAt = message.createdAt + 1000;

      return jsonResponse(200, { idempotent: false, messageId: parts[3], recalledAt: message.recalledAt });
    }

    return null;
  };

  const fetchImpl = async (url, init = {}) => {
    const path = url.slice(BASE_URL.length);
    const method = init.method || 'GET';
    const custom = handle(method, path, init);

    if (custom) {
      base.state.requests.push({ method, path });

      return custom;
    }

    return base.fetchImpl(url, init);
  };

  return { ...base, fetchImpl, files };
};

/** In-memory stand-in for the app cache directory (expo-file-system Paths.cache). */
const createMemoryCacheStore = () => {
  const written = new Map();
  let n = 0;

  return {
    read: async (uri) => {
      if (!written.has(uri)) {
        throw new Error(`Missing cached blob: ${uri}`);
      }

      return written.get(uri).slice();
    },
    remove: async (uri) => {
      written.delete(uri);
    },
    write: async (bytes, extension) => {
      n += 1;
      const uri = `file:///cache/wc-${n.toString(16).padStart(32, 'f')}.${extension}`;
      written.set(uri, bytes.slice());

      return { contentUri: null, uri };
    },
    written,
  };
};

module.exports = { createFileGateway, createMemoryCacheStore };
