import React from 'react';
import PropTypes from 'prop-types';
import { Ionicons } from '@expo/vector-icons';
import { Bubble } from 'react-native-gifted-chat';
import { Text, View, StyleSheet } from 'react-native';

import { colors, spacing } from '../config/constants';
import { RECALLED_TEXT, UNVERIFIED_TEXT } from '../services/chatTimeline';

/*
 * Message bubble for the E2EE chat. A message that failed verification never shows anything
 * from its envelope, only the fixed warning text.
 */
const ChatMessageBubble = (props) => {
  const { currentMessage } = props;

  if (currentMessage && currentMessage.unverified) {
    return (
      <View
        accessibilityLabel={UNVERIFIED_TEXT}
        accessibilityRole="alert"
        style={[styles.notice, styles.unverified]}
        testID="chat-bubble-unverified"
      >
        <Ionicons name="warning-outline" size={16} color={colors.red} style={styles.icon} />
        <Text style={styles.unverifiedText}>{UNVERIFIED_TEXT}</Text>
      </View>
    );
  }

  if (currentMessage && currentMessage.recalled) {
    return (
      <View style={[styles.notice, styles.recalled]} testID="chat-bubble-recalled">
        <Ionicons name="return-down-back-outline" size={16} color="#64748B" style={styles.icon} />
        <Text style={styles.recalledText}>{RECALLED_TEXT}</Text>
      </View>
    );
  }

  return (
    <Bubble
      {...props}
      wrapperStyle={{
        left: { backgroundColor: 'lightgrey' },
        right: { backgroundColor: colors.primary },
      }}
    />
  );
};

const styles = StyleSheet.create({
  icon: {
    marginRight: spacing.xxs,
  },
  notice: {
    alignItems: 'center',
    borderRadius: 15,
    borderWidth: 1,
    flexDirection: 'row',
    marginVertical: 2,
    maxWidth: '80%',
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  recalled: {
    backgroundColor: '#F1F5F9',
    borderColor: '#CBD5E1',
  },
  recalledText: {
    color: '#64748B',
    fontSize: 14,
    fontStyle: 'italic',
  },
  unverified: {
    backgroundColor: '#FFF1F2',
    borderColor: colors.red,
  },
  unverifiedText: {
    color: '#B91C1C',
    fontSize: 14,
    fontWeight: '600',
  },
});

ChatMessageBubble.propTypes = {
  currentMessage: PropTypes.shape({
    recalled: PropTypes.bool,
    unverified: PropTypes.bool,
  }),
};

export default ChatMessageBubble;
