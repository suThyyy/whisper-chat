jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
// The legacy Firebase half of chatMessageService is not under test; stub its imports so the
// module loads without Expo app config (Constants.expoConfig.extra.apiKey).
jest.mock('firebase/firestore', () => ({}));
jest.mock('../../src/config/firebase', () => ({ auth: { currentUser: null }, database: {} }));

const { ApiError } = require('../../src/api/messagesApi');
const {
  OUTBOX_STATUS,
  createOutbox,
  outboxRetryDelayMs,
} = require('../../src/services/chatMessageService');
const {
  CHAT_ID,
  createMemoryStorage,
  makeChat,
  messageIdOf,
  receiptFor,
  sec,
} = require('./helpers/fixtures');

const RECORD_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

const created = (envelope, extra) => ({ data: receiptFor(envelope, extra), status: 201 });

const setup = ({ chat = makeChat(), storage = createMemoryStorage(), sendMessage, key } = {}) => {
  const transport = { sendMessage: sendMessage || jest.fn() };
  const outbox = createOutbox({
    getDeviceContext: async () => chat.context,
    getRecordKey: async () => key || RECORD_KEY,
    storage,
    transport,
  });

  return { chat, outbox, storage, transport };
};

const onlyEntry = (storage) => {
  const entries = [...storage._data.entries()];
  expect(entries).toHaveLength(1);

  return entries[0];
};

describe('encrypted outbox', () => {
  it('persists the full envelope sealed at rest before sending', async () => {
    const { chat, outbox, storage, transport } = setup();
    const envelope = chat.encrypt({ text: 'top-secret-9f3a' });
    let atSend = null;
    transport.sendMessage.mockImplementation(async ({ envelope: sent }) => {
      const [, raw] = onlyEntry(storage);
      atSend = { raw, sent };

      return created(envelope);
    });

    const record = await outbox.enqueue({ envelope });
    expect(record.envelopeHash).toBe(sec.computeEnvelopeHash(envelope));

    const [key, raw] = onlyEntry(storage);
    // Key is namespaced by uid/device; the value hides the envelope entirely.
    expect(key).toContain(encodeURIComponent(chat.context.uid));
    expect(raw).not.toContain(envelope.payload.ciphertext);
    expect(raw).not.toContain(envelope.signature);
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['alg', 'ciphertext', 'nonce', 'tag', 'v']);

    const summary = await outbox.flush();
    expect(atSend.raw).toBe(raw);
    expect(atSend.sent).toEqual(envelope);
    expect(summary.delivered).toEqual([
      { idempotent: false, messageId: envelope.header.messageId, seq: '1' },
    ]);
    expect(storage._data.size).toBe(0);
  });

  it.each([
    ['ciphertext', 0],
    ['ciphertext', 57],
    ['nonce', 3],
    ['tag', 15],
  ])('refuses to read a record with one flipped byte in %s[%i]', async (field, byte) => {
    const { chat, outbox, storage, transport } = setup();
    await outbox.enqueue({ envelope: chat.encrypt() });

    const [key, raw] = onlyEntry(storage);
    const sealed = JSON.parse(raw);
    const bytes = sec.fromBase64Url(sealed[field]);
    bytes[byte % bytes.length] ^= 0x01;
    sealed[field] = sec.toBase64Url(bytes);
    storage._data.set(key, JSON.stringify(sealed));

    await expect(outbox.load()).rejects.toMatchObject({ code: 'OUTBOX_INTEGRITY_FAILED' });
    await expect(outbox.flush()).rejects.toMatchObject({ code: 'OUTBOX_INTEGRITY_FAILED' });
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it('refuses a record moved to another chat/message key or read with another key', async () => {
    const { chat, outbox, storage } = setup();
    await outbox.enqueue({ envelope: chat.encrypt({ n: 1 }) });
    const [key, raw] = onlyEntry(storage);

    storage._data.delete(key);
    storage._data.set(key.replace(messageIdOf(1), messageIdOf(2)), raw);
    await expect(outbox.load()).rejects.toMatchObject({ code: 'OUTBOX_INTEGRITY_FAILED' });

    storage._data.clear();
    storage._data.set(key, raw);
    const other = setup({ chat, key: new Uint8Array(32).fill(9), storage });
    await expect(other.outbox.load()).rejects.toMatchObject({ code: 'OUTBOX_INTEGRITY_FAILED' });
  });

  it('draws a fresh nonce on every physical write', async () => {
    const { chat, outbox, storage, transport } = setup();
    const envelope = chat.encrypt();
    await outbox.enqueue({ envelope });
    const first = JSON.parse(onlyEntry(storage)[1]).nonce;

    // Identical re-enqueue: no rewrite.
    await outbox.enqueue({ envelope });
    expect(JSON.parse(onlyEntry(storage)[1]).nonce).toBe(first);

    // Failure bookkeeping rewrites the record: new nonce.
    transport.sendMessage.mockRejectedValueOnce(new ApiError({ code: 'NETWORK_ERROR' }));
    await outbox.flush();
    const second = JSON.parse(onlyEntry(storage)[1]).nonce;
    expect(second).not.toBe(first);
    expect((await outbox.load())[0].attempts).toBe(1);
  });

  it('retries a lost response with the same envelope and Idempotency messageId', async () => {
    const { chat, outbox, transport } = setup();
    const envelope = chat.encrypt();
    transport.sendMessage
      .mockRejectedValueOnce(new ApiError({ code: 'NETWORK_ERROR' }))
      .mockRejectedValueOnce(new ApiError({ code: 'INTERNAL_ERROR', status: 503 }))
      .mockResolvedValueOnce({ data: receiptFor(envelope, { idempotent: true }), status: 200 });

    await outbox.enqueue({ envelope });
    expect((await outbox.flush()).pending).toEqual([envelope.header.messageId]);
    expect((await outbox.flush()).errors[0].code).toBe('INTERNAL_ERROR');
    const last = await outbox.flush();

    expect(last.delivered[0]).toMatchObject({ idempotent: true });
    expect(await outbox.load()).toEqual([]);
    const calls = transport.sendMessage.mock.calls.map(([arg]) => arg);
    expect(calls).toHaveLength(3);
    calls.forEach((call) => {
      expect(call.messageId).toBe(envelope.header.messageId);
      expect(sec.computeEnvelopeHash(call.envelope)).toBe(sec.computeEnvelopeHash(envelope));
    });
  });

  it('sends in counter order and stops at a retryable failure (429 keeps Retry-After)', async () => {
    const { chat, outbox, transport } = setup();
    const envelopes = [3, 1, 2].map((n) => chat.encrypt({ n }));
    for (const envelope of envelopes) {
      // eslint-disable-next-line no-await-in-loop
      await outbox.enqueue({ envelope });
    }
    const byCounter = (c) => envelopes.find((e) => e.header.senderCounter === c);
    transport.sendMessage
      .mockResolvedValueOnce(created(byCounter('1')))
      .mockRejectedValueOnce(
        new ApiError({ code: 'RATE_LIMITED', retryAfterSeconds: 7, status: 429 })
      );

    const summary = await outbox.flush();

    expect(transport.sendMessage.mock.calls.map(([a]) => a.envelope.header.senderCounter)).toEqual([
      '1',
      '2',
    ]);
    expect(summary.delivered.map((d) => d.messageId)).toEqual([messageIdOf(1)]);
    expect(summary.pending).toEqual([messageIdOf(2), messageIdOf(3)]);
    expect(summary.retryAfterSeconds).toBe(7);
    expect(outboxRetryDelayMs({ retryAfterSeconds: 7 })).toBe(7000);
    expect((await outbox.load()).map((r) => r.counter)).toEqual(['2', '3']);
  });

  it('refuses a different envelope under a queued messageId (no silent overwrite)', async () => {
    const { chat, outbox } = setup();
    await outbox.enqueue({ envelope: chat.encrypt({ text: 'a' }) });

    await expect(
      outbox.enqueue({ envelope: chat.encrypt({ text: 'b' }), replace: true })
    ).rejects.toMatchObject({ code: 'OUTBOX_MESSAGE_CONFLICT' });
  });

  it('parks ROSTER_CHANGED records until the caller rebuilds the envelope', async () => {
    const { chat, outbox, transport } = setup();
    const first = chat.encrypt({ counter: '1' });
    transport.sendMessage.mockRejectedValueOnce(
      new ApiError({ code: 'ROSTER_CHANGED', status: 409 })
    );
    await outbox.enqueue({ envelope: first });

    const summary = await outbox.flush();
    expect(summary.rosterChanged).toBe(true);
    expect(summary.needsRebuild).toEqual([first.header.messageId]);
    expect((await outbox.load())[0].status).toBe(OUTBOX_STATUS.ROSTER_CHANGED);

    // Parked record is not resent by a plain flush.
    await outbox.flush();
    expect(transport.sendMessage).toHaveBeenCalledTimes(1);

    // Rebuilt envelope (new counter) replaces it.
    const rebuilt = chat.encrypt({ counter: '2' });
    transport.sendMessage.mockResolvedValueOnce(created(rebuilt));
    await outbox.enqueue({ envelope: rebuilt, replace: true });
    expect((await outbox.flush()).delivered).toHaveLength(1);
    expect(await outbox.load()).toEqual([]);
  });

  it('marks a hash/counter 409 conflict as failed and does not retry it', async () => {
    const { chat, outbox, transport } = setup();
    transport.sendMessage.mockRejectedValueOnce(new ApiError({ code: 'CONFLICT', status: 409 }));
    await outbox.enqueue({ envelope: chat.encrypt() });

    expect((await outbox.flush()).failed).toEqual([messageIdOf(1)]);
    await outbox.flush();
    expect(transport.sendMessage).toHaveBeenCalledTimes(1);
    expect((await outbox.load())[0].status).toBe(OUTBOX_STATUS.FAILED);
  });

  it('does not drop the record when the receipt does not match the stored envelope', async () => {
    const { chat, outbox, transport } = setup();
    const envelope = chat.encrypt();
    transport.sendMessage.mockResolvedValueOnce({
      data: { ...receiptFor(envelope), envelopeHash: 'AAAA' },
      status: 200,
    });
    await outbox.enqueue({ envelope });

    const summary = await outbox.flush();
    expect(summary.errors[0].code).toBe('OUTBOX_RECEIPT_MISMATCH');
    expect(await outbox.load()).toHaveLength(1);
  });

  it('binds records to the signed-in uid/device', async () => {
    const storage = createMemoryStorage();
    const alice = setup({ storage });
    await alice.outbox.enqueue({ envelope: alice.chat.encrypt() });

    // Another device sharing the same storage sees nothing and sends nothing.
    const other = setup({ chat: makeChat({ senderIndex: 1 }), storage });
    expect(await other.outbox.load()).toEqual([]);
    await other.outbox.flush();
    expect(other.transport.sendMessage).not.toHaveBeenCalled();

    // An envelope signed by a different device cannot be queued under this context.
    await expect(alice.outbox.enqueue({ envelope: other.chat.encrypt() })).rejects.toMatchObject({
      code: 'OUTBOX_SENDER_MISMATCH',
    });
  });

  it('rejects malformed envelopes before persisting anything', async () => {
    const { chat, outbox, storage } = setup();
    const envelope = { ...chat.encrypt(), extra: true };

    await expect(outbox.enqueue({ envelope })).rejects.toMatchObject({
      code: 'OUTBOX_INVALID_ENVELOPE',
    });
    expect(storage._data.size).toBe(0);
  });

  it('serializes concurrent writes and a concurrent flush shares one run', async () => {
    const { chat, outbox, storage, transport } = setup();
    const envelopes = [1, 2, 3, 4, 5, 6].map((n) => chat.encrypt({ n }));
    transport.sendMessage.mockImplementation(async ({ envelope }) => created(envelope));

    await Promise.all(envelopes.map((envelope) => outbox.enqueue({ envelope })));
    expect(storage._data.size).toBe(6);

    const [a, b] = await Promise.all([outbox.flush(), outbox.flush()]);
    expect(a).toBe(b);
    expect(a.delivered.map((d) => d.messageId)).toEqual(envelopes.map((e) => e.header.messageId));
    expect(transport.sendMessage).toHaveBeenCalledTimes(6);
    expect(storage._data.size).toBe(0);
  });

  it('fails closed when the record key is unavailable', async () => {
    const { chat, outbox } = setup({ key: new Uint8Array(16) });

    await expect(outbox.enqueue({ envelope: chat.encrypt() })).rejects.toMatchObject({
      code: 'OUTBOX_KEY_UNAVAILABLE',
    });
  });

  it('only lists records of the requested chat', async () => {
    const { chat, outbox } = setup();
    await outbox.enqueue({ envelope: chat.encrypt({ n: 1 }) });
    await outbox.enqueue({
      envelope: chat.encrypt({ chatId: '30000000-0000-4000-8000-000000000002', n: 2 }),
    });

    expect((await outbox.load({ chatId: CHAT_ID })).map((r) => r.messageId)).toEqual([
      messageIdOf(1),
    ]);
  });
});
