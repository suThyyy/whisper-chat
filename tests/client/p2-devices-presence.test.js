import React from 'react';
import { Text } from 'react-native';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react-native';

import Devices from '../../src/screens/Devices';
import Friends from '../../src/screens/Friends';
import ChatHeader from '../../src/components/ChatHeader';
import { createDevicesApi } from '../../src/api/devicesApi';
import { createPresenceApi } from '../../src/api/presenceApi';
import { presenceStore } from '../../src/realtime/presenceStore';
import { createAuthSession } from '../../src/platform/security/authSession';
import { emitServerEvent, createRealtimeClient } from '../../src/realtime/socketClient';
import {
  AuthenticatedUserContext,
  AuthenticatedUserProvider,
} from '../../src/contexts/AuthenticatedUserContext';

/* eslint-disable global-require */
jest.mock('expo-secure-store', () => require('./auth-gateway').createMemorySecureStore());

jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');

  return { SafeAreaView: View };
});

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
}));

jest.mock('../../src/api/friendsApi', () => {
  const actual = jest.requireActual('../../src/api/friendsApi');

  return {
    ...actual,
    friendsApi: {
      acceptFriendRequest: jest.fn(),
      blockUser: jest.fn(),
      createDirectChat: jest.fn(),
      listBlocks: jest.fn(),
      listFriendRequests: jest.fn(),
      listFriends: jest.fn(),
      rejectFriendRequest: jest.fn(),
      unblockUser: jest.fn(),
    },
  };
});

jest.mock('../../src/api/groupsApi', () => ({
  groupsApi: {
    acceptGroupInvite: jest.fn(),
    listGroupInvites: jest.fn(),
    rejectGroupInvite: jest.fn(),
  },
}));

const SecureStore = require('expo-secure-store');
const { createFakeGateway } = require('./auth-gateway');
const { friendsApi } = require('../../src/api/friendsApi');
const { groupsApi } = require('../../src/api/groupsApi');

jest.setTimeout(30000);

const BASE_URL = 'https://gateway.test:8443/v1';
const SOCKET_URL = 'https://gateway.test:8443';
const EMAIL = 'ann@example.com';
const PASSWORD = 'correct horse battery';
const DEVICE_1 = '11111111-1111-4111-8111-111111111111';
const DEVICE_2 = '22222222-2222-4222-8222-222222222222';
const SESSION_1 = '33333333-3333-4333-8333-333333333333';
const SESSION_2 = '44444444-4444-4444-8444-444444444444';
const FRIEND_ID = '55555555-5555-4555-8555-555555555555';
const CHAT_ID = '66666666-6666-4666-8666-666666666666';

const createFakeSocket = () => {
  const handlers = {};

  return {
    connect() {},
    disconnect() {},
    emit() {},
    on(name, handler) {
      (handlers[name] = handlers[name] || []).push(handler);

      return this;
    },
    removeAllListeners() {
      Object.keys(handlers).forEach((name) => delete handlers[name]);
    },
    trigger(name, payload) {
      (handlers[name] || []).forEach((handler) => handler(payload));
    },
  };
};

describe('Devices & Sessions (F8)', () => {
  beforeEach(() => {
    SecureStore.data.clear();
    presenceStore.clear();
    jest.clearAllMocks();
  });

  it('calls GET /devices, GET /sessions, DELETE /sessions/{id}, DELETE /devices/{id}', async () => {
    const calls = [];
    const request = jest.fn(async (options) => {
      calls.push({ method: options.method, path: options.path });

      if (options.method === 'GET' && options.path === '/devices') {
        return {
          data: [
            {
              displayName: 'Pixel 8',
              enrolledAt: 1700000000000,
              id: DEVICE_1,
              keyVersion: 1,
              status: 'approved',
            },
            {
              displayName: 'Tablet',
              enrolledAt: 1700000005000,
              id: DEVICE_2,
              keyVersion: 1,
              status: 'approved',
            },
          ],
          status: 200,
        };
      }

      if (options.method === 'GET' && options.path === '/sessions') {
        return {
          data: [
            {
              active: true,
              createdAt: 1700000000000,
              deviceId: DEVICE_1,
              expiresAt: 1700086400000,
              id: SESSION_1,
              lastSeenAt: 1700001000000,
            },
            {
              active: true,
              createdAt: 1700000005000,
              deviceId: DEVICE_2,
              expiresAt: 1700086400000,
              id: SESSION_2,
              lastSeenAt: 1700002000000,
            },
          ],
          status: 200,
        };
      }

      return { data: null, status: 204 };
    });

    const api = createDevicesApi({ request });
    const logout = jest.fn(async () => {});

    render(
      <AuthenticatedUserContext.Provider
        value={{ deviceId: DEVICE_1, logout, sessionId: SESSION_1 }}
      >
        <Devices api={api} />
      </AuthenticatedUserContext.Provider>
    );

    await waitFor(() => expect(screen.getByText('Pixel 8 (Thiết bị hiện tại)')).toBeTruthy());
    expect(screen.getByText('Tablet')).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Thu hồi phiên 44444444'));
    });

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Thu hồi thiết bị Tablet'));
    });

    expect(calls).toEqual([
      { method: 'GET', path: '/devices' },
      { method: 'GET', path: '/sessions' },
      { method: 'DELETE', path: `/sessions/${SESSION_2}` },
      { method: 'DELETE', path: `/devices/${DEVICE_2}` },
    ]);
    expect(logout).not.toHaveBeenCalled();
  });

  it('signs out to Login immediately when session.revoked arrives over Socket.IO', async () => {
    const gateway = createFakeGateway();
    const l2 = { clear: jest.fn(), set: jest.fn() };
    const session = createAuthSession({
      baseUrl: BASE_URL,
      fetchImpl: gateway.fetch,
      l2,
      push: { register: async () => false, unregister: async () => false },
      socketUrl: SOCKET_URL,
    });

    await session.register({ displayName: 'Ann', email: EMAIL, password: PASSWORD });
    const currentSessionId = session.getSnapshot().sessionId;

    const StatusView = () => {
      const { user } = React.useContext(AuthenticatedUserContext);

      return <Text>{user ? `IN:${user.displayName}` : 'LOGIN_SCREEN'}</Text>;
    };

    render(
      <AuthenticatedUserProvider session={session}>
        <StatusView />
      </AuthenticatedUserProvider>
    );

    await waitFor(() => expect(screen.getByText('IN:Ann')).toBeTruthy());

    const fakeSocket = createFakeSocket();
    const realtime = createRealtimeClient({
      baseUrl: SOCKET_URL,
      getAccessToken: () => session.getAccessToken(),
      io: () => fakeSocket,
      sync: async () => ({ cursor: '0', hasMore: false, items: [] }),
    });

    await realtime.connect();

    await act(async () => {
      fakeSocket.trigger('session.revoked', {
        reason: 'revoked_by_user',
        sessionId: currentSessionId,
      });
    });

    await waitFor(() => expect(screen.getByText('LOGIN_SCREEN')).toBeTruthy());
    expect(session.getSnapshot().status).toBe('signedOut');
    expect(session.getSnapshot().user).toBeNull();
    expect(l2.clear).toHaveBeenCalledTimes(1);

    realtime.disconnect();
  });

  it('signs out to Login when a 401 cannot be refreshed', async () => {
    const gateway = createFakeGateway();
    const l2 = { clear: jest.fn(), set: jest.fn() };
    const session = createAuthSession({
      baseUrl: BASE_URL,
      fetchImpl: gateway.fetch,
      l2,
      push: { register: async () => false, unregister: async () => false },
      socketUrl: SOCKET_URL,
    });

    await session.register({ displayName: 'Ann', email: EMAIL, password: PASSWORD });

    gateway.force('GET', '/devices', {
      body: { code: 'UNAUTHORIZED', message: 'Revoked', requestId: 'req-401-01' },
      status: 401,
    });
    gateway.state.refreshTokens.clear();

    const api = createDevicesApi({ request: session.authorizedRequest });

    await expect(api.listDevices()).rejects.toMatchObject({ status: 401 });
    expect(session.getSnapshot().status).toBe('signedOut');
    expect(session.getSnapshot().user).toBeNull();
    expect(l2.clear).toHaveBeenCalledTimes(1);
  });
});

describe('Presence (F6)', () => {
  beforeEach(() => {
    presenceStore.clear();
    jest.clearAllMocks();
  });

  it('chunks GET /presence requests to at most 10 userIds per call', async () => {
    const paths = [];
    const api = createPresenceApi({
      request: async ({ path }) => {
        paths.push(path);

        return { data: [], status: 200 };
      },
    });
    const ids = Array.from(
      { length: 12 },
      (_, idx) => `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`
    );

    await api.getPresence({ userIds: ids });

    expect(paths).toHaveLength(2);
    expect(paths[0].split('userIds=')[1].split(',')).toHaveLength(10);
    expect(paths[1].split('userIds=')[1].split(',')).toHaveLength(2);
  });

  it('displays Online/Offline in ChatHeader from GET /presence and updates on presence.changed', async () => {
    const api = createPresenceApi({
      request: async () => ({
        data: [{ lastSeen: 1700000000, online: true, userId: FRIEND_ID }],
        status: 200,
      }),
    });

    render(
      <ChatHeader
        chatId={CHAT_ID}
        chatName="Ben Tran"
        peerUserId={FRIEND_ID}
        presenceApi={api}
      />
    );

    await waitFor(() => expect(screen.getByText('Trực tuyến')).toBeTruthy());

    act(() => {
      emitServerEvent('presence.changed', {
        lastSeen: 1700000099,
        online: false,
        userId: FRIEND_ID,
      });
    });

    await waitFor(() => expect(screen.getByText('Ngoại tuyến')).toBeTruthy());
  });

  it('displays Online/Offline in Friends list and reacts to presence.changed', async () => {
    friendsApi.listFriends.mockResolvedValue({
      data: { items: [{ about: '', createdAt: 1, displayName: 'Ben Tran', id: FRIEND_ID }] },
    });
    friendsApi.listFriendRequests.mockResolvedValue({ data: { items: [] } });
    friendsApi.listBlocks.mockResolvedValue({ data: { items: [] } });
    groupsApi.listGroupInvites.mockResolvedValue({ data: { items: [] } });

    render(<Friends />);

    await waitFor(() => expect(screen.getByText('Ben Tran')).toBeTruthy());
    expect(screen.getByText('Ngoại tuyến')).toBeTruthy();

    act(() => {
      emitServerEvent('presence.changed', {
        lastSeen: 1700000123,
        online: true,
        userId: FRIEND_ID,
      });
    });

    await waitFor(() => expect(screen.getByText('Trực tuyến')).toBeTruthy());
  });
});
