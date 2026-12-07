import React from 'react';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react-native';

import Friends from '../../src/screens/Friends';
import Profile from '../../src/screens/Profile';
import Avatar from '../../src/components/Avatar';
import { groupsApi } from '../../src/api/groupsApi';
import { friendsApi } from '../../src/api/friendsApi';
import { profileApi, createProfileApi } from '../../src/api/profileApi';
import { AuthenticatedUserContext } from '../../src/contexts/AuthenticatedUserContext';
import {
  hasJpegMetadata,
  AVATAR_MAX_BYTES,
  prepareAvatarImage,
  avatarBytesToDataUri,
} from '../../src/platform/media/avatarImage';

/* eslint-disable global-require */
jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');

  return { SafeAreaView: View };
});

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));

jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(),
  requestMediaLibraryPermissionsAsync: jest.fn(async () => ({ granted: true })),
}));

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

jest.mock('../../src/api/profileApi', () => {
  const actual = jest.requireActual('../../src/api/profileApi');

  return {
    ...actual,
    profileApi: {
      deleteAvatar: jest.fn(),
      getMe: jest.fn(),
      getUserAvatar: jest.fn(),
      updateMe: jest.fn(),
      uploadAvatar: jest.fn(),
    },
  };
});
/* eslint-enable global-require */

jest.setTimeout(30000);

const SELF_ID = '11111111-1111-4111-8111-111111111111';
const FRIEND_ID = '22222222-2222-4222-8222-222222222222';
const BASE_URL = 'https://gateway.test:8443/v1';

// Minimal valid JPEG with APP1 (EXIF) segment before SOS (0xFF 0xDA)
const JPEG_WITH_EXIF = new Uint8Array([
  0xff, 0xd8, // SOI
  0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // APP1 Exif
  0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0xff, 0xd9, // SOS + EOI
]);

const CLEAN_JPEG = new Uint8Array([
  0xff, 0xd8,
  0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0xff, 0xd9,
]);

describe('Avatar image preparation & profileApi', () => {
  it('crops to square, caps at 512px via expo-image-manipulator, and strips EXIF metadata', async () => {
    const actions = [];
    const manipulator = {
      manipulate: (uri) => {
        actions.push({ type: 'manipulate', uri });
        const ctx = {
          crop: (rect) => {
            actions.push({ rect, type: 'crop' });
            return ctx;
          },
          // Real size of the file; the picker below still reports the uncropped photo.
          renderAsync: async () => ({
            height: 900,
            width: 1000,
            saveAsync: async (options) => {
              actions.push({ options, type: 'save' });
              return { uri: 'file:///cache/reencoded.jpg' };
            },
          }),
          resize: (size) => {
            actions.push({ size, type: 'resize' });
            return ctx;
          },
        };

        return ctx;
      },
    };

    const result = await prepareAvatarImage(
      { height: 900, uri: 'file:///camera/photo.jpg', width: 1200 },
      {
        manipulator,
        readBytes: async () => JPEG_WITH_EXIF,
      }
    );

    expect(actions).toEqual([
      { type: 'manipulate', uri: 'file:///camera/photo.jpg' },
      { type: 'manipulate', uri: 'file:///camera/photo.jpg' },
      { rect: { height: 900, originX: 50, originY: 0, width: 900 }, type: 'crop' },
      { size: { height: 512, width: 512 }, type: 'resize' },
      { options: { base64: false, compress: 0.85, format: 'jpeg' }, type: 'save' },
    ]);
    expect(result.contentType).toBe('image/jpeg');
    expect(hasJpegMetadata(result.bytes)).toBe(false);
    expect(result.bytes).toEqual(CLEAN_JPEG);
  });

  it('rejects oversized avatar bytes (> 512 KiB)', async () => {
    const oversized = new Uint8Array(AVATAR_MAX_BYTES + 10);
    oversized[0] = 0xff;
    oversized[1] = 0xd8;
    oversized[2] = 0xff;
    oversized[3] = 0xda;

    const manipulator = {
      manipulate: () => {
        const ctx = {
          crop: () => ctx,
          renderAsync: async () => ({ saveAsync: async () => ({ uri: 'file:///big.jpg' }) }),
          resize: () => ctx,
        };

        return ctx;
      },
    };

    await expect(
      prepareAvatarImage(
        { height: 512, uri: 'file:///big.jpg', width: 512 },
        { manipulator, readBytes: async () => oversized }
      )
    ).rejects.toMatchObject({ code: 'AVATAR_TOO_LARGE' });
  });

  it('calls PATCH /me, PUT /me/avatar, DELETE /me/avatar, and GET /users/{id}/avatar with Bearer token', async () => {
    const calls = [];
    const fetchImpl = jest.fn(async (url, init = {}) => {
      calls.push({ body: init.body, headers: init.headers, method: init.method, url });

      if (url.endsWith(`/users/${FRIEND_ID}/avatar`)) {
        return {
          arrayBuffer: async () => CLEAN_JPEG.buffer,
          headers: { get: () => 'image/jpeg' },
          ok: true,
          status: 200,
        };
      }

      return {
        headers: { get: () => null },
        ok: true,
        status: init.method === 'PATCH' ? 200 : 204,
        text: async () =>
          init.method === 'PATCH'
            ? JSON.stringify({
                about: 'Security engineer',
                createdAt: 1700000000000,
                displayName: 'Ann Updated',
                globalRole: 'user',
                id: SELF_ID,
              })
            : '',
      };
    });

    const api = createProfileApi({
      baseUrl: BASE_URL,
      fetchImpl,
      getAccessToken: async () => 'jwt-token-0123456789abcdef',
    });

    const patchRes = await api.updateMe({ about: 'Security engineer', displayName: 'Ann Updated' });
    expect(patchRes.data.displayName).toBe('Ann Updated');

    await api.uploadAvatar({ bytes: CLEAN_JPEG, contentType: 'image/jpeg' });
    await api.deleteAvatar();
    const avatarRes = await api.getUserAvatar({ userId: FRIEND_ID });

    expect(calls[0].method).toBe('PATCH');
    expect(calls[0].url).toBe(`${BASE_URL}/me`);
    expect(calls[0].headers.Authorization).toBe('Bearer jwt-token-0123456789abcdef');

    expect(calls[1].method).toBe('PUT');
    expect(calls[1].url).toBe(`${BASE_URL}/me/avatar`);
    expect(calls[1].headers['Content-Type']).toBe('image/jpeg');
    expect(calls[1].body).toBe(CLEAN_JPEG);

    expect(calls[2].method).toBe('DELETE');
    expect(calls[2].url).toBe(`${BASE_URL}/me/avatar`);

    expect(calls[3].method).toBe('GET');
    expect(calls[3].url).toBe(`${BASE_URL}/users/${FRIEND_ID}/avatar`);
    expect(calls[3].headers.Authorization).toBe('Bearer jwt-token-0123456789abcdef');
    expect(avatarBytesToDataUri(avatarRes.data)).toMatch(/^data:image\/jpeg;base64,/);
  });
});

describe('Profile screen & Friends avatar rendering', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('edits displayName/about, uploads and deletes avatar on Profile, noting non-E2EE', async () => {
    const requestCalls = [];
    const api = {
      deleteAvatar: jest.fn(async () => {
        requestCalls.push('DELETE /me/avatar');
        return { data: null, status: 204 };
      }),
      getMe: jest.fn(async () => ({
        data: { about: 'Old bio', createdAt: 1, displayName: 'Ann', globalRole: 'user', id: SELF_ID },
        status: 200,
      })),
      getUserAvatar: jest.fn(async () => ({ data: CLEAN_JPEG.buffer, status: 200 })),
      updateMe: jest.fn(async (body) => ({ data: { ...body, id: SELF_ID }, status: 200 })),
      uploadAvatar: jest.fn(async (payload) => {
        requestCalls.push({ bytesLen: payload.bytes.byteLength, contentType: payload.contentType });
        return { data: null, status: 204 };
      }),
    };

    const updateProfile = jest.fn(async ({ about, displayName }) => {
      const res = await api.updateMe({ about, displayName });
      return res.data;
    });
    const bumpAvatarVersion = jest.fn();

    const imagePicker = {
      launchImageLibraryAsync: jest.fn(async () => ({
        assets: [{ height: 600, uri: 'file:///pic.jpg', width: 800 }],
        canceled: false,
      })),
      requestMediaLibraryPermissionsAsync: jest.fn(async () => ({ granted: true })),
    };

    const prepareAvatar = jest.fn(async () => ({
      bytes: CLEAN_JPEG,
      contentType: 'image/jpeg',
      uri: 'file:///prepared.jpg',
    }));

    render(
      <AuthenticatedUserContext.Provider
        value={{
          avatarVersion: 0,
          bumpAvatarVersion,
          updateProfile,
          user: { displayName: 'Ann', email: 'ann@example.com', uid: SELF_ID },
        }}
      >
        <Profile api={api} imagePicker={imagePicker} prepareAvatar={prepareAvatar} />
      </AuthenticatedUserContext.Provider>
    );

    await waitFor(() => expect(screen.getByDisplayValue('Old bio')).toBeTruthy());
    expect(screen.getByText(/KHÔNG được mã hóa đầu-cuối/)).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId(`avatar-image-${SELF_ID}`)).toBeTruthy());

    fireEvent.changeText(screen.getByPlaceholderText('Nhập tên hiển thị'), 'Ann Lee');
    fireEvent.changeText(screen.getByPlaceholderText('Nhập giới thiệu'), 'Hello E2EE');

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Lưu hồ sơ'));
    });

    expect(updateProfile).toHaveBeenCalledWith({ about: 'Hello E2EE', displayName: 'Ann Lee' });
    expect(screen.getByText('Đã cập nhật hồ sơ.')).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Đổi ảnh đại diện'));
    });

    expect(prepareAvatar).toHaveBeenCalled();
    expect(api.uploadAvatar).toHaveBeenCalledWith({
      bytes: CLEAN_JPEG,
      contentType: 'image/jpeg',
    });
    expect(bumpAvatarVersion).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Đã cập nhật ảnh đại diện.')).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Xóa ảnh đại diện'));
    });

    expect(api.deleteAvatar).toHaveBeenCalledTimes(1);
    expect(bumpAvatarVersion).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Đã xóa ảnh đại diện.')).toBeTruthy();
  });

  it('loads friend avatars with Bearer API in Friends and falls back to initials on 404', async () => {
    friendsApi.listFriends.mockResolvedValue({
      data: {
        items: [
          { about: '', createdAt: 1, displayName: 'Ben Tran', id: FRIEND_ID },
          { about: '', createdAt: 1, displayName: 'Chi Le', id: '33333333-3333-4333-8333-333333333333' },
        ],
      },
    });
    friendsApi.listFriendRequests.mockResolvedValue({ data: { items: [] } });
    friendsApi.listBlocks.mockResolvedValue({ data: { items: [] } });
    groupsApi.listGroupInvites.mockResolvedValue({ data: { items: [] } });

    profileApi.getUserAvatar.mockImplementation(async ({ userId }) => {
      if (userId === FRIEND_ID) {
        return { data: CLEAN_JPEG.buffer, status: 200 };
      }

      throw new Error('Not found');
    });

    render(
      <AuthenticatedUserContext.Provider value={{ avatarVersion: 0 }}>
        <Friends />
      </AuthenticatedUserContext.Provider>
    );

    await waitFor(() => expect(screen.getByTestId(`avatar-image-${FRIEND_ID}`)).toBeTruthy());
    expect(screen.getByTestId('avatar-fallback-33333333-3333-4333-8333-333333333333')).toBeTruthy();
    expect(screen.getByText('CL')).toBeTruthy();

    // Direct Avatar component check for non-image spoofed payload (fail-closed -> fallback)
    const spoofApi = {
      getUserAvatar: jest.fn(async () => ({
        data: new Uint8Array([0x3c, 0x73, 0x76, 0x67, 0x3e, 0x00, 0x00, 0x00]).buffer,
        status: 200,
      })),
    };
    render(<Avatar api={spoofApi} displayName="Spoof Test" userId={SELF_ID} />);
    await waitFor(() => expect(spoofApi.getUserAvatar).toHaveBeenCalled());
    expect(screen.getByTestId(`avatar-fallback-${SELF_ID}`)).toBeTruthy();
  });
});
