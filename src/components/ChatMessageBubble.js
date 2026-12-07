import React from 'react';
import PropTypes from 'prop-types';
import { Ionicons } from '@expo/vector-icons';
import { Bubble } from 'react-native-gifted-chat';
import { Text, View, Image, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';

import { colors, spacing } from '../config/constants';
import {
  RECALLED_TEXT,
  UNVERIFIED_TEXT,
  UNCONFIRMED_DEVICE_TEXT,
} from '../services/chatTimeline';

/*
 * Message bubble for the E2EE chat. A message that failed verification never shows anything
 * from its envelope, only the fixed warning text. Attachments are only downloaded and decrypted
 * when the user taps them.
 */
export const formatBytes = (size) => {
  if (typeof size !== 'number') return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;

  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
};

const ExpiryBadge = ({ expiresAt, light }) =>
  typeof expiresAt === 'number' ? (
    <View style={styles.expiryRow} testID="chat-bubble-expiry">
      <Ionicons name="timer-outline" size={12} color={light ? '#E2E8F0' : '#475569'} />
      <Text style={[styles.expiryText, light && styles.lightText]}>
        Tự hủy {new Date(expiresAt).toLocaleTimeString()}
      </Text>
    </View>
  ) : null;

ExpiryBadge.propTypes = { expiresAt: PropTypes.number, light: PropTypes.bool };

const UnconfirmedDeviceBadge = ({ visible, light }) =>
  visible ? (
    <View style={styles.unconfirmedRow} testID="chat-bubble-unconfirmed-device">
      <Ionicons name="alert-circle-outline" size={12} color={light ? '#FDE68A' : '#92400E'} />
      <Text style={[styles.unconfirmedText, light && styles.unconfirmedLightText]}>
        {UNCONFIRMED_DEVICE_TEXT}
      </Text>
    </View>
  ) : null;

UnconfirmedDeviceBadge.propTypes = { light: PropTypes.bool, visible: PropTypes.bool };

const AttachmentBody = ({ message, state, onOpen }) => {
  const { attachment } = message;
  const isImage = attachment.mime.startsWith('image/');
  const light = Boolean(message.mine);
  const status = state ? state.status : 'idle';

  if (isImage && state && state.entry && state.entry.uri) {
    return (
      <TouchableOpacity
        accessibilityLabel={`Ảnh ${attachment.filename}`}
        accessibilityRole="imagebutton"
        onPress={() => onOpen(message._id)}
      >
        <Image source={{ uri: state.entry.uri }} style={styles.image} resizeMode="cover" />
      </TouchableOpacity>
    );
  }

  let hint = isImage ? 'Nhấn để tải và giải mã ảnh' : 'Nhấn để tải và mở tệp';

  if (status === 'loading') hint = 'Đang tải và giải mã...';
  if (status === 'error') hint = state.error || 'Không xác thực được tệp đính kèm.';
  if (status === 'ready') hint = 'Đã giải mã. Nhấn để mở.';

  return (
    <TouchableOpacity
      accessibilityHint={hint}
      accessibilityLabel={`Tệp ${attachment.filename}`}
      accessibilityRole="button"
      disabled={status === 'loading'}
      onPress={() => onOpen(message._id)}
      style={styles.fileRow}
      testID="chat-bubble-attachment"
    >
      {status === 'loading' ? (
        <ActivityIndicator size="small" color={light ? 'white' : colors.teal} />
      ) : (
        <Ionicons
          name={isImage ? 'image-outline' : 'document-attach-outline'}
          size={28}
          color={light ? 'white' : colors.teal}
        />
      )}
      <View style={styles.fileMeta}>
        <Text numberOfLines={1} style={[styles.fileName, light && styles.lightText]}>
          {attachment.filename}
        </Text>
        <Text style={[styles.fileHint, light && styles.lightText, status === 'error' && styles.errorText]}>
          {formatBytes(attachment.size)} · {hint}
        </Text>
      </View>
    </TouchableOpacity>
  );
};

AttachmentBody.propTypes = {
  message: PropTypes.shape({
    _id: PropTypes.string,
    attachment: PropTypes.shape({
      filename: PropTypes.string,
      mime: PropTypes.string,
      size: PropTypes.number,
    }),
    mine: PropTypes.bool,
  }).isRequired,
  onOpen: PropTypes.func.isRequired,
  state: PropTypes.shape({
    entry: PropTypes.shape({ uri: PropTypes.string }),
    error: PropTypes.string,
    status: PropTypes.string,
  }),
};

const ChatMessageBubble = (props) => {
  const { currentMessage, attachmentStates, onOpenAttachment } = props;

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

  const hasAttachment = Boolean(currentMessage && currentMessage.attachment);
  const hasExpiry = Boolean(currentMessage && typeof currentMessage.expiresAt === 'number');
  const hasUnconfirmed = Boolean(currentMessage && currentMessage.unconfirmedDevice);
  const senderName =
    currentMessage && !currentMessage.mine && currentMessage.user && currentMessage.user.name;

  return (
    <Bubble
      {...props}
      renderCustomView={
        hasAttachment || hasExpiry || hasUnconfirmed || senderName
          ? () => (
              <View>
                {senderName ? (
                  <Text numberOfLines={1} style={styles.senderName} testID="chat-bubble-sender">
                    {senderName}
                  </Text>
                ) : null}
                <UnconfirmedDeviceBadge
                  light={Boolean(currentMessage.mine)}
                  visible={hasUnconfirmed}
                />
                {hasAttachment && onOpenAttachment ? (
                  <AttachmentBody
                    message={currentMessage}
                    onOpen={onOpenAttachment}
                    state={attachmentStates ? attachmentStates[currentMessage._id] : null}
                  />
                ) : null}
                <ExpiryBadge
                  expiresAt={hasExpiry ? currentMessage.expiresAt : undefined}
                  light={Boolean(currentMessage.mine)}
                />
              </View>
            )
          : undefined
      }
      renderMessageText={hasAttachment && !currentMessage.text ? () => null : undefined}
      timeTextStyle={{
        left: { color: '#334155' },
        right: { color: '#FFFFFF' },
      }}
      wrapperStyle={{
        left: { backgroundColor: 'lightgrey' },
        right: { backgroundColor: colors.primary },
      }}
    />
  );
};

const styles = StyleSheet.create({
  errorText: {
    color: '#B91C1C',
  },
  expiryRow: {
    alignItems: 'center',
    flexDirection: 'row',
    paddingBottom: 4,
    paddingHorizontal: 10,
  },
  expiryText: {
    color: '#475569',
    fontSize: 11,
    marginLeft: 3,
  },
  fileHint: {
    color: '#475569',
    fontSize: 12,
  },
  fileMeta: {
    flexShrink: 1,
    marginLeft: spacing.xs,
  },
  fileName: {
    color: '#0F172A',
    fontSize: 14,
    fontWeight: '600',
  },
  fileRow: {
    alignItems: 'center',
    flexDirection: 'row',
    maxWidth: 260,
    paddingHorizontal: 10,
    paddingTop: 8,
  },
  icon: {
    marginRight: spacing.xxs,
  },
  image: {
    borderRadius: 12,
    height: 180,
    margin: 4,
    width: 220,
  },
  lightText: {
    color: 'white',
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
  senderName: {
    color: '#0F766E',
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 10,
    paddingTop: 6,
  },
  unconfirmedLightText: {
    color: '#FEF3C7',
  },
  unconfirmedRow: {
    alignItems: 'center',
    flexDirection: 'row',
    paddingHorizontal: 10,
    paddingTop: 4,
  },
  unconfirmedText: {
    color: '#92400E',
    fontSize: 11,
    fontWeight: '600',
    marginLeft: 3,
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
  attachmentStates: PropTypes.objectOf(PropTypes.object),
  currentMessage: PropTypes.shape({
    _id: PropTypes.string,
    attachment: PropTypes.shape({
      filename: PropTypes.string,
      mime: PropTypes.string,
      size: PropTypes.number,
    }),
    expiresAt: PropTypes.number,
    mine: PropTypes.bool,
    recalled: PropTypes.bool,
    text: PropTypes.string,
    unconfirmedDevice: PropTypes.bool,
    unverified: PropTypes.bool,
    user: PropTypes.shape({ name: PropTypes.string }),
  }),
  onOpenAttachment: PropTypes.func,
};

export default ChatMessageBubble;
