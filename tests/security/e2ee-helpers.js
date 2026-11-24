/*
 * Shared fixtures for wc-e2ee-v1 tests: deterministic RNG (golden vectors only), fake UUIDs,
 * device/roster builders, byte-level mutation helpers.
 */
const { sha256 } = require('@noble/hashes/sha2.js');

const sec = require('../../src/security');

/** Deterministic RNG: block_i = SHA-256(UTF8(seedLabel) || 0x00 || uint32be(i)). TEST ONLY. */
const deterministicRandom = (seedLabel) => {
  const label = sec.utf8Encode(seedLabel);
  let counter = 0;
  const draws = [];
  const fn = (n) => {
    const out = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      const block = new Uint8Array(label.length + 5);
      block.set(label, 0);
      block[label.length] = 0;
      new DataView(block.buffer).setUint32(label.length + 1, counter);
      counter += 1;
      const h = sha256(block);
      const take = Math.min(32, n - filled);
      out.set(h.subarray(0, take), filled);
      filled += take;
    }
    draws.push(Uint8Array.from(out));
    return out;
  };
  fn.draws = draws;
  return fn;
};

const uuid = (prefix, n) => `${prefix}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const userId = (u) => uuid(`1${u.toString(16).padStart(7, '0')}`, u);
const deviceId = (u, d) => uuid(`2${u.toString(16).padStart(7, '0')}`, d);

const makeDevice = (u, d, options, keyVersion = 1) => {
  const keys = sec.generateDeviceKeys(options);
  const ref = { userId: userId(u), deviceId: deviceId(u, d), keyVersion };
  return { ...ref, keys, bundle: sec.makePublicBundle({ ...ref, keys }) };
};

/** users x devicesPerUser devices; returns {devices, roster, rosterRevision}. */
const makeGroup = (users, devicesPerUser, options) => {
  const devices = [];
  for (let u = 1; u <= users; u += 1) {
    for (let d = 1; d <= devicesPerUser; d += 1) devices.push(makeDevice(u, d, options));
  }
  return { devices, ...rosterOf(devices) };
};

const rosterOf = (devices) => {
  const users = [...new Set(devices.map((d) => d.userId))].sort();
  return {
    roster: devices.map((d) => d.bundle),
    rosterRevision: {
      membershipVersion: 1,
      deviceVersions: users.map((id) => ({ userId: id, version: 1 })),
    },
  };
};

const senderOf = (dev) => ({
  userId: dev.userId,
  deviceId: dev.deviceId,
  keyVersion: dev.keyVersion,
  keys: dev.keys,
});

const CHAT_ID = '30000000-0000-4000-8000-000000000001';
const MESSAGE_ID = '40000000-0000-4000-8000-000000000001';

const baseMessage = (sender, group, extra = {}) => ({
  sender: senderOf(sender),
  chatId: CHAT_ID,
  messageId: MESSAGE_ID,
  senderCounter: '1',
  type: 'text',
  clientSentAt: 1794864000000,
  expiresAt: null,
  rosterRevision: group.rosterRevision,
  roster: group.roster,
  plaintext: { text: 'xin chào 👋' },
  ...extra,
});

const clone = (o) => JSON.parse(JSON.stringify(o));

/** Flip one bit of a base64url field (stays canonical base64url of the same length). */
const flipB64 = (text, byte = 0, bit = 0) => {
  const b = sec.fromBase64Url(text);
  b[byte % b.length] ^= 1 << bit;
  return sec.toBase64Url(b);
};

/** Get/set by path array. */
const getPath = (o, path) => path.reduce((acc, k) => acc[k], o);
const setPath = (o, path, value) => {
  const parent = getPath(o, path.slice(0, -1));
  parent[path[path.length - 1]] = value;
};

/** Re-sign an envelope with the sender seed (simulates an insider / checks inner bindings). */
const resign = (env, senderDev) => {
  const e = clone(env);
  const { ed25519 } = require('@noble/curves/ed25519.js');
  e.signature = sec.toBase64Url(
    ed25519.sign(sec.envelopeSigningBytes(e), senderDev.keys.ed25519Seed)
  );
  return e;
};

module.exports = {
  sec,
  deterministicRandom,
  uuid,
  userId,
  deviceId,
  makeDevice,
  makeGroup,
  rosterOf,
  senderOf,
  baseMessage,
  clone,
  flipB64,
  getPath,
  setPath,
  resign,
  CHAT_ID,
  MESSAGE_ID,
};
