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

  const recallMessage = ({ chatId, messageId, control } = {}) =>
    client.request({
      method: 'POST',
      path: `/chats/${encodeSegment(chatId)}/messages/${encodeSegment(messageId)}/recall`,
      body: control,
    });

  return {
    getMessage,
    hideLocalMessage,
    listMessages,
    markRead,
    recallMessage,
    sendMessage,
  };
};
