const { createFilesApi } = require('../../src/api/filesApi');
const { ApiError, createMessagesApi } = require('../../src/api/messagesApi');

const BASE_URL = 'https://gateway.test:8443/v1';
const CHAT_ID = '22222222-2222-4222-8222-222222222222';
const MESSAGE_ID = '11111111-1111-4111-8111-111111111111';

const envelope = {
  header: { chatId: CHAT_ID, messageId: MESSAGE_ID },
  payload: { ciphertext: 'ciphertext-bytes' },
  version: 'wc-e2ee-v1',
};

const makeResponse = ({ status = 200, body = null, headers = {} } = {}) => ({
  arrayBuffer: async () => body,
  headers: {
    get: (name) => headers[name] || headers[name.toLowerCase()] || null,
  },
  ok: status >= 200 && status < 300,
  status,
  text: async () => (body === null ? '' : JSON.stringify(body)),
});

const makeMessages = (fetchImpl, token = 'access-token-value') =>
  createMessagesApi({
    baseUrl: BASE_URL,
    fetchImpl,
    getAccessToken: async () => token,
  });

describe('messages REST client', () => {
  it('sends envelope as JSON with bearer token and Idempotency-Key=messageId', async () => {
    const fetchImpl = jest.fn(async () =>
      makeResponse({ body: { idempotent: false }, status: 201 })
    );
    const api = makeMessages(fetchImpl);

    const result = await api.sendMessage({ chatId: CHAT_ID, envelope, messageId: MESSAGE_ID });

    expect(result.status).toBe(201);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`${BASE_URL}/chats/${CHAT_ID}/messages`);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer access-token-value');
    expect(init.headers['Idempotency-Key']).toBe(MESSAGE_ID);
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual(envelope);
    expect(url).not.toContain('access-token-value');
  });

  it('uses envelope.header.messageId when messageId is omitted', async () => {
    const fetchImpl = jest.fn(async () =>
      makeResponse({ body: { idempotent: false }, status: 201 })
    );
    const api = makeMessages(fetchImpl);

    await api.sendMessage({ chatId: CHAT_ID, envelope });

    expect(fetchImpl.mock.calls[0][1].headers['Idempotency-Key']).toBe(MESSAGE_ID);
  });

  it('rejects a mismatched messageId instead of sending', async () => {
    const fetchImpl = jest.fn();
    const api = makeMessages(fetchImpl);

    await expect(
      api.sendMessage({
        chatId: CHAT_ID,
        envelope,
        messageId: '99999999-9999-4999-8999-999999999999',
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns 200 idempotent results exactly as received', async () => {
    const fetchImpl = jest.fn(async () =>
      makeResponse({ body: { idempotent: true, messageId: MESSAGE_ID }, status: 200 })
    );
    const api = makeMessages(fetchImpl);

    const result = await api.sendMessage({ chatId: CHAT_ID, envelope });

    expect(result.status).toBe(200);
    expect(result.data.idempotent).toBe(true);
  });

  it('surfaces ROSTER_CHANGED 409 as a typed error', async () => {
    const fetchImpl = jest.fn(async () =>
      makeResponse({
        body: { code: 'ROSTER_CHANGED', message: 'roster changed', requestId: 'req-123456' },
        status: 409,
      })
    );
    const api = makeMessages(fetchImpl);

    await expect(api.sendMessage({ chatId: CHAT_ID, envelope })).rejects.toMatchObject({
      code: 'ROSTER_CHANGED',
      requestId: 'req-123456',
      status: 409,
    });
  });

  it('surfaces 429 retry-after seconds from the header', async () => {
    const fetchImpl = jest.fn(async () =>
      makeResponse({
        body: { code: 'RATE_LIMITED', message: 'slow down', requestId: 'req-123456' },
        headers: { 'Retry-After': '7' },
        status: 429,
      })
    );
    const api = makeMessages(fetchImpl);

    const error = await api.sendMessage({ chatId: CHAT_ID, envelope }).catch((caught) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.retryAfterSeconds).toBe(7);
    expect(error.retryable).toBe(true);
  });

  it('maps 410 to RESYNC_REQUIRED for sync cursors', async () => {
    const fetchImpl = jest.fn(async () =>
      makeResponse({ body: { message: 'cursor expired' }, status: 410 })
    );
    const { request } = require('../../src/api/messagesApi').createHttpClient({
      baseUrl: BASE_URL,
      fetchImpl,
      getAccessToken: async () => 'access-token-value',
    });

    await expect(request({ path: '/sync?after=1&limit=100' })).rejects.toMatchObject({
      code: 'RESYNC_REQUIRED',
      status: 410,
    });
  });

  it('never logs the token or request body', async () => {
    const spies = ['error', 'info', 'log', 'warn'].map((name) =>
      jest.spyOn(console, name).mockImplementation(() => {})
    );
    const fetchImpl = jest.fn(async () =>
      makeResponse({ body: { idempotent: false }, status: 201 })
    );

    await makeMessages(fetchImpl).sendMessage({ chatId: CHAT_ID, envelope });

    spies.forEach((spy) => {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  it('builds authorized list/get/read/hide/recall requests', async () => {
    const fetchImpl = jest.fn(async () => makeResponse({ body: {} }));
    const api = makeMessages(fetchImpl);

    await api.listMessages({ chatId: CHAT_ID, cursor: '10', limit: 25 });
    await api.getMessage({ chatId: CHAT_ID, messageId: MESSAGE_ID });
    await api.markRead({ chatId: CHAT_ID, seq: 12 });
    await api.hideLocalMessage({ chatId: CHAT_ID, messageId: MESSAGE_ID });
    await api.recallMessage({
      chatId: CHAT_ID,
      messageId: MESSAGE_ID,
      control: { action: 'recall' },
    });

    const calls = fetchImpl.mock.calls.map(([url, init]) => [url, init.method]);
    expect(calls).toEqual([
      [`${BASE_URL}/chats/${CHAT_ID}/messages?cursor=10&limit=25`, 'GET'],
      [`${BASE_URL}/chats/${CHAT_ID}/messages/${MESSAGE_ID}`, 'GET'],
      [`${BASE_URL}/chats/${CHAT_ID}/read`, 'POST'],
      [`${BASE_URL}/chats/${CHAT_ID}/messages/${MESSAGE_ID}/local`, 'DELETE'],
      [`${BASE_URL}/chats/${CHAT_ID}/messages/${MESSAGE_ID}/recall`, 'POST'],
    ]);
  });

  it('refuses to send without an access token', async () => {
    const fetchImpl = jest.fn();
    const api = createMessagesApi({
      baseUrl: BASE_URL,
      fetchImpl,
      getAccessToken: async () => null,
    });

    await expect(api.sendMessage({ chatId: CHAT_ID, envelope })).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('files REST client', () => {
  it('reserves, uploads raw bytes, and downloads ciphertext', async () => {
    const bytes = new Uint8Array([87, 67, 70, 73, 76, 69, 49, 0, 1, 2]);
    const fetchImpl = jest.fn(async (url, init) => {
      if (init.method === 'GET') {
        return makeResponse({ body: bytes.buffer, status: 200 });
      }

      return makeResponse({ body: { attachmentId: 'att-1' }, status: 201 });
    });
    const files = createFilesApi({
      baseUrl: BASE_URL,
      fetchImpl,
      getAccessToken: async () => 'access-token-value',
    });

    await files.reserveUpload({
      chatId: CHAT_ID,
      ciphertextBytes: bytes.byteLength,
      ciphertextSha256: 'hash',
      messageId: MESSAGE_ID,
    });
    await files.uploadCiphertext({ bytes, uploadId: 'upload-1' });
    const download = await files.downloadCiphertext({ attachmentId: 'att-1' });

    const [reserveUrl, reserveInit] = fetchImpl.mock.calls[0];
    expect(reserveUrl).toBe(`${BASE_URL}/chats/${CHAT_ID}/uploads`);
    expect(reserveInit.method).toBe('POST');
    expect(JSON.parse(reserveInit.body)).toEqual({
      ciphertextBytes: bytes.byteLength,
      ciphertextSha256: 'hash',
      messageId: MESSAGE_ID,
    });

    const [uploadUrl, uploadInit] = fetchImpl.mock.calls[1];
    expect(uploadUrl).toBe(`${BASE_URL}/uploads/upload-1`);
    expect(uploadInit.method).toBe('PUT');
    expect(uploadInit.headers['Content-Type']).toBe('application/octet-stream');
    expect(uploadInit.body).toBe(bytes);

    expect(download.data).toBe(bytes.buffer);
  });
});
