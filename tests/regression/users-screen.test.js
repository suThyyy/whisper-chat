/* eslint-disable global-require */
import React from 'react';
import { render, waitFor, fireEvent } from '@testing-library/react-native';

const mockNavigate = jest.fn();
const mockSearchUsers = jest.fn();
const mockCreateDirectChat = jest.fn();

const SELF_USER = { displayName: 'Me', id: 'uid-me' };
const ADA_USER = { displayName: 'Ada', id: 'uid-ada' };

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));
jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');

  return { SafeAreaView: View };
});
jest.mock('../../src/services/l2Session', () => ({
  l2Session: {
    getDeviceIdentity: jest.fn(async () => ({ userId: 'uid-me' })),
  },
}));
jest.mock('../../src/api/friendsApi', () => {
  const actual = jest.requireActual('../../src/api/friendsApi');

  return {
    ...actual,
    friendsApi: {
      blockUser: jest.fn(),
      createDirectChat: (...args) => mockCreateDirectChat(...args),
      createFriendRequest: jest.fn(),
      searchUsers: (...args) => mockSearchUsers(...args),
      unblockUser: jest.fn(),
    },
  };
});

// eslint-disable-next-line import/no-dynamic-require
const loadUsers = () => require(process.env.WC_USERS_SCREEN || '../../src/screens/Users').default;

const searchFor = (screen, text) => {
  const input = screen.getByPlaceholderText(/Tìm người dùng/);

  fireEvent.changeText(input, text);
  fireEvent(input, 'submitEditing');
};

describe('Users screen regressions (TDZ and self-chat guard)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSearchUsers.mockResolvedValue({ data: { items: [SELF_USER, ADA_USER], nextCursor: null } });
    mockCreateDirectChat.mockResolvedValue({ data: { id: 'chat-ada', type: 'direct' } });
  });

  it('#1 renders without a TDZ ReferenceError', async () => {
    const Users = loadUsers();
    let screen;

    expect(() => {
      screen = render(<Users />);
    }).not.toThrow();

    await waitFor(() => expect(screen.getByPlaceholderText(/Tìm người dùng/)).toBeTruthy());
  });

  it('#1 static: no const/let binding is read at render time before its declaration', () => {
    const { findRenderTimeTdzReads } = require('./helpers/tdzCheck');
    const sourcePath = require.resolve(process.env.WC_USERS_SCREEN || '../../src/screens/Users');

    expect(findRenderTimeTdzReads(sourcePath)).toEqual([]);
  });

  it('#2 does not create a self-chat when tapping yourself', async () => {
    const Users = loadUsers();
    const screen = render(<Users />);

    searchFor(screen, 'Ada');
    await waitFor(() => expect(screen.getByLabelText('Nhắn tin với Me')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByText('Kết bạn')).toHaveLength(1));

    const selfButton = screen.getByLabelText('Nhắn tin với Me');

    expect(selfButton.props.accessibilityState?.disabled).toBe(true);
    fireEvent.press(selfButton);

    expect(mockCreateDirectChat).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('opens a direct chat with another user through friendsApi', async () => {
    const Users = loadUsers();
    const screen = render(<Users />);

    searchFor(screen, 'Ada');
    await waitFor(() => expect(screen.getByLabelText('Nhắn tin với Ada')).toBeTruthy());

    fireEvent.press(screen.getByLabelText('Nhắn tin với Ada'));

    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith('Chat', {
        chatName: 'Ada',
        chatType: 'direct',
        id: 'chat-ada',
        peerUserId: 'uid-ada',
      })
    );
    expect(mockCreateDirectChat).toHaveBeenCalledTimes(1);
    expect(mockCreateDirectChat).toHaveBeenCalledWith({ otherUserId: 'uid-ada' });
  });
});
