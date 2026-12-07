import React from 'react';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react-native';

import Chats from '../../src/screens/Chats';
import ChatInfo from '../../src/screens/ChatInfo';
import { createGroupsApi } from '../../src/api/groupsApi';
import { parseRosterResponse } from '../../src/services/l2Chats';
import { toGiftedMessage } from '../../src/services/chatTimeline';
import ChatMessageBubble from '../../src/components/ChatMessageBubble';
import { createL2ChatRuntime } from '../../src/realtime/l2ChatRuntime';
import { AuthenticatedUserContext } from '../../src/contexts/AuthenticatedUserContext';
import SafetyNumber, { SafetyNumberBanner } from '../../src/components/SafetyNumber';
import { createKeyDirectory, KEYDIR_STORAGE_PREFIX } from '../../src/services/l2KeyDirectory';
import { UnreadMessagesContext, UnreadMessagesProvider } from '../../src/contexts/UnreadMessagesContext';

const helpers = require('../security/e2ee-helpers');
const { signDeviceBundle } = require('../../src/platform/security/authSigning');
const { CHAT_ID, createMemoryStorage, sec } = require('./helpers/fixtures');
const { createFileGateway, createMemoryCacheStore } = require('./attachment-gateway');
const { createFakeGateway, inertTimers, sessionFor, stubIo } = require('./helpers/fakeGateway');

const mockNavigate = jest.fn();
const mockPopToTop = jest.fn();

jest.mock('@react-native-async-storage/async-storage', () =>
  // eslint-disable-next-line global-require
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
/* eslint-disable react/prop-types -- minimal stand-in for the library Bubble */
jest.mock('react-native-gifted-chat', () => {
  // eslint-disable-next-line global-require
  const { Text, View } = require('react-native');

  return {
    Bubble: ({ currentMessage, renderCustomView, renderMessageText }) => (
      <View>
        {renderCustomView ? renderCustomView() : null}
        {renderMessageText ? renderMessageText() : <Text testID="gifted-bubble">{currentMessage.text}</Text>}
      </View>
    ),
  };
});
/* eslint-enable react/prop-types */
jest.mock('react-native-safe-area-context', () => {
  // eslint-disable-next-line global-require
  const { View } = require('react-native');

  return { SafeAreaView: View };
});
jest.mock('@react-navigation/native', () => ({
  useFocusEffect: (cb) => {
    // eslint-disable-next-line global-require
    const ReactRef = require('react');
    ReactRef.useEffect(() => cb(), [cb]);
  },
  useNavigation: () => ({ navigate: mockNavigate, popToTop: mockPopToTop, setOptions: jest.fn() }),
}));

const { groupsApi } = require('../../src/api/groupsApi');
const l2SessionMod = require('../../src/services/l2Session');
const l2RuntimeMod = require('../../src/realtime/l2ChatRuntime');

const T0 = 1794864000000;
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
]);

const signBundle = (device) => ({
  ...device.bundle,
  bundleSignature: signDeviceBundle({
    deviceId: device.deviceId,
    keyVersion: device.keyVersion,
    keys: device.keys,
  }).bundleSignature,
});

describe('p3-app-chat Lát 2 completion', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('1. l2KeyDirectory persistent TOFU pins & verified state (AES-GCM)', () => {
    it('persists TOFU pins across restarts per UID and rejects a key change after restart', async () => {
      const group = helpers.makeGroup(2, 1);
      const [alice, bob] = group.devices;
      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: null, type: 'direct' };
      const gateway = createFakeGateway({ chat, chatId: CHAT_ID, devices: group.devices });
      const aliceStorage = createMemoryStorage();
      const aliceKey = new Uint8Array(32).fill(11);
      let uuidCounter = 0;

      const makeAliceRuntime = () =>
        createL2ChatRuntime({
          fetchImpl: gateway.fetchImpl,
          io: stubIo(),
          now: () => T0,
          randomUuid: () => {
            uuidCounter += 1;
            return helpers.uuid('50000000', uuidCounter);
          },
          session: sessionFor(alice, aliceKey),
          storage: aliceStorage,
          timers: inertTimers,
        });

      const rt1 = makeAliceRuntime();
      await rt1.sendText(CHAT_ID, 'tin dau');
      rt1.stop();

      // Storage holds sealed AES-GCM record under Alice's UID + deviceId, no plaintext keys in JSON.
      const keyDirStorageKey = `${KEYDIR_STORAGE_PREFIX}:${encodeURIComponent(alice.userId)}:${encodeURIComponent(alice.deviceId)}`;
      const storedRaw = await aliceStorage.getItem(keyDirStorageKey);
      expect(storedRaw).toBeTruthy();
      expect(storedRaw).not.toContain(bob.bundle.ed25519Public);
      expect(Object.keys(JSON.parse(storedRaw)).sort()).toEqual([
        'alg',
        'ciphertext',
        'nonce',
        'tag',
        'v',
      ]);

      // Swap Bob's key on the same keyVersion (with valid self-signature) after "restart".
      const evil = sec.generateDeviceKeys();
      const signedEvil = signDeviceBundle({
        deviceId: bob.deviceId,
        keyVersion: bob.keyVersion,
        keys: evil,
      });
      gateway.state.rosterDevices = gateway.state.rosterDevices.map((d) =>
        d.deviceId === bob.deviceId
          ? {
              ...d,
              bundleSignature: signedEvil.bundleSignature,
              ed25519Public: signedEvil.ed25519Public,
              x25519Public: signedEvil.x25519Public,
            }
          : d
      );

      // Fresh runtime after restart still remembers Bob's old pin and fails closed with TRUST_CONFLICT!
      const rt2 = makeAliceRuntime();
      await expect(rt2.sendText(CHAT_ID, 'sau restart')).rejects.toMatchObject({
        code: 'TRUST_CONFLICT',
      });
    });

    it('fails closed and emits corrupted alert when sealed key directory is tampered by 1 byte', async () => {
      const group = helpers.makeGroup(2, 1);
      const [alice, bob] = group.devices;
      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: null, type: 'direct' };
      const gateway = createFakeGateway({ chat, chatId: CHAT_ID, devices: group.devices });
      const storage = createMemoryStorage();
      const storageKey = new Uint8Array(32).fill(13);

      const rt1 = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        session: sessionFor(alice, storageKey),
        storage,
        timers: inertTimers,
      });
      await rt1.sendText(CHAT_ID, 'hello');
      await rt1.flushOutbox();
      rt1.stop();

      // Flip 1 byte of the sealed key directory ciphertext.
      const keyDirKey = `${KEYDIR_STORAGE_PREFIX}:${encodeURIComponent(alice.userId)}:${encodeURIComponent(alice.deviceId)}`;
      const sealed = JSON.parse(await storage.getItem(keyDirKey));
      sealed.ciphertext = helpers.flipB64(sealed.ciphertext, 0, 0);
      await storage.setItem(keyDirKey, JSON.stringify(sealed));

      const events = [];
      const rt2 = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        onKeyEvent: (e) => events.push(e),
        session: sessionFor(alice, storageKey),
        storage,
        timers: inertTimers,
      });

      // Must fail closed on send and NOT silently re-pin!
      await expect(rt2.sendText(CHAT_ID, 'blocked')).rejects.toMatchObject({
        code: 'KEYDIR_INTEGRITY_FAILED',
      });
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'directory-corrupted', userId: alice.userId }),
        ])
      );
      expect(rt2.keyDirectory.isCorrupted()).toBe(true);
      expect(rt2.keyDirectory.lookup(bob)).toBeNull();

      // Even opening existing chat history fails closed (unverified) and surfaces corrupted banner.
      let latest = null;
      const handle = rt2.openChat(CHAT_ID, (v) => {
        latest = v;
      });
      await handle.ready;
      expect(latest.keyAlert).toMatchObject({ type: 'corrupted' });
      expect(latest.items.every((item) => item.status === 'unverified')).toBe(true);
      handle.close();
    });

    it('persists verified status across restarts and clears it when peer keys change', async () => {
      const group = helpers.makeGroup(2, 1);
      const [alice, bob] = group.devices;
      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: null, type: 'direct' };
      const gateway = createFakeGateway({ chat, chatId: CHAT_ID, devices: group.devices });
      const storage = createMemoryStorage();
      const storageKey = new Uint8Array(32).fill(21);

      const makeRuntime = () =>
        createL2ChatRuntime({
          fetchImpl: gateway.fetchImpl,
          io: stubIo(),
          session: sessionFor(alice, storageKey),
          storage,
          timers: inertTimers,
        });

      const rt1 = makeRuntime();
      const safetyBefore = await rt1.getSafetyInfo(CHAT_ID);
      const verifiedInfo = await rt1.markSafetyVerified(CHAT_ID, safetyBefore);
      expect(verifiedInfo.verified).toBe(true);
      rt1.stop();

      // Restart: verified status persists.
      const rt2 = makeRuntime();
      const afterRestart = await rt2.getSafetyInfo(CHAT_ID);
      expect(afterRestart.verified).toBe(true);

      // Peer adds a new keyVersion (or device): verified status must be lost!
      const newKeys = sec.generateDeviceKeys();
      const newBob = {
        deviceId: bob.deviceId,
        keyVersion: 2,
        keys: newKeys,
        userId: bob.userId,
        bundle: sec.makePublicBundle({
          deviceId: bob.deviceId,
          keyVersion: 2,
          keys: newKeys,
          userId: bob.userId,
        }),
      };
      gateway.state.rosterDevices = [signBundle(alice), signBundle(newBob)];
      gateway.state.membershipRevision = 2;
      gateway.state.deviceVersions = gateway.state.deviceVersions.map((entry) =>
        entry.userId === bob.userId ? { ...entry, version: 2 } : entry
      );

      const rt3 = makeRuntime();
      const afterKeyChange = await rt3.getSafetyInfo(CHAT_ID);
      expect(afterKeyChange.verified).toBe(false);
    });
  });

  describe('2. bundleSignature verification on roster', () => {
    it('rejects a roster device with invalid or tampered bundleSignature before pinning or sending', async () => {
      const group = helpers.makeGroup(2, 1);
      const [alice, bob] = group.devices;
      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: null, type: 'direct' };
      const gateway = createFakeGateway({ chat, chatId: CHAT_ID, devices: group.devices });

      // Corrupt Bob's bundleSignature in the server roster response.
      gateway.state.rosterDevices = gateway.state.rosterDevices.map((d) =>
        d.deviceId === bob.deviceId
          ? { ...d, bundleSignature: helpers.flipB64(d.bundleSignature, 0, 0) }
          : d
      );

      const rt = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        session: sessionFor(alice),
        storage: createMemoryStorage(),
        timers: inertTimers,
      });

      await expect(rt.sendText(CHAT_ID, 'should not send')).rejects.toMatchObject({
        code: 'INVALID_BUNDLE_SIGNATURE',
      });
      expect(gateway.state.messages).toHaveLength(0);
      expect(rt.keyDirectory.lookup(bob)).toBeNull();

      // Direct parseRosterResponse and keyDirectory.learn also reject bad bundleSignatures.
      expect(() =>
        parseRosterResponse(
          {
            chatId: CHAT_ID,
            devices: gateway.state.rosterDevices,
            membershipRevision: 1,
            rosterHash: sec.computeRosterHash(
              gateway.state.rosterDevices.map(({ bundleSignature, ...rest }) => rest)
            ),
            rosterRevision: {
              deviceVersions: gateway.state.deviceVersions,
              membershipVersion: 1,
            },
          },
          CHAT_ID
        )
      ).toThrow(expect.objectContaining({ code: 'INVALID_BUNDLE_SIGNATURE' }));

      const dir = createKeyDirectory();
      await expect(dir.learn(gateway.state.rosterDevices)).rejects.toMatchObject({
        code: 'INVALID_BUNDLE_SIGNATURE',
      });
      expect(dir.lookup(alice)).toBeNull();
    });
  });

  describe('3. QR safety number (qrcode-generator + expo-camera)', () => {
    const info = {
      devices: [
        { deviceId: 'd1', fingerprint: 'AAAA 1111', keyVersion: 1, mine: true, userId: 'u1' },
        { deviceId: 'd2', fingerprint: 'BBBB 2222', keyVersion: 1, mine: false, userId: 'u2' },
      ],
      keyAlert: null,
      number: '12345 67890 11111 22222 33333 44444 55555 66666 77777 88888 99999 00000',
      peerUserId: 'u2',
      verified: false,
    };

    const makeMockCamera = ({ granted }) => {
      // eslint-disable-next-line global-require
      const { View } = require('react-native');

      return {
        Camera: {
          requestCameraPermissionsAsync: jest.fn(async () => ({ granted })),
        },
        // eslint-disable-next-line react/prop-types
        CameraView: ({ onBarcodeScanned, testID }) => (
          <View onBarcodeScanned={onBarcodeScanned} testID={testID} />
        ),
      };
    };

    it('renders QR matrix, marks verified on matching QR scan, and shows red alert on mismatch', async () => {
      const onVerify = jest.fn(async () => {});
      const camera = makeMockCamera({ granted: true });

      render(
        <SafetyNumber
          camera={camera}
          info={info}
          onClose={() => {}}
          onVerify={onVerify}
          visible
        />
      );

      expect(screen.getByTestId('safety-qr-matrix')).toBeTruthy();

      await act(async () => {
        fireEvent.press(screen.getByTestId('safety-qr-scan-button'));
      });

      const cameraView = screen.getByTestId('safety-camera-view');

      // 1) Mismatch QR -> red warning, onVerify NOT called!
      await act(async () => {
        cameraView.props.onBarcodeScanned({
          data: JSON.stringify({
            number: '99999 00000 11111 22222 33333 44444 55555 66666 77777 88888 99999 00000',
            type: 'whisperchat-safety-v1',
            users: [],
            v: 1,
          }),
        });
      });

      expect(screen.getByTestId('safety-qr-mismatch')).toBeTruthy();
      expect(onVerify).not.toHaveBeenCalled();

      // 2) Matching QR -> marks verified!
      await act(async () => {
        fireEvent.press(screen.getByTestId('safety-qr-scan-button'));
      });

      const matchingPayload = JSON.stringify({
        number: info.number,
        type: 'whisperchat-safety-v1',
        users: [
          { fingerprints: ['AAAA 1111'], userId: 'u1' },
          { fingerprints: ['BBBB 2222'], userId: 'u2' },
        ],
        v: 1,
      });

      await act(async () => {
        screen.getByTestId('safety-camera-view').props.onBarcodeScanned({ data: matchingPayload });
      });

      expect(onVerify).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('safety-verified-badge')).toBeTruthy();
      expect(screen.queryByTestId('safety-qr-mismatch')).toBeNull();
    });

    it('falls back to 60-digit comparison when camera permission is denied', async () => {
      const onVerify = jest.fn(async () => {});
      const camera = makeMockCamera({ granted: false });

      render(
        <SafetyNumber
          camera={camera}
          info={info}
          onClose={() => {}}
          onVerify={onVerify}
          visible
        />
      );

      await act(async () => {
        fireEvent.press(screen.getByTestId('safety-qr-scan-button'));
      });

      expect(screen.getByTestId('safety-camera-denied')).toBeTruthy();
      expect(screen.getByTestId('safety-number-digits')).toBeTruthy();

      await act(async () => {
        fireEvent.press(screen.getByTestId('safety-manual-verify-button'));
      });
      expect(onVerify).toHaveBeenCalledTimes(1);
    });
  });

  describe('4. Idempotent attachment retry without plaintext on disk', () => {
    it('retries mid-upload PUT failure idempotently without re-reserving or writing plaintext to disk', async () => {
      const group = helpers.makeGroup(2, 1);
      const [alice] = group.devices;
      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: null, type: 'direct' };
      const gateway = createFileGateway({ chat, chatId: CHAT_ID, devices: group.devices });
      const storage = createMemoryStorage();
      const cacheStore = createMemoryCacheStore();
      let uuidCounter = 0;

      let failNextPut = true;
      const wrappedFetch = async (url, init = {}) => {
        const path = url.slice('https://gateway.test:8443/v1'.length);

        if (init.method === 'PUT' && path.startsWith('/uploads/') && failNextPut) {
          failNextPut = false;
          return {
            headers: { get: () => null },
            ok: false,
            status: 503,
            text: async () =>
              JSON.stringify({ code: 'SERVICE_UNAVAILABLE', message: 'retry', requestId: null }),
          };
        }

        return gateway.fetchImpl(url, init);
      };

      const makeRuntime = () =>
        createL2ChatRuntime({
          attachmentStore: cacheStore,
          fetchImpl: wrappedFetch,
          io: stubIo(),
          now: () => T0,
          randomUuid: () => {
            uuidCounter += 1;
            return helpers.uuid('50000000', uuidCounter);
          },
          session: sessionFor(alice),
          storage,
          timers: inertTimers,
        });

      const rt1 = makeRuntime();
      await expect(
        rt1.sendAttachment(CHAT_ID, {
          bytes: PNG,
          declaredMime: 'image/png',
          filename: 'bi-mat-anh.png',
        })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

      // On disk: NO plaintext filename in storage, and NO plaintext PNG bytes in cacheStore!
      const storageDump = [...storage._data.values()].join('\n');
      expect(storageDump).not.toContain('bi-mat-anh.png');
      expect(cacheStore.written.size).toBe(1);
      const [[encUri, encBytes]] = [...cacheStore.written.entries()];
      expect(encUri.endsWith('.enc')).toBe(true);
      expect(Buffer.from(encBytes.subarray(0, 7)).toString()).toBe('WCFILE1');
      expect(Buffer.from(encBytes).includes(Buffer.from(PNG.subarray(8)))).toBe(false);

      const reserveCallsBefore = gateway.state.requests.filter(
        (r) => r.method === 'POST' && r.path.endsWith('/uploads')
      ).length;
      expect(reserveCallsBefore).toBe(1);
      rt1.stop();

      // Restart runtime, restore failed upload on timeline, and retry!
      const rt2 = makeRuntime();
      let latest = null;
      const handle = rt2.openChat(CHAT_ID, (v) => {
        latest = v;
      });
      await handle.ready;
      const failedItem = latest.items.find((i) => i.type === 'attachment');
      expect(failedItem).toBeTruthy();
      expect(failedItem.status).toBe('failed');

      await handle.retry(failedItem.messageId);
      await rt2.flushOutbox();

      // Reservation was reused (no duplicate POST /uploads!), message committed once!
      const reserveCallsAfter = gateway.state.requests.filter(
        (r) => r.method === 'POST' && r.path.endsWith('/uploads')
      ).length;
      expect(reserveCallsAfter).toBe(1);
      expect(gateway.state.messages).toHaveLength(1);
      expect(cacheStore.written.size).toBe(0);
      handle.close();
    });
  });

  describe('5. Real unread count in UnreadMessagesContext, Chats badge, and POST /chats/:id/read', () => {
    it('tracks unread messages for closed chats, clears on openChat, and calls POST /chats/:id/read', async () => {
      const group = helpers.makeGroup(2, 1);
      const [alice, bob] = group.devices;
      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: 'Bob', type: 'direct' };
      const gateway = createFileGateway({ chat, chatId: CHAT_ID, devices: group.devices });
      let uuidCounter = 0;

      const rtAlice = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        now: () => T0,
        randomUuid: () => {
          uuidCounter += 1;
          return helpers.uuid('50000000', uuidCounter);
        },
        session: sessionFor(alice),
        storage: createMemoryStorage(),
        timers: inertTimers,
      });

      const rtBob = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        now: () => T0,
        session: sessionFor(bob),
        storage: createMemoryStorage(),
        timers: inertTimers,
      });

      const msg1 = await rtAlice.sendText(CHAT_ID, 'tin 1');
      const msg2 = await rtAlice.sendText(CHAT_ID, 'tin 2');
      await rtAlice.flushOutbox();

      const hasSessionSpy = jest.spyOn(l2SessionMod, 'hasL2Session').mockReturnValue(true);
      const getRuntimeSpy = jest.spyOn(l2RuntimeMod, 'getL2ChatRuntime').mockReturnValue(rtBob);

      let latestCtx = null;
      const Reader = () => {
        latestCtx = React.useContext(UnreadMessagesContext);
        return null;
      };

      render(
        <AuthenticatedUserContext.Provider value={{ user: { uid: bob.userId } }}>
          <UnreadMessagesProvider runtime={rtBob}>
            <Reader />
            <Chats />
          </UnreadMessagesProvider>
        </AuthenticatedUserContext.Provider>
      );

      await act(async () => {
        await rtBob.handleInboxEvent({ chatId: CHAT_ID, kind: 'message', objectId: msg1 });
        await rtBob.handleInboxEvent({ chatId: CHAT_ID, kind: 'message', objectId: msg2 });
      });

      await waitFor(() => expect(latestCtx.unreadCount).toBe(2));
      expect(latestCtx.unreadByChat[CHAT_ID]).toBe(2);
      await waitFor(() => expect(screen.getByText('2')).toBeTruthy());

      // Open the chat -> clears unread count and sends POST /chats/:id/read with seq 2.
      let handle;
      await act(async () => {
        handle = rtBob.openChat(CHAT_ID, () => {});
        await handle.ready;
      });

      await waitFor(() => expect(latestCtx.unreadCount).toBe(0));
      expect(gateway.state.reads).toContain('2');
      handle.close();
      hasSessionSpy.mockRestore();
      getRuntimeSpy.mockRestore();
    });
  });

  describe('6. ChatInfo group transfer owner and dissolve with password reauth', () => {
    const SELF_ID = '11111111-1111-4111-8111-111111111111';
    const ANN_ID = '66666666-6666-4666-8666-666666666666';

    it('sends X-Reauth-Token on DELETE /groups/:id and body reauthToken on POST /groups/:id/transfer-owner', async () => {
      const requests = [];
      const api = createGroupsApi({
        request: async (options) => {
          requests.push(options);
          return { data: null, status: 204 };
        },
      });

      await api.transferGroupOwner({
        chatId: CHAT_ID,
        newOwnerUserId: ANN_ID,
        reauthToken: 'reauth-token-0123456789abcdef',
      });
      await api.dissolveGroup({
        chatId: CHAT_ID,
        reauthToken: 'reauth-token-0123456789abcdef',
      });

      expect(requests).toEqual([
        {
          body: { newOwnerUserId: ANN_ID, reauthToken: 'reauth-token-0123456789abcdef' },
          method: 'POST',
          path: `/groups/${CHAT_ID}/transfer-owner`,
        },
        {
          headers: { 'X-Reauth-Token': 'reauth-token-0123456789abcdef' },
          method: 'DELETE',
          path: `/groups/${CHAT_ID}`,
        },
      ]);
    });

    it('transfers ownership and dissolves group in ChatInfo after password reauth', async () => {
      const reauthenticate = jest.fn(async () => ({
        expiresAt: Date.now() + 300000,
        reauthToken: 'reauth-token-0123456789abcdef',
      }));
      const transferSpy = jest
        .spyOn(groupsApi, 'transferGroupOwner')
        .mockResolvedValue({ data: null, status: 204 });
      const dissolveSpy = jest
        .spyOn(groupsApi, 'dissolveGroup')
        .mockResolvedValue({ data: null, status: 204 });
      const listSpy = jest.spyOn(groupsApi, 'listGroupMembers').mockResolvedValue({
        data: {
          chatId: CHAT_ID,
          members: [
            { displayName: 'Me', joinedAt: 1, role: 'owner', userId: SELF_ID },
            { displayName: 'Ann Lee', joinedAt: 2, role: 'admin', userId: ANN_ID },
          ],
          myRole: 'owner',
        },
      });
      const idSpy = jest
        .spyOn(l2SessionMod.l2Session, 'getDeviceIdentity')
        .mockResolvedValue({ userId: SELF_ID });

      const first = render(
        <AuthenticatedUserContext.Provider value={{ reauthenticate }}>
          <ChatInfo route={{ params: { chatId: CHAT_ID, chatName: 'Team' } }} />
        </AuthenticatedUserContext.Provider>
      );

      await waitFor(() => expect(screen.getByText('Ann Lee')).toBeTruthy());

      // Transfer owner
      fireEvent.press(screen.getByLabelText('Chuyển chủ nhóm cho Ann Lee'));
      fireEvent.changeText(
        screen.getByPlaceholderText('Nhập mật khẩu để xác nhận'),
        'correct horse battery'
      );
      await act(async () => {
        fireEvent.press(screen.getByLabelText('Xác nhận mật khẩu'));
      });

      expect(reauthenticate).toHaveBeenCalledWith('correct horse battery');
      expect(transferSpy).toHaveBeenCalledWith({
        chatId: CHAT_ID,
        newOwnerUserId: ANN_ID,
        reauthToken: 'reauth-token-0123456789abcdef',
      });
      await waitFor(() => expect(screen.queryByText('Giải tán nhóm')).toBeNull());
      first.unmount();

      // Now test dissolve as owner + wrong password error handling on a fresh render
      const wrongReauth = jest
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401 }))
        .mockResolvedValueOnce({
          expiresAt: Date.now() + 300000,
          reauthToken: 'reauth-token-0123456789abcdef',
        });

      render(
        <AuthenticatedUserContext.Provider value={{ reauthenticate: wrongReauth }}>
          <ChatInfo route={{ params: { chatId: CHAT_ID, chatName: 'Team' } }} />
        </AuthenticatedUserContext.Provider>
      );

      await waitFor(() => expect(screen.getByLabelText('Giải tán nhóm')).toBeTruthy());
      fireEvent.press(screen.getByLabelText('Giải tán nhóm'));
      fireEvent.changeText(screen.getByPlaceholderText('Nhập mật khẩu để xác nhận'), 'wrong-pass');
      await act(async () => {
        fireEvent.press(screen.getByLabelText('Xác nhận mật khẩu'));
      });
      expect(screen.getByText('Mật khẩu xác nhận không đúng.')).toBeTruthy();
      expect(dissolveSpy).not.toHaveBeenCalled();

      fireEvent.changeText(
        screen.getByPlaceholderText('Nhập mật khẩu để xác nhận'),
        'correct horse battery'
      );
      await act(async () => {
        fireEvent.press(screen.getByLabelText('Xác nhận mật khẩu'));
      });

      expect(dissolveSpy).toHaveBeenCalledWith({
        chatId: CHAT_ID,
        reauthToken: 'reauth-token-0123456789abcdef',
      });
      expect(mockPopToTop).toHaveBeenCalled();

      transferSpy.mockRestore();
      dissolveSpy.mockRestore();
      listSpy.mockRestore();
      idSpy.mockRestore();
    });
  });

  describe('7. Review fixes: pending key-change gate, uid+deviceId keydir, transient key errors, roster-bound verifySafety', () => {
    const makeDevice = ({ userId, deviceId, keyVersion = 1, displayName }) => {
      const keys = sec.generateDeviceKeys();
      const bundle = {
        ...sec.makePublicBundle({ deviceId, keyVersion, keys, userId }),
        ...(displayName ? { displayName } : {}),
      };

      return {
        bundle,
        deviceId,
        displayName,
        keyVersion,
        keys,
        userId,
      };
    };

    const signRosterEntry = (device) => ({
      ...device.bundle,
      ...(device.displayName ? { displayName: device.displayName } : {}),
      bundleSignature: signDeviceBundle({
        deviceId: device.deviceId,
        keyVersion: device.keyVersion,
        keys: device.keys,
      }).bundleSignature,
    });

    it('blocks all send paths and creates NO key wrap when server adds a fake device to a known user, persists across restart, marks incoming messages unconfirmed, and unblocks only after acceptPendingKeys', async () => {
      const group = helpers.makeGroup(2, 1);
      const [alice, bob] = group.devices;
      bob.displayName = 'Bob Phone';
      const fakeBob = makeDevice({
        deviceId: helpers.uuid('70000000', 1),
        displayName: 'Fake Rogue Device',
        keyVersion: 1,
        userId: bob.userId,
      });

      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: null, type: 'direct' };
      const gateway = createFileGateway({ chat, chatId: CHAT_ID, devices: [alice, bob] });
      const storage = createMemoryStorage();
      const storageKey = new Uint8Array(32).fill(41);
      let uuidCounter = 0;

      let failNextPut = true;
      const wrappedFetch = async (url, init = {}) => {
        const path = url.slice('https://gateway.test:8443/v1'.length);

        if (init.method === 'PUT' && path.startsWith('/uploads/') && failNextPut) {
          failNextPut = false;
          return {
            headers: { get: () => null },
            ok: false,
            status: 503,
            text: async () =>
              JSON.stringify({ code: 'SERVICE_UNAVAILABLE', message: 'retry', requestId: null }),
          };
        }

        return gateway.fetchImpl(url, init);
      };

      const makeAlice = () =>
        createL2ChatRuntime({
          attachmentStore: createMemoryCacheStore(),
          fetchImpl: wrappedFetch,
          io: stubIo(),
          now: () => T0 + uuidCounter * 1000,
          randomUuid: () => {
            uuidCounter += 1;
            return helpers.uuid('60000000', uuidCounter);
          },
          session: sessionFor(alice, storageKey),
          storage,
          timers: inertTimers,
        });

      const rt1 = makeAlice();
      const okMsgId = await rt1.sendText(CHAT_ID, 'baseline verified');
      await rt1.flushOutbox();
      expect(gateway.state.messages).toHaveLength(1);

      // Enqueue an attachment failure and a queued outbox text before roster changes.
      await expect(
        rt1.sendAttachment(CHAT_ID, {
          bytes: PNG,
          declaredMime: 'image/png',
          filename: 'queued.png',
        })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      gateway.state.nextSendError = { code: 'SERVICE_UNAVAILABLE', status: 503 };
      await rt1.sendText(CHAT_ID, 'queued before rogue');
      await rt1.flushOutbox().catch(() => {});
      expect(gateway.state.messages).toHaveLength(1);

      // Compromised server injects a rogue device into Bob's roster.
      gateway.state.tokens.set(`token-${fakeBob.deviceId}`, fakeBob);
      gateway.state.rosterDevices = [
        signRosterEntry(alice),
        signRosterEntry(bob),
        signRosterEntry(fakeBob),
      ];
      gateway.state.membershipRevision = 2;

      // Every send path must reject with KEY_CHANGE_UNACKNOWLEDGED and send NOTHING to server!
      await expect(rt1.sendText(CHAT_ID, 'secret blocked')).rejects.toMatchObject({
        code: 'KEY_CHANGE_UNACKNOWLEDGED',
      });
      await expect(
        rt1.sendAttachment(CHAT_ID, {
          bytes: PNG,
          declaredMime: 'image/png',
          filename: 'blocked.png',
        })
      ).rejects.toMatchObject({ code: 'KEY_CHANGE_UNACKNOWLEDGED' });

      // flushOutbox must reject KEY_CHANGE_UNACKNOWLEDGED on queued outbox item & create NO wrap for fakeBob!
      await expect(rt1.flushOutbox()).rejects.toMatchObject({ code: 'KEY_CHANGE_UNACKNOWLEDGED' });
      expect(gateway.state.messages).toHaveLength(1);
      expect(gateway.state.messages[0].envelope.header.messageId).toBe(okMsgId);
      expect(
        gateway.state.messages.some((m) =>
          (m.envelope.recipients || []).some((r) => r.deviceId === fakeBob.deviceId)
        )
      ).toBe(false);
      rt1.stop();

      // Restart: pending state survives restart and STILL blocks sending.
      const rt2 = makeAlice();
      let latestView = null;
      const handle = rt2.openChat(CHAT_ID, (v) => {
        latestView = v;
      });
      await handle.ready;

      expect(latestView.keyAlert).toMatchObject({
        type: 'pending',
      });
      expect(latestView.keyAlert.pendingDevices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            deviceId: fakeBob.deviceId,
            displayName: 'Fake Rogue Device',
            userId: bob.userId,
          }),
        ])
      );

      // retryMessage on the failed queued item is also blocked with KEY_CHANGE_UNACKNOWLEDGED.
      const failedAttachmentItem = latestView.items.find((item) => item.type === 'attachment');
      expect(failedAttachmentItem).toBeTruthy();
      await expect(handle.retry(failedAttachmentItem.messageId)).rejects.toMatchObject({
        code: 'KEY_CHANGE_UNACKNOWLEDGED',
      });
      await expect(handle.sendText('still blocked after restart')).rejects.toMatchObject({
        code: 'KEY_CHANGE_UNACKNOWLEDGED',
      });
      expect(gateway.state.messages).toHaveLength(1);

      // Incoming message sent by the unacknowledged fake device still decrypts, labeled "Thiết bị chưa xác nhận".
      const rtFakeBob = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        now: () => T0 + 9000,
        session: sessionFor(fakeBob),
        storage: createMemoryStorage(),
        timers: inertTimers,
      });
      const fakeMsgId = await rtFakeBob.sendText(CHAT_ID, 'tin tu thiet bi moi');
      await rtFakeBob.flushOutbox();
      await rt2.handleInboxEvent({ chatId: CHAT_ID, kind: 'message', objectId: fakeMsgId });

      const unconfirmedItem = latestView.items.find((item) => item.messageId === fakeMsgId);
      expect(unconfirmedItem).toMatchObject({
        text: 'tin tu thiet bi moi',
        unconfirmedDevice: true,
      });

      const bubbleTree = render(
        <ChatMessageBubble
          currentMessage={toGiftedMessage(unconfirmedItem, { myUserId: alice.userId })}
          user={{ _id: alice.userId }}
        />
      );
      expect(bubbleTree.getByTestId('chat-bubble-unconfirmed-device')).toBeTruthy();
      expect(bubbleTree.getByText('Thiết bị chưa xác nhận')).toBeTruthy();
      bubbleTree.unmount();

      // UI banner renders Bob's name + device name, "Xem mã an toàn", and "Tôi đã hiểu, tiếp tục gửi".
      const onViewSafety = jest.fn();
      const onAccept = jest.fn(async (displayedAlert) => {
        await handle.acceptPendingKeys(displayedAlert);
      });
      const banner = render(
        <SafetyNumberBanner
          alert={latestView.keyAlert}
          memberNames={{ [bob.userId]: 'Trần Bob' }}
          onAcceptPending={onAccept}
          onPress={onViewSafety}
        />
      );
      expect(banner.getByText(/Trần Bob/)).toBeTruthy();
      expect(banner.getByText(/Fake Rogue Device/)).toBeTruthy();
      expect(banner.getByTestId('safety-banner-view-safety')).toBeTruthy();
      expect(banner.getByTestId('safety-banner-accept-key')).toBeTruthy();

      await act(async () => {
        fireEvent.press(banner.getByTestId('safety-banner-accept-key'));
      });
      banner.unmount();

      // After user clicks "Tôi đã hiểu, tiếp tục gửi", pending clears and queued+new sends include fakeBob!
      await waitFor(() => expect(latestView.keyAlert).toBeNull());
      await handle.sendText('now allowed');
      await rt2.flushOutbox();

      const postAcceptMsg = gateway.state.messages.find((m) =>
        (m.envelope.recipients || []).some((r) => r.deviceId === fakeBob.deviceId)
      );
      expect(postAcceptMsg).toBeTruthy();
      handle.close();
      rtFakeBob.stop();
      rt2.stop();
    });

    it('blocks sending when own account adds a new self device or a group member adds a device', async () => {
      const group = helpers.makeGroup(3, 1);
      const [alice, bob, carol] = group.devices;
      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: 'Nhóm', type: 'group' };
      const gateway = createFakeGateway({ chat, chatId: CHAT_ID, devices: [alice, bob, carol] });
      const storage = createMemoryStorage();
      const storageKey = new Uint8Array(32).fill(42);

      const rt = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        session: sessionFor(alice, storageKey),
        storage,
        timers: inertTimers,
      });

      await rt.sendText(CHAT_ID, 'group hello');

      // Add a new device for Alice herself (self's new device).
      const aliceLaptop = makeDevice({
        deviceId: helpers.uuid('70000000', 2),
        displayName: 'Alice Laptop',
        keyVersion: 1,
        userId: alice.userId,
      });
      gateway.state.rosterDevices = [
        signRosterEntry(alice),
        signRosterEntry(aliceLaptop),
        signRosterEntry(bob),
        signRosterEntry(carol),
      ];
      gateway.state.membershipRevision = 2;

      await expect(rt.sendText(CHAT_ID, 'blocked self device')).rejects.toMatchObject({
        code: 'KEY_CHANGE_UNACKNOWLEDGED',
      });
      const selfPendingInfo = await rt.getSafetyInfo(CHAT_ID);
      await rt.acceptPendingKeys(CHAT_ID, selfPendingInfo.keyAlert);
      await rt.sendText(CHAT_ID, 'allowed self device');

      // Now Carol bumps to keyVersion 2 -> also blocked until accepted!
      const carolV2 = makeDevice({
        deviceId: carol.deviceId,
        displayName: 'Carol v2',
        keyVersion: 2,
        userId: carol.userId,
      });
      gateway.state.rosterDevices = [
        signRosterEntry(alice),
        signRosterEntry(aliceLaptop),
        signRosterEntry(bob),
        signRosterEntry(carolV2),
      ];
      gateway.state.membershipRevision = 3;

      await expect(rt.sendText(CHAT_ID, 'blocked group member')).rejects.toMatchObject({
        code: 'KEY_CHANGE_UNACKNOWLEDGED',
      });
      rt.stop();
    });

    it('binds keydir to (uid, deviceId) so re-registering the same uid with a new deviceId does not mark record corrupted', async () => {
      const group = helpers.makeGroup(2, 1);
      const [alice1, bob] = group.devices;
      const alice2 = makeDevice({
        deviceId: helpers.uuid('70000000', 3),
        keyVersion: 1,
        userId: alice1.userId,
      });
      const storage = createMemoryStorage();
      const key1 = new Uint8Array(32).fill(51);
      const key2 = new Uint8Array(32).fill(52);

      const dir1 = createKeyDirectory({
        getDeviceContext: async () => ({ deviceId: alice1.deviceId, uid: alice1.userId }),
        getRecordKey: async () => key1,
        storage,
      });
      await dir1.learn([signRosterEntry(alice1), signRosterEntry(bob)]);

      const dir2 = createKeyDirectory({
        getDeviceContext: async () => ({ deviceId: alice2.deviceId, uid: alice1.userId }),
        getRecordKey: async () => key2,
        storage,
      });
      await dir2.load();
      expect(dir2.isCorrupted()).toBe(false);
      await expect(dir2.learn([signRosterEntry(alice2), signRosterEntry(bob)])).resolves.toBeUndefined();
      expect(dir2.lookup(bob)).toBeTruthy();

      const keySlot1 = `${KEYDIR_STORAGE_PREFIX}:${encodeURIComponent(alice1.userId)}:${encodeURIComponent(alice1.deviceId)}`;
      const keySlot2 = `${KEYDIR_STORAGE_PREFIX}:${encodeURIComponent(alice1.userId)}:${encodeURIComponent(alice2.deviceId)}`;
      expect(keySlot1).not.toBe(keySlot2);
      expect(await storage.getItem(keySlot1)).toBeTruthy();
      expect(await storage.getItem(keySlot2)).toBeTruthy();
    });

    it('treats transient SecureStore key errors as KEYDIR_KEY_UNAVAILABLE for retry without corrupting, and resets corrupted records only on explicit user action', async () => {
      const group = helpers.makeGroup(2, 1);
      const [alice, bob] = group.devices;
      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: null, type: 'direct' };
      const gateway = createFakeGateway({ chat, chatId: CHAT_ID, devices: group.devices });
      const storage = createMemoryStorage();
      const storageKey = new Uint8Array(32).fill(61);

      const rt1 = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        session: sessionFor(alice, storageKey),
        storage,
        timers: inertTimers,
      });
      await rt1.sendText(CHAT_ID, 'first');
      const info1 = await rt1.getSafetyInfo(CHAT_ID);
      await rt1.markSafetyVerified(CHAT_ID, info1);
      rt1.stop();

      // Transient SecureStore read failure on next startup:
      let keyUnavailable = true;
      const transientSession = {
        ...sessionFor(alice, storageKey),
        getLocalStorageKey: async () => {
          if (keyUnavailable) {
            throw new Error('Keystore temporarily busy');
          }
          return storageKey;
        },
      };

      const rtTransient = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        session: transientSession,
        storage,
        timers: inertTimers,
      });

      let view = null;
      const handle = rtTransient.openChat(CHAT_ID, (v) => {
        view = v;
      });
      await handle.ready;

      expect(rtTransient.keyDirectory.isCorrupted()).toBe(false);
      expect(view.keyAlert).toMatchObject({ type: 'key-unavailable' });
      await expect(handle.sendText('wait for key')).rejects.toMatchObject({
        code: 'KEYDIR_KEY_UNAVAILABLE',
      });

      // Retry after SecureStore recovers: intact record loads and verified state stays intact!
      keyUnavailable = false;
      await handle.retryKeyDirectory();
      expect(view.keyAlert).toBeNull();
      const infoRecovered = await handle.getSafetyInfo();
      expect(infoRecovered.verified).toBe(true);
      handle.close();
      rtTransient.stop();

      // Now genuinely tamper with ciphertext -> corrupted -> automatic reset NEVER runs, only explicit reset does.
      const keyDirKey = `${KEYDIR_STORAGE_PREFIX}:${encodeURIComponent(alice.userId)}:${encodeURIComponent(alice.deviceId)}`;
      const sealed = JSON.parse(await storage.getItem(keyDirKey));
      sealed.ciphertext = helpers.flipB64(sealed.ciphertext, 0, 0);
      await storage.setItem(keyDirKey, JSON.stringify(sealed));

      const rtCorrupt = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        session: sessionFor(alice, storageKey),
        storage,
        timers: inertTimers,
      });
      let corruptView = null;
      const corruptHandle = rtCorrupt.openChat(CHAT_ID, (v) => {
        corruptView = v;
      });
      await corruptHandle.ready;

      expect(rtCorrupt.keyDirectory.isCorrupted()).toBe(true);
      expect(corruptView.keyAlert).toMatchObject({ type: 'corrupted' });
      // Verify old record was NOT wiped automatically:
      expect(JSON.parse(await storage.getItem(keyDirKey)).ciphertext).toBe(sealed.ciphertext);

      corruptHandle.close();
      await corruptHandle.resetCorruptedKeyDirectory();
      expect(rtCorrupt.keyDirectory.isCorrupted()).toBe(false);
      expect(await storage.getItem(keyDirKey)).toBeNull();

      // Everyone is treated as unverified after reset.
      const reopenHandle = rtCorrupt.openChat(CHAT_ID, () => {});
      await reopenHandle.ready;
      const afterResetInfo = await reopenHandle.getSafetyInfo();
      expect(afterResetInfo.verified).toBe(false);
      reopenHandle.close();
      rtCorrupt.stop();
    });

    it('binds markSafetyVerified to the displayed keys and rejects SAFETY_ROSTER_MISMATCH if roster changed between display and verify', async () => {
      const group = helpers.makeGroup(2, 1);
      const [alice, bob] = group.devices;
      const bobNew = makeDevice({
        deviceId: helpers.uuid('70000000', 4),
        displayName: 'Bob New Device',
        keyVersion: 1,
        userId: bob.userId,
      });
      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: null, type: 'direct' };
      const gateway = createFakeGateway({ chat, chatId: CHAT_ID, devices: [alice, bob] });

      const rt = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        session: sessionFor(alice),
        storage: createMemoryStorage(),
        timers: inertTimers,
      });

      const displayedInfo = await rt.getSafetyInfo(CHAT_ID);
      expect(displayedInfo.verified).toBe(false);

      // Server updates roster after SafetyNumber modal was displayed, before user confirms!
      gateway.state.rosterDevices = [
        signRosterEntry(alice),
        signRosterEntry(bob),
        signRosterEntry(bobNew),
      ];
      gateway.state.membershipRevision = 2;

      await expect(rt.markSafetyVerified(CHAT_ID, displayedInfo)).rejects.toMatchObject({
        code: 'SAFETY_ROSTER_MISMATCH',
      });
      expect(rt.keyDirectory.isVerified([alice, bob])).toBe(false);

      // SafetyNumber component displays mismatch/roster-drift error instead of verified badge!
      const failingVerify = jest.fn((infoArg) => rt.markSafetyVerified(CHAT_ID, infoArg));
      render(
        <SafetyNumber
          info={displayedInfo}
          onClose={() => {}}
          onVerify={failingVerify}
          visible
        />
      );

      await act(async () => {
        fireEvent.press(screen.getByTestId('safety-manual-verify-button'));
      });

      expect(screen.getByTestId('safety-verify-error')).toBeTruthy();
      expect(screen.queryByTestId('safety-verified-badge')).toBeNull();
      rt.stop();
    });
  });

  describe('8. Phantom members, per-chat membership locks, and snapshot-bound acceptPending', () => {
    const syncGatewayRoster = (gateway, devices, revision) => {
      const users = [...new Set(devices.map((device) => device.userId))].sort();
      gateway.state.rosterDevices = devices.map((device) => ({
        ...device.bundle,
        ...(device.displayName ? { displayName: device.displayName } : {}),
        bundleSignature: signDeviceBundle({
          deviceId: device.deviceId,
          keyVersion: device.keyVersion,
          keys: device.keys,
        }).bundleSignature,
      }));
      gateway.state.deviceVersions = users.map((userId) => ({ userId, version: revision }));
      gateway.state.membershipRevision = revision;
    };

    const makePeer = (seedHex, index, displayName) => {
      const userId = helpers.uuid('10000000', index);
      const deviceId = helpers.uuid(seedHex, index);
      const keys = sec.generateDeviceKeys();
      const bundle = sec.makePublicBundle({ deviceId, keyVersion: 1, keys, userId });

      return { bundle, deviceId, displayName, keyVersion: 1, keys, userId };
    };

    it('rejects DIRECT_ROSTER_INVALID when server injects an unseen user or a known cross-chat user into a direct chat, switches direct to group, or mismatches selected friend, without crashing on 0-device peer', async () => {
      const [alice, bob] = helpers.makeGroup(2, 1).devices;
      const carolKnownFromGroup = makePeer('80000000', 3, 'Carol Known');
      const eveStranger = makePeer('80000000', 4, 'Eve Stranger');
      const groupChatId = helpers.uuid('30000000', 2);

      const directChat = {
        createdAt: T0,
        id: CHAT_ID,
        membershipRevision: 1,
        name: null,
        type: 'direct',
      };
      const groupChat = {
        createdAt: T0,
        id: groupChatId,
        membershipRevision: 1,
        name: 'Nhóm khác',
        type: 'group',
      };

      const chats = [directChat, groupChat];
      let directDevices = [alice, bob];
      let groupDevices = [alice, carolKnownFromGroup];

      const directGateway = createFakeGateway({
        chat: directChat,
        chatId: CHAT_ID,
        devices: [alice, bob],
      });
      const groupGateway = createFakeGateway({
        chat: groupChat,
        chatId: groupChatId,
        devices: [alice, carolKnownFromGroup],
      });

      const storage = createMemoryStorage();
      const storageKey = new Uint8Array(32).fill(71);

      const fetchImpl = async (url, init = {}) => {
        const path = url.slice('https://gateway.test:8443/v1'.length);

        if (path === '/chats') {
          return {
            headers: { get: () => null },
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ items: chats, nextCursor: null }),
          };
        }

        if (path.startsWith(`/chats/${groupChatId}`)) {
          return groupGateway.fetchImpl(url, init);
        }

        return directGateway.fetchImpl(url, init);
      };

      const makeAlice = () =>
        createL2ChatRuntime({
          fetchImpl,
          io: stubIo(),
          session: sessionFor(alice, storageKey),
          storage,
          timers: inertTimers,
        });

      const rt1 = makeAlice();
      // Baseline: establish direct chat (Alice + Bob) and learn Carol inside another group chat.
      await rt1.sendText(CHAT_ID, 'chao bob', {
        chatType: 'direct',
        expectedPeerUserId: bob.userId,
      });
      await rt1.sendText(groupChatId, 'chao carol');
      expect(rt1.keyDirectory.lookup(carolKnownFromGroup)).toBeTruthy();

      // 1) Server injects an UNSEEN stranger into Alice+Bob's direct chat:
      syncGatewayRoster(directGateway, [alice, bob, eveStranger], 2);
      await expect(rt1.sendText(CHAT_ID, 'blocked stranger')).rejects.toMatchObject({
        code: 'DIRECT_ROSTER_INVALID',
      });
      expect(rt1.keyDirectory.lookup(eveStranger)).toBeNull();
      expect(directGateway.state.messages).toHaveLength(1);

      // 2) Server swaps or injects a user ALREADY KNOWN from another chat (Carol) into direct chat:
      syncGatewayRoster(directGateway, [alice, carolKnownFromGroup], 3);
      await expect(rt1.sendText(CHAT_ID, 'blocked known user')).rejects.toMatchObject({
        code: 'DIRECT_ROSTER_INVALID',
      });

      // UI opens direct chat -> red alert displayed, NO accept button rendered!
      let directView = null;
      const badHandle = rt1.openChat(CHAT_ID, (v) => {
        directView = v;
      });
      await badHandle.ready;
      expect(directView.keyAlert).toMatchObject({ type: 'direct-invalid' });
      const badBanner = render(
        <SafetyNumberBanner alert={directView.keyAlert} onAcceptPending={jest.fn()} />
      );
      expect(badBanner.queryByTestId('safety-banner-accept-key')).toBeNull();
      badBanner.unmount();
      badHandle.close();

      // 3) Restoring Alice+Bob works again; then server tries flipping direct chat type to 'group':
      syncGatewayRoster(directGateway, directDevices, 4);
      directChat.type = 'group';
      await expect(rt1.sendText(CHAT_ID, 'blocked direct->group')).rejects.toMatchObject({
        code: 'DIRECT_ROSTER_INVALID',
      });
      directChat.type = 'direct';

      // 4) Direct chat opened from Friends targeting Carol instead of Bob rejects DIRECT_ROSTER_INVALID:
      await expect(
        rt1.sendText(CHAT_ID, 'wrong friend chat', {
          chatType: 'direct',
          expectedPeerUserId: carolKnownFromGroup.userId,
        })
      ).rejects.toMatchObject({ code: 'DIRECT_ROSTER_INVALID' });

      // Even on a fresh direct chat opened from Friends, server returning wrong peer rejects:
      const selectedFriendChatId = helpers.uuid('30000000', 3);
      const selectedChat = {
        createdAt: T0,
        id: selectedFriendChatId,
        membershipRevision: 1,
        name: null,
        type: 'direct',
      };
      chats.push(selectedChat);
      const wrongPeerGateway = createFakeGateway({
        chat: selectedChat,
        chatId: selectedFriendChatId,
        devices: [alice, eveStranger],
      });
      const rtFriendsCheck = createL2ChatRuntime({
        fetchImpl: wrongPeerGateway.fetchImpl,
        io: stubIo(),
        session: sessionFor(alice),
        storage: createMemoryStorage(),
        timers: inertTimers,
      });
      await expect(
        rtFriendsCheck.sendText(selectedFriendChatId, 'hi bob', {
          chatType: 'direct',
          expectedPeerUserId: bob.userId,
        })
      ).rejects.toMatchObject({ code: 'DIRECT_ROSTER_INVALID' });
      rtFriendsCheck.stop();

      // 5) One side deletes account (0 active devices for Bob) -> no crash in getSafetyInfo/openChat/SafetyNumber!
      directGateway.state.rosterDevices = directGateway.state.rosterDevices.filter(
        (d) => d.userId === alice.userId
      );
      directGateway.state.membershipRevision = 5;
      directGateway.state.deviceVersions = [
        { userId: alice.userId, version: 5 },
        { userId: bob.userId, version: 5 },
      ];
      const deletedPeerInfo = await rt1.getSafetyInfo(CHAT_ID);
      expect(deletedPeerInfo.number).toBeNull();
      expect(deletedPeerInfo.devices).toHaveLength(1);
      const modalZeroDevices = render(
        <SafetyNumber info={deletedPeerInfo} onClose={() => {}} visible />
      );
      expect(modalZeroDevices.getByTestId('safety-number')).toBeTruthy();
      modalZeroDevices.unmount();

      rt1.stop();
    });

    it('treats new and returning group members as MEMBER_CHANGE_UNACKNOWLEDGED across send/attachment/retry/flush/ROSTER_CHANGED and restart, and only TOFU-pins their keys on acceptance', async () => {
      const [alice, bob, carol] = helpers.makeGroup(3, 1).devices;
      const daveNew = makePeer('81000000', 5, 'Dave Desktop');
      daveNew.userId = helpers.uuid('10000000', 5);
      daveNew.bundle = sec.makePublicBundle({
        deviceId: daveNew.deviceId,
        keyVersion: 1,
        keys: daveNew.keys,
        userId: daveNew.userId,
      });

      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: 'Nhom Kin', type: 'group' };
      const gateway = createFileGateway({ chat, chatId: CHAT_ID, devices: [alice, bob, carol] });
      const storage = createMemoryStorage();
      const storageKey = new Uint8Array(32).fill(72);
      let failNextPut = true;
      let uuidCounter = 0;

      const wrappedFetch = async (url, init = {}) => {
        const path = url.slice('https://gateway.test:8443/v1'.length);

        if (init.method === 'PUT' && path.startsWith('/uploads/') && failNextPut) {
          failNextPut = false;
          return {
            headers: { get: () => null },
            ok: false,
            status: 503,
            text: async () =>
              JSON.stringify({ code: 'SERVICE_UNAVAILABLE', message: 'retry', requestId: null }),
          };
        }

        return gateway.fetchImpl(url, init);
      };

      const makeAlice = () =>
        createL2ChatRuntime({
          attachmentStore: createMemoryCacheStore(),
          fetchImpl: wrappedFetch,
          io: stubIo(),
          now: () => T0 + uuidCounter * 1000,
          randomUuid: () => {
            uuidCounter += 1;
            return helpers.uuid('62000000', uuidCounter);
          },
          session: sessionFor(alice, storageKey),
          storage,
          timers: inertTimers,
        });

      const rt1 = makeAlice();
      // Baseline TOFU of initial group [alice, bob, carol].
      await rt1.sendText(CHAT_ID, 'nhom khoi tao');
      await rt1.flushOutbox();
      expect(gateway.state.messages).toHaveLength(1);

      // Prepare both a failed attachment upload AND a pending outbox message (for ROSTER_CHANGED test).
      await expect(
        rt1.sendAttachment(CHAT_ID, {
          bytes: PNG,
          declaredMime: 'image/png',
          filename: 'group-file.png',
        })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      gateway.state.nextSendError = { code: 'SERVICE_UNAVAILABLE', status: 503 };
      await rt1.sendText(CHAT_ID, 'queued before phantom member');
      await rt1.flushOutbox().catch(() => {});
      expect(gateway.state.messages).toHaveLength(1);

      // Malicious server inserts an unseen member Dave into the group!
      gateway.state.tokens.set(`token-${daveNew.deviceId}`, daveNew);
      syncGatewayRoster(gateway, [alice, bob, carol, daveNew], 2);

      // Dave MUST NOT be TOFU-pinned before acceptance!
      await expect(rt1.sendText(CHAT_ID, 'blocked text')).rejects.toMatchObject({
        code: 'MEMBER_CHANGE_UNACKNOWLEDGED',
      });
      expect(rt1.keyDirectory.lookup(daveNew)).toBeNull();
      await expect(
        rt1.sendAttachment(CHAT_ID, {
          bytes: PNG,
          declaredMime: 'image/png',
          filename: 'blocked.png',
        })
      ).rejects.toMatchObject({ code: 'MEMBER_CHANGE_UNACKNOWLEDGED' });
      await expect(rt1.flushOutbox()).rejects.toMatchObject({
        code: 'MEMBER_CHANGE_UNACKNOWLEDGED',
      });
      expect(gateway.state.messages).toHaveLength(1);
      expect(
        gateway.state.messages.some((m) =>
          (m.envelope.recipients || []).some((r) => r.userId === daveNew.userId)
        )
      ).toBe(false);
      rt1.stop();

      // Restart: pending member persists and retry + flushOutbox + sendText still block!
      const rt2 = makeAlice();
      let view = null;
      const handle = rt2.openChat(CHAT_ID, (v) => {
        view = v;
      });
      await handle.ready;
      expect(rt2.keyDirectory.lookup(daveNew)).toBeNull();
      expect(view.keyAlert).toMatchObject({ type: 'pending-members' });

      const failedAttachment = view.items.find((item) => item.type === 'attachment');
      await expect(handle.retry(failedAttachment.messageId)).rejects.toMatchObject({
        code: 'MEMBER_CHANGE_UNACKNOWLEDGED',
      });
      await expect(rt2.flushOutbox()).rejects.toMatchObject({
        code: 'MEMBER_CHANGE_UNACKNOWLEDGED',
      });

      // UI banner shows Dave's name + accept button.
      const banner = render(
        <SafetyNumberBanner
          alert={view.keyAlert}
          memberNames={{ [daveNew.userId]: 'Đặng Dave' }}
          onAcceptPending={(displayed) => handle.acceptPendingKeys(displayed)}
          onPress={jest.fn()}
        />
      );
      expect(banner.getByText(/Đặng Dave/)).toBeTruthy();
      expect(banner.getByTestId('safety-banner-view-safety')).toBeTruthy();
      expect(banner.getByTestId('safety-banner-accept-key')).toBeTruthy();

      await act(async () => {
        fireEvent.press(banner.getByTestId('safety-banner-accept-key'));
      });
      banner.unmount();

      // Only NOW is Dave TOFU-pinned and queued/new messages wrap for Dave!
      expect(rt2.keyDirectory.lookup(daveNew)).toBeTruthy();
      await handle.sendText('sau khi xac nhan Dave');
      await rt2.flushOutbox();
      expect(
        gateway.state.messages.some((m) =>
          (m.envelope.recipients || []).some((r) => r.userId === daveNew.userId)
        )
      ).toBe(true);

      // Bob leaves the group, then returns later -> must be confirmed again!
      syncGatewayRoster(gateway, [alice, carol, daveNew], 3);
      await handle.sendText('bob da roi nhom');
      syncGatewayRoster(gateway, [alice, bob, carol, daveNew], 4);
      await expect(handle.sendText('bob quay lai')).rejects.toMatchObject({
        code: 'MEMBER_CHANGE_UNACKNOWLEDGED',
      });
      expect(view.keyAlert.pendingMembers).toEqual(
        expect.arrayContaining([expect.objectContaining({ userId: bob.userId })])
      );
      await handle.acceptPendingKeys(view.keyAlert);
      await handle.sendText('bob duoc chap nhan lai');

      handle.close();
      rt2.stop();
    });

    it('rejects ROSTER_CHANGED re-encrypt in flushOutbox when a phantom member joins mid-flush', async () => {
      const [alice, bob, carol] = helpers.makeGroup(3, 1).devices;
      const davePhantom = makePeer('82000000', 6, 'Dave Phantom');
      davePhantom.userId = helpers.uuid('10000000', 6);
      davePhantom.bundle = sec.makePublicBundle({
        deviceId: davePhantom.deviceId,
        keyVersion: 1,
        keys: davePhantom.keys,
        userId: davePhantom.userId,
      });

      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: 'Nhom', type: 'group' };
      const gateway = createFakeGateway({ chat, chatId: CHAT_ID, devices: [alice, bob, carol] });
      const rt = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        session: sessionFor(alice),
        storage: createMemoryStorage(),
        timers: inertTimers,
      });

      await rt.sendText(CHAT_ID, 'baseline');
      await rt.flushOutbox();

      gateway.state.beforeSend = () => {
        syncGatewayRoster(gateway, [alice, bob, carol, davePhantom], 2);
      };
      await rt.sendText(CHAT_ID, 'in flight');
      await expect(rt.flushOutbox()).rejects.toMatchObject({
        code: 'MEMBER_CHANGE_UNACKNOWLEDGED',
      });
      expect(gateway.state.messages).toHaveLength(1);
      expect(rt.keyDirectory.lookup(davePhantom)).toBeNull();
      rt.stop();
    });

    it('binds acceptPendingKeys and acceptPendingMembers to the exact displayed keys and members; refuses stale banner and re-emits updated banner on drift', async () => {
      const [alice, bob, carol] = helpers.makeGroup(3, 1).devices;
      const bobDev2 = makePeer('83000000', 10, 'Bob Tablet');
      bobDev2.userId = bob.userId;
      bobDev2.bundle = sec.makePublicBundle({
        deviceId: bobDev2.deviceId,
        keyVersion: 1,
        keys: bobDev2.keys,
        userId: bob.userId,
      });
      const bobDev3 = makePeer('83000000', 11, 'Bob Sneak Device');
      bobDev3.userId = bob.userId;
      bobDev3.bundle = sec.makePublicBundle({
        deviceId: bobDev3.deviceId,
        keyVersion: 1,
        keys: bobDev3.keys,
        userId: bob.userId,
      });
      const daveNew = makePeer('83000000', 12, 'Dave Phone');
      daveNew.userId = helpers.uuid('10000000', 12);
      daveNew.bundle = sec.makePublicBundle({
        deviceId: daveNew.deviceId,
        keyVersion: 1,
        keys: daveNew.keys,
        userId: daveNew.userId,
      });
      const mallorySneak = makePeer('83000000', 13, 'Mallory Sneak');
      mallorySneak.userId = helpers.uuid('10000000', 13);
      mallorySneak.bundle = sec.makePublicBundle({
        deviceId: mallorySneak.deviceId,
        keyVersion: 1,
        keys: mallorySneak.keys,
        userId: mallorySneak.userId,
      });

      const chat = { createdAt: T0, id: CHAT_ID, membershipRevision: 1, name: 'Nhom', type: 'group' };
      const gateway = createFakeGateway({ chat, chatId: CHAT_ID, devices: [alice, bob, carol] });
      const rt = createL2ChatRuntime({
        fetchImpl: gateway.fetchImpl,
        io: stubIo(),
        session: sessionFor(alice),
        storage: createMemoryStorage(),
        timers: inertTimers,
      });

      let latest = null;
      const handle = rt.openChat(CHAT_ID, (v) => {
        latest = v;
      });
      await handle.ready;
      await handle.sendText('ok');

      // Case A: Banner displays bobDev2; before user taps accept, roster adds bobDev3!
      syncGatewayRoster(gateway, [alice, bob, bobDev2, carol], 2);
      await expect(handle.sendText('trigger banner A')).rejects.toMatchObject({
        code: 'KEY_CHANGE_UNACKNOWLEDGED',
      });
      const staleDeviceBanner = latest.keyAlert;

      syncGatewayRoster(gateway, [alice, bob, bobDev2, bobDev3, carol], 3);
      await expect(handle.acceptPendingKeys(staleDeviceBanner)).rejects.toMatchObject({
        code: 'PENDING_ROSTER_MISMATCH',
      });
      // NOTHING accepted; updated banner now lists BOTH bobDev2 and bobDev3!
      expect(rt.keyDirectory.lookup(bobDev2)).toBeNull();
      expect(rt.keyDirectory.lookup(bobDev3)).toBeNull();
      expect(latest.keyAlert.pendingDevices).toHaveLength(2);

      // Accepting the updated banner works:
      await handle.acceptPendingKeys(latest.keyAlert);
      expect(rt.keyDirectory.lookup(bobDev2)).toBeTruthy();
      expect(rt.keyDirectory.lookup(bobDev3)).toBeTruthy();

      // Case B: Banner displays new member daveNew; before user taps accept, roster sneaks in mallorySneak!
      syncGatewayRoster(gateway, [alice, bob, bobDev2, bobDev3, carol, daveNew], 4);
      await expect(handle.sendText('trigger banner B')).rejects.toMatchObject({
        code: 'MEMBER_CHANGE_UNACKNOWLEDGED',
      });
      const staleMemberBanner = latest.keyAlert;

      syncGatewayRoster(
        gateway,
        [alice, bob, bobDev2, bobDev3, carol, daveNew, mallorySneak],
        5
      );
      await expect(handle.acceptPendingMembers(staleMemberBanner)).rejects.toMatchObject({
        code: 'PENDING_ROSTER_MISMATCH',
      });
      // NEITHER daveNew NOR mallorySneak is accepted or TOFU-pinned; banner re-appears with BOTH!
      expect(rt.keyDirectory.lookup(daveNew)).toBeNull();
      expect(rt.keyDirectory.lookup(mallorySneak)).toBeNull();
      expect(latest.keyAlert).toMatchObject({ type: 'pending-members' });
      expect(latest.keyAlert.pendingMembers).toHaveLength(2);
      await expect(handle.sendText('still blocked')).rejects.toMatchObject({
        code: 'MEMBER_CHANGE_UNACKNOWLEDGED',
      });

      // Confirming the refreshed banner accepts both and unblocks sending:
      await handle.acceptPendingMembers(latest.keyAlert);
      expect(rt.keyDirectory.lookup(daveNew)).toBeTruthy();
      expect(rt.keyDirectory.lookup(mallorySneak)).toBeTruthy();
      await handle.sendText('now unblocked');

      handle.close();
      rt.stop();
    });
  });
});
