/**
 * @jest-environment node
 */
/*
 * WCFILE1 attachment blobs, signed recall control, fingerprints and safety numbers.
 */
const { sec, makeDevice, flipB64, CHAT_ID, MESSAGE_ID } = require('./e2ee-helpers');

const IDS = {
  chatId: CHAT_ID,
  messageId: MESSAGE_ID,
  attachmentId: '60000000-0000-4000-8000-000000000001',
};

const expectGenericFailure = (fn) => {
  let err;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(sec.E2EEVerificationError);
  expect(err.message).toBe('E2EE verification failed');
};

describe('WCFILE1', () => {
  const data = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7) & 255);
  const enc = sec.encryptFile(data, IDS);
  const p = { ...IDS, fileKey: enc.fileKey, ciphertextHash: enc.ciphertextHash };

  it('layout: magic || nonce12 || ciphertext || tag16', () => {
    expect(Buffer.from(enc.blob.subarray(0, 7)).toString('ascii')).toBe('WCFILE1');
    expect(enc.blob.length).toBe(data.length + 7 + 12 + 16);
    expect(enc.blobSize).toBe(enc.blob.length);
    expect(enc.size).toBe(data.length);
    expect(sec.fromBase64Url(enc.fileKey)).toHaveLength(32);
    expect(enc.ciphertextHash).toBe(sec.computeBlobHash(enc.blob));
  });

  it('round trips (with and without hash check), and empty file', () => {
    expect(Buffer.from(sec.decryptFile(enc.blob, p))).toEqual(Buffer.from(data));
    const { ciphertextHash, ...noHash } = p;
    expect(ciphertextHash).toBeDefined();
    expect(Buffer.from(sec.decryptFile(enc.blob, noHash))).toEqual(Buffer.from(data));
    const empty = sec.encryptFile(new Uint8Array(0), IDS);
    expect(sec.decryptFile(empty.blob, { ...IDS, fileKey: empty.fileKey })).toHaveLength(0);
  });

  it('fresh file key and nonce per file', () => {
    const again = sec.encryptFile(data, IDS);
    expect(again.fileKey).not.toBe(enc.fileKey);
    expect(Buffer.from(again.blob.subarray(7, 19))).not.toEqual(
      Buffer.from(enc.blob.subarray(7, 19))
    );
  });

  test.each([
    ['magic', 0],
    ['magic last', 6],
    ['nonce', 7],
    ['nonce last', 18],
    ['ciphertext first', 19],
    ['ciphertext middle', 2500],
    ['tag first', -16],
    ['tag last', -1],
  ])('flip byte in %s -> fail (with and without hash)', (_n, idx) => {
    const blob = Uint8Array.from(enc.blob);
    blob[idx < 0 ? blob.length + idx : idx] ^= 1;
    expectGenericFailure(() => sec.decryptFile(blob, p));
    const { ciphertextHash, ...noHash } = p;
    expect(ciphertextHash).toBeDefined();
    expectGenericFailure(() => sec.decryptFile(blob, noHash));
  });

  test.each([
    ['chatId', { chatId: '30000000-0000-4000-8000-000000000002' }],
    ['messageId', { messageId: '40000000-0000-4000-8000-000000000002' }],
    ['attachmentId', { attachmentId: '60000000-0000-4000-8000-000000000002' }],
    ['fileKey', { fileKey: sec.toBase64Url(new Uint8Array(32)) }],
    ['ciphertextHash', { ciphertextHash: sec.toBase64Url(new Uint8Array(32)) }],
  ])('wrong %s -> fail', (_n, override) => {
    expectGenericFailure(() => sec.decryptFile(enc.blob, { ...p, ...override }));
  });

  it('truncated / appended blobs fail', () => {
    const { ciphertextHash, ...noHash } = p;
    expect(ciphertextHash).toBeDefined();
    expectGenericFailure(() => sec.decryptFile(enc.blob.slice(0, 34), noHash));
    expectGenericFailure(() => sec.decryptFile(enc.blob.slice(0, -1), noHash));
    const longer = new Uint8Array(enc.blob.length + 1);
    longer.set(enc.blob);
    expectGenericFailure(() => sec.decryptFile(longer, noHash));
  });

  it('attachment plaintext helper validates the payload fields', () => {
    const pt = sec.makeAttachmentPlaintext({
      attachmentId: IDS.attachmentId,
      fileKey: enc.fileKey,
      ciphertextHash: enc.ciphertextHash,
      size: enc.size,
      filename: 'ảnh.jpg',
      mime: 'image/jpeg',
    });
    expect(sec.parseAttachmentPlaintext(pt)).toBe(pt);
    expect(() => sec.makeAttachmentPlaintext({ ...pt, fileKey: 'short' })).toThrow(
      sec.E2EEInputError
    );
    expect(() => sec.parseAttachmentPlaintext({ ...pt, extra: 1 })).toThrow();
  });
});

describe('recall control', () => {
  const actorDev = makeDevice(1, 1);
  const actor = {
    userId: actorDev.userId,
    deviceId: actorDev.deviceId,
    keyVersion: 1,
    keys: actorDev.keys,
  };
  const control = sec.createRecallControl({
    actor,
    chatId: CHAT_ID,
    messageId: MESSAGE_ID,
    controlId: '50000000-0000-4000-8000-000000000001',
    issuedAt: 1794864300000,
  });
  const p = { actorEd25519Public: actorDev.bundle.ed25519Public };

  it('verifies (object and canonical text)', () => {
    expect(sec.verifyRecallControl(control, p).action).toBe('recall');
    expect(
      sec.verifyRecallControl(sec.canonicalize(control), { ...p, expectedChatId: CHAT_ID })
        .messageId
    ).toBe(MESSAGE_ID);
  });

  test.each([
    ['messageId', 'messageId', '40000000-0000-4000-8000-000000000002'],
    ['chatId', 'chatId', '30000000-0000-4000-8000-000000000002'],
    ['issuedAt', 'issuedAt', 1794864300001],
    ['actorDid', 'actorDid', '20000001-0000-4000-8000-000000000002'],
    ['signature', 'signature', flipB64(control.signature, 5, 3)],
  ])('changing %s fails', (_n, key, value) => {
    expectGenericFailure(() => sec.verifyRecallControl({ ...control, [key]: value }, p));
  });

  it('wrong key / unknown field / wrong expected chat fail', () => {
    expectGenericFailure(() =>
      sec.verifyRecallControl(control, {
        actorEd25519Public: makeDevice(1, 2).bundle.ed25519Public,
      })
    );
    expectGenericFailure(() => sec.verifyRecallControl({ ...control, extra: 1 }, p));
    expectGenericFailure(() =>
      sec.verifyRecallControl(control, {
        ...p,
        expectedChatId: '30000000-0000-4000-8000-000000000009',
      })
    );
  });

  it('an envelope signature cannot be replayed as a control signature (domain separation)', () => {
    const a = sec.controlSigningBytes(control);
    expect(Buffer.from(a.subarray(0, 23)).toString('utf8')).toBe('whisperchat/control/v1\u0000');
  });
});

describe('fingerprint and safety number', () => {
  const a1 = makeDevice(1, 1);
  const a2 = makeDevice(1, 2);
  const b1 = makeDevice(2, 1);
  const A = { userId: a1.userId, bundles: [a1.bundle, a2.bundle] };
  const B = { userId: b1.userId, bundles: [b1.bundle] };

  it('fingerprint is SHA-256 over JCS bundle', () => {
    const { sha256 } = require('@noble/hashes/sha2.js');
    const expected = sec.toBase64Url(sha256(sec.canonicalBytes(a1.bundle)));
    expect(sec.deviceFingerprint(a1.bundle)).toBe(expected);
    expect(sec.formatFingerprint(a1.bundle)).toMatch(/^([0-9A-F]{4} ){15}[0-9A-F]{4}$/);
  });

  it('safety number: 60 digits, independent of user order and device order', () => {
    const s = sec.safetyNumber(A, B);
    expect(s).toMatch(/^(\d{5} ){11}\d{5}$/);
    expect(sec.safetyNumber(B, A)).toBe(s);
    expect(sec.safetyNumber({ ...A, bundles: [a2.bundle, a1.bundle] }, B)).toBe(s);
  });

  it('changes when any device key changes or a device is added', () => {
    const s = sec.safetyNumber(A, B);
    const b1New = makeDevice(2, 1);
    expect(sec.safetyNumber(A, { ...B, bundles: [b1New.bundle] })).not.toBe(s);
    expect(sec.safetyNumber({ ...A, bundles: [a1.bundle] }, B)).not.toBe(s);
  });

  it('rejects bundles of another user and same-user pairs', () => {
    expect(() => sec.safetyNumber({ ...A, bundles: [b1.bundle] }, B)).toThrow(sec.E2EEInputError);
    expect(() => sec.safetyNumber(A, A)).toThrow(sec.E2EEInputError);
  });
});
