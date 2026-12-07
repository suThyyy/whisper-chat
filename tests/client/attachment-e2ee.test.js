jest.mock('@react-native-async-storage/async-storage', () =>
  // eslint-disable-next-line global-require
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

const helpers = require('../security/e2ee-helpers');
const { signDeviceBundle } = require('../../src/platform/security/authSigning');
const { createL2ChatRuntime } = require('../../src/realtime/l2ChatRuntime');
const { ITEM_STATUS } = require('../../src/services/chatTimeline');
const { buildAttachmentEnvelope } = require('../../src/services/chatMessageService');
const {
  hasJpegMetadata,
  stripJpegMetadata,
  prepareImageAsset,
  IMAGE_REENCODE_OPTIONS,
} = require('../../src/services/attachmentService');
const { CHAT_ID, createMemoryStorage, sec } = require('./helpers/fixtures');
const { sessionFor, stubIo } = require('./helpers/fakeGateway');
const { createFileGateway, createMemoryCacheStore } = require('./attachment-gateway');

const T0 = 1794864000000;
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
]);

const setup = () => {
  const group = helpers.makeGroup(2, 1);
  const [alice, bob] = group.devices;
  const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: null, type: 'direct' };
  const gateway = createFileGateway({ chat, chatId: CHAT_ID, devices: group.devices });
  const clock = { now: T0 };
  let uuidCounter = 0;
  const makeRuntime = (device) => {
    const store = createMemoryCacheStore();

    return {
      runtime: createL2ChatRuntime({
        attachmentStore: store,
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        now: () => clock.now,
        randomUuid: () => {
          uuidCounter += 1;
          return helpers.uuid('50000000', uuidCounter);
        },
        session: sessionFor(device),
        storage: createMemoryStorage(),
        timers: { clearTimeout: () => {}, setTimeout: () => 0 },
      }),
      store,
    };
  };

  return { a: makeRuntime(alice), alice, b: makeRuntime(bob), bob, clock, gateway, group };
};

const watch = async (runtime) => {
  let latest = null;
  const handle = runtime.openChat(CHAT_ID, (view) => {
    latest = view;
  });
  await handle.ready;

  return { handle, view: () => latest };
};

const deliver = (runtime, messageId, kind = 'message') =>
  runtime.handleInboxEvent({ chatId: CHAT_ID, kind, objectId: messageId });

const sendPng = async (ctx, name = 'so-do.png') => {
  const messageId = await ctx.a.runtime.sendAttachment(CHAT_ID, {
    bytes: PNG,
    declaredMime: 'image/png',
    filename: name,
  });
  await ctx.a.runtime.flushOutbox();

  return messageId;
};

const rosterFor = (group) => {
  const devices = group.devices.map((device) => device.bundle);
  const users = [...new Set(devices.map((device) => device.userId))].sort();

  return {
    devices,
    rosterRevision: {
      deviceVersions: users.map((userId) => ({ userId, version: 1 })),
      membershipVersion: 1,
    },
  };
};

describe('image metadata removal', () => {
  const exifJpeg = () => {
    const gps = [...'Exif\0\0GPS 21.0285N 105.8542E'].map((c) => c.charCodeAt(0));
    const app1 = [0xff, 0xe1, 0x00, gps.length + 2, ...gps];
    const app0 = [0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46];

    return new Uint8Array([0xff, 0xd8, ...app0, ...app1, 0xff, 0xda, 0x00, 0x02, 9, 9, 0xff, 0xd9]);
  };

  it('re-encodes through the manipulator as JPEG and strips EXIF/GPS segments', async () => {
    const saveAsync = jest.fn(async () => ({ uri: 'file:///tmp/reencoded.jpg' }));
    const renderAsync = jest.fn(async () => ({ saveAsync }));
    const manipulator = { manipulate: jest.fn(() => ({ renderAsync })) };
    // A codec that kept the EXIF block must still not leak it.
    const readBytes = jest.fn(async () => exifJpeg());

    const prepared = await prepareImageAsset({ uri: 'file:///picked/IMG_0001.JPG' }, { manipulator, readBytes });

    expect(manipulator.manipulate).toHaveBeenCalledWith('file:///picked/IMG_0001.JPG');
    expect(renderAsync).toHaveBeenCalledTimes(1);
    expect(saveAsync).toHaveBeenCalledWith({ base64: false, compress: 0.85, format: 'jpeg' });
    expect(IMAGE_REENCODE_OPTIONS.format).toBe('jpeg');
    expect(readBytes).toHaveBeenCalledWith('file:///tmp/reencoded.jpg');
    expect(hasJpegMetadata(prepared.bytes)).toBe(false);
    expect(Buffer.from(prepared.bytes).toString('latin1')).not.toContain('GPS');
    expect(Buffer.from(prepared.bytes).toString('latin1')).toContain('JFIF');
    expect(prepared.declaredMime).toBe('image/jpeg');
    expect(prepared.filename).toMatch(/^anh-[0-9a-f]{8}\.jpg$/);
    expect(prepared.filename).not.toContain('IMG_0001');
  });

  it('stripJpegMetadata keeps image data and refuses a malformed segment chain', () => {
    const stripped = stripJpegMetadata(exifJpeg());
    expect(stripped.length).toBeLessThan(exifJpeg().length);
    expect(stripped[stripped.length - 2]).toBe(0xff);
    expect(stripped[stripped.length - 1]).toBe(0xd9);
    expect(stripJpegMetadata(new Uint8Array([0xff, 0xd8, 0x00, 0x00, 0x00, 0x00]))).toBeNull();
  });
});

describe('encrypted attachment round trip (fake gateway)', () => {
  it('sends one encrypted file and the peer decrypts it into the cache under a random name', async () => {
    const ctx = setup();
    const messageId = await sendPng(ctx);
    const stored = ctx.gateway.findMessage(messageId);

    expect(stored.envelope.header.type).toBe('attachment');
    expect(JSON.stringify(stored.envelope)).not.toContain('so-do');
    const [blob] = [...ctx.gateway.files.blobs.values()];
    expect(Buffer.from(blob.subarray(0, 7)).toString()).toBe('WCFILE1');
    expect(Buffer.from(blob).includes(Buffer.from(PNG.subarray(8)))).toBe(false);

    const watcher = await watch(ctx.b.runtime);
    const item = watcher.view().items.find((candidate) => candidate.messageId === messageId);
    expect(item.status).toBe(ITEM_STATUS.VERIFIED);
    expect(item.attachment.filename).toBe('so-do.png');

    const opened = await watcher.handle.openAttachment(messageId);
    expect(opened.isImage).toBe(true);
    expect(opened.uri).toMatch(/^file:\/\/\/cache\/wc-[0-9a-f]{32}\.png$/);
    expect(opened.uri).not.toContain('so-do');
    expect([...ctx.b.store.written.get(opened.uri)]).toEqual([...PNG]);

    const downloads = ctx.gateway.state.requests.filter((r) => r.path.startsWith('/attachments/'));
    expect(downloads).toEqual([{ method: 'GET', path: `/attachments/${item.attachment.attachmentId}` }]);
    watcher.handle.close();
  });

  it.each([
    ['one flipped byte', (blob) => {
      const copy = blob.slice();
      copy[copy.length - 20] = (copy[copy.length - 20] + 1) % 256;
      return copy;
    }],
    ['a swapped blob', () => {
      const other = sec.encryptFile(PNG, {
        attachmentId: helpers.uuid('50000000', 77),
        chatId: CHAT_ID,
        messageId: helpers.uuid('50000000', 77),
      });
      return other.blob;
    }],
  ])('rejects %s before decrypting and caches nothing', async (_label, tamper) => {
    const ctx = setup();
    const messageId = await sendPng(ctx);
    ctx.gateway.files.serveOverride = (_id, blob) => tamper(blob);
    const watcher = await watch(ctx.b.runtime);

    await expect(watcher.handle.openAttachment(messageId)).rejects.toMatchObject({
      code: 'E2EE_VERIFICATION_FAILED',
    });
    expect(ctx.b.store.written.size).toBe(0);
    watcher.handle.close();
  });

  it('rejects a payload that points at another attachmentId', async () => {
    const ctx = setup();
    const firstId = await sendPng(ctx, 'mot.png');
    const firstAttachment = [...ctx.gateway.files.reservations.values()][0].attachmentId;

    // The server hands out the FIRST attachment's id for the second upload: the signed payload
    // now names a blob whose hash is not the one this message was encrypted to.
    const firstBlob = ctx.gateway.files.blobs.get(firstAttachment);
    ctx.gateway.files.nextReserveAttachmentId = firstAttachment;
    const secondId = await sendPng(ctx, 'hai.png');
    ctx.gateway.files.blobs.set(firstAttachment, firstBlob);

    const watcher = await watch(ctx.b.runtime);
    await expect(watcher.handle.openAttachment(secondId)).rejects.toMatchObject({
      code: 'E2EE_VERIFICATION_FAILED',
    });

    // A sender re-using another message's full descriptor (id, hash, key) still fails: the file
    // AAD is bound to the original messageId.
    const first = watcher.view().items.find((item) => item.messageId === firstId);
    const replayId = helpers.uuid('50000000', 900);
    const envelope = buildAttachmentEnvelope({
      attachment: first.attachment,
      chatId: CHAT_ID,
      clientSentAt: T0,
      identity: { ...ctx.alice, keys: ctx.alice.keys },
      messageId: replayId,
      roster: rosterFor(ctx.group),
      senderCounter: '999999999999999999',
    });
    ctx.gateway.state.messages.push({ createdAt: T0 + 50, envelope, seq: String(ctx.gateway.state.messages.length + 1) });
    await deliver(ctx.b.runtime, replayId);

    const replay = watcher.view().items.find((item) => item.messageId === replayId);
    expect(replay.status).toBe(ITEM_STATUS.VERIFIED);
    await expect(watcher.handle.openAttachment(replayId)).rejects.toMatchObject({
      code: 'E2EE_VERIFICATION_FAILED',
    });
    expect(ctx.b.store.written.size).toBe(0);
    watcher.handle.close();
  });

  it('blocks a renamed executable before anything is uploaded', async () => {
    const ctx = setup();
    const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

    await expect(
      ctx.a.runtime.sendAttachment(CHAT_ID, { bytes: exe, declaredMime: 'image/jpeg', filename: 'anh.jpg' })
    ).rejects.toMatchObject({ code: 'FILE_TYPE_MISMATCH' });
    expect(ctx.gateway.state.requests.some((r) => r.path.includes('uploads'))).toBe(false);
  });
});

describe('recall, hide, clear, expiry and search', () => {
  const sendAndShow = async (ctx, text, options) => {
    const messageId = await ctx.a.runtime.sendText(CHAT_ID, text, options);
    await ctx.a.runtime.flushOutbox();
    const watcher = await watch(ctx.b.runtime);

    return { messageId, watcher };
  };

  it('own recall signs a control, the peer applies it only after verification', async () => {
    const ctx = setup();
    const { messageId, watcher } = await sendAndShow(ctx, 'sẽ thu hồi');
    const own = await watch(ctx.a.runtime);

    await own.handle.recall(messageId);
    expect(own.view().items.find((i) => i.messageId === messageId).status).toBe(ITEM_STATUS.RECALLED);
    const control = ctx.gateway.findMessage(messageId).recallControl;
    expect(control.actorUid).toBe(ctx.alice.userId);
    expect(() => sec.verifyRecallControl(control, { actorEd25519Public: ctx.alice.bundle.ed25519Public })).not.toThrow();

    await deliver(ctx.b.runtime, messageId, 'recall');
    expect(watcher.view().items.find((i) => i.messageId === messageId).status).toBe(ITEM_STATUS.RECALLED);
    own.handle.close();
    watcher.handle.close();
  });

  it('ignores a recall whose signature is forged', async () => {
    const ctx = setup();
    const { messageId, watcher } = await sendAndShow(ctx, 'không được thu hồi');
    const forged = sec.createRecallControl({
      actor: { deviceId: ctx.alice.deviceId, keyVersion: 1, keys: ctx.bob.keys, userId: ctx.alice.userId },
      chatId: CHAT_ID,
      controlId: helpers.uuid('70000000', 5),
      issuedAt: T0 + 10,
      messageId,
    });
    const stored = ctx.gateway.findMessage(messageId);
    stored.recallControl = forged;
    stored.recalledAt = T0 + 20;

    await deliver(ctx.b.runtime, messageId, 'recall');
    const item = watcher.view().items.find((i) => i.messageId === messageId);
    expect(item.status).toBe(ITEM_STATUS.VERIFIED);
    expect(item.text).toBe('không được thu hồi');
    watcher.handle.close();
  });

  it('refuses to recall after 10 minutes without calling the server', async () => {
    const ctx = setup();
    const { messageId, watcher } = await sendAndShow(ctx, 'cũ');
    const own = await watch(ctx.a.runtime);
    ctx.clock.now = T0 + 10 * 60 * 1000 + 5000;
    const before = ctx.gateway.state.requests.length;

    await expect(own.handle.recall(messageId)).rejects.toMatchObject({ code: 'RECALL_WINDOW_EXPIRED' });
    expect(ctx.gateway.state.requests.length).toBe(before);
    own.handle.close();
    watcher.handle.close();
  });

  it('hides a message whose signed expiresAt has passed and deletes its cached file', async () => {
    const ctx = setup();
    const messageId = await ctx.a.runtime.sendText(CHAT_ID, 'tự hủy', { ttlMs: 60000 });
    const fileId = await ctx.a.runtime.sendAttachment(
      CHAT_ID,
      { bytes: PNG, declaredMime: 'image/png', filename: 'x.png' },
      { ttlMs: 60000 }
    );
    await ctx.a.runtime.flushOutbox();
    const {header} = ctx.gateway.findMessage(messageId).envelope;
    expect(header.expiresAt).toBeGreaterThanOrEqual(T0 + 60000);

    const watcher = await watch(ctx.b.runtime);
    await watcher.handle.openAttachment(fileId);
    expect(ctx.b.store.written.size).toBe(1);
    expect(watcher.view().items.map((i) => i.messageId)).toEqual(expect.arrayContaining([messageId, fileId]));

    ctx.clock.now = header.expiresAt + 1;
    ctx.b.runtime.sweepExpired(CHAT_ID);
    await new Promise((resolve) => setImmediate(resolve));

    expect(watcher.view().items.find((i) => i.messageId === messageId)).toBeUndefined();
    expect(watcher.view().items.find((i) => i.messageId === fileId)).toBeUndefined();
    expect(ctx.b.store.written.size).toBe(0);
    watcher.handle.close();
  });

  it('delete-for-me and clear-chat remove items locally via the contract routes', async () => {
    const ctx = setup();
    const { messageId, watcher } = await sendAndShow(ctx, 'một');
    await ctx.a.runtime.sendText(CHAT_ID, 'hai');
    await ctx.a.runtime.flushOutbox();
    await watcher.handle.loadOlder().catch(() => 0);

    await watcher.handle.hideForMe(messageId);
    expect(ctx.gateway.files.hidden).toEqual([messageId]);
    expect(watcher.view().items.find((i) => i.messageId === messageId)).toBeUndefined();

    await deliver(ctx.b.runtime, ctx.gateway.state.messages[1].envelope.header.messageId);
    expect(watcher.view().items.length).toBe(1);
    await watcher.handle.clearChat();
    expect(watcher.view().items).toHaveLength(0);

    // A late event for a cleared seq does not bring the message back.
    await deliver(ctx.b.runtime, ctx.gateway.state.messages[1].envelope.header.messageId);
    expect(watcher.view().items).toHaveLength(0);
    watcher.handle.close();
  });

  it('searches decrypted messages locally without any network request', async () => {
    const ctx = setup();
    await ctx.a.runtime.sendText(CHAT_ID, 'Hẹn gặp ở Đà Nẵng nhé');
    await ctx.a.runtime.sendText(CHAT_ID, 'tin khác');
    await sendPng(ctx, 'ban-do-da-nang.png');
    const watcher = await watch(ctx.b.runtime);
    const fetchSpy = jest.fn(ctx.gateway.fetchImpl);
    const before = ctx.gateway.state.requests.length;

    expect(watcher.handle.search('nẵng')).toHaveLength(2);
    expect(watcher.handle.search('nang')).toHaveLength(2);
    expect(watcher.handle.search('ĐÀ NẴNG')).toHaveLength(1);
    expect(watcher.handle.search('da nang')).toHaveLength(1);
    expect(watcher.handle.search('   ')).toHaveLength(0);
    expect(ctx.gateway.state.requests.length).toBe(before);
    expect(fetchSpy).not.toHaveBeenCalled();
    watcher.handle.close();
  });
});

describe('safety number and key change banner', () => {
  it('both sides compute the same 60-digit safety number', async () => {
    const ctx = setup();
    const left = await watch(ctx.a.runtime);
    const right = await watch(ctx.b.runtime);
    const a = await left.handle.getSafetyInfo();
    const b = await right.handle.getSafetyInfo();

    expect(a.number).toMatch(/^(\d{5} ){11}\d{5}$/);
    expect(a.number).toBe(b.number);
    expect(a.peerUserId).toBe(ctx.bob.userId);
    expect(a.devices).toHaveLength(2);
    left.handle.close();
    right.handle.close();
  });

  it('a changed pinned key raises a conflict alert in the chat view', async () => {
    const ctx = setup();
    const watcher = await watch(ctx.b.runtime);
    await watcher.handle.getSafetyInfo();
    const evil = helpers.makeGroup(2, 1).devices[0];
    const signedEvil = signDeviceBundle({
      deviceId: ctx.alice.deviceId,
      keyVersion: ctx.alice.keyVersion,
      keys: evil.keys,
    });
    ctx.gateway.state.rosterDevices = ctx.gateway.state.rosterDevices.map((device) =>
      device.userId === ctx.alice.userId
        ? {
            ...device,
            bundleSignature: signedEvil.bundleSignature,
            ed25519Public: signedEvil.ed25519Public,
            x25519Public: signedEvil.x25519Public,
          }
        : device
    );

    await expect(ctx.b.runtime.sendText(CHAT_ID, 'x')).rejects.toMatchObject({ code: 'TRUST_CONFLICT' });
    expect(watcher.view().keyAlert).toMatchObject({ type: 'conflict', userId: ctx.alice.userId });
    watcher.handle.close();
  });
});
