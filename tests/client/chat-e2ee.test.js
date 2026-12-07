jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

const helpers = require('../security/e2ee-helpers');
const { signDeviceBundle } = require('../../src/platform/security/authSigning');
const { createL2ChatRuntime } = require('../../src/realtime/l2ChatRuntime');
const { parseRosterResponse, parseRosterRevision } = require('../../src/services/l2Chats');
const {
  ITEM_STATUS,
  RECALLED_TEXT,
  UNVERIFIED_TEXT,
  toGiftedMessage,
  createHistoryPager,
} = require('../../src/services/chatTimeline');
const {
  parseMessageResource,
  verifyRecalledMessage,
} = require('../../src/api/messagesApi');
const { createSenderCounter } = require('../../src/services/chatMessageService');
const { CHAT_ID, createMemoryStorage, sec } = require('./helpers/fixtures');
const { createFakeGateway, inertTimers, sessionFor, stubIo } = require('./helpers/fakeGateway');

const SECRET = 'Xin chào Bình — bí mật 7f3a';

const setup = () => {
  const group = helpers.makeGroup(2, 1);
  const [alice, bob] = group.devices;
  const chat = { createdAt: 1794864000000, id: CHAT_ID, membershipRevision: 1, name: null, type: 'direct' };
  const gateway = createFakeGateway({ chat, chatId: CHAT_ID, devices: group.devices });
  let uuidCounter = 0;
  const makeRuntime = (device, storage = createMemoryStorage()) => ({
    runtime: createL2ChatRuntime({
      fetchImpl: gateway.fetchImpl,
      io: stubIo(),
      now: () => 1794864000000 + uuidCounter,
      randomUuid: () => {
        uuidCounter += 1;
        return helpers.uuid('50000000', uuidCounter);
      },
      session: sessionFor(device),
      storage,
      timers: inertTimers,
    }),
    storage,
  });
  const a = makeRuntime(alice);
  const b = makeRuntime(bob);

  return { a, alice, b, bob, gateway, group };
};

/** Subscribe to a chat and return a getter for the latest snapshot. */
const watch = async (runtime, chatId = CHAT_ID) => {
  let latest = null;
  const handle = runtime.openChat(chatId, (view) => {
    latest = view;
  });
  await handle.ready;

  return { handle, view: () => latest };
};

const flushAsync = () => new Promise((resolve) => setImmediate(resolve));

describe('E2EE chat runtime (Lát 2)', () => {
  let logSpies;

  beforeEach(() => {
    logSpies = ['log', 'info', 'warn', 'error', 'debug'].map((name) =>
      jest.spyOn(console, name).mockImplementation(() => {})
    );
  });

  afterEach(() => {
    // Nothing on the receive/send path may log plaintext (or anything else).
    logSpies.forEach((spy) => {
      spy.mock.calls.forEach((call) => expect(JSON.stringify(call)).not.toContain('bí mật'));
      spy.mockRestore();
    });
  });

  it('sends an encrypted envelope and the peer shows the verified text', async () => {
    const { a, b, gateway, alice } = setup();
    const messageId = await a.runtime.sendText(CHAT_ID, SECRET);
    await a.runtime.flushOutbox();

    const stored = gateway.findMessage(messageId);
    expect(stored).toBeTruthy();
    expect(JSON.stringify(stored.envelope)).not.toContain('Xin chào');

    const watcher = await watch(b.runtime);
    await b.runtime.handleInboxEvent({
      chatId: CHAT_ID,
      cursor: '1',
      eventId: helpers.uuid('60000000', 1),
      kind: 'message',
      objectId: messageId,
      revision: 0,
    });
    await flushAsync();

    const items = watcher.view().items.filter((item) => item.messageId === messageId);
    expect(items).toHaveLength(1);
    expect(items[0].status).toBe(ITEM_STATUS.VERIFIED);
    expect(items[0].senderUserId).toBe(alice.userId);

    const gifted = toGiftedMessage(items[0], { myUserId: 'someone-else' });
    expect(gifted.text).toBe(SECRET);
    expect(gifted.user._id).toBe(alice.userId);
    expect(gifted.unverified).toBeUndefined();
    watcher.handle.close();
  });

  it('never stores plaintext in AsyncStorage (outbox sealed, nothing else written in clear)', async () => {
    const { a, gateway } = setup();
    gateway.state.nextSendError = { code: 'SERVICE_UNAVAILABLE', status: 503 };
    await a.runtime.sendText(CHAT_ID, SECRET);
    await a.runtime.flushOutbox().catch(() => {});

    const values = [...a.storage._data.values()].join('\n');
    expect(a.storage._data.size).toBeGreaterThan(0);
    expect(values).not.toContain('Xin chào');
    expect(values).not.toContain(sec.toBase64Url(sec.utf8Encode(SECRET)));
  });

  it('a 1-byte change to the ciphertext shows "Không xác thực được tin nhắn" and no content', async () => {
    const { a, b, gateway } = setup();
    const messageId = await a.runtime.sendText(CHAT_ID, SECRET);
    await a.runtime.flushOutbox();

    const stored = gateway.findMessage(messageId);
    stored.envelope = JSON.parse(JSON.stringify(stored.envelope));
    stored.envelope.payload.ciphertext = helpers.flipB64(stored.envelope.payload.ciphertext, 0, 0);

    const watcher = await watch(b.runtime);
    const items = watcher.view().items;
    expect(items).toHaveLength(1);
    expect(items[0].status).toBe(ITEM_STATUS.UNVERIFIED);
    expect(items[0].text).toBeNull();

    const gifted = toGiftedMessage(items[0]);
    expect(gifted.text).toBe(UNVERIFIED_TEXT);
    expect(gifted.unverified).toBe(true);
    expect(JSON.stringify(watcher.view())).not.toContain('Xin chào');
    watcher.handle.close();
  });

  it.each([
    ['signature', (env) => ({ ...env, signature: helpers.flipB64(env.signature, 3, 1) })],
    ['GCM tag', (env) => ({ ...env, payload: { ...env.payload, tag: helpers.flipB64(env.payload.tag, 0, 0) } })],
    ['schema (unknown field)', (env) => ({ ...env, extra: 1 })],
    ['signed header field', (env) => ({ ...env, header: { ...env.header, clientSentAt: env.header.clientSentAt + 1 } })],
  ])('tampered %s is shown as unverified via the live event path', async (_label, mutate) => {
    const { a, b, gateway } = setup();
    const messageId = await a.runtime.sendText(CHAT_ID, SECRET);
    await a.runtime.flushOutbox();
    const stored = gateway.findMessage(messageId);
    stored.envelope = mutate(JSON.parse(JSON.stringify(stored.envelope)));

    await b.runtime.handleInboxEvent({ chatId: CHAT_ID, kind: 'message', objectId: messageId });
    const watcher = await watch(b.runtime);
    const item = watcher.view().items.find((candidate) => candidate.messageId === messageId);

    expect(item.status).toBe(ITEM_STATUS.UNVERIFIED);
    expect(toGiftedMessage(item).text).toBe(UNVERIFIED_TEXT);
    watcher.handle.close();
  });

  describe('recall', () => {
    const recallSetup = async () => {
      const ctx = setup();
      const messageId = await ctx.a.runtime.sendText(CHAT_ID, SECRET);
      await ctx.a.runtime.flushOutbox();
      const watcher = await watch(ctx.b.runtime);
      expect(watcher.view().items[0].status).toBe(ITEM_STATUS.VERIFIED);

      const recallWith = async (control) => {
        const stored = ctx.gateway.findMessage(messageId);
        stored.recallControl = control;
        stored.recalledAt = stored.createdAt + 1000;
        await ctx.b.runtime.handleInboxEvent({ chatId: CHAT_ID, kind: 'recall', objectId: messageId });

        return watcher.view().items.find((item) => item.messageId === messageId);
      };

      return { ...ctx, messageId, recallWith, watcher };
    };

    const controlFor = (actor, { chatId = CHAT_ID, messageId, signer } = {}) =>
      sec.createRecallControl({
        actor: {
          deviceId: actor.deviceId,
          keyVersion: actor.keyVersion,
          keys: (signer || actor).keys,
          userId: actor.userId,
        },
        chatId,
        controlId: helpers.uuid('70000000', 1),
        issuedAt: 1794864005000,
        messageId,
      });

    it('a control claiming the sender but signed with another key does not recall', async () => {
      const { alice, bob, messageId, recallWith } = await recallSetup();
      const item = await recallWith(controlFor(alice, { messageId, signer: bob }));

      expect(item.status).toBe(ITEM_STATUS.VERIFIED);
      expect(toGiftedMessage(item).text).toBe(SECRET);
    });

    it('a validly signed control from someone other than the original sender does not recall', async () => {
      const { bob, messageId, recallWith } = await recallSetup();
      const item = await recallWith(controlFor(bob, { messageId }));

      expect(item.status).toBe(ITEM_STATUS.VERIFIED);
    });

    it('a control signed for another message id does not recall', async () => {
      const { alice, messageId, recallWith } = await recallSetup();
      const item = await recallWith(controlFor(alice, { messageId: helpers.uuid('40000000', 99) }));

      expect(item.status).toBe(ITEM_STATUS.VERIFIED);
    });

    it('the original sender\'s signed control recalls and drops the plaintext', async () => {
      const { alice, messageId, recallWith, watcher } = await recallSetup();
      const item = await recallWith(controlFor(alice, { messageId }));

      expect(item.status).toBe(ITEM_STATUS.RECALLED);
      expect(item.text).toBeNull();
      expect(toGiftedMessage(item).text).toBe(RECALLED_TEXT);
      expect(JSON.stringify(watcher.view())).not.toContain('Xin chào');
    });
  });

  it('history pages (<=50) have no duplicates and no gaps, also with live events in between', async () => {
    const { a, b } = setup();
    const ids = [];

    for (let index = 0; index < 120; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      ids.push(await a.runtime.sendText(CHAT_ID, `tin ${index}`));
    }
    await a.runtime.flushOutbox();

    const watcher = await watch(b.runtime);
    expect(watcher.view().items).toHaveLength(50);

    // A live event for a message already on screen must not duplicate it.
    await b.runtime.handleInboxEvent({ chatId: CHAT_ID, kind: 'message', objectId: ids[119] });
    // Two concurrent scrolls share one request.
    const [first, second] = await Promise.all([watcher.handle.loadOlder(), watcher.handle.loadOlder()]);
    expect(first).toBe(50);
    expect(second).toBe(50); // same shared run, not a second page
    await watcher.handle.loadOlder();
    expect(watcher.view().hasMore).toBe(false);
    expect(await watcher.handle.loadOlder()).toBe(0);

    const items = watcher.view().items;
    const seqs = items.map((item) => Number(item.seq));
    expect(items).toHaveLength(120);
    expect(new Set(items.map((item) => item.messageId)).size).toBe(120);
    expect(seqs).toEqual(Array.from({ length: 120 }, (_, i) => 120 - i));
    expect(items.every((item) => item.status === ITEM_STATUS.VERIFIED)).toBe(true);
    expect(items[119].text).toBe('tin 0');
    watcher.handle.close();
  });

  it('re-encrypts for the new roster after ROSTER_CHANGED (same messageId)', async () => {
    const { a, b, gateway } = setup();
    // The membership changes after the sender fetched the roster but before the server commits.
    gateway.state.beforeSend = () => {
      gateway.state.membershipRevision += 1;
    };
    const messageId = await a.runtime.sendText(CHAT_ID, SECRET);
    await a.runtime.flushOutbox();

    const stored = gateway.findMessage(messageId);
    expect(stored).toBeTruthy();
    expect(stored.envelope.header.rosterRevision.membershipVersion).toBe(2);

    const watcher = await watch(b.runtime);
    expect(toGiftedMessage(watcher.view().items[0]).text).toBe(SECRET);
    watcher.handle.close();
  });

  it.each([
    ['missing', null],
    ['with an extra field', (rev) => ({ ...rev, extra: 1 })],
    ['for another membership version', (rev) => ({ ...rev, membershipVersion: rev.membershipVersion + 1 })],
    ['with unsorted deviceVersions', (rev) => ({ ...rev, deviceVersions: [...rev.deviceVersions].reverse() })],
    ['with a renamed field (plan wording, not the envelope one)', (rev) => ({
      membershipVersion: rev.membershipVersion,
      userDeviceVersions: rev.deviceVersions.map(({ userId, version }) => ({ uid: userId, version })),
    })],
  ])('refuses to send when Roster.rosterRevision is %s', async (_label, mutate) => {
    const { a, gateway } = setup();
    const current = {
      deviceVersions: gateway.state.deviceVersions,
      membershipVersion: gateway.state.membershipRevision,
    };
    gateway.state.rosterRevisionOverride = mutate === null ? null : mutate(current);

    await expect(a.runtime.sendText(CHAT_ID, SECRET)).rejects.toMatchObject({
      code: 'ROSTER_REVISION_UNAVAILABLE',
    });
    expect(gateway.state.messages).toHaveLength(0);
  });

  it('copies Roster.rosterRevision verbatim into the signed envelope header', async () => {
    const { a, gateway } = setup();
    const messageId = await a.runtime.sendText(CHAT_ID, SECRET);
    await a.runtime.flushOutbox();

    expect(gateway.findMessage(messageId).envelope.header.rosterRevision).toEqual({
      deviceVersions: gateway.state.deviceVersions,
      membershipVersion: gateway.state.membershipRevision,
    });
  });

  it('refuses a roster whose pinned device key changed (TRUST_CONFLICT)', async () => {
    const { a, gateway, bob } = setup();
    await a.runtime.sendText(CHAT_ID, 'first');
    const swapped = sec.generateDeviceKeys();
    const signedSwap = signDeviceBundle({
      deviceId: bob.deviceId,
      keyVersion: bob.keyVersion,
      keys: swapped,
    });
    gateway.state.rosterDevices = gateway.state.rosterDevices.map((device) =>
      device.deviceId === bob.deviceId
        ? {
            ...device,
            bundleSignature: signedSwap.bundleSignature,
            ed25519Public: signedSwap.ed25519Public,
            x25519Public: signedSwap.x25519Public,
          }
        : device
    );

    await expect(a.runtime.sendText(CHAT_ID, SECRET)).rejects.toMatchObject({ code: 'TRUST_CONFLICT' });
  });
});

describe('messagesApi RecalledMessage handling', () => {
  const group = helpers.makeGroup(2, 1);
  const [alice, bob] = group.devices;
  const messageId = helpers.uuid('40000000', 5);
  const control = sec.createRecallControl({
    actor: { deviceId: alice.deviceId, keyVersion: 1, keys: alice.keys, userId: alice.userId },
    chatId: CHAT_ID,
    controlId: helpers.uuid('70000000', 2),
    issuedAt: 1794864005000,
    messageId,
  });
  const resource = { createdAt: 1, recallControl: control, recalledAt: 2, seq: '3' };
  const keyOf = (device) => () => device.bundle.ed25519Public;

  it('classifies StoredMessage and RecalledMessage and rejects other shapes', () => {
    expect(parseMessageResource(resource).kind).toBe('recalled');
    expect(parseMessageResource({ createdAt: 1, envelope: {}, seq: '1' }).kind).toBe('message');
    expect(() => parseMessageResource({ ...resource, envelope: {} })).toThrow('Unexpected message resource');
    expect(() => parseMessageResource({ createdAt: 1, seq: '0', envelope: {} })).toThrow();
  });

  it('verifies the control against the original sender and the message binding', () => {
    const parsed = parseMessageResource(resource);
    const base = { chatId: CHAT_ID, messageId, originalSenderUserId: alice.userId };

    expect(verifyRecalledMessage(parsed, { ...base, resolveActorKey: keyOf(alice) })).toMatchObject({
      messageId,
    });
    expect(() => verifyRecalledMessage(parsed, { ...base, resolveActorKey: keyOf(bob) })).toThrow(
      sec.E2EEVerificationError
    );
    expect(() =>
      verifyRecalledMessage(parsed, { ...base, originalSenderUserId: bob.userId, resolveActorKey: keyOf(alice) })
    ).toThrow(sec.E2EEVerificationError);
    expect(() =>
      verifyRecalledMessage(parsed, { ...base, chatId: helpers.uuid('30000000', 9), resolveActorKey: keyOf(alice) })
    ).toThrow(sec.E2EEVerificationError);
    expect(() => verifyRecalledMessage(parsed, { ...base, resolveActorKey: () => null })).toThrow(
      sec.E2EEVerificationError
    );
  });
});

describe('history pager', () => {
  it('follows nextCursor, caps the page at 50 and stops after the last page', async () => {
    const calls = [];
    const pages = {
      '': { items: [{ seq: '3' }, { seq: '2' }], nextCursor: '2' },
      2: { items: [{ seq: '1' }], nextCursor: null },
    };
    const pager = createHistoryPager({
      chatId: CHAT_ID,
      listMessages: async ({ cursor, limit }) => {
        calls.push({ cursor, limit });
        return { data: pages[cursor || ''] };
      },
      pageSize: 500,
    });

    expect((await pager.loadOlder()).map((m) => m.seq)).toEqual(['3', '2']);
    expect((await pager.loadOlder()).map((m) => m.seq)).toEqual(['1']);
    expect(await pager.loadOlder()).toEqual([]);
    expect(calls).toEqual([
      { cursor: undefined, limit: 50 },
      { cursor: '2', limit: 50 },
    ]);
  });
});

describe('roster adapter and sender counter', () => {
  it('rejects a roster whose rosterHash does not match its devices', () => {
    const group = helpers.makeGroup(2, 1);
    const devices = group.devices.map((device) => ({
      ...device.bundle,
      bundleSignature: signDeviceBundle({
        deviceId: device.deviceId,
        keyVersion: device.keyVersion,
        keys: device.keys,
      }).bundleSignature,
    }));
    const body = {
      chatId: CHAT_ID,
      devices,
      membershipRevision: 1,
      rosterHash: sec.computeRosterHash(group.roster),
      rosterRevision: group.rosterRevision,
    };

    expect(parseRosterResponse(body, CHAT_ID).devices).toHaveLength(2);
    expect(parseRosterResponse(body, CHAT_ID).rosterRevision).toEqual(group.rosterRevision);
    expect(() => parseRosterResponse({ ...body, rosterHash: 'A'.repeat(43) }, CHAT_ID)).toThrow(
      expect.objectContaining({ code: 'ROSTER_INVALID' })
    );
    expect(() => parseRosterResponse(body, helpers.uuid('30000000', 2))).toThrow(
      expect.objectContaining({ code: 'ROSTER_INVALID' })
    );
  });

  it('parses the contract fixture contracts/fixtures/roster.valid.json', () => {
    // Contract fixtures carry a placeholder bundleSignature; signature verification has its own tests.
    const fixture = require('../../contracts/fixtures/roster.valid.json');
    const parsed = parseRosterResponse(fixture, fixture.chatId, { verifySignatures: false });

    expect(parsed.rosterRevision).toEqual(fixture.rosterRevision);
    expect(parsed.devices[0]).not.toHaveProperty('bundleSignature');

    const missing = require('../../contracts/fixtures/roster.invalid-missing-revision.json');
    expect(parseRosterResponse(missing, missing.chatId, { verifySignatures: false }).rosterRevision).toBeNull();
  });

  it('drops a rosterRevision that leaves out a member owning a roster device', () => {
    const group = helpers.makeGroup(2, 1);
    const revision = {
      ...group.rosterRevision,
      deviceVersions: group.rosterRevision.deviceVersions.slice(0, 1),
    };

    expect(
      parseRosterRevision(revision, { devices: group.roster, membershipRevision: 1 })
    ).toBeNull();
    expect(
      parseRosterRevision(group.rosterRevision, { devices: group.roster, membershipRevision: 1 })
    ).toEqual(group.rosterRevision);
  });

  it('allocates strictly increasing counters that survive a restart', async () => {
    const storage = createMemoryStorage();
    let clock = 1000;
    const make = () =>
      createSenderCounter({
        getDeviceContext: async () => ({ deviceId: 'd', uid: 'u' }),
        now: () => clock,
        storage,
      });
    const first = make();
    const values = await Promise.all([first.next(), first.next(), first.next()]);
    clock = 500; // clock went backwards
    values.push(await make().next());

    const asBig = values.map(BigInt);
    asBig.slice(1).forEach((value, index) => expect(value > asBig[index]).toBe(true));
    expect(values[0]).toBe('1000000');
  });
});
