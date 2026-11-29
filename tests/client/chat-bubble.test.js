import React from 'react';
import { render } from '@testing-library/react-native';

import ChatMessageBubble from '../../src/components/ChatMessageBubble';
import {
  ITEM_STATUS,
  RECALLED_TEXT,
  UNVERIFIED_TEXT,
  toGiftedMessage,
} from '../../src/services/chatTimeline';

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
// GiftedChat pulls in Reanimated/worklets native modules that jest cannot load; its Bubble is
// replaced by a minimal text renderer so this test covers our branch logic and what text reaches it.
jest.mock('react-native-gifted-chat', () => {
  const { Text } = require('react-native');

  return {
    Bubble: ({ currentMessage }) => <Text testID="gifted-bubble">{currentMessage.text}</Text>,
  };
});

const ALICE = '10000001-0000-4000-8000-000000000001';
const BOB = '10000002-0000-4000-8000-000000000002';

const bubbleProps = (currentMessage) => ({
  currentMessage,
  nextMessage: {},
  position: currentMessage.user._id === BOB ? 'right' : 'left',
  previousMessage: {},
  user: { _id: BOB },
});

describe('ChatMessageBubble', () => {
  it('renders the decrypted text of a verified message', () => {
    const message = toGiftedMessage(
      {
        createdAt: 1794864000000,
        messageId: '40000000-0000-4000-8000-000000000001',
        senderUserId: ALICE,
        seq: '1',
        status: ITEM_STATUS.VERIFIED,
        text: 'Xin chào',
      },
      { myUserId: BOB }
    );
    const { getByText, queryByText } = render(<ChatMessageBubble {...bubbleProps(message)} />);

    expect(getByText('Xin chào')).toBeTruthy();
    expect(message.user._id).toBe(ALICE);
    expect(queryByText(UNVERIFIED_TEXT)).toBeNull();
  });

  it('renders only the fixed warning for an unverified message', () => {
    const message = toGiftedMessage({
      createdAt: 1794864000000,
      messageId: '40000000-0000-4000-8000-000000000002',
      senderUserId: null,
      seq: '2',
      status: ITEM_STATUS.UNVERIFIED,
      text: 'should never be shown',
    });
    const { getByTestId, getByText, queryByText } = render(
      <ChatMessageBubble {...bubbleProps(message)} />
    );

    expect(getByTestId('chat-bubble-unverified')).toBeTruthy();
    expect(getByText('Không xác thực được tin nhắn')).toBeTruthy();
    expect(queryByText('should never be shown')).toBeNull();
  });

  it('renders a verified recall without the old content', () => {
    const message = toGiftedMessage({
      createdAt: 1794864000000,
      messageId: '40000000-0000-4000-8000-000000000003',
      senderUserId: ALICE,
      seq: '3',
      status: ITEM_STATUS.RECALLED,
      text: null,
    });
    const { getByText } = render(<ChatMessageBubble {...bubbleProps(message)} />);

    expect(getByText(RECALLED_TEXT)).toBeTruthy();
  });
});
