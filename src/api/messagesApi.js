import { verifyRecallControl, E2EEVerificationError } from '../security';

const DEFAULT_STATUS_CODES = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  410: 'RESYNC_REQUIRED',
  413: 'PAYLOAD_TOO_LARGE',
  429: 'RATE_LIMITED',
  500: 'INTERNAL_ERROR',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
  504: 'GATEWAY_TIMEOUT',
};

export class ApiError extends Error {
  constructor({
    code,
    message,
    status = 0,
    requestId = null,
    retryAfterSeconds = null,
    response = null,
    cause = null,
  } = {}) {
    super(message || code || 'Request failed');
    this.name = 'ApiError';
    this.code = code || 'REQUEST_FAILED';
    this.status = status;
    this.requestId = requestId;
    this.retryAfterSeconds = retryAfterSeconds;
    this.response = response;
    if (cause) {
      this.cause = cause;
    }
  }

  get retryable() {
    return this.status === 429 || this.status >= 500 || this.code === 'NETWORK_ERROR';
  }
}

const getHeader = (headers, name) => {
  if (!headers) {
    return null;
  }

  if (typeof headers.get === 'function') {
    return headers.get(name);
  }

  const target = name.toLowerCase();
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === target);

  return key ? headers[key] : null;
};

const parseRetryAfter = (value) => {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const asNumber = Number(value);

  if (Number.isFinite(asNumber) && asNumber >= 0) {
    return Math.ceil(asNumber);
  }

  const asDate = Date.parse(value);

  if (!Number.isNaN(asDate)) {
    return Math.max(0, Math.ceil((asDate - Date.now()) / 1000));
  }

  return null;
};

const normalizeErrorCode = (status, code) => {
  if (status === 410 && !code) {
    return 'RESYNC_REQUIRED';
  }

  return code || DEFAULT_STATUS_CODES[status] || 'REQUEST_FAILED';
};

const parseBody = async (response, responseType) => {
  if (responseType === 'arrayBuffer') {
    return response.arrayBuffer();
  }

  if (responseType === 'text') {
    return response.text();
  }

  const text = await response.text();

  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    return text;
  }
};

export const createHttpClient = ({
  baseUrl,
  getAccessToken,
  fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) => {
  if (!baseUrl) {
    throw new Error('createHttpClient requires a baseUrl');
  }

  const root = String(baseUrl).replace(/\/+$/, '');

  const request = async ({
    method = 'GET',
    path,
    body,
    rawBody,
    headers = {},
    auth = true,
    responseType = 'json',
    idempotencyKey,
    signal,
  } = {}) => {
    if (!path || !path.startsWith('/')) {
      throw new ApiError({
        code: 'INVALID_ARGUMENT',
        message: 'Request path must start with "/"',
      });
    }

    const requestHeaders = {
      Accept: responseType === 'arrayBuffer' ? 'application/octet-stream' : 'application/json',
    };

    if (rawBody !== undefined) {
      requestHeaders['Content-Type'] = 'application/octet-stream';
    } else if (body !== undefined) {
      requestHeaders['Content-Type'] = 'application/json';
    }

    Object.keys(headers).forEach((name) => {
      requestHeaders[name] = headers[name];
    });

    if (idempotencyKey) {
      requestHeaders['Idempotency-Key'] = idempotencyKey;
    }

    if (auth) {
      const token = getAccessToken ? await getAccessToken() : null;

      if (!token) {
        throw new ApiError({
          code: 'UNAUTHENTICATED',
          message: 'No access token available',
          status: 401,
        });
      }

      requestHeaders.Authorization = `Bearer ${token}`;
    }

    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
    }

    let response;

    try {
      response = await fetchImpl(`${root}${path}`, {
        method,
        headers: requestHeaders,
        body: payload,
        signal,
      });
    } catch (error) {
      throw new ApiError({
        code: 'NETWORK_ERROR',
        message: 'Network request failed',
        cause: error,
      });
    }

    let data;

    try {
      data = await parseBody(response, responseType);
    } catch (error) {
      throw new ApiError({
        code: 'INVALID_RESPONSE',
        message: 'Unable to read response body',
        status: response.status,
        cause: error,
      });
    }

    if (response.ok) {
      return { status: response.status, data, headers: response.headers };
    }

    const errorBody = data && typeof data === 'object' ? data : {};
    const retryAfterSeconds =
      errorBody.retryAfterSeconds ?? parseRetryAfter(getHeader(response.headers, 'Retry-After'));

    throw new ApiError({
      code: normalizeErrorCode(response.status, errorBody.code),
      message: typeof errorBody.message === 'string' ? errorBody.message : 'Request failed',
      status: response.status,
      requestId: typeof errorBody.requestId === 'string' ? errorBody.requestId : null,
      retryAfterSeconds,
    });
  };

  return { request };
};

const encodeSegment = (value) => encodeURIComponent(String(value));

const buildQuery = (parameters) => {
  const parts = [];

  Object.keys(parameters).forEach((name) => {
    const value = parameters[name];

    if (value !== undefined && value !== null) {
      parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`);
    }
  });

  return parts.length ? `?${parts.join('&')}` : '';
};

export const createMessagesApi = ({ baseUrl, getAccessToken, fetchImpl, request } = {}) => {
  const client = request ? { request } : createHttpClient({ baseUrl, getAccessToken, fetchImpl });

  const sendMessage = async ({ chatId, envelope, messageId } = {}) => {
    const headerMessageId = envelope && envelope.header ? envelope.header.messageId : null;
    const id = messageId || headerMessageId;

    if (!id) {
      throw new ApiError({
        code: 'INVALID_ARGUMENT',
        message: 'messageId is required',
      });
    }

    if (headerMessageId && headerMessageId !== id) {
      throw new ApiError({
        code: 'INVALID_ARGUMENT',
        message: 'Idempotency-Key must equal envelope.header.messageId',
      });
    }

    return client.request({
      method: 'POST',
      path: `/chats/${encodeSegment(chatId)}/messages`,
      body: envelope,
      idempotencyKey: id,
    });
  };

  const listMessages = ({ chatId, cursor, limit } = {}) =>
    client.request({
      method: 'GET',
      path: `/chats/${encodeSegment(chatId)}/messages${buildQuery({ cursor, limit })}`,
    });

  const getMessage = ({ chatId, messageId } = {}) =>
    client.request({
      method: 'GET',
      path: `/chats/${encodeSegment(chatId)}/messages/${encodeSegment(messageId)}`,
    });

  /** GET one message and classify it (StoredMessage | RecalledMessage), see parseMessageResource. */
  const fetchMessage = async ({ chatId, messageId } = {}) => {
    const response = await getMessage({ chatId, messageId });

    return parseMessageResource(response.data);
  };

  const markRead = ({ chatId, seq } = {}) =>
    client.request({
      method: 'POST',
      path: `/chats/${encodeSegment(chatId)}/read`,
      body: { seq: String(seq) },
    });

  const hideLocalMessage = ({ chatId, messageId } = {}) =>
    client.request({
      method: 'DELETE',
      path: `/chats/${encodeSegment(chatId)}/messages/${encodeSegment(messageId)}/local`,
    });

  const clearChat = ({ chatId } = {}) =>
    client.request({
      method: 'POST',
      path: `/chats/${encodeSegment(chatId)}/clear`,
    });

  const recallMessage = ({ chatId, messageId, control } = {}) =>
    client.request({
      method: 'POST',
      path: `/chats/${encodeSegment(chatId)}/messages/${encodeSegment(messageId)}/recall`,
      body: control,
    });

  return {
    clearChat,
    fetchMessage,
    getMessage,
    hideLocalMessage,
    listMessages,
    markRead,
    recallMessage,
    sendMessage,
  };
};

/*
 * GET /chats/{chatId}/messages/{messageId} (contracts v1.1.0) returns either a StoredMessage
 * {seq, createdAt, envelope} or, for a recalled message, a RecalledMessage
 * {seq, createdAt, recalledAt, recallControl}. The server's word that a message was recalled is
 * not trusted: the signed recallControl must verify before the UI marks anything recalled.
 */
const SEQ_PATTERN = /^[1-9][0-9]*$/;
const STORED_KEYS = ['createdAt', 'envelope', 'seq'];
const RECALLED_KEYS = ['createdAt', 'recallControl', 'recalledAt', 'seq'];

const hasExactKeys = (value, keys) => {
  const actual = Object.keys(value).sort();

  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
};

const isTimestamp = (value) => Number.isSafeInteger(value) && value >= 0;

const isPlainObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Classify a message resource. Throws ApiError INVALID_RESPONSE for anything that is neither
 * shape (the caller shows it as a message that could not be verified).
 * @returns {{kind:'message', seq, createdAt, envelope} |
 *           {kind:'recalled', seq, createdAt, recalledAt, recallControl}}
 */
export const parseMessageResource = (data) => {
  if (isPlainObject(data) && SEQ_PATTERN.test(data.seq) && isTimestamp(data.createdAt)) {
    if (hasExactKeys(data, STORED_KEYS) && isPlainObject(data.envelope)) {
      return { createdAt: data.createdAt, envelope: data.envelope, kind: 'message', seq: data.seq };
    }

    if (
      hasExactKeys(data, RECALLED_KEYS) &&
      isTimestamp(data.recalledAt) &&
      isPlainObject(data.recallControl)
    ) {
      return {
        createdAt: data.createdAt,
        kind: 'recalled',
        recallControl: data.recallControl,
        recalledAt: data.recalledAt,
        seq: data.seq,
      };
    }
  }

  throw new ApiError({ code: 'INVALID_RESPONSE', message: 'Unexpected message resource' });
};

/**
 * Verify a RecalledMessage before marking the message recalled.
 * - signature: Ed25519 over the control with the TRUSTED key of (actorUid, actorDid,
 *   actorKeyVersion), resolved by the caller from its pinned roster keys;
 * - binding: control.chatId/messageId equal the message being recalled;
 * - author: control.actorUid equals the verified sender of the original envelope.
 * Any failure throws the generic E2EEVerificationError (never says which check failed).
 * @param {object} recalled result of parseMessageResource with kind 'recalled'
 * @param {{chatId:string, messageId:string, originalSenderUserId:string,
 *          resolveActorKey:(ref:{userId,deviceId,keyVersion})=>string|null}} options
 * @returns {object} the verified control
 */
export const verifyRecalledMessage = (recalled, options = {}) => {
  const { chatId, messageId, originalSenderUserId, resolveActorKey } = options;

  try {
    if (!recalled || recalled.kind !== 'recalled' || !isPlainObject(recalled.recallControl)) {
      throw new Error('shape');
    }

    const control = recalled.recallControl;

    if (!originalSenderUserId || control.actorUid !== originalSenderUserId) {
      throw new Error('actor');
    }

    const actorEd25519Public =
      typeof resolveActorKey === 'function'
        ? resolveActorKey({
            deviceId: control.actorDid,
            keyVersion: control.actorKeyVersion,
            userId: control.actorUid,
          })
        : null;

    if (typeof actorEd25519Public !== 'string') {
      throw new Error('key');
    }

    return verifyRecallControl(control, {
      actorEd25519Public,
      expectedChatId: chatId,
      expectedMessageId: messageId,
    });
  } catch (error) {
    throw new E2EEVerificationError();
  }
};
