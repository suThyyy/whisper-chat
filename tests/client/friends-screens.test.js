import React from 'react';
import { render, fireEvent, waitFor } from '@testing-library/react-native';

import ChatInfo from '../../src/screens/ChatInfo';
import Friends from '../../src/screens/Friends';
import { ApiError } from '../../src/api/messagesApi';

jest.setTimeout(30000);

const SELF_ID = '11111111-1111-4111-8111-111111111111';
const ANN_ID = '66666666-6666-4666-8666-666666666666';
const BEN_ID = '88888888-8888-4888-8888-888888888888';
const CHI_ID = '77777777-7777-4777-8777-777777777777';
const DUNG_ID = '55555555-5555-4555-8555-555555555555';
const CHAT_ID = '22222222-2222-4222-8222-222222222222';
const DIRECT_CHAT_ID = '22222222-2222-4222-8222-222222222223';
const REQUEST_ID = '99999999-9999-4999-8999-999999999999';
const OUTGOING_REQUEST_ID = '99999999-9999-4999-8999-999999999998';
const INVITE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const mockNavigate = jest.fn();
const mockPopToTop = jest.fn();

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate, popToTop: mockPopToTop, setOptions: jest.fn() }),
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

jest.mock('../../src/realtime/l2ChatRuntime', () => ({
  getL2ChatRuntime: () => ({ forgetMember: jest.fn() }),
}));

jest.mock('../../src/services/l2Chats', () => ({
  resolveChatsAdapter: () => ({
    getRoster: async () => ({
      devices: [
        { userId: '11111111-1111-4111-8111-111111111111' },
        { userId: '66666666-6666-4666-8666-666666666666' },
      ],
    }),
    listChats: async () => ({
      items: [
        { id: '22222222-2222-4222-8222-222222222222', type: 'group' },
        { id: '22222222-2222-4222-8222-222222222223', type: 'direct' },
      ],
      nextCursor: null,
    }),
  }),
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
    changeGroupRole: jest.fn(),
    leaveGroup: jest.fn(),
    listGroupInvites: jest.fn(),
    listGroupMembers: jest.fn(),
    rejectGroupInvite: jest.fn(),
    removeGroupMember: jest.fn(),
  },
}));

const { friendsApi } = require('../../src/api/friendsApi');
const { groupsApi } = require('../../src/api/groupsApi');
const { ACTION_FAILED_MESSAGE } = jest.requireActual('../../src/api/friendsApi');

const ann = { about: '', createdAt: 1, displayName: 'Ann Lee', id: ANN_ID };
const ben = { about: '', createdAt: 1, displayName: 'Ben Tran', id: BEN_ID };
const chi = { about: '', createdAt: 1, displayName: 'Chi Le', id: CHI_ID };
const dung = { about: '', createdAt: 1, displayName: 'Dung Pham', id: DUNG_ID };

describe('Friends screen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    friendsApi.listFriends.mockResolvedValue({ data: { items: [ann], nextCursor: null } });
    friendsApi.listFriendRequests.mockImplementation(({ direction } = {}) => {
      if (direction === 'outgoing') {
        return Promise.resolve({
          data: {
            items: [
              {
                createdAt: 2,
                id: OUTGOING_REQUEST_ID,
                recipientId: CHI_ID,
                requesterId: SELF_ID,
                status: 'pending',
                user: chi,
              },
            ],
          },
        });
      }

      return Promise.resolve({
        data: {
          items: [
            {
              createdAt: 1,
              id: REQUEST_ID,
              recipientId: SELF_ID,
              requesterId: BEN_ID,
              status: 'pending',
              user: ben,
            },
          ],
        },
      });
    });
    friendsApi.listBlocks.mockResolvedValue({ data: { items: [dung] } });
    groupsApi.listGroupInvites.mockResolvedValue({
      data: {
        items: [
          {
            chatId: CHAT_ID,
            chatName: 'Security Team',
            expiresAt: 9999999999,
            id: INVITE_ID,
            inviteeId: SELF_ID,
            inviterId: ANN_ID,
            inviterName: 'Ann Lee',
            status: 'pending',
          },
        ],
      },
    });
  });

  it('loads friends, incoming/outgoing requests, blocked users, and group invites', async () => {
    const screen = render(<Friends />);

    await waitFor(() => expect(screen.getByText('Ann Lee')).toBeTruthy(), { timeout: 5000 });
    expect(screen.getByText('Ben Tran')).toBeTruthy();
    expect(screen.getByText('Chi Le')).toBeTruthy();
    expect(screen.getByText('Đang chờ')).toBeTruthy();
    expect(screen.getByText('Dung Pham')).toBeTruthy();
    expect(screen.getByText('Security Team')).toBeTruthy();
    expect(screen.getByText('Mời bởi Ann Lee')).toBeTruthy();
    expect(friendsApi.listFriendRequests).toHaveBeenCalledWith({ direction: 'incoming' });
    expect(friendsApi.listFriendRequests).toHaveBeenCalledWith({ direction: 'outgoing' });
    expect(friendsApi.listBlocks).toHaveBeenCalled();
    expect(groupsApi.listGroupInvites).toHaveBeenCalled();
  });

  it('shows only the generic message when accepting a request is forbidden (403)', async () => {
    friendsApi.acceptFriendRequest.mockRejectedValue(
      new ApiError({ code: 'FORBIDDEN', message: 'raw server text', status: 403 })
    );
    const screen = render(<Friends />);

    await waitFor(() => expect(screen.getByText('Ben Tran')).toBeTruthy());
    fireEvent.press(screen.getByLabelText('Chấp nhận lời mời từ Ben Tran'));

    await waitFor(() => expect(screen.getByText(ACTION_FAILED_MESSAGE)).toBeTruthy());
    expect(screen.queryByText('raw server text')).toBeNull();
    expect(friendsApi.acceptFriendRequest).toHaveBeenCalledWith({ requestId: REQUEST_ID });
    expect(screen.getByText('Ben Tran')).toBeTruthy();
  });

  it('unblocks a user from the blocked list and accepts/rejects group invites', async () => {
    friendsApi.unblockUser.mockResolvedValue({ data: null });
    groupsApi.acceptGroupInvite.mockResolvedValue({
      data: { id: CHAT_ID, name: 'Security Team', type: 'group' },
    });
    const screen = render(<Friends />);

    await waitFor(() => expect(screen.getByText('Dung Pham')).toBeTruthy());
    fireEvent.press(screen.getByLabelText('Bỏ chặn Dung Pham'));
    await waitFor(() => expect(screen.queryByText('Dung Pham') === null).toBe(true));
    expect(friendsApi.unblockUser).toHaveBeenCalledWith({ userId: DUNG_ID });

    fireEvent.press(screen.getByLabelText('Chấp nhận lời mời vào nhóm Security Team'));
    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith('Chat', {
        chatName: 'Security Team',
        id: CHAT_ID,
      })
    );
    expect(groupsApi.acceptGroupInvite).toHaveBeenCalledWith({ inviteId: INVITE_ID });
  });

  it('rejects a group invite and removes it from the list', async () => {
    groupsApi.rejectGroupInvite.mockResolvedValue({ data: null });
    const screen = render(<Friends />);

    await waitFor(() => expect(screen.getByText('Security Team')).toBeTruthy());
    fireEvent.press(screen.getByLabelText('Từ chối lời mời vào nhóm Security Team'));

    await waitFor(() => expect(screen.queryByText('Security Team') === null).toBe(true));
    expect(groupsApi.rejectGroupInvite).toHaveBeenCalledWith({ inviteId: INVITE_ID });
  });
});

describe('ChatInfo permission controls', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    friendsApi.listFriends.mockResolvedValue({ data: { items: [ann], nextCursor: null } });
  });

  it('loads members and roles from GET /groups/{chatId}/members for a plain member', async () => {
    groupsApi.listGroupMembers.mockResolvedValue({
      data: {
        chatId: CHAT_ID,
        members: [
          { displayName: 'Ann Lee', joinedAt: 1, role: 'owner', userId: ANN_ID },
          { displayName: 'Me', joinedAt: 2, role: 'member', userId: SELF_ID },
        ],
        myRole: 'member',
      },
    });

    const screen = render(<ChatInfo route={{ params: { chatId: CHAT_ID, chatName: 'Team' } }} />);

    await waitFor(() => expect(screen.getByText('Ann Lee')).toBeTruthy());
    expect(groupsApi.listGroupMembers).toHaveBeenCalledWith({ chatId: CHAT_ID });
    expect(screen.getByText('Chủ nhóm')).toBeTruthy();
    expect(screen.getAllByText('Thành viên')).toHaveLength(2);
    expect(screen.queryByText('Xóa')).toBeNull();
    expect(screen.queryByText('Đặt quản trị')).toBeNull();
    expect(screen.getByText('Rời nhóm')).toBeTruthy();
  });

  it('allows an admin to kick plain members only, without role controls, and keeps leave', async () => {
    groupsApi.listGroupMembers.mockResolvedValue({
      data: {
        chatId: CHAT_ID,
        members: [
          { displayName: 'Ann Lee', joinedAt: 1, role: 'owner', userId: ANN_ID },
          { displayName: 'Me', joinedAt: 2, role: 'admin', userId: SELF_ID },
          { displayName: 'Ben Tran', joinedAt: 3, role: 'member', userId: BEN_ID },
        ],
        myRole: 'admin',
      },
    });

    const screen = render(<ChatInfo route={{ params: { chatId: CHAT_ID, chatName: 'Team' } }} />);

    await waitFor(() => expect(screen.getByText('Ben Tran')).toBeTruthy());
    expect(screen.queryByLabelText('Xóa Ann Lee')).toBeNull();
    expect(screen.getByLabelText('Xóa Ben Tran')).toBeTruthy();
    expect(screen.queryByText('Đặt quản trị')).toBeNull();
    expect(screen.getByText('Rời nhóm')).toBeTruthy();
  });

  it('shows kick and role controls for the owner on other members, updates role, and hides leave', async () => {
    groupsApi.listGroupMembers.mockResolvedValue({
      data: {
        chatId: CHAT_ID,
        members: [
          { displayName: 'Me', joinedAt: 1, role: 'owner', userId: SELF_ID },
          { displayName: 'Ann Lee', joinedAt: 2, role: 'member', userId: ANN_ID },
        ],
        myRole: 'owner',
      },
    });
    groupsApi.changeGroupRole.mockResolvedValue({
      data: { joinedAt: 2, role: 'admin', userId: ANN_ID },
    });

    const screen = render(<ChatInfo route={{ params: { chatId: CHAT_ID, chatName: 'Team' } }} />);

    await waitFor(() => expect(screen.getByText('Ann Lee')).toBeTruthy());
    expect(screen.getByText('Xóa')).toBeTruthy();
    expect(screen.getByText('Đặt quản trị')).toBeTruthy();
    expect(screen.getByText('Bạn')).toBeTruthy();
    expect(screen.queryByText('Rời nhóm')).toBeNull();
    expect(groupsApi.removeGroupMember).not.toHaveBeenCalled();

    fireEvent.press(screen.getByText('Đặt quản trị'));
    await waitFor(() => expect(screen.getByText('Gỡ quản trị')).toBeTruthy());
    expect(groupsApi.changeGroupRole).toHaveBeenCalledWith({
      chatId: CHAT_ID,
      role: 'admin',
      userId: ANN_ID,
    });
  });

  it('falls back to roster for a direct chat when GET members returns 404', async () => {
    groupsApi.listGroupMembers.mockRejectedValue(
      new ApiError({ code: 'NOT_FOUND', message: 'not found', status: 404 })
    );

    const screen = render(
      <ChatInfo route={{ params: { chatId: DIRECT_CHAT_ID, chatName: 'Ann Lee' } }} />
    );

    await waitFor(() => expect(screen.getByText('Bạn')).toBeTruthy());
    expect(screen.queryByText('Xóa')).toBeNull();
    expect(screen.queryByText('Đặt quản trị')).toBeNull();
    expect(screen.queryByText('Rời nhóm')).toBeNull();
  });
});
