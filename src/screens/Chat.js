import PropTypes from 'prop-types';
import { Ionicons } from '@expo/vector-icons';
import EmojiModal from 'react-native-emoji-modal';
import { Send, GiftedChat, InputToolbar } from 'react-native-gifted-chat';
import React, { useRef, useMemo, useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  Alert,
  Keyboard,
  StyleSheet,
  BackHandler,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';

import { colors } from '../config/constants';
import { getL2ChatRuntime } from '../realtime/l2ChatRuntime';
import ChatMessageBubble from '../components/ChatMessageBubble';
import { ITEM_STATUS, toGiftedMessage } from '../services/chatTimeline';
import { hasL2Session, subscribeL2Session } from '../services/l2Session';

/*
 * 1-1 / group chat over Lát 2: messages are encrypted with wc-e2ee-v1 before they leave the
 * device (encrypted outbox) and only shown after signature + GCM verification. Plaintext is kept
 * in memory only. File/image, recall, TTL, search and safety-number UI come in later tasks.
 */

const SEND_ERROR_TEXT = {
  L2_SESSION_UNAVAILABLE: 'Phiên bảo mật chưa sẵn sàng. Hãy đăng nhập lại.',
  NETWORK_ERROR: 'Không kết nối được máy chủ. Tin chưa được gửi.',
  ROSTER_INVALID: 'Danh sách thiết bị của cuộc trò chuyện không hợp lệ. Tin chưa được gửi.',
  ROSTER_REVISION_UNAVAILABLE: 'Máy chủ chưa cung cấp phiên bản danh sách thiết bị. Tin chưa được gửi.',
  TRUST_CONFLICT: 'Khóa của một thiết bị đã thay đổi bất thường. Tin chưa được gửi.',
};

const sendErrorText = (error) =>
  (error && SEND_ERROR_TEXT[error.code]) || 'Không gửi được tin nhắn. Vui lòng thử lại.';

const RenderLoading = () => (
  <View style={styles.loadingContainer}>
    <ActivityIndicator size="large" color={colors.teal} />
  </View>
);

const RenderActions = (handleEmojiPanel) => (
  <TouchableOpacity
    accessibilityHint="Mở bảng emoji"
    accessibilityLabel="Emoji"
    accessibilityRole="button"
    style={styles.emojiIcon}
    onPress={handleEmojiPanel}
  >
    <View>
      <Ionicons name="happy-outline" size={32} color={colors.teal} />
    </View>
  </TouchableOpacity>
);

const RenderInputToolbar = (props, handleEmojiPanel) => (
  <View style={styles.toolbarRow}>
    <InputToolbar
      {...props}
      renderActions={() => RenderActions(handleEmojiPanel)}
      containerStyle={styles.inputToolbar}
    />
    <Send
      {...props}
      accessibilityHint="Gửi tin nhắn đã mã hóa"
      accessibilityLabel="Gửi"
      accessibilityRole="button"
    >
      <View style={styles.sendIconContainer}>
        <Ionicons name="send" size={24} color={colors.teal} />
      </View>
    </Send>
  </View>
);

function Chat({ route }) {
  const chatId = route.params.id;
  const [sessionReady, setSessionReady] = useState(hasL2Session());
  const [view, setView] = useState({ hasMore: true, items: [], loadingOlder: false });
  const [myUserId, setMyUserId] = useState(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [modal, setModal] = useState(false);
  const handleRef = useRef(null);

  useEffect(() => subscribeL2Session(({ ready }) => setSessionReady(ready)), []);

  useEffect(() => {
    if (!sessionReady) {
      setInitialLoading(false);
      return undefined;
    }

    let active = true;
    const runtime = getL2ChatRuntime();

    setInitialLoading(true);
    runtime
      .getMyUserId()
      .then((id) => active && setMyUserId(id))
      .catch(() => {});

    const handle = runtime.openChat(chatId, (next) => {
      if (active) {
        setView(next);
      }
    });
    handleRef.current = handle;
    handle.ready
      .catch(() => {})
      .finally(() => {
        if (active) {
          setInitialLoading(false);
        }
      });

    return () => {
      active = false;
      handle.close();
      handleRef.current = null;
    };
  }, [chatId, sessionReady]);

  const messages = useMemo(
    () => view.items.map((item) => toGiftedMessage(item, { myUserId })),
    [myUserId, view.items]
  );

  const failedCount = view.items.filter((item) => item.status === ITEM_STATUS.FAILED).length;
  const sendingCount = view.items.filter((item) => item.status === ITEM_STATUS.SENDING).length;

  const sendText = useCallback(async (text) => {
    const handle = handleRef.current;

    if (!handle || !text || !text.trim()) {
      return;
    }

    try {
      await handle.sendText(text);
    } catch (error) {
      Alert.alert('Chưa gửi được', sendErrorText(error));
    }
  }, []);

  const onSend = useCallback(
    (outgoing = []) => {
      outgoing.forEach((message) => sendText(message.text));
    },
    [sendText]
  );

  const onLoadEarlier = useCallback(() => {
    const handle = handleRef.current;

    if (handle && view.hasMore && !view.loadingOlder) {
      handle.loadOlder().catch(() => {});
    }
  }, [view.hasMore, view.loadingOlder]);

  const handleMessageLongPress = useCallback((_context, message) => {
    const handle = handleRef.current;

    if (!handle || message.status !== ITEM_STATUS.FAILED) {
      return;
    }

    Alert.alert('Tin chưa gửi được', 'Gửi lại tin này?', [
      {
        onPress: () =>
          handle.retry(message._id).catch((error) => {
            Alert.alert('Chưa gửi được', sendErrorText(error));
          }),
        text: 'Gửi lại',
      },
      {
        onPress: () => handle.discard(message._id).catch(() => {}),
        style: 'destructive',
        text: 'Xóa',
      },
      { style: 'cancel', text: 'Hủy' },
    ]);
  }, []);

  const handleEmojiPanel = useCallback(() => {
    setModal((previous) => {
      Keyboard.dismiss();
      return !previous;
    });
  }, []);

  useEffect(() => {
    const backHandler = BackHandler.addEventListener('hardwareBackPress', () => {
      Keyboard.dismiss();
      if (modal) {
        setModal(false);
        return true;
      }
      return false;
    });
    const keyboardListener = Keyboard.addListener('keyboardDidShow', () => {
      if (modal) {
        setModal(false);
      }
    });

    return () => {
      backHandler.remove();
      keyboardListener.remove();
    };
  }, [modal]);

  const renderTicks = useCallback(
    (currentMessage) => {
      if (!currentMessage || !myUserId || currentMessage.user?._id !== myUserId) {
        return null;
      }

      switch (currentMessage.status) {
        case ITEM_STATUS.SENDING:
          return <Ionicons name="time-outline" size={14} color="white" />;
        case ITEM_STATUS.FAILED:
          return <Ionicons name="alert-circle-outline" size={14} color="#ffd0d0" />;
        default:
          return <Ionicons name="checkmark" size={14} color="white" />;
      }
    },
    [myUserId]
  );

  const renderFooter = useCallback(() => {
    if (failedCount > 0) {
      return (
        <Text style={styles.statusBanner}>
          {failedCount} tin chưa gửi được. Nhấn giữ để gửi lại hoặc xóa.
        </Text>
      );
    }

    if (sendingCount > 0) {
      return <Text style={styles.statusBanner}>Đang gửi {sendingCount} tin...</Text>;
    }

    return null;
  }, [failedCount, sendingCount]);

  if (!sessionReady) {
    return (
      <View style={styles.centered}>
        <Ionicons name="lock-closed-outline" size={32} color={colors.teal} />
        <Text style={styles.noticeText}>
          Phiên bảo mật chưa sẵn sàng. Đăng nhập và đăng ký thiết bị để dùng chat mã hóa đầu-cuối.
        </Text>
      </View>
    );
  }

  return (
    <>
      <GiftedChat
        messages={messages}
        onSend={onSend}
        user={{ _id: myUserId || '__me__' }}
        showAvatarForEveryMessage={false}
        showUserAvatar={false}
        renderBubble={(props) => <ChatMessageBubble {...props} />}
        renderInputToolbar={(props) => RenderInputToolbar(props, handleEmojiPanel)}
        renderTicks={renderTicks}
        renderChatFooter={renderFooter}
        renderLoading={RenderLoading}
        isLoadingEarlier={view.loadingOlder}
        loadEarlier={view.hasMore && !initialLoading}
        onLoadEarlier={onLoadEarlier}
        infiniteScroll
        onLongPress={handleMessageLongPress}
        messagesContainerStyle={styles.messagesContainer}
        textInputStyle={styles.textInput}
        minInputToolbarHeight={56}
        scrollToBottom
        scrollToBottomStyle={styles.scrollToBottomStyle}
      />
      {initialLoading && messages.length === 0 && <RenderLoading />}

      {modal && (
        <EmojiModal
          onPressOutside={handleEmojiPanel}
          modalStyle={styles.emojiModal}
          containerStyle={styles.emojiContainerModal}
          backgroundStyle={styles.emojiBackgroundModal}
          columns={5}
          emojiSize={66}
          activeShortcutColor={colors.primary}
          onEmojiSelected={(emoji) => sendText(emoji)}
        />
      )}
    </>
  );
}

const styles = StyleSheet.create({
  centered: {
    alignItems: 'center',
    backgroundColor: '#fff',
    flex: 1,
    justifyContent: 'center',
    padding: 24,
  },
  emojiBackgroundModal: {},
  emojiContainerModal: {
    height: 348,
    width: 396,
  },
  emojiIcon: {
    alignItems: 'center',
    borderRadius: 22,
    bottom: 2,
    height: 44,
    justifyContent: 'center',
    marginLeft: 4,
    width: 44,
  },
  emojiModal: {},
  inputToolbar: {
    alignItems: 'center',
    backgroundColor: 'white',
    borderColor: colors.grey,
    borderRadius: 22,
    borderWidth: 0.5,
    flex: 1,
    flexDirection: 'row',
    marginHorizontal: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  loadingContainer: {
    alignItems: 'center',
    bottom: 0,
    justifyContent: 'center',
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
  },
  messagesContainer: {
    backgroundColor: '#fff',
  },
  noticeText: {
    color: '#475569',
    fontSize: 15,
    marginTop: 12,
    textAlign: 'center',
  },
  scrollToBottomStyle: {
    backgroundColor: colors.primary,
  },
  sendIconContainer: {
    alignItems: 'center',
    height: 44,
    justifyContent: 'center',
    marginHorizontal: 8,
    width: 44,
  },
  statusBanner: {
    color: '#475569',
    fontSize: 13,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  textInput: {
    backgroundColor: '#fff',
    borderRadius: 20,
  },
  toolbarRow: {
    alignItems: 'center',
    backgroundColor: 'white',
    flexDirection: 'row',
    paddingVertical: 4,
  },
});

Chat.propTypes = {
  route: PropTypes.shape({
    params: PropTypes.shape({
      chatName: PropTypes.string,
      id: PropTypes.string.isRequired,
    }).isRequired,
  }).isRequired,
};

export default Chat;
