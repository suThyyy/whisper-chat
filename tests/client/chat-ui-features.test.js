import React from 'react';
import { render, fireEvent } from '@testing-library/react-native';

import ChatMessageBubble from '../../src/components/ChatMessageBubble';
import SafetyNumber, { groupDigits, SafetyNumberBanner } from '../../src/components/SafetyNumber';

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

const message = (extra) => ({
  _id: '50000000-0000-4000-8000-000000000001',
  createdAt: new Date(0),
  text: '',
  user: { _id: 'u1' },
  ...extra,
});

describe('chat UI features', () => {
  it('shows an attachment row and opens it only on tap', () => {
    const onOpen = jest.fn();
    const screen = render(
      <ChatMessageBubble
        attachmentStates={{}}
        currentMessage={message({ attachment: { filename: 'hop-dong.pdf', mime: 'application/pdf', size: 2048 } })}
        onOpenAttachment={onOpen}
      />
    );

    expect(screen.getByText('hop-dong.pdf')).toBeTruthy();
    expect(screen.queryByTestId('gifted-bubble')).toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('chat-bubble-attachment'));
    expect(onOpen).toHaveBeenCalledWith('50000000-0000-4000-8000-000000000001');
  });

  it('shows the generic error when the attachment failed verification', () => {
    const screen = render(
      <ChatMessageBubble
        attachmentStates={{
          '50000000-0000-4000-8000-000000000001': { error: 'Không xác thực được tệp đính kèm.', status: 'error' },
        }}
        currentMessage={message({ attachment: { filename: 'a.png', mime: 'image/png', size: 10 } })}
        onOpenAttachment={() => {}}
      />
    );

    expect(screen.getByText(/Không xác thực được tệp đính kèm/)).toBeTruthy();
  });

  it('marks self-destructing messages', () => {
    const screen = render(
      <ChatMessageBubble currentMessage={message({ expiresAt: 1794864060000, text: 'tạm' })} />
    );

    expect(screen.getByTestId('chat-bubble-expiry')).toBeTruthy();
    expect(screen.getByText('tạm')).toBeTruthy();
  });

  it('renders the safety number digits and the key-conflict banner', () => {
    const number = '12345 67890 11111 22222 33333 44444 55555 66666 77777 88888 99999 00000';
    expect(groupDigits(number)).toHaveLength(3);

    const screen = render(
      <SafetyNumber
        info={{
          devices: [{ deviceId: 'd', fingerprint: 'ABCD EF01', keyVersion: 1, mine: true, userId: 'u' }],
          keyAlert: { type: 'conflict', userId: 'u2' },
          number,
        }}
        onClose={() => {}}
        visible
      />
    );

    expect(screen.getByText('12345  67890  11111  22222')).toBeTruthy();
    expect(screen.getByTestId('safety-number-banner')).toBeTruthy();
    expect(screen.getByText('ABCD EF01')).toBeTruthy();

    const banner = render(<SafetyNumberBanner alert={null} />);
    expect(banner.toJSON()).toBeNull();
  });
});
