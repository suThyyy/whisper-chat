/**
 * @jest-environment node
 */
/*
 * wc-e2ee-v1 envelope: round trips, tamper detection on every field, binding to
 * chat/message/recipient, uniform receiver error, nonce/salt uniqueness.
 */
const fs = require('fs');
const path = require('path');

const {
  sec,
  makeDevice,
  makeGroup,
  rosterOf,
  baseMessage,
  clone,
  flipB64,
  getPath,
  setPath,
  resign,
  CHAT_ID,
  MESSAGE_ID,
} = require('./e2ee-helpers');

const recipientOf = (dev) => ({
  userId: dev.userId,
  deviceId: dev.deviceId,
  keyVersion: dev.keyVersion,
  keys: dev.keys,
});

const expectGenericFailure = (fn) => {
  let err;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(sec.E2EEVerificationError);
  expect(err.code).toBe(sec.E2EE_VERIFICATION_FAILED);
  expect(err.message).toBe('E2EE verification failed');
  expect(err.cause).toBeUndefined();
};

describe('direct chat (2 users, sender has 2 devices)', () => {
  const alice1 = makeDevice(1, 1);
  const alice2 = makeDevice(1, 2);
  const bob1 = makeDevice(2, 1);
  const group = { devices: [alice1, alice2, bob1], ...rosterOf([bob1, alice2, alice1]) };
  const env = sec.encryptMessage(baseMessage(alice1, group));
  const wire = sec.serializeEnvelope(env);

  it('is schema-valid, canonical, and wraps for every roster device incl. sender devices', () => {
    expect(() => sec.validateEnvelope(env)).not.toThrow();
    expect(sec.canonicalize(sec.parseStrictJson(wire))).toBe(wire);
    expect(env.wraps.map((w) => w.deviceId).sort()).toEqual(
      [alice1.deviceId, alice2.deviceId, bob1.deviceId].sort()
    );
    expect(env.header.rosterHash).toBe(sec.computeRosterHash(group.roster));
  });

  test.each([
    ['bob1', bob1],
    ['alice2 (sender other device)', alice2],
    ['alice1 (sender itself, history)', alice1],
  ])('%s decrypts', (_n, dev) => {
    const out = sec.decryptMessage(wire, {
      recipient: recipientOf(dev),
      roster: group.roster,
      expectedChatId: CHAT_ID,
      expectedMessageId: MESSAGE_ID,
    });
    expect(out.plaintext).toEqual({ text: 'xin chào 👋' });
    expect(out.header.senderUserId).toBe(alice1.userId);
  });

  it('accepts parsed object and Uint8Array input as well', () => {
    const p = { recipient: recipientOf(bob1), roster: group.roster };
    expect(sec.decryptMessage(clone(env), p).plaintext.text).toBe('xin chào 👋');
    expect(sec.decryptMessage(sec.utf8Encode(wire), p).plaintext.text).toBe('xin chào 👋');
  });

  it('a device outside the roster cannot decrypt', () => {
    const mallory = makeDevice(9, 1);
    expectGenericFailure(() =>
      sec.decryptMessage(wire, { recipient: recipientOf(mallory), roster: group.roster })
    );
  });

  it('wrong local secret for a listed device fails', () => {
    const impostor = { ...recipientOf(bob1), keys: makeDevice(2, 1).keys };
    expectGenericFailure(() =>
      sec.decryptMessage(wire, { recipient: impostor, roster: group.roster })
    );
  });

  it('different trusted roster (server swapped a key) fails', () => {
    const fakeBob = makeDevice(2, 1);
    const roster = [alice1.bundle, alice2.bundle, fakeBob.bundle];
    expectGenericFailure(() =>
      sec.decryptMessage(wire, { recipient: recipientOf(fakeBob), roster })
    );
    expectGenericFailure(() => sec.decryptMessage(wire, { recipient: recipientOf(bob1), roster }));
  });

  it('roster missing a device fails (audience must equal roster)', () => {
    expectGenericFailure(() =>
      sec.decryptMessage(wire, {
        recipient: recipientOf(bob1),
        roster: [alice1.bundle, bob1.bundle],
      })
    );
  });

  it('expectedChatId / expectedMessageId mismatch fails', () => {
    const p = { recipient: recipientOf(bob1), roster: group.roster };
    expectGenericFailure(() =>
      sec.decryptMessage(wire, { ...p, expectedChatId: '30000000-0000-4000-8000-000000000002' })
    );
    expectGenericFailure(() =>
      sec.decryptMessage(wire, { ...p, expectedMessageId: '40000000-0000-4000-8000-000000000009' })
    );
  });
});

describe('group chat 10 users x 3 devices (30 devices, schema max)', () => {
  const group = makeGroup(10, 3);
  const sender = group.devices[7];
  const env = sec.encryptMessage(
    baseMessage(sender, group, { plaintext: { text: 'nhóm 30 thiết bị' } })
  );
  const wire = sec.serializeEnvelope(env);

  it('has 30 recipients and 30 wraps, sorted', () => {
    expect(env.recipients).toHaveLength(30);
    expect(env.wraps).toHaveLength(30);
    expect(() => sec.validateEnvelope(env)).not.toThrow();
  });

  it('every one of the 30 devices decrypts', () => {
    group.devices.forEach((dev) => {
      const out = sec.decryptMessage(wire, { recipient: recipientOf(dev), roster: group.roster });
      expect(out.plaintext.text).toBe('nhóm 30 thiết bị');
    });
  });

  it('31 devices is rejected at the sender', () => {
    const extra = makeDevice(11, 1);
    const roster = [...group.roster, extra.bundle];
    expect(() => sec.encryptMessage(baseMessage(sender, { ...group, roster }))).toThrow(
      sec.E2EEInputError
    );
  });
});

describe('tamper detection (1-byte/1-field changes must fail)', () => {
  const group = makeGroup(3, 2);
  const [sender] = group.devices;
  const target = group.devices[3];
  const env = sec.encryptMessage(baseMessage(sender, group));
  const p = { recipient: recipientOf(target), roster: group.roster };
  const targetIdx = env.wraps.findIndex((w) => w.deviceId === target.deviceId);

  it('baseline decrypts', () => {
    expect(sec.decryptMessage(clone(env), p).plaintext.text).toBe('xin chào 👋');
  });

  const b64Fields = [
    ['payload.ciphertext', ['payload', 'ciphertext'], 0],
    ['payload.ciphertext last byte', ['payload', 'ciphertext'], -1],
    ['payload.tag', ['payload', 'tag'], 0],
    ['payload.nonce', ['payload', 'nonce'], 0],
    ['wrap.salt', ['wraps', 'IDX', 'salt'], 0],
    ['wrap.nonce', ['wraps', 'IDX', 'nonce'], 0],
    ['wrap.ciphertext', ['wraps', 'IDX', 'ciphertext'], 0],
    ['wrap.tag', ['wraps', 'IDX', 'tag'], 0],
    ['signature', ['signature'], 0],
    ['signature last byte', ['signature'], 63],
    ['header.rosterHash', ['header', 'rosterHash'], 0],
  ];

  const resolve = (pathSpec) => pathSpec.map((k) => (k === 'IDX' ? targetIdx : k));

  describe.each([
    ['as-is (signature check)', false],
    ['re-signed by sender (inner GCM/AAD binding)', true],
  ])('%s', (_label, doResign) => {
    const finish = (e) => (doResign ? resign(e, sender) : e);

    test.each(b64Fields.filter(([n]) => !n.startsWith('signature')))(
      'flip %s',
      (_n, pathSpec, byte) => {
        const e = clone(env);
        const pth = resolve(pathSpec);
        const cur = getPath(e, pth);
        const len = sec.fromBase64Url(cur).length;
        setPath(e, pth, flipB64(cur, byte === -1 ? len - 1 : byte));
        expectGenericFailure(() => sec.decryptMessage(finish(e), p));
      }
    );

    test.each([
      ['header.chatId', ['header', 'chatId'], '30000000-0000-4000-8000-000000000002'],
      ['header.messageId', ['header', 'messageId'], '40000000-0000-4000-8000-000000000002'],
      ['header.senderCounter', ['header', 'senderCounter'], '2'],
      ['header.type', ['header', 'type'], 'attachment'],
      ['header.clientSentAt', ['header', 'clientSentAt'], 1794864000001],
      ['header.expiresAt', ['header', 'expiresAt'], 1794867600000],
      [
        'header.rosterRevision.membershipVersion',
        ['header', 'rosterRevision', 'membershipVersion'],
        2,
      ],
      [
        'header.rosterRevision.deviceVersions[0].version',
        ['header', 'rosterRevision', 'deviceVersions', 0, 'version'],
        2,
      ],
      ['recipients[i].keyVersion', ['recipients', 'IDX', 'keyVersion'], 2],
      ['wraps[i].keyVersion', ['wraps', 'IDX', 'keyVersion'], 2],
    ])('change %s', (_n, pathSpec, value) => {
      const e = clone(env);
      setPath(e, resolve(pathSpec), value);
      expectGenericFailure(() => sec.decryptMessage(finish(e), p));
    });

    it('remove another recipient + its wrap', () => {
      const e = clone(env);
      const drop = targetIdx === 0 ? 1 : 0;
      e.recipients.splice(drop, 1);
      e.wraps.splice(drop, 1);
      expectGenericFailure(() => sec.decryptMessage(finish(e), p));
    });

    it('swap two wraps payloads (wrap bound to its recipient context)', () => {
      const e = clone(env);
      const other = targetIdx === 0 ? 1 : 0;
      const fields = ['salt', 'nonce', 'ciphertext', 'tag'];
      fields.forEach((f) => {
        const t = e.wraps[targetIdx][f];
        e.wraps[targetIdx][f] = e.wraps[other][f];
        e.wraps[other][f] = t;
      });
      expectGenericFailure(() => sec.decryptMessage(finish(e), p));
    });

    it('payload from a different message (same chat, same sender) is rejected', () => {
      const env2 = sec.encryptMessage(
        baseMessage(sender, group, {
          messageId: '40000000-0000-4000-8000-0000000000aa',
          plaintext: { text: 'khác' },
        })
      );
      const e = clone(env);
      e.payload = clone(env2.payload);
      expectGenericFailure(() => sec.decryptMessage(finish(e), p));
    });
  });

  test.each(b64Fields.filter(([n]) => n.startsWith('signature')))(
    'flip %s',
    (_n, pathSpec, byte) => {
      const e = clone(env);
      setPath(e, pathSpec, flipB64(getPath(e, pathSpec), byte));
      expectGenericFailure(() => sec.decryptMessage(e, p));
    }
  );

  it('signature by another device of the roster is rejected', () => {
    const e = resign(env, group.devices[1]);
    expectGenericFailure(() => sec.decryptMessage(e, p));
  });

  it('claiming another sender (header.sender*) and re-signing with own key fails', () => {
    const e = clone(env);
    e.header.senderDeviceId = group.devices[1].deviceId;
    expectGenericFailure(() => sec.decryptMessage(resign(e, sender), p));
  });

  test.each([
    [
      'version',
      (e) => {
        e.version = 'wc-e2ee-v2';
      },
    ],
    [
      'suite',
      (e) => {
        e.suite = 'X25519-HKDFSHA256-A128GCM-Ed25519';
      },
    ],
    [
      'unknown top-level field',
      (e) => {
        e.extra = 1;
      },
    ],
    [
      'unknown header field',
      (e) => {
        e.header.extra = 1;
      },
    ],
    [
      'missing signature',
      (e) => {
        delete e.signature;
      },
    ],
    [
      'uppercase uuid',
      (e) => {
        e.header.chatId = `A${e.header.chatId.slice(1)}`;
      },
    ],
    [
      'recipients unsorted',
      (e) => {
        e.recipients.reverse();
        e.wraps.reverse();
      },
    ],
    [
      'duplicate recipient',
      (e) => {
        e.recipients[1] = { ...e.recipients[0] };
        e.wraps[1] = { ...e.wraps[0] };
      },
    ],
    [
      'wrap order differs from recipients',
      (e) => {
        const t = e.wraps[0];
        e.wraps[0] = e.wraps[1];
        e.wraps[1] = t;
      },
    ],
    [
      'base64 padding',
      (e) => {
        e.payload.tag += '==';
      },
    ],
    [
      'base64 standard alphabet',
      (e) => {
        e.signature = `+${e.signature.slice(1)}`;
      },
    ],
    [
      'non-canonical base64 trailing bits',
      (e) => {
        const t = e.payload.tag;
        e.payload.tag = t.slice(0, -1) + 'h';
      },
    ],
    [
      'wrap salt too short',
      (e) => {
        e.wraps[0].salt = e.wraps[0].salt.slice(0, 42);
      },
    ],
    [
      'wrap ciphertext wrong length',
      (e) => {
        e.wraps[0].ciphertext = sec.toBase64Url(new Uint8Array(31));
      },
    ],
    [
      'counter not canonical',
      (e) => {
        e.header.senderCounter = '01';
      },
    ],
    [
      'counter as number',
      (e) => {
        e.header.senderCounter = 1;
      },
    ],
    [
      'float timestamp',
      (e) => {
        e.header.clientSentAt = 1.5;
      },
    ],
    [
      'sender not in recipients',
      (e) => {
        e.header.senderKeyVersion = 7;
      },
    ],
    [
      'payload ciphertext > 16384 chars',
      (e) => {
        e.payload.ciphertext = 'A'.repeat(16388);
      },
    ],
  ])('schema rejects: %s', (_n, mutateFn) => {
    const e = clone(env);
    mutateFn(e);
    expect(() => sec.validateEnvelope(e)).toThrow();
    expectGenericFailure(() => sec.parseEnvelope(e));
    expectGenericFailure(() => sec.decryptMessage(e, p));
  });

  test.each([
    ['duplicate JSON key', (w) => w.replace('{"header":', '{"version":"wc-e2ee-v1","header":')],
    ['trailing garbage', (w) => `${w}x`],
    ['BOM prefix', (w) => `﻿${w}`],
    ['NaN number', (w) => w.replace('"clientSentAt":1794864000000', '"clientSentAt":NaN')],
    ['huge exponent', (w) => w.replace('"clientSentAt":1794864000000', '"clientSentAt":1e400')],
    ['lone surrogate escape', (w) => w.replace('"type":"text"', '"type":"\\ud800"')],
    ['oversized input (> 256 KiB)', (w) => w + ' '.repeat(256 * 1024)],
  ])('strict JSON rejects wire text: %s', (_n, f) => {
    const wire = sec.serializeEnvelope(env);
    const bad = f(wire);
    expect(bad).not.toBe(wire);
    expectGenericFailure(() => sec.decryptMessage(bad, p));
  });

  it('non-canonical but valid whitespace is still accepted (canonical only for signing)', () => {
    const pretty = JSON.stringify(env, null, 2);
    expect(sec.decryptMessage(pretty, p).plaintext.text).toBe('xin chào 👋');
  });

  it('all receiver failures produce the identical error', () => {
    const errors = [];
    const tries = [
      () => sec.decryptMessage('not json', p),
      () => sec.decryptMessage({ ...clone(env), signature: flipB64(env.signature) }, p),
      () =>
        sec.decryptMessage(
          resign(
            { ...clone(env), payload: { ...env.payload, tag: flipB64(env.payload.tag) } },
            sender
          ),
          p
        ),
      () => sec.decryptMessage(clone(env), { ...p, roster: group.roster.slice(1) }),
    ];
    tries.forEach((t) => {
      try {
        t();
      } catch (e) {
        errors.push([e.name, e.code, e.message, Object.keys(e).sort().join(',')]);
      }
    });
    expect(errors).toHaveLength(tries.length);
    errors.forEach((e) => expect(e).toEqual(errors[0]));
  });
});

describe('sender-side validation', () => {
  const group = makeGroup(2, 1);
  const [sender, other] = group.devices;

  test.each([
    ['sender not in roster', (m) => ({ ...m, roster: [other.bundle] })],
    [
      'sender keys do not match roster',
      (m) => ({ ...m, sender: { ...m.sender, keys: makeDevice(1, 1).keys } }),
    ],
    ['bad chatId', (m) => ({ ...m, chatId: 'not-a-uuid' })],
    ['bad type', (m) => ({ ...m, type: 'image' })],
    ['non-object plaintext', (m) => ({ ...m, plaintext: 'hi' })],
    ['plaintext with lone surrogate', (m) => ({ ...m, plaintext: { text: '\ud800' } })],
    ['too large plaintext', (m) => ({ ...m, plaintext: { text: 'a'.repeat(13000) } })],
    [
      'duplicate device in roster',
      (m) => ({ ...m, roster: [...m.roster, { ...other.bundle, keyVersion: 2 }] }),
    ],
    [
      'unknown roster field',
      (m) => ({ ...m, roster: [{ ...other.bundle, extra: 1 }, sender.bundle] }),
    ],
    ['counter with leading zero', (m) => ({ ...m, senderCounter: '007' })],
  ])('%s -> E2EEInputError', (_n, f) => {
    expect(() => sec.encryptMessage(f(baseMessage(sender, group)))).toThrow(sec.E2EEInputError);
  });

  it('bigint counter is encoded as canonical decimal string', () => {
    const env = sec.encryptMessage(baseMessage(sender, group, { senderCounter: 2n ** 70n }));
    expect(env.header.senderCounter).toBe('1180591620717411303424');
  });

  it('low-order (all-zero shared secret) X25519 key in roster is rejected', () => {
    const zeroPub = sec.toBase64Url(new Uint8Array(32)); // u = 0, low order
    const roster = [sender.bundle, { ...other.bundle, x25519Public: zeroPub }];
    expect(() => sec.encryptMessage(baseMessage(sender, { ...group, roster }))).toThrow(
      sec.E2EEInputError
    );
  });

  it('receiver rejects a sender whose roster X25519 key is low-order', () => {
    const env = sec.encryptMessage(baseMessage(sender, group));
    const one = new Uint8Array(32);
    one[0] = 1; // u = 1, low order
    const roster = [{ ...sender.bundle, x25519Public: sec.toBase64Url(one) }, other.bundle];
    expectGenericFailure(() => sec.decryptMessage(env, { recipient: recipientOf(other), roster }));
  });
});

describe('randomness', () => {
  const group = makeGroup(1, 2);
  const [sender] = group.devices;

  it('1000 encryptions: no repeated payload nonce, wrap nonce, salt or wrapped key', () => {
    const seen = new Set();
    let count = 0;
    const add = (v) => {
      seen.add(v);
      count += 1;
    };
    for (let i = 0; i < 1000; i += 1) {
      const env = sec.encryptMessage(baseMessage(sender, group));
      add(`p:${env.payload.nonce}`);
      env.wraps.forEach((w) => {
        add(`n:${w.nonce}`);
        add(`s:${w.salt}`);
        add(`c:${w.ciphertext}`);
      });
    }
    expect(seen.size).toBe(count);
  });

  it('same plaintext encrypts to different ciphertexts (fresh CK + nonce)', () => {
    const a = sec.encryptMessage(baseMessage(sender, group));
    const b = sec.encryptMessage(baseMessage(sender, group));
    expect(a.payload.ciphertext).not.toBe(b.payload.ciphertext);
  });

  it('device key generation draws X25519 and Ed25519 secrets independently', () => {
    const k = sec.generateDeviceKeys();
    expect(Buffer.from(k.x25519SecretKey).equals(Buffer.from(k.ed25519Seed))).toBe(false);
    const restored = sec.importDeviceSecrets(sec.exportDeviceSecrets(k));
    expect(Buffer.from(restored.ed25519PublicKey)).toEqual(Buffer.from(k.ed25519PublicKey));
    expect(Buffer.from(restored.x25519PublicKey)).toEqual(Buffer.from(k.x25519PublicKey));
  });
});

describe('product source hygiene', () => {
  const dir = path.join(__dirname, '../../src/security');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
  test.each(files)('%s uses no Node-only APIs or Math.random', (f) => {
    const src = fs
      .readFileSync(path.join(dir, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(src).not.toMatch(/\bBuffer\b/);
    expect(src).not.toMatch(/require\(['"](node:)?crypto['"]\)|from ['"](node:)?crypto['"]/);
    expect(src).not.toMatch(/Math\.random/);
    expect(src).not.toMatch(/console\./);
  });
});

describe('contract fixtures', () => {
  const fx = (n) =>
    JSON.parse(fs.readFileSync(path.join(__dirname, '../../contracts/fixtures', n), 'utf8'));
  test.each(['message-text-group.valid.json', 'message-expiry.valid.json'])(
    '%s schema-valid',
    (n) => {
      expect(() => sec.validateEnvelope(fx(n))).not.toThrow();
    }
  );
  it('message-wrap.invalid-key-length.json rejected', () => {
    expect(() => sec.validateEnvelope(fx('message-wrap.invalid-key-length.json'))).toThrow();
  });
  it('recall fixtures', () => {
    expect(() => sec.validateRecallControl(fx('recall.valid.json'))).not.toThrow();
    expect(() => sec.validateRecallControl(fx('recall.invalid-extra-field.json'))).toThrow();
  });
  it('fixture signatures are fake, so crypto verification must fail', () => {
    const env = fx('message-text-group.valid.json');
    expect(sec.verifyEnvelopeSignature(env, sec.toBase64Url(new Uint8Array(32).fill(7)))).toBe(
      false
    );
  });
});
