import React from 'react';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react-native';

import Admin from '../../src/screens/Admin';
import Settings from '../../src/screens/Settings';
import { createAdminApi } from '../../src/api/adminApi';
import { createAuthSession } from '../../src/platform/security/authSession';
import {
  AuthenticatedUserContext,
  AuthenticatedUserProvider,
} from '../../src/contexts/AuthenticatedUserContext';
import {
  getExpoPushToken,
  registerDevicePushToken,
  unregisterDevicePushToken,
} from '../../src/services/notificationService';

/* eslint-disable global-require */
jest.mock('expo-secure-store', () => require('./auth-gateway').createMemorySecureStore());

jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');

  return { SafeAreaView: View };
});

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));

const SecureStore = require('expo-secure-store');
const { createFakeGateway } = require('./auth-gateway');

jest.setTimeout(30000);

const BASE_URL = 'https://gateway.test:8443/v1';
const SOCKET_URL = 'https://gateway.test:8443';
const EMAIL = 'admin@example.com';
const PASSWORD = 'correct horse battery';
const TARGET_USER_ID = '99999999-9999-4999-8999-999999999999';

describe('Admin visibility & reauth flow (S8)', () => {
  it('hides Admin entry in Settings for regular users and shows it for globalRole === "admin"', () => {
    const navigation = { navigate: jest.fn() };

    const { rerender } = render(
      <AuthenticatedUserContext.Provider
        value={{ user: { displayName: 'Regular', email: 'u@example.com', globalRole: 'user', uid: 'u1' } }}
      >
        <Settings navigation={navigation} />
      </AuthenticatedUserContext.Provider>
    );

    expect(screen.queryByText('Quản trị')).toBeNull();
    expect(screen.getByText('Thiết bị & Phiên')).toBeTruthy();

    rerender(
      <AuthenticatedUserContext.Provider
        value={{ user: { displayName: 'Boss', email: EMAIL, globalRole: 'admin', uid: 'u2' } }}
      >
        <Settings navigation={navigation} />
      </AuthenticatedUserContext.Provider>
    );

    expect(screen.getByText('Quản trị')).toBeTruthy();
    fireEvent.press(screen.getByText('Quản trị'));
    expect(navigation.navigate).toHaveBeenCalledWith('Admin');

    fireEvent.press(screen.getByText('Thiết bị & Phiên'));
    expect(navigation.navigate).toHaveBeenCalledWith('Devices');
  });

  it('denies access in Admin screen for non-admin without calling audit API', () => {
    const request = jest.fn();
    const api = createAdminApi({ request });

    render(
      <AuthenticatedUserContext.Provider
        value={{ user: { displayName: 'Regular', email: 'u@example.com', globalRole: 'user', uid: 'u1' } }}
      >
        <Admin api={api} />
      </AuthenticatedUserContext.Provider>
    );

    expect(screen.getByText('Bạn không có quyền truy cập khu vực quản trị.')).toBeTruthy();
    expect(request).not.toHaveBeenCalled();
  });

  it('loads audit logs and requires reauth password before POST /admin/users/{id}/disable', async () => {
    const calls = [];
    const request = jest.fn(async (options) => {
      calls.push({ body: options.body, method: options.method, path: options.path });

      if (options.method === 'GET' && options.path === '/admin/audit') {
        return {
          data: {
            items: [
              {
                action: 'auth.login',
                actorUserId: TARGET_USER_ID,
                createdAt: 1700000000000,
                id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                outcome: 'allowed',
                requestId: 'req-audit-01',
                targetId: null,
                targetType: null,
              },
            ],
            nextCursor: null,
          },
          status: 200,
        };
      }

      return { data: null, status: 204 };
    });

    const api = createAdminApi({ request });
    const reauthenticate = jest.fn(async () => ({
      expiresAt: Date.now() + 300000,
      reauthToken: 'reauth-token-0123456789abcdef',
    }));

    render(
      <AuthenticatedUserContext.Provider
        value={{
          reauthenticate,
          user: { displayName: 'Boss', email: EMAIL, globalRole: 'admin', uid: 'admin-1' },
        }}
      >
        <Admin api={api} />
      </AuthenticatedUserContext.Provider>
    );

    await waitFor(() => expect(screen.getByText('auth.login · allowed')).toBeTruthy());

    fireEvent.changeText(screen.getByPlaceholderText('Nhập User ID (UUID)'), TARGET_USER_ID);
    fireEvent.changeText(
      screen.getByPlaceholderText('Nhập lý do khóa (tối thiểu 3 ký tự)'),
      'Account compromised'
    );
    fireEvent.press(screen.getByLabelText('Khóa người dùng'));

    expect(screen.getByPlaceholderText('Nhập lại mật khẩu để xác nhận')).toBeTruthy();
    fireEvent.changeText(screen.getByPlaceholderText('Nhập lại mật khẩu để xác nhận'), PASSWORD);

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Xác nhận khóa'));
    });

    await waitFor(() => expect(screen.getByText('Đã khóa tài khoản thành công.')).toBeTruthy());
    expect(reauthenticate).toHaveBeenCalledWith(PASSWORD);
    expect(calls).toContainEqual({
      body: {
        reason: 'Account compromised',
        reauthToken: 'reauth-token-0123456789abcdef',
      },
      method: 'POST',
      path: `/admin/users/${TARGET_USER_ID}/disable`,
    });
  });

  it('authSession.reauthenticate signs a reauth challenge proof and posts to /auth/reauth', async () => {
    SecureStore.data.clear();
    const gateway = createFakeGateway();
    const reauthCalls = [];
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname.replace(/^\/v1/, '');

      if (init.method === 'POST' && path === '/auth/reauth') {
        const body = JSON.parse(init.body);
        reauthCalls.push(body);

        return {
          headers: { get: () => null },
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              expiresAt: Date.now() + 300000,
              reauthToken: 'reauth-proof-token-0123456789',
            }),
        };
      }

      return gateway.fetch(url, init);
    };

    const session = createAuthSession({
      baseUrl: BASE_URL,
      fetchImpl,
      l2: { clear: jest.fn(), set: jest.fn() },
      push: { register: async () => false, unregister: async () => false },
      socketUrl: SOCKET_URL,
    });

    await session.register({ displayName: 'Boss', email: EMAIL, password: PASSWORD });
    const result = await session.reauthenticate(PASSWORD);

    expect(result.reauthToken).toBe('reauth-proof-token-0123456789');
    expect(reauthCalls).toHaveLength(1);
    expect(reauthCalls[0]).toEqual({
      password: PASSWORD,
      proof: {
        challengeId: expect.any(String),
        signature: expect.any(String),
      },
    });
  });

  it('shows Admin entry in Settings after restore for admin from GET /me, hides for user, and never stores globalRole', async () => {
    SecureStore.data.clear();
    const gateway = createFakeGateway();
    let currentRole = 'admin';
    let failMe = false;

    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname.replace(/^\/v1/, '');
      const method = init.method || 'GET';

      if (method === 'GET' && path === '/me') {
        if (failMe) {
          return {
            headers: { get: () => null },
            ok: false,
            status: 500,
            text: async () =>
              JSON.stringify({
                code: 'INTERNAL_ERROR',
                message: 'Server error',
                requestId: 'req-me-fail-1',
              }),
          };
        }

        const base = await gateway.fetch(url, init);
        const data = JSON.parse(await base.text());

        return {
          ...base,
          text: async () => JSON.stringify({ ...data, globalRole: currentRole }),
        };
      }

      return gateway.fetch(url, init);
    };

    const makeSession = () =>
      createAuthSession({
        baseUrl: BASE_URL,
        fetchImpl,
        l2: { clear: jest.fn(), set: jest.fn() },
        push: { register: async () => false, unregister: async () => false },
        socketUrl: SOCKET_URL,
      });

    const firstSession = makeSession();
    await firstSession.register({ displayName: 'Boss', email: EMAIL, password: PASSWORD });

    expect(firstSession.getSnapshot().user.globalRole).toBe('admin');
    expect(JSON.parse(SecureStore.data.get('wc.current'))).not.toHaveProperty('globalRole');

    const navigation = { navigate: jest.fn() };
    const restoredAdminSession = makeSession();
    const { unmount } = render(
      <AuthenticatedUserProvider session={restoredAdminSession}>
        <Settings navigation={navigation} />
      </AuthenticatedUserProvider>
    );

    await waitFor(() => expect(screen.getByText('Quản trị')).toBeTruthy());
    expect(restoredAdminSession.getSnapshot().user.globalRole).toBe('admin');
    unmount();

    // Demoted to regular user in server DB: next restore hides Admin entry.
    currentRole = 'user';
    const restoredUserSession = makeSession();
    const userView = render(
      <AuthenticatedUserProvider session={restoredUserSession}>
        <Settings navigation={navigation} />
      </AuthenticatedUserProvider>
    );

    await waitFor(() => expect(restoredUserSession.getSnapshot().status).toBe('authenticated'));
    expect(restoredUserSession.getSnapshot().user.globalRole).toBe('user');
    expect(screen.queryByText('Quản trị')).toBeNull();
    userView.unmount();

    // If GET /me fails during restore, keep the session alive but fall back to 'user'.
    currentRole = 'admin';
    failMe = true;
    const fallbackSession = makeSession();
    const fallbackView = render(
      <AuthenticatedUserProvider session={fallbackSession}>
        <Settings navigation={navigation} />
      </AuthenticatedUserProvider>
    );

    await waitFor(() => expect(fallbackSession.getSnapshot().status).toBe('authenticated'));
    expect(fallbackSession.getSnapshot().user.globalRole).toBe('user');
    expect(screen.queryByText('Quản trị')).toBeNull();
    fallbackView.unmount();
  });
});

describe('Push token registration & silent failure handling', () => {
  beforeEach(() => {
    SecureStore.data.clear();
  });

  it('registers Expo push token on login (PUT) and removes it on logout (DELETE)', async () => {
    const gateway = createFakeGateway();
    const pushRequests = [];
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname.replace(/^\/v1/, '');

      if (path.endsWith('/push-token')) {
        pushRequests.push({
          body: init.body ? JSON.parse(init.body) : undefined,
          method: init.method,
          path,
        });

        return {
          headers: { get: () => null },
          ok: true,
          status: 204,
          text: async () => '',
        };
      }

      return gateway.fetch(url, init);
    };

    const session = createAuthSession({
      baseUrl: BASE_URL,
      fetchImpl,
      l2: { clear: jest.fn(), set: jest.fn() },
      push: {
        register: ({ deviceId, request }) =>
          registerDevicePushToken({
            deviceId,
            getToken: async () => 'ExponentPushToken[demo-token-12345]',
            request,
          }),
        unregister: unregisterDevicePushToken,
      },
      socketUrl: SOCKET_URL,
    });

    await session.register({ displayName: 'Ann', email: 'ann@example.com', password: PASSWORD });
    const { deviceId } = session.getSnapshot();

    expect(pushRequests).toEqual([
      {
        body: { provider: 'expo', token: 'ExponentPushToken[demo-token-12345]' },
        method: 'PUT',
        path: `/devices/${deviceId}/push-token`,
      },
    ]);

    await session.logout();

    expect(pushRequests[1]).toEqual({
      body: undefined,
      method: 'DELETE',
      path: `/devices/${deviceId}/push-token`,
    });
  });

  it('silently ignores push token errors (missing FCM credentials) without blocking login', async () => {
    const gateway = createFakeGateway();
    const failingNotifications = {
      getExpoPushTokenAsync: jest.fn(async () => {
        throw new Error('Default FirebaseApp is not initialized (missing FCM credentials)');
      }),
      getPermissionsAsync: jest.fn(async () => ({ granted: true })),
    };

    const token = await getExpoPushToken({ notifications: failingNotifications });
    expect(token).toBeNull();

    const session = createAuthSession({
      baseUrl: BASE_URL,
      fetchImpl: gateway.fetch,
      l2: { clear: jest.fn(), set: jest.fn() },
      push: {
        register: async () => {
          throw new Error('FCM credentials unavailable');
        },
        unregister: async () => {
          throw new Error('Network error');
        },
      },
      socketUrl: SOCKET_URL,
    });

    const result = await session.register({
      displayName: 'Ann',
      email: 'ann2@example.com',
      password: PASSWORD,
    });

    expect(result).toEqual({ status: 'authenticated' });
    expect(session.getSnapshot().status).toBe('authenticated');

    await expect(session.logout()).resolves.toBeUndefined();
    expect(session.getSnapshot().status).toBe('signedOut');
  });
});
