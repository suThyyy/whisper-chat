/**
 * @jest-environment node
 */
/*
 * Golden wc-e2ee-v1 vectors -> tests/security/vectors.json (reused by the server
 * crypto-verification tests and by the Hermes on-device check).
 *
 * The product code is driven by a deterministic RNG (test-only option) so outputs are fixed.
 * Regenerate after an intentional protocol change:   WC_WRITE_VECTORS=1 npx jest tests/security/e2ee-golden
 * Then every value in the file is re-derived INDEPENDENTLY with node:crypto + the RFC 8785
 * reference oracle (tests/security/vectors/jcs-reference.js), not with src/security.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { canonicalize: oracleJcs } = require('./vectors/jcs-reference');
const {
  sec,
  deterministicRandom,
  makeDevice,
  rosterOf,
  baseMessage,
  clone,
  flipB64,
  resign,
} = require('./e2ee-helpers');
const prim = require('../../src/security/primitives');

const VECTORS_PATH = path.join(__dirname, 'vectors.json');
const hex = (b) => Buffer.from(b).toString('hex');
const b64 = (b) => Buffer.from(b).toString('base64url');
const unb64 = (s) => Buffer.from(s, 'base64url');

// ------------------------------------------------------------------ generation (product code)

const deviceVector = (d) => ({
  userId: d.userId,
  deviceId: d.deviceId,
  keyVersion: d.keyVersion,
  x25519SecretKey: sec.toBase64Url(d.keys.x25519SecretKey),
  ed25519Seed: sec.toBase64Url(d.keys.ed25519Seed),
  bundle: d.bundle,
  fingerprint: sec.deviceFingerprint(d.bundle),
});

function messageVector(id, sender, devices, roster, msg, seedLabel) {
  const rng = deterministicRandom(seedLabel);
  const env = sec.encryptMessage(msg, { randomBytes: rng });
  const [ck, payloadNonce, ...rest] = rng.draws;
  const aad = sec.buildContentAad(env);
  const wraps = env.recipients.map((r, i) => {
    const recipient = roster.find((b) => b.userId === r.userId && b.deviceId === r.deviceId);
    const z = prim.x25519SharedSecret(
      sender.keys.x25519SecretKey,
      sec.fromBase64Url(recipient.x25519Public)
    );
    const context = sec.buildWrapContext(env.header, r);
    const info = sec.buildWrapInfo(context);
    const salt = rest[2 * i];
    const kw = prim.hkdfSha256(z, salt, info, 32);
    return {
      recipient: r,
      sharedSecretHex: hex(z),
      saltHex: hex(salt),
      wrapNonceHex: hex(rest[2 * i + 1]),
      contextJcs: sec.canonicalize(context),
      infoHex: hex(info),
      wrapKeyHex: hex(kw),
      wrapAadJcs: Buffer.from(sec.buildWrapAad(aad, context)).toString('utf8'),
    };
  });
  return {
    id,
    seedLabel,
    input: {
      ...msg,
      sender: undefined,
      senderDevice: {
        userId: sender.userId,
        deviceId: sender.deviceId,
        keyVersion: sender.keyVersion,
      },
    },
    plaintextJcs: sec.canonicalize(msg.plaintext),
    contentKeyHex: hex(ck),
    payloadNonceHex: hex(payloadNonce),
    rosterJcs: sec.canonicalize(sec.normalizeRoster(roster)),
    rosterHash: env.header.rosterHash,
    contentAadJcs: Buffer.from(aad).toString('utf8'),
    contentAadSha256: sec.toBase64Url(prim.sha256Bytes(aad)),
    wraps,
    signingInputHex: hex(sec.envelopeSigningBytes(env)),
    envelope: env,
    envelopeJcs: sec.serializeEnvelope(env),
    envelopeHash: sec.computeEnvelopeHash(env),
    decryptableBy: devices.map((d) => ({
      userId: d.userId,
      deviceId: d.deviceId,
      keyVersion: d.keyVersion,
    })),
  };
}

function buildVectors() {
  const keyRng = { randomBytes: deterministicRandom('wc-e2ee-v1/golden/device-keys') };
  const alice1 = makeDevice(1, 1, keyRng);
  const alice2 = makeDevice(1, 2, keyRng);
  const bob1 = makeDevice(2, 1, keyRng);
  const carol1 = makeDevice(3, 1, keyRng);
  const outsider = makeDevice(9, 1, keyRng);

  const direct = { devices: [alice1, alice2, bob1], ...rosterOf([alice1, alice2, bob1]) };
  const groupDevs = [alice1, alice2, bob1, carol1];
  const group = { devices: groupDevs, ...rosterOf(groupDevs) };

  const directMsg = baseMessage(alice1, direct, { plaintext: { text: 'Xin chào Bob 👋' } });
  const fileRng = deterministicRandom('wc-e2ee-v1/golden/file');
  const fileIds = {
    chatId: '30000000-0000-4000-8000-000000000002',
    messageId: '40000000-0000-4000-8000-000000000002',
    attachmentId: '60000000-0000-4000-8000-000000000001',
  };
  const filePlain = sec.utf8Encode('WhisperChat attachment bytes\n');
  const file = sec.encryptFile(filePlain, fileIds, { randomBytes: fileRng });
  const attachmentMsg = baseMessage(bob1, group, {
    chatId: fileIds.chatId,
    messageId: fileIds.messageId,
    senderCounter: '18446744073709551617',
    type: 'attachment',
    clientSentAt: 1794864060000,
    expiresAt: 1794867660000,
    plaintext: sec.makeAttachmentPlaintext({
      attachmentId: fileIds.attachmentId,
      fileKey: file.fileKey,
      ciphertextHash: file.ciphertextHash,
      size: file.size,
      filename: 'ghi-chú.txt',
      mime: 'text/plain',
    }),
  });

  const directVec = messageVector(
    'direct-text',
    alice1,
    direct.devices,
    direct.roster,
    directMsg,
    'wc-e2ee-v1/golden/direct-text'
  );
  const groupVec = messageVector(
    'group-attachment',
    bob1,
    groupDevs,
    group.roster,
    attachmentMsg,
    'wc-e2ee-v1/golden/group-attachment'
  );

  const env = directVec.envelope;
  const negative = [
    [
      'payload-tag-flipped',
      'signature',
      { ...clone(env), payload: { ...env.payload, tag: flipB64(env.payload.tag) } },
    ],
    ['signature-flipped', 'signature', { ...clone(env), signature: flipB64(env.signature, 10, 2) }],
    [
      'chat-id-changed',
      'signature',
      { ...clone(env), header: { ...env.header, chatId: '30000000-0000-4000-8000-0000000000ff' } },
    ],
    [
      'recipient-removed-resigned',
      'decrypt',
      resign(
        {
          ...clone(env),
          recipients: env.recipients.filter((_, i) => i !== 1),
          wraps: env.wraps.filter((_, i) => i !== 1),
        },
        alice1
      ),
    ],
    [
      'payload-ciphertext-flipped-resigned',
      'decrypt',
      resign(
        { ...clone(env), payload: { ...env.payload, ciphertext: flipB64(env.payload.ciphertext) } },
        alice1
      ),
    ],
    ['signed-by-other-device', 'signature', resign(env, alice2)],
    ['unknown-field', 'schema', { ...clone(env), extra: true }],
    [
      'wrap-salt-short',
      'schema',
      {
        ...clone(env),
        wraps: env.wraps.map((w, i) => (i === 0 ? { ...w, salt: w.salt.slice(0, 42) } : w)),
      },
    ],
  ].map(([id, layer, e]) => ({ id, rejectedAt: layer, envelopeJcs: oracleJcs(e) }));

  const recall = sec.createRecallControl({
    actor: { userId: alice1.userId, deviceId: alice1.deviceId, keyVersion: 1, keys: alice1.keys },
    chatId: directMsg.chatId,
    messageId: directMsg.messageId,
    controlId: '50000000-0000-4000-8000-000000000001',
    issuedAt: 1794864300000,
  });

  return {
    name: 'wc-e2ee-v1 golden vectors',
    protocol: sec.VERSION,
    suite: sec.SUITE,
    source: [
      'docs/plan/02-final-plan.md#5-protocol-e2ee-wc-e2ee-v1',
      'contracts/e2ee-envelope.schema.json',
    ],
    notes: [
      'Generated by tests/security/e2ee-golden.test.js from src/security with a deterministic TEST-ONLY RNG:',
      'draw_i = SHA-256(UTF8(seedLabel) || 0x00 || uint32be(counter)), truncated per request; counter is global per seedLabel.',
      'Message draw order: contentKey(32), payloadNonce(12), then per recipient in sorted order: salt(32), wrapNonce(12).',
      'Device keys draw order per device: x25519SecretKey(32), ed25519Seed(32). Never use these keys outside tests.',
      'Byte fields ending in Hex are lowercase hex; protocol fields are base64url without padding; *Jcs are exact RFC 8785 UTF-8 texts.',
      'negative[].rejectedAt: first layer that MUST reject (schema -> signature -> decrypt). Server MUST reject schema+signature cases.',
    ],
    devices: [alice1, alice2, bob1, carol1, outsider].map(deviceVector),
    messages: [directVec, groupVec],
    file: {
      ids: fileIds,
      seedLabel: 'wc-e2ee-v1/golden/file',
      plaintextHex: hex(filePlain),
      fileKey: file.fileKey,
      nonceHex: hex(fileRng.draws[1]),
      aadJcs: Buffer.from(sec.buildFileAad(fileIds)).toString('utf8'),
      blobHex: hex(file.blob),
      ciphertextHash: file.ciphertextHash,
    },
    recall: { control: recall, signingInputHex: hex(sec.controlSigningBytes(recall)) },
    safetyNumbers: [
      {
        userA: { userId: alice1.userId, bundles: [alice2.bundle, alice1.bundle] },
        userB: { userId: bob1.userId, bundles: [bob1.bundle] },
        value: sec.safetyNumber(
          { userId: alice1.userId, bundles: [alice2.bundle, alice1.bundle] },
          { userId: bob1.userId, bundles: [bob1.bundle] }
        ),
      },
    ],
    negative,
  };
}

// ------------------------------------------------------------------ tests

const built = JSON.parse(JSON.stringify(buildVectors()));
if (process.env.WC_WRITE_VECTORS === '1') {
  fs.writeFileSync(VECTORS_PATH, `${JSON.stringify(built, null, 2)}\n`);
}
const V = JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8'));

describe('vectors.json is reproducible from src/security', () => {
  it('product output equals committed golden file', () => {
    expect(built).toEqual(V);
  });
});

// node:crypto key helpers
const X_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X_SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const E_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const nodeX25519 = (secret, pub) =>
  crypto.diffieHellman({
    privateKey: crypto.createPrivateKey({
      key: Buffer.concat([X_PKCS8, secret]),
      format: 'der',
      type: 'pkcs8',
    }),
    publicKey: crypto.createPublicKey({
      key: Buffer.concat([X_SPKI, pub]),
      format: 'der',
      type: 'spki',
    }),
  });
const nodeVerify = (msg, pub, sig) =>
  crypto.verify(
    null,
    msg,
    crypto.createPublicKey({ key: Buffer.concat([E_SPKI, pub]), format: 'der', type: 'spki' }),
    sig
  );
const nodeGcmOpen = (key, iv, ct, tag, aad) => {
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  d.setAAD(aad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
};
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const domain = (d, value) =>
  Buffer.concat([Buffer.from(d, 'utf8'), Buffer.from([0]), Buffer.from(oracleJcs(value), 'utf8')]);
const devById = (ref) =>
  V.devices.find((d) => d.userId === ref.userId && d.deviceId === ref.deviceId);

describe('independent re-derivation with node:crypto + JCS oracle', () => {
  test.each(V.messages.map((m) => [m.id, m]))('%s', (_id, m) => {
    const env = m.envelope;
    const { signature, ...unsigned } = env;
    expect(oracleJcs(env)).toBe(m.envelopeJcs);
    expect(b64(sha256(Buffer.from(m.envelopeJcs, 'utf8')))).toBe(m.envelopeHash);

    // roster hash
    const roster = JSON.parse(m.rosterJcs);
    expect(oracleJcs(roster)).toBe(m.rosterJcs);
    expect(b64(sha256(Buffer.from(m.rosterJcs, 'utf8')))).toBe(env.header.rosterHash);

    // signature
    const sender = devById({
      userId: env.header.senderUserId,
      deviceId: env.header.senderDeviceId,
    });
    const signingInput = domain('whisperchat/envelope/v1', unsigned);
    expect(signingInput.toString('hex')).toBe(m.signingInputHex);
    expect(nodeVerify(signingInput, unb64(sender.bundle.ed25519Public), unb64(signature))).toBe(
      true
    );

    // AAD
    const aadText = oracleJcs({
      domain: 'whisperchat/content/v1',
      version: env.version,
      suite: env.suite,
      header: env.header,
      recipients: env.recipients,
    });
    expect(aadText).toBe(m.contentAadJcs);
    const aad = Buffer.from(aadText, 'utf8');

    // every wrap -> CK -> payload
    env.recipients.forEach((r, i) => {
      const w = env.wraps[i];
      const wv = m.wraps[i];
      const dev = devById(r);
      const z = nodeX25519(unb64(dev.x25519SecretKey), unb64(sender.bundle.x25519Public));
      expect(z.toString('hex')).toBe(wv.sharedSecretHex);
      // symmetric: sender side computes the same Z
      expect(
        nodeX25519(unb64(sender.x25519SecretKey), unb64(dev.bundle.x25519Public)).toString('hex')
      ).toBe(wv.sharedSecretHex);
      const context = {
        version: 'wc-e2ee-v1',
        chatId: env.header.chatId,
        messageId: env.header.messageId,
        senderUserId: env.header.senderUserId,
        senderDeviceId: env.header.senderDeviceId,
        senderKeyVersion: env.header.senderKeyVersion,
        recipientUserId: r.userId,
        recipientDeviceId: r.deviceId,
        recipientKeyVersion: r.keyVersion,
        rosterHash: env.header.rosterHash,
      };
      expect(oracleJcs(context)).toBe(wv.contextJcs);
      const info = domain('whisperchat/keywrap/v1', context);
      expect(info.toString('hex')).toBe(wv.infoHex);
      expect(info[Buffer.byteLength('whisperchat/keywrap/v1')]).toBe(0); // real NUL byte
      expect(unb64(w.salt).toString('hex')).toBe(wv.saltHex);
      const kw = Buffer.from(crypto.hkdfSync('sha256', z, unb64(w.salt), info, 32));
      expect(kw.toString('hex')).toBe(wv.wrapKeyHex);
      const wrapAad = oracleJcs({
        domain: 'whisperchat/keywrap-aad/v1',
        contentAADHash: b64(sha256(aad)),
        context,
      });
      expect(wrapAad).toBe(wv.wrapAadJcs);
      const ck = nodeGcmOpen(
        kw,
        unb64(w.nonce),
        unb64(w.ciphertext),
        unb64(w.tag),
        Buffer.from(wrapAad, 'utf8')
      );
      expect(ck.toString('hex')).toBe(m.contentKeyHex);
    });
    const pt = nodeGcmOpen(
      Buffer.from(m.contentKeyHex, 'hex'),
      unb64(env.payload.nonce),
      unb64(env.payload.ciphertext),
      unb64(env.payload.tag),
      aad
    );
    expect(pt.toString('utf8')).toBe(m.plaintextJcs);
  });

  it('file blob', () => {
    const f = V.file;
    const blob = Buffer.from(f.blobHex, 'hex');
    expect(blob.subarray(0, 7).toString('ascii')).toBe('WCFILE1');
    expect(b64(sha256(blob))).toBe(f.ciphertextHash);
    const aad = oracleJcs({ domain: 'whisperchat/file/v1', ...f.ids });
    expect(aad).toBe(f.aadJcs);
    const pt = nodeGcmOpen(
      unb64(f.fileKey),
      blob.subarray(7, 19),
      blob.subarray(19, blob.length - 16),
      blob.subarray(blob.length - 16),
      Buffer.from(aad, 'utf8')
    );
    expect(pt.toString('hex')).toBe(f.plaintextHex);
    expect(blob.subarray(7, 19).toString('hex')).toBe(f.nonceHex);
  });

  it('recall control signature', () => {
    const { signature, ...unsigned } = V.recall.control;
    const input = domain('whisperchat/control/v1', unsigned);
    expect(input.toString('hex')).toBe(V.recall.signingInputHex);
    const actor = devById({ userId: unsigned.actorUid, deviceId: unsigned.actorDid });
    expect(nodeVerify(input, unb64(actor.bundle.ed25519Public), unb64(signature))).toBe(true);
  });

  it('device bundles and fingerprints', () => {
    V.devices.forEach((d) => {
      expect(b64(sha256(Buffer.from(oracleJcs(d.bundle), 'utf8')))).toBe(d.fingerprint);
      // X25519 public = X25519(secret, 9)
      const base = Buffer.alloc(32);
      base[0] = 9;
      expect(b64(nodeX25519(unb64(d.x25519SecretKey), base))).toBe(d.bundle.x25519Public);
      const pub = crypto
        .createPublicKey(
          crypto.createPrivateKey({
            key: Buffer.concat([
              Buffer.from('302e020100300506032b657004220420', 'hex'),
              unb64(d.ed25519Seed),
            ]),
            format: 'der',
            type: 'pkcs8',
          })
        )
        .export({ format: 'der', type: 'spki' })
        .subarray(12);
      expect(b64(pub)).toBe(d.bundle.ed25519Public);
    });
  });
});

describe('golden vectors through the product receiver', () => {
  const keysOf = (d) =>
    sec.deviceKeysFromSecrets({
      x25519SecretKey: sec.fromBase64Url(d.x25519SecretKey),
      ed25519Seed: sec.fromBase64Url(d.ed25519Seed),
    });

  test.each(V.messages.map((m) => [m.id, m]))(
    '%s decrypts for every listed device, not for outsider',
    (_id, m) => {
      const roster = JSON.parse(m.rosterJcs);
      m.decryptableBy.forEach((ref) => {
        const d = devById(ref);
        const out = sec.decryptMessage(m.envelopeJcs, {
          recipient: { ...ref, keys: keysOf(d) },
          roster,
        });
        expect(sec.canonicalize(out.plaintext)).toBe(m.plaintextJcs);
      });
      const outsider = V.devices[V.devices.length - 1];
      expect(() =>
        sec.decryptMessage(m.envelopeJcs, {
          recipient: {
            userId: outsider.userId,
            deviceId: outsider.deviceId,
            keyVersion: 1,
            keys: keysOf(outsider),
          },
          roster,
        })
      ).toThrow(sec.E2EEVerificationError);
    }
  );

  test.each(V.negative.map((n) => [n.id, n]))('negative %s rejected', (_id, n) => {
    const m = V.messages[0];
    const ref = m.decryptableBy[2];
    expect(() =>
      sec.decryptMessage(n.envelopeJcs, {
        recipient: { ...ref, keys: keysOf(devById(ref)) },
        roster: JSON.parse(m.rosterJcs),
      })
    ).toThrow(sec.E2EEVerificationError);
    const sender = devById({
      userId: m.envelope.header.senderUserId,
      deviceId: m.envelope.header.senderDeviceId,
    });
    let sigOk;
    try {
      const env = sec.parseEnvelope(n.envelopeJcs);
      sigOk = sec.verifyEnvelopeSignature(env, sender.bundle.ed25519Public);
    } catch (e) {
      sigOk = 'schema';
    }
    if (n.rejectedAt === 'schema') expect(sigOk).toBe('schema');
    if (n.rejectedAt === 'signature') expect(sigOk).toBe(false);
    if (n.rejectedAt === 'decrypt') expect(sigOk).toBe(true);
  });

  it('file and attachment payload decrypt', () => {
    const f = V.file;
    const pt = sec.decryptFile(Uint8Array.from(Buffer.from(f.blobHex, 'hex')), {
      ...f.ids,
      fileKey: f.fileKey,
      ciphertextHash: f.ciphertextHash,
    });
    expect(hex(pt)).toBe(f.plaintextHex);
    const att = JSON.parse(V.messages[1].plaintextJcs);
    expect(att.fileKey).toBe(f.fileKey);
    expect(att.ciphertextHash).toBe(f.ciphertextHash);
  });

  it('safety number', () => {
    V.safetyNumbers.forEach((s) => {
      expect(sec.safetyNumber(s.userA, s.userB)).toBe(s.value);
      expect(sec.safetyNumber(s.userB, s.userA)).toBe(s.value);
    });
  });

  it('recall control verifies', () => {
    const actor = devById({
      userId: V.recall.control.actorUid,
      deviceId: V.recall.control.actorDid,
    });
    expect(
      sec.verifyRecallControl(V.recall.control, { actorEd25519Public: actor.bundle.ed25519Public })
        .controlId
    ).toBe(V.recall.control.controlId);
  });
});
