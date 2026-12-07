import React from 'react';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react-native';

import Login from '../../src/screens/Login';
import { RootNavigator } from '../../src/App';
import Account from '../../src/screens/Account';
import Devices from '../../src/screens/Devices';
import { ApiError } from '../../src/api/messagesApi';
import { generateDeviceKeys } from '../../src/security';
import { devicesApi, createDevicesApi } from '../../src/api/devicesApi';
import { createAuthSession } from '../../src/platform/security/authSession';
import { BiometricLockContext } from '../../src/contexts/BiometricLockContext';
import { AuthenticatedUserProvider } from '../../src/contexts/AuthenticatedUserContext';
import {
  INTEGRITY_WARNINGS,
  checkDeviceIntegrity,
  reportIntegrityFindings,
} from '../../src/platform/integrity';
import {
  signDeviceBundle,
  deviceComparisonCode,
  verifyDeviceBundleSignature,
} from '../../src/platform/security/authSigning';

/* eslint-disable global-require */
jest.mock('expo-secure-store', () => require('./auth-gateway').createMemorySecureStore());
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');

  return { SafeAreaView: View };
});

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));

let mockIsDevice = true;
jest.mock('expo-device', () => ({
  get isDevice() {
    return mockIsDevice;
  },
  isRootedExperimentalAsync: jest.fn(async () => false),
}));

jest.mock('expo-screen-capture', () => ({
  usePreventScreenCapture: jest.fn(),
}));

jest.mock('expo-notifications', () => ({
  AndroidImportance: { DEFAULT: 3 },
  getExpoPushTokenAsync: jest.fn(),
  getPermissionsAsync: jest.fn(async () => ({ granted: false })),
  requestPermissionsAsync: jest.fn(async () => ({ granted: false })),
  setNotificationChannelAsync: jest.fn(),
  setNotificationHandler: jest.fn(),
}));

jest.mock('@react-navigation/native', () => ({
  NavigationContainer: ({ children }) => children,
  useFocusEffect: jest.fn(),
  useNavigation: () => ({ navigate: jest.fn() }),
}));

/* eslint-disable react/prop-types */
jest.mock('@react-navigation/stack', () => ({
  createStackNavigator: () => ({
    Navigator: ({ children }) => children,
    Screen: ({ name }) => {
      const { Text } = require('react-native');

      return name === 'Chats' || name === 'Login' || name === 'Home' ? (
        <Text>{`SCREEN:${name}`}</Text>
      ) : null;
    },
  }),
}));
/* eslint-enable react/prop-types */

jest.mock('@react-navigation/bottom-tabs', () => ({
  createBottomTabNavigator: () => ({
    Navigator: ({ children }) => children,
    Screen: () => null,
  }),
}));

jest.mock('expo-constants', () => ({
  appOwnership: 'standalone',
  executionEnvironment: 'bare',
  expoConfig: { extra: {} },
}));

jest.mock('../../src/contexts/UnreadMessagesContext', () => {
  const ReactActual = require('react');

  return {
    UnreadMessagesContext: ReactActual.createContext({ unreadCount: 0 }),
    UnreadMessagesProvider: ({ children }) => children,
  };
});

jest.mock('../../src/screens/Chat', () => () => null);
jest.mock('../../src/screens/Chats', () => () => null);
jest.mock('../../src/screens/ChatInfo', () => () => null);
jest.mock('../../src/screens/Group', () => () => null);

jest.mock('react-native-popup-menu', () => ({
  Menu: ({ children }) => children,
  MenuOption: () => null,
  MenuOptions: ({ children }) => children,
  MenuProvider: ({ children }) => children,
  MenuTrigger: ({ children }) => children,
}));

const SecureStore = require('expo-secure-store');
const AsyncStorage = require('@react-native-async-storage/async-storage');
const Device = require('expo-device');
const { createFakeGateway } = require('./auth-gateway');
/* eslint-enable global-require */

jest.setTimeout(30000);

const BASE_URL = 'https://gateway.test:8443/v1';
const SOCKET_URL = 'https://gateway.test:8443';
const EMAIL = 'ann@example.com';
const PASSWORD = 'correct horse battery';
const NEW_PASSWORD = 'new correct horse battery!';

const createSessionWithRoutes = ({ gateway, onReauth, onPassword, onDelete } = {}) => {
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname.replace(/^\/v1/, '');
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;

    if (method === 'POST' && path === '/auth/reauth') {
      if (onReauth) {
        return onReauth(body);
      }

      return {
        headers: { get: () => null },
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            expiresAt: Date.now() + 300000,
            reauthToken: 'reauth-token-0123456789abcdef',
          }),
      };
    }

    if (method === 'POST' && path === '/me/password') {
      return onPassword(body);
    }

    if (method === 'POST' && path === '/me/delete') {
      return onDelete(body);
    }

    return gateway.fetch(url, init);
  };

  return createAuthSession({
    baseUrl: BASE_URL,
    fetchImpl,
    l2: { clear: jest.fn(), set: jest.fn() },
    push: { register: async () => false, unregister: async () => false },
    socketUrl: SOCKET_URL,
  });
};

describe('Account screen: change password & delete account', () => {
  beforeEach(async () => {
    SecureStore.data.clear();
    await AsyncStorage.clear();
    jest.clearAllMocks();
  });

  it('changes password after reauth and validates confirmation', async () => {
    const gateway = createFakeGateway();
    const passwordCalls = [];
    const session = createSessionWithRoutes({
      gateway,
      onPassword: async (body) => {
        passwordCalls.push(body);
        return { headers: { get: () => null }, ok: true, status: 204, text: async () => '' };
      },
    });

    await session.register({ displayName: 'Ann', email: EMAIL, password: PASSWORD });

    render(
      <AuthenticatedUserProvider session={session}>
        <Account />
      </AuthenticatedUserProvider>
    );

    fireEvent.changeText(screen.getByPlaceholderText('Mật khẩu hiện tại'), PASSWORD);
    fireEvent.changeText(screen.getByPlaceholderText('Mật khẩu mới (12-128 ký tự)'), NEW_PASSWORD);
    fireEvent.changeText(screen.getByPlaceholderText('Nhập lại mật khẩu mới'), NEW_PASSWORD);

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Cập nhật mật khẩu'));
    });

    await waitFor(() =>
      expect(screen.getByText('Đã đổi mật khẩu. Các phiên trên thiết bị khác đã được thu hồi.')).toBeTruthy()
    );
    expect(passwordCalls).toEqual([
      {
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
        reauthToken: 'reauth-token-0123456789abcdef',
      },
    ]);
  });

  it('keeps local keys and outbox on 409 conflict, and wipes only the deleted UID data on 202', async () => {
    const gateway = createFakeGateway();
    let deleteStatus = 409;
    const session = createSessionWithRoutes({
      gateway,
      onDelete: async () => {
        if (deleteStatus === 409) {
          return {
            headers: { get: () => null },
            ok: false,
            status: 409,
            text: async () =>
              JSON.stringify({
                code: 'CONFLICT',
                message: 'Transfer group ownership first',
                requestId: 'req-del-409',
              }),
          };
        }

        return {
          headers: { get: () => null },
          ok: true,
          status: 202,
          text: async () =>
            JSON.stringify({
              jobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              status: 'accepted',
            }),
        };
      },
    });

    await session.register({ displayName: 'Ann', email: EMAIL, password: PASSWORD });
    const { deviceId, user } = session.getSnapshot();
    const otherUid = '99999999-9999-4999-8999-999999999999';

    await AsyncStorage.setItem(`wc:outbox:v1:${user.uid}:${deviceId}:chat1:msg1`, 'sealed-mine');
    await AsyncStorage.setItem(`wc:counter:v1:${user.uid}:${deviceId}`, '100');
    await AsyncStorage.setItem(`wc:sync-cursor:v1:${user.uid}:${deviceId}`, '15');
    await AsyncStorage.setItem(`wc:outbox:v1:${otherUid}:dev2:chat2:msg2`, 'sealed-other');

    render(
      <AuthenticatedUserProvider session={session}>
        <Account />
      </AuthenticatedUserProvider>
    );

    fireEvent.press(screen.getByText('Xóa tài khoản của tôi'));
    fireEvent.changeText(screen.getByPlaceholderText('Nhập lại mật khẩu để xác nhận xóa'), PASSWORD);
    fireEvent.changeText(
      screen.getByPlaceholderText('Nhập DELETE_MY_ACCOUNT để xác nhận'),
      'DELETE_MY_ACCOUNT'
    );

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Xác nhận xóa tài khoản'));
    });

    await waitFor(() =>
      expect(screen.getByText(/xung đột trạng thái/)).toBeTruthy()
    );
    expect(SecureStore.data.has(`wc.dev.${user.uid}.${deviceId}.1`)).toBe(true);
    expect(await AsyncStorage.getItem(`wc:outbox:v1:${user.uid}:${deviceId}:chat1:msg1`)).toBe(
      'sealed-mine'
    );

    deleteStatus = 202;
    fireEvent.changeText(screen.getByPlaceholderText('Nhập lại mật khẩu để xác nhận xóa'), PASSWORD);
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Xác nhận xóa tài khoản'));
    });

    await waitFor(() => expect(session.getSnapshot().status).toBe('signedOut'));
    expect([...SecureStore.data.keys()]).toEqual([]);
    expect(await AsyncStorage.getItem(`wc:outbox:v1:${user.uid}:${deviceId}:chat1:msg1`)).toBeNull();
    expect(await AsyncStorage.getItem(`wc:counter:v1:${user.uid}:${deviceId}`)).toBeNull();
    expect(await AsyncStorage.getItem(`wc:sync-cursor:v1:${user.uid}:${deviceId}`)).toBeNull();
    expect(await AsyncStorage.getItem(`wc:outbox:v1:${otherUid}:dev2:chat2:msg2`)).toBe(
      'sealed-other'
    );
  });
});

describe('Device approval (30-digit comparison code, reauth + signature, key-swap protection)', () => {
  beforeEach(() => {
    SecureStore.data.clear();
    jest.clearAllMocks();
  });

  it('shows local 30-digit comparison code on pending Login and retries keeping staged keys', async () => {
    const gateway = createFakeGateway();
    const firstPhone = createAuthSession({
      baseUrl: BASE_URL,
      fetchImpl: gateway.fetch,
      l2: { clear: jest.fn(), set: jest.fn() },
      push: { register: async () => false, unregister: async () => false },
      socketUrl: SOCKET_URL,
    });

    await firstPhone.register({ displayName: 'Ann', email: EMAIL, password: PASSWORD });
    await firstPhone.logout();
    SecureStore.data.clear();

    const newPhone = createAuthSession({
      baseUrl: BASE_URL,
      fetchImpl: gateway.fetch,
      l2: { clear: jest.fn(), set: jest.fn() },
      push: { register: async () => false, unregister: async () => false },
      socketUrl: SOCKET_URL,
    });

    render(
      <AuthenticatedUserProvider session={newPhone}>
        <Login navigation={{ navigate: jest.fn() }} />
      </AuthenticatedUserProvider>
    );

    fireEvent.changeText(screen.getByPlaceholderText('Nhập email'), EMAIL);
    fireEvent.changeText(screen.getByPlaceholderText('Nhập mật khẩu'), PASSWORD);

    await act(async () => {
      fireEvent.press(screen.getAllByText('Đăng nhập').pop());
    });

    await waitFor(() => expect(screen.getByTestId('pending-comparison-code')).toBeTruthy());

    const [{ body: loginBody }] = gateway.callsTo('POST', '/auth/login');
    const expectedCode = deviceComparisonCode(loginBody.deviceBundle);

    expect(expectedCode).toMatch(/^\d{5}( \d{5}){5}$/);
    expect(screen.getByText(expectedCode)).toBeTruthy();

    // Approve on server side, then press "Thử đăng nhập lại" keeping the same deviceId/keys
    const { deviceId } = loginBody.deviceBundle;
    gateway.state.users.get(EMAIL).devices.get(deviceId).approved = true;

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Thử đăng nhập lại'));
    });

    await waitFor(() => expect(newPhone.getSnapshot().status).toBe('authenticated'));
    expect(gateway.callsTo('POST', '/auth/login')[1].body.deviceBundle.deviceId).toBe(deviceId);
  });

  it('requires code match confirmation + reauth before signing approval, and aborts if key changes', async () => {
    const gateway = createFakeGateway();
    const approvingSession = createSessionWithRoutes({ gateway });

    await approvingSession.register({ displayName: 'Ann', email: EMAIL, password: PASSWORD });

    const pendingDeviceId = '44444444-4444-4444-8444-444444444444';
    const pendingKeys = generateDeviceKeys();
    const pendingBundle = signDeviceBundle({
      deviceId: pendingDeviceId,
      displayName: 'New Phone',
      keyVersion: 1,
      keys: pendingKeys,
    });

    const swappedKeys = generateDeviceKeys();
    const swappedBundle = signDeviceBundle({
      deviceId: pendingDeviceId,
      displayName: 'New Phone',
      keyVersion: 1,
      keys: swappedKeys,
    });

    let currentPendingBundle = pendingBundle;
    const approveCalls = [];
    const request = jest.fn(async (options) => {
      if (options.method === 'GET' && options.path === '/devices') {
        return {
          data: [
            {
              displayName: 'Old Phone',
              enrolledAt: 1700000000000,
              id: approvingSession.getSnapshot().deviceId,
              keyVersion: 1,
              status: 'approved',
            },
            {
              bundle: currentPendingBundle,
              displayName: 'New Phone',
              enrolledAt: 1700000001000,
              id: pendingDeviceId,
              keyVersion: 1,
              status: 'pending',
            },
          ],
          status: 200,
        };
      }

      if (options.method === 'GET' && options.path === '/sessions') {
        return { data: [], status: 200 };
      }

      if (options.method === 'POST' && options.path === `/devices/${pendingDeviceId}/approve`) {
        approveCalls.push(options.body);
        return { data: { id: pendingDeviceId, status: 'approved' }, status: 200 };
      }

      return { data: null, status: 204 };
    });

    const api = createDevicesApi({ request });

    render(
      <AuthenticatedUserProvider session={approvingSession}>
        <Devices api={api} />
      </AuthenticatedUserProvider>
    );

    await waitFor(() => expect(screen.getByLabelText('Duyệt thiết bị New Phone')).toBeTruthy());

    fireEvent.press(screen.getByLabelText('Duyệt thiết bị New Phone'));
    expect(screen.getByTestId('device-approval-code')).toBeTruthy();
    expect(screen.getByText(deviceComparisonCode(pendingBundle))).toBeTruthy();

    // Confirm match + password, then test successful approval
    fireEvent.press(screen.getByTestId('confirm-code-match'));
    fireEvent.changeText(
      screen.getByPlaceholderText('Nhập lại mật khẩu để duyệt thiết bị'),
      PASSWORD
    );

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Xác nhận duyệt thiết bị'));
    });

    await waitFor(() => expect(screen.getByText('Đã duyệt thiết bị thành công.')).toBeTruthy());
    expect(approveCalls).toHaveLength(1);
    expect(approveCalls[0]).toEqual({
      approvalSignature: expect.any(String),
      approvingDeviceId: approvingSession.getSnapshot().deviceId,
      reauthToken: 'reauth-token-0123456789abcdef',
    });

    // Now test key-swap attack: reset list to pending with pendingBundle, open panel, swap on server before signing
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Làm mới danh sách thiết bị'));
    });
    await waitFor(() => expect(screen.getByLabelText('Duyệt thiết bị New Phone')).toBeTruthy());

    fireEvent.press(screen.getByLabelText('Duyệt thiết bị New Phone'));
    fireEvent.press(screen.getByTestId('confirm-code-match'));
    fireEvent.changeText(
      screen.getByPlaceholderText('Nhập lại mật khẩu để duyệt thiết bị'),
      PASSWORD
    );

    // Server swaps bundle between displaying code and clicking confirm!
    currentPendingBundle = swappedBundle;

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Xác nhận duyệt thiết bị'));
    });

    await waitFor(() =>
      expect(screen.getByText(/Khóa công khai của thiết bị đã thay đổi/)).toBeTruthy()
    );
    expect(approveCalls).toHaveLength(1);

    // Tampered bundleSignature is rejected before showing code
    expect(verifyDeviceBundleSignature({ ...pendingBundle, ed25519Public: swappedBundle.ed25519Public })).toBe(
      false
    );
  });
});

describe('Root/Emulator integrity check & non-blocking App banner', () => {
  beforeEach(() => {
    SecureStore.data.clear();
    jest.clearAllMocks();
  });

  it('detects rooted and emulator safely and ignores security-events errors', async () => {
    const findings = await checkDeviceIntegrity({
      device: {
        isDevice: false,
        isRootedExperimentalAsync: async () => true,
      },
    });
    expect(findings).toEqual({ isEmulator: true, isRooted: true, kinds: ['rooted', 'emulator'] });

    const failingCheck = await checkDeviceIntegrity({
      device: {
        isDevice: true,
        isRootedExperimentalAsync: async () => {
          throw new Error('native error');
        },
      },
    });
    expect(failingCheck).toEqual({ isEmulator: false, isRooted: false, kinds: [] });

    const reportEvent = jest.fn(async () => {
      throw new ApiError({ code: 'RATE_LIMITED', status: 429 });
    });

    await expect(
      reportIntegrityFindings({ kinds: ['rooted', 'emulator'], reportEvent })
    ).resolves.toBeUndefined();
    expect(reportEvent).toHaveBeenCalledWith({ kind: 'rooted' });
    expect(reportEvent).toHaveBeenCalledWith({ kind: 'emulator' });
  });

  it('shows warning banner in RootNavigator and posts /security-events without blocking app', async () => {
    mockIsDevice = false;
    Device.isRootedExperimentalAsync.mockResolvedValue(true);

    const securitySpy = jest
      .spyOn(devicesApi, 'reportSecurityEvent')
      .mockRejectedValue(new ApiError({ code: 'RATE_LIMITED', status: 429 }));

    const gateway = createFakeGateway();
    const session = createSessionWithRoutes({ gateway });

    await session.register({ displayName: 'Ann', email: EMAIL, password: PASSWORD });

    render(
      <AuthenticatedUserProvider session={session}>
        <BiometricLockContext.Provider value={{ covered: false, locked: false }}>
          <RootNavigator />
        </BiometricLockContext.Provider>
      </AuthenticatedUserProvider>
    );

    await waitFor(() => expect(screen.getByTestId('integrity-warning-banner')).toBeTruthy());
    expect(screen.getByText(new RegExp(INTEGRITY_WARNINGS.rooted))).toBeTruthy();
    expect(screen.getByText('SCREEN:Home')).toBeTruthy();

    await waitFor(() => expect(securitySpy).toHaveBeenCalledWith({ kind: 'rooted' }));
    expect(securitySpy).toHaveBeenCalledWith({ kind: 'emulator' });

    securitySpy.mockRestore();
  });
});
