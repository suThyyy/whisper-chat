import React from 'react';
import { render, fireEvent, waitFor } from '@testing-library/react-native';

import Users from '../../src/screens/Users';
import { ApiError } from '../../src/api/messagesApi';

const mockNavigate = jest.fn();
const SELF_ID = '11111111-1111-4111-8111-111111111111';
const ANN_ID = '66666666-6666-4666-8666-666666666666';
const ANN_CHAT_ID = '77777777-7777-4777-8777-777777777777';

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));

jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');

  return { SafeAreaView: View };
});

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));

jest.mock('../../src/services/l2Session', () => ({
  l2Session: {
    getDeviceIdentity: async () => ({ userId: '11111111-1111-4111-8111-111111111111' }),
  },
}));

jest.mock('../../src/api/friendsApi', () => {
  const actual = jest.requireActual('../../src/api/friendsApi');

  return {
    ...actual,
    friendsApi: {
      blockUser: jest.fn(),
      createDirectChat: jest.fn(),
      createFriendRequest: jest.fn(),
      listBlocks: jest.fn(),
      listFriendRequests: jest.fn(),
      searchUsers: jest.fn(),
      unblockUser: jest.fn(),
    },
  };
});

const { friendsApi } = require('../../src/api/friendsApi');
const { ACTION_FAILED_MESSAGE } = jest.requireActual('../../src/api/friendsApi');

const ann = { displayName: 'Ann Lee', id: ANN_ID };
const self = { displayName: 'Me', id: SELF_ID };

const searchFor = (screen, text) => {
  fireEvent.changeText(screen.getByPlaceholderText(/Tìm người dùng/), text);
  fireEvent(screen.getByPlaceholderText(/Tìm người dùng/), 'submitEditing');
};

describe('Users screen (friends API)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    friendsApi.listBlocks.mockResolvedValue({ data: { items: [] } });
    friendsApi.listFriendRequests.mockResolvedValue({ data: { items: [] } });
  });

  it('does not search with fewer than 3 characters', async () => {
    const screen = render(<Users />);

    searchFor(screen, 'An');

    expect(friendsApi.searchUsers).not.toHaveBeenCalled();
    expect(screen.getByText('Nhập ít nhất 3 ký tự để tìm kiếm.')).toBeTruthy();
  });

  it('searches with 3+ characters and opens a direct chat on tap', async () => {
    friendsApi.searchUsers.mockResolvedValue({ data: { items: [ann], nextCursor: null } });
    friendsApi.createDirectChat.mockResolvedValue({ data: { id: ANN_CHAT_ID, type: 'direct' } });
    const screen = render(<Users />);

    searchFor(screen, 'Ann');
    await waitFor(() => expect(screen.getByText('Ann Lee')).toBeTruthy());
    expect(friendsApi.searchUsers).toHaveBeenCalledWith({ query: 'Ann' });

    fireEvent.press(screen.getByLabelText('Nhắn tin với Ann Lee'));

    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith('Chat', {
        chatName: 'Ann Lee',
        chatType: 'direct',
        id: ANN_CHAT_ID,
        peerUserId: ANN_ID,
      })
    );
    expect(friendsApi.createDirectChat).toHaveBeenCalledWith({ otherUserId: ANN_ID });
  });

  it('shows only the generic message when the direct chat is forbidden (403)', async () => {
    friendsApi.searchUsers.mockResolvedValue({ data: { items: [ann], nextCursor: null } });
    friendsApi.createDirectChat.mockRejectedValue(
      new ApiError({ code: 'FORBIDDEN', message: 'raw server text', status: 403 })
    );
    const screen = render(<Users />);

    searchFor(screen, 'Ann');
    await waitFor(() => expect(screen.getByText('Ann Lee')).toBeTruthy());
    fireEvent.press(screen.getByLabelText('Nhắn tin với Ann Lee'));

    await waitFor(() => expect(screen.getByText(ACTION_FAILED_MESSAGE)).toBeTruthy());
    expect(screen.queryByText('raw server text')).toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('shows the generic message when the search is not found (404)', async () => {
    friendsApi.searchUsers.mockRejectedValue(
      new ApiError({ code: 'NOT_FOUND', message: 'missing', status: 404 })
    );
    const screen = render(<Users />);

    searchFor(screen, 'Ann');

    await waitFor(() => expect(screen.getByText(ACTION_FAILED_MESSAGE)).toBeTruthy());
  });

  it('sends a friend request to another user and shows no actions for yourself', async () => {
    friendsApi.searchUsers.mockResolvedValue({ data: { items: [ann, self], nextCursor: null } });
    friendsApi.createFriendRequest.mockResolvedValue({ data: { id: 'r1' } });
    const screen = render(<Users />);

    searchFor(screen, 'Ann');
    await waitFor(() => expect(screen.getByText('Ann Lee')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByText('Kết bạn')).toHaveLength(1));

    fireEvent.press(screen.getByText('Kết bạn'));

    await waitFor(() =>
      expect(friendsApi.createFriendRequest).toHaveBeenCalledWith({ targetUserId: ANN_ID })
    );
    await waitFor(() => expect(screen.getByText('Đã gửi')).toBeTruthy());
  });

  it('hydrates blocked and outgoing-request states on mount', async () => {
    friendsApi.listBlocks.mockResolvedValue({ data: { items: [ann] } });
    friendsApi.listFriendRequests.mockResolvedValue({
      data: { items: [{ id: 'r1', recipientId: ANN_ID, requesterId: SELF_ID, status: 'pending', user: ann }] },
    });
    friendsApi.searchUsers.mockResolvedValue({ data: { items: [ann], nextCursor: null } });
    const screen = render(<Users />);

    searchFor(screen, 'Ann');
    await waitFor(() => expect(screen.getByText('Ann Lee')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Đã gửi')).toBeTruthy());
    expect(screen.getByText('Bỏ chặn')).toBeTruthy();
  });
});
