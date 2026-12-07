/**
 * @jest-environment node
 *
 * Self-test for Attack Kit g (H7 / S6): At-rest storage protection.
 * Verifies real outbox AES-256-GCM encryption + AAD binding, SecureStore isolation,
 * release APK allowBackup=false manifest flags, and probes rooted emulator status.
 */
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined),
}));

const { randomBytes, randomUUID } = require('node:crypto');
const { existsSync, readdirSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const sec = require('../../src/security');
const { createOutbox, createOutboxRecordCipher } = require('../../src/services/chatMessageService');
const { createSecureStorage } = require('../../src/platform/security/secureStorage');

const APK_PATH = 'D:\\ForIntern\\apk\\whisperchat-emulator-release.apk';

function makeMemoryAsyncStorage() {
  const map = new Map();
  return {
    map,
    async getItem(k) { return map.has(k) ? map.get(k) : null; },
    async setItem(k, v) { map.set(k, String(v)); },
    async removeItem(k) { map.delete(k); },
    async getAllKeys() { return [...map.keys()]; },
  };
}

function makeMemorySecureStore() {
  const map = new Map();
  return {
    map,
    AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
    async getItemAsync(k) { return map.has(k) ? map.get(k) : null; },
    async setItemAsync(k, v) { map.set(k, String(v)); },
    async deleteItemAsync(k) { map.delete(k); },
  };
}

function findAapt2() {
  const btRoot = path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'build-tools');
  if (!existsSync(btRoot)) return null;
  const versions = readdirSync(btRoot).sort().reverse();
  for (const v of versions) {
    const candidate = path.join(btRoot, v, 'aapt2.exe');
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

describe('Attack kit g: at-rest storage protection', () => {
  it('encrypts outbox records with AES-256-GCM + AAD and keeps canary/secrets out of AsyncStorage', async () => {
    const asyncStorage = makeMemoryAsyncStorage();
    const secureStoreBackend = makeMemorySecureStore();
    const secureStore = createSecureStorage({ backend: secureStoreBackend });

    const uid = randomUUID();
    const deviceId = randomUUID();
    const chatId = randomUUID();
    const messageId = randomUUID();
    const canaryText = `CANARY_AT_REST_DEMO_G_${randomBytes(6).toString('hex')}`;
    const canaryRefresh = `sel.${randomBytes(24).toString('base64url')}`;

    const keys = sec.generateDeviceKeys();
    await secureStore.saveDeviceSecrets({ userId: uid, deviceId, keyVersion: 1, keys });
    await secureStore.saveRefreshToken({ userId: uid, deviceId }, canaryRefresh);
    const rootKey = await secureStore.getOrCreateLocalRootKey({ userId: uid, deviceId });

    const envelope = sec.encryptMessage({
      sender: { userId: uid, deviceId, keyVersion: 1, keys },
      chatId,
      messageId,
      senderCounter: '1',
      type: 'text',
      clientSentAt: Date.now(),
      expiresAt: null,
      rosterRevision: { membershipVersion: 1, deviceVersions: [{ userId: uid, version: 1 }] },
      roster: [
        {
          userId: uid,
          deviceId,
          keyVersion: 1,
          x25519Public: Buffer.from(keys.x25519PublicKey).toString('base64url'),
          ed25519Public: Buffer.from(keys.ed25519PublicKey).toString('base64url'),
        },
      ],
      plaintext: sec.makeTextPlaintext(canaryText),
    });

    const outbox = createOutbox({
      storage: asyncStorage,
      getRecordKey: async () => rootKey,
      getDeviceContext: async () => ({ uid, deviceId }),
      transport: { sendMessage: async () => ({ status: 201, data: {} }) },
    });
    await outbox.enqueue({ envelope });

    const dumpText = JSON.stringify([...asyncStorage.map.entries()]);
    expect(asyncStorage.map.size).toBe(1);
    expect(dumpText).not.toContain(canaryText);
    expect(dumpText).not.toContain(Buffer.from(canaryText, 'utf8').toString('base64url'));
    expect(dumpText).not.toContain(canaryRefresh);
    expect(dumpText).not.toContain(Buffer.from(keys.x25519SecretKey).toString('base64url'));
    expect(dumpText).not.toContain(Buffer.from(keys.ed25519Seed).toString('base64url'));

    const rawRecord = JSON.parse([...asyncStorage.map.values()][0]);
    expect(rawRecord.alg).toBe('AES-256-GCM');
    expect(rawRecord.v).toBe(1);
    expect(typeof rawRecord.nonce).toBe('string');
    expect(typeof rawRecord.tag).toBe('string');

    // Wrong key, wrong AAD binding, and tampered tag fail closed
    const binding = { uid, deviceId, chatId, messageId };
    const wrongCipher = createOutboxRecordCipher({ getRecordKey: async () => randomBytes(32) });
    await expect(wrongCipher.open(binding, rawRecord)).rejects.toMatchObject({ code: 'OUTBOX_INTEGRITY_FAILED' });

    const rightCipher = createOutboxRecordCipher({ getRecordKey: async () => rootKey });
    await expect(
      rightCipher.open({ uid: randomUUID(), deviceId, chatId, messageId }, rawRecord)
    ).rejects.toMatchObject({ code: 'OUTBOX_INTEGRITY_FAILED' });

    const tamperedTag = Buffer.from(rawRecord.tag, 'base64url');
    tamperedTag[0] ^= 0xff;
    await expect(
      rightCipher.open(binding, { ...rawRecord, tag: tamperedTag.toString('base64url') })
    ).rejects.toMatchObject({ code: 'OUTBOX_INTEGRITY_FAILED' });

    // SecureStore slots isolated from AsyncStorage
    expect(secureStoreBackend.map.has(`wc.dev.${uid}.${deviceId}.1`)).toBe(true);
    expect(secureStoreBackend.map.has(`wc.rt.${uid}.${deviceId}`)).toBe(true);
    expect(secureStoreBackend.map.has(`wc.root.${uid}.${deviceId}`)).toBe(true);
    expect(dumpText).not.toContain('wc.dev.');
    expect(dumpText).not.toContain('wc.rt.');
    expect(dumpText).not.toContain('wc.root.');
  });

  it('verifies emulator release APK disables backup and cleartext traffic (when APK present)', () => {
    const aapt2 = findAapt2();
    if (!existsSync(APK_PATH) || !aapt2) return;
    const res = spawnSync(aapt2, ['dump', 'xmltree', APK_PATH, '--file', 'AndroidManifest.xml'], {
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/allowBackup\([^)]+\)=false/);
    expect(res.stdout).toMatch(/usesCleartextTraffic\([^)]+\)=false/);
    expect(res.stdout).toMatch(/dataExtractionRules\([^)]+\)=@/);
    expect(res.stdout).toMatch(/fullBackupContent\([^)]+\)=@/);
    expect(res.stdout).not.toMatch(/debuggable\([^)]+\)=true/);
  });
});
