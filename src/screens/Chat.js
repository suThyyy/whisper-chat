import PropTypes from 'prop-types';
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import EmojiModal from 'react-native-emoji-modal';
import * as DocumentPicker from 'expo-document-picker';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Send, GiftedChat, InputToolbar } from 'react-native-gifted-chat';
import React, { useRef, useMemo, useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  Alert,
  Linking,
  Keyboard,
  FlatList,
  StyleSheet,
  BackHandler,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';

import { colors } from '../config/constants';
import { groupsApi } from '../api/groupsApi';
import { friendsApi } from '../api/friendsApi';
import AppTextInput from '../components/AppTextInput';
import ChatMessageMenu from '../components/ChatMessageMenu';
import { copyMessageText } from '../components/ChatClipboard';
import ChatMessageBubble from '../components/ChatMessageBubble';
import { EXPIRY_OPTIONS } from '../services/chatMessageService';
import { ITEM_STATUS, toGiftedMessage } from '../services/chatTimeline';
import { hasL2Session, subscribeL2Session } from '../services/l2Session';
import SafetyNumber, { SafetyNumberBanner } from '../components/SafetyNumber';
import { RECALL_WINDOW_MS, getL2ChatRuntime } from '../realtime/l2ChatRuntime';
import { ALLOWED_MIME, MAX_FILE_BYTES, FileCheckError, fileCheckMessage } from '../services/fileCheck';
import {
  prepareImageAsset,
  attachmentErrorText,
  prepareDocumentAsset,
} from '../services/attachmentService';

/*
 * 1-1 / group chat over Lát 2: messages and files are encrypted with wc-e2ee-v1 before they leave
 * the device (encrypted outbox) and only shown after signature + GCM verification. Plaintext is
 * kept in memory, decrypted files only in the app cache under random names.
 */

const SEND_ERROR_TEXT = {
  DIRECT_ROSTER_INVALID:
    'Danh sách thành viên hoặc loại cuộc trò chuyện 1-1 không hợp lệ. Tin chưa được gửi.',
  FILE_UPLOAD_FAILED: 'Không tải được tệp lên máy chủ.',
  INVALID_BUNDLE_SIGNATURE:
    'Chữ ký thiết bị trong cuộc trò chuyện không hợp lệ. Tin chưa được gửi.',
  KEY_CHANGE_UNACKNOWLEDGED:
    'Có thiết bị mới hoặc khóa thay đổi chưa được xác nhận. Hãy kiểm tra mã an toàn và xác nhận để tiếp tục gửi.',
  KEYDIR_INTEGRITY_FAILED:
    'Dữ liệu khóa tin cậy trên máy bị hỏng hoặc bị sửa đổi. Tin chưa được gửi.',
  KEYDIR_KEY_UNAVAILABLE: 'Không đọc được khóa bảo mật từ thiết bị. Vui lòng thử lại.',
  L2_SESSION_UNAVAILABLE: 'Phiên bảo mật chưa sẵn sàng. Hãy đăng nhập lại.',
  MEMBER_CHANGE_UNACKNOWLEDGED:
    'Có thành viên mới trong nhóm chưa được xác nhận. Hãy kiểm tra tên thành viên và xác nhận để tiếp tục gửi.',
  NETWORK_ERROR: 'Không kết nối được máy chủ. Tin chưa được gửi.',
  NO_ACTIVE_DEVICES: 'Chưa có thiết bị hoạt động nào để mã hóa tin nhắn.',
  PENDING_ROSTER_MISMATCH:
    'Danh sách khóa hoặc thành viên vừa thay đổi. Vui lòng xem lại thông báo mới trước khi xác nhận.',
  RECALL_NOT_ALLOWED: 'Chỉ thu hồi được tin của bạn đã gửi thành công.',
  RECALL_WINDOW_EXPIRED: 'Chỉ thu hồi được trong 10 phút sau khi gửi.',
  ROSTER_INVALID: 'Danh sách thiết bị của cuộc trò chuyện không hợp lệ. Tin chưa được gửi.',
  ROSTER_REVISION_UNAVAILABLE: 'Máy chủ chưa cung cấp phiên bản danh sách thiết bị. Tin chưa được gửi.',
  SAFETY_ROSTER_MISMATCH:
    'Danh sách thiết bị vừa thay đổi khi xác minh. Vui lòng kiểm tra lại mã an toàn mới.',
  TRUST_CONFLICT: 'Khóa của một thiết bị đã thay đổi bất thường. Tin chưa được gửi.',
};

const sendErrorText = (error) =>
  (error && SEND_ERROR_TEXT[error.code]) || 'Không gửi được tin nhắn. Vui lòng thử lại.';

const fileErrorText = (error) => {
  if (error instanceof FileCheckError) {
    return fileCheckMessage(error);
  }

  if (error && SEND_ERROR_TEXT[error.code]) {
    return SEND_ERROR_TEXT[error.code];
  }

  return attachmentErrorText(error);
};

const isUuid = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

const RenderLoading = () => (
  <View style={styles.loadingContainer}>
    <ActivityIndicator size="large" color={colors.teal} />
  </View>
);

const IconButton = ({ icon, label, onPress, badge, testID }) => (
  <TouchableOpacity
    accessibilityLabel={label}
    accessibilityRole="button"
    onPress={onPress}
    style={styles.iconButton}
    testID={testID}
  >
    <Ionicons name={icon} size={26} color={colors.teal} />
    {badge ? <Text style={styles.iconBadge}>{badge}</Text> : null}
  </TouchableOpacity>
);

IconButton.propTypes = {
  badge: PropTypes.string,
  icon: PropTypes.string.isRequired,
  label: PropTypes.string.isRequired,
  onPress: PropTypes.func.isRequired,
  testID: PropTypes.string,
};

const RenderInputToolbar = (props, { onEmoji, onAttach, onTimer, timerLabel }) => (
  <View style={styles.toolbarRow}>
    <InputToolbar
      {...props}
      renderActions={() => (
        <View style={styles.actionsRow}>
          <IconButton icon="happy-outline" label="Emoji" onPress={onEmoji} />
          <IconButton icon="attach-outline" label="Đính kèm ảnh hoặc tệp" onPress={onAttach} />
          <IconButton
            badge={timerLabel}
            icon="timer-outline"
            label={`Tự hủy: ${timerLabel || 'tắt'}`}
            onPress={onTimer}
            testID="chat-expiry-toggle"
          />
        </View>
      )}
      renderSend={() => null}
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
  const [view, setView] = useState({ hasMore: true, items: [], keyAlert: null, loadingOlder: false });
  const [myUserId, setMyUserId] = useState(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [modal, setModal] = useState(false);
  const [expiryIndex, setExpiryIndex] = useState(0);
  const [menu, setMenu] = useState(null);
  const [attachmentStates, setAttachmentStates] = useState({});
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [safety, setSafety] = useState({ error: null, info: null, loading: false, visible: false });
  const [memberNames, setMemberNames] = useState({});
  const [isGroup, setIsGroup] = useState(false);
  const [busy, setBusy] = useState(false);
  const handleRef = useRef(null);
  const pendingMemberKey = ((view.keyAlert && view.keyAlert.pendingMembers) || [])
    .map((member) => member.userId)
    .join();

  useEffect(() => subscribeL2Session(({ ready }) => setSessionReady(ready)), []);

  useEffect(() => {
    if (!sessionReady) {
      return undefined;
    }

    let active = true;

    const loadNames = async () => {
      const nextNames = myUserId ? { [myUserId]: 'Bạn' } : {};
      let group = false;

      try {
        const res = await groupsApi.listGroupMembers({ chatId });
        const members = (res && res.data && res.data.members) || (res && res.members) || [];

        // The server answers 404 here for direct chats.
        group = true;

        members.forEach((member) => {
          if (member && member.userId) {
            nextNames[member.userId] =
              member.displayName || member.email || nextNames[member.userId] || member.userId;
          }
        });
      } catch (err) {
        try {
          const res = await friendsApi.listFriends();
          const friends = (res && res.data && res.data.items) || (res && res.friends) || [];

          friends.forEach((friend) => {
            const friendId = friend && (friend.id || friend.userId);

            if (friendId && friend.displayName) {
              nextNames[friendId] = friend.displayName;
            }
          });
        } catch (friendErr) {
          // Ignore best-effort name resolution errors.
        }
      }

      if (active) {
        setMemberNames(nextNames);
        setIsGroup(group);
      }
    };

    loadNames();

    return () => {
      active = false;
    };
  }, [chatId, myUserId, pendingMemberKey, sessionReady]);

  const resolvedMemberNames = useMemo(() => {
    const map = { ...memberNames };

    if (myUserId) {
      map[myUserId] = 'Bạn';
    }

    if (route.params && route.params.chatName) {
      const devices = [
        ...((safety.info && safety.info.devices) || []),
        ...((view.keyAlert && view.keyAlert.pendingDevices) || []),
      ];

      devices.forEach((device) => {
        if (device && device.userId && !device.mine && !map[device.userId]) {
          map[device.userId] = route.params.chatName;
        }
      });
    }

    return map;
  }, [memberNames, myUserId, route.params, safety.info, view.keyAlert]);

  const chatTypeParam = route.params && route.params.chatType;
  const peerUserIdParam = route.params && route.params.peerUserId;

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

    const handle = runtime.openChat(
      chatId,
      (next) => {
        if (active) {
          setView(next);
        }
      },
      {
        chatType: chatTypeParam,
        expectedPeerUserId: peerUserIdParam,
      }
    );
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
  }, [chatId, chatTypeParam, peerUserIdParam, sessionReady]);

  const messages = useMemo(
    () =>
      view.items.map((item) => {
        const message = toGiftedMessage(item, {
          myUserId,
          nameOf: isGroup ? (userId) => memberNames[userId] || 'Thành viên cũ' : undefined,
        });

        // GiftedChat re-renders a bubble only when its message object changes.
        return message.attachment
          ? { ...message, attachmentState: attachmentStates[item.messageId] }
          : message;
      }),
    [attachmentStates, isGroup, memberNames, myUserId, view.items]
  );

  // Forget decrypted-file UI state for messages that left the timeline (recall/expiry/clear).
  useEffect(() => {
    const present = new Set(
      view.items.filter((item) => item.attachment).map((item) => item.messageId)
    );
    setAttachmentStates((previous) => {
      const keys = Object.keys(previous);

      if (keys.every((key) => present.has(key))) {
        return previous;
      }

      const next = {};
      keys.filter((key) => present.has(key)).forEach((key) => {
        next[key] = previous[key];
      });

      return next;
    });
  }, [view.items]);

  const searchResults = useMemo(() => {
    const handle = handleRef.current;

    if (!searchOpen || !handle || !searchQuery.trim()) {
      return [];
    }

    return handle.search(searchQuery);
    // view.items: re-run when the timeline changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchOpen, searchQuery, view.items]);

  const failedCount = view.items.filter((item) => item.status === ITEM_STATUS.FAILED).length;
  const sendingCount = view.items.filter((item) => item.status === ITEM_STATUS.SENDING).length;
  const expiryOption = EXPIRY_OPTIONS[expiryIndex];

  const [draft, setDraft] = useState('');

  const sendText = useCallback(
    async (text) => {
      const handle = handleRef.current;

      if (!handle || !text || !text.trim()) {
        return;
      }

      try {
        await handle.sendText(text, { ttlMs: expiryOption.ttlMs });
      } catch (error) {
        setDraft((current) => current || text);
        Alert.alert('Chưa gửi được', sendErrorText(error));
      }
    },
    [expiryOption]
  );

  const onSend = useCallback(
    (outgoing = []) => {
      outgoing.forEach((message) => sendText(message.text));
    },
    [sendText]
  );

  const sendFile = useCallback(
    async (prepare) => {
      const handle = handleRef.current;

      if (!handle || busy) {
        return;
      }

      setBusy(true);

      try {
        const file = await prepare();

        if (file) {
          await handle.sendAttachment(file, { ttlMs: expiryOption.ttlMs });
        }
      } catch (error) {
        Alert.alert('Không gửi được tệp', fileErrorText(error));
      } finally {
        setBusy(false);
      }
    },
    [busy, expiryOption]
  );

  const pickImage = useCallback(
    () =>
      sendFile(async () => {
        const result = await ImagePicker.launchImageLibraryAsync({
          allowsMultipleSelection: false,
          exif: false,
          mediaTypes: ['images'],
          quality: 1,
        });

        if (result.canceled || !result.assets || !result.assets[0]) {
          return null;
        }

        return prepareImageAsset(result.assets[0]);
      }),
    [sendFile]
  );

  const pickDocument = useCallback(
    () =>
      sendFile(async () => {
        const result = await DocumentPicker.getDocumentAsync({
          copyToCacheDirectory: true,
          multiple: false,
          type: Object.keys(ALLOWED_MIME),
        });

        if (result.canceled || !result.assets || !result.assets[0]) {
          return null;
        }

        const asset = result.assets[0];

        if (typeof asset.size === 'number' && asset.size > MAX_FILE_BYTES) {
          throw new FileCheckError('FILE_TOO_LARGE');
        }

        return prepareDocumentAsset(asset);
      }),
    [sendFile]
  );

  const openAttach = useCallback(() => {
    Keyboard.dismiss();
    setMenu({
      actions: [
        { icon: 'image-outline', key: 'image', label: 'Ảnh (đã xóa EXIF/GPS)', onPress: pickImage },
        { icon: 'document-outline', key: 'file', label: 'Tệp PDF / TXT', onPress: pickDocument },
      ],
      title: 'Gửi tệp mã hóa đầu-cuối (tối đa 10 MB)',
    });
  }, [pickDocument, pickImage]);

  const cycleExpiry = useCallback(() => {
    setExpiryIndex((index) => (index + 1) % EXPIRY_OPTIONS.length);
  }, []);

  const showAttachment = useCallback((entry) => {
    if (entry.isImage) {
      return;
    }

    if (entry.mime === 'text/plain') {
      Alert.alert(entry.filename, entry.text === null ? '' : entry.text.slice(0, 4000));
      return;
    }

    Linking.openURL(entry.contentUri || entry.uri).catch(() => {
      Alert.alert(
        entry.filename,
        'Đã giải mã tệp vào bộ nhớ tạm của ứng dụng, nhưng thiết bị không có ứng dụng để mở loại tệp này.'
      );
    });
  }, []);

  const openAttachment = useCallback(
    async (messageId) => {
      const handle = handleRef.current;

      if (!handle) {
        return;
      }

      const cached = handle.getCachedAttachment(messageId);

      if (cached) {
        setAttachmentStates((previous) => ({ ...previous, [messageId]: { entry: cached, status: 'ready' } }));
        showAttachment(cached);
        return;
      }

      setAttachmentStates((previous) => ({ ...previous, [messageId]: { status: 'loading' } }));

      try {
        const entry = await handle.openAttachment(messageId);
        setAttachmentStates((previous) => ({ ...previous, [messageId]: { entry, status: 'ready' } }));
        showAttachment(entry);
      } catch (error) {
        setAttachmentStates((previous) => ({
          ...previous,
          [messageId]: { error: attachmentErrorText(error), status: 'error' },
        }));
      }
    },
    [showAttachment]
  );

  const onLoadEarlier = useCallback(() => {
    const handle = handleRef.current;

    if (handle && view.hasMore && !view.loadingOlder) {
      handle.loadOlder().catch(() => {});
    }
  }, [view.hasMore, view.loadingOlder]);

  const runAction = useCallback((task, title) => {
    task().catch((error) => Alert.alert(title, sendErrorText(error)));
  }, []);

  const handleMessageLongPress = useCallback(
    (_context, message) => {
      const handle = handleRef.current;

      if (!handle || !message) {
        return;
      }

      const id = message._id;
      const actions = [];

      if (message.status === ITEM_STATUS.FAILED) {
        actions.push({
          icon: 'refresh-outline',
          key: 'retry',
          label: 'Gửi lại',
          onPress: () => runAction(() => handle.retry(id), 'Chưa gửi được'),
        });
        actions.push({
          destructive: true,
          icon: 'trash-outline',
          key: 'discard',
          label: 'Xóa tin chưa gửi',
          onPress: () => handle.discard(id).catch(() => {}),
        });
      }

      if (!message.unverified && !message.recalled && message.text && !message.attachment) {
        actions.push({
          icon: 'copy-outline',
          key: 'copy',
          label: 'Sao chép (tự xóa sau 30 giây)',
          onPress: () => copyMessageText(message.text).catch(() => {}),
        });
      }

      const createdAt = message.createdAt instanceof Date ? message.createdAt.getTime() : 0;

      if (
        message.mine &&
        message.sent &&
        !message.recalled &&
        Date.now() - createdAt <= RECALL_WINDOW_MS
      ) {
        actions.push({
          icon: 'return-down-back-outline',
          key: 'recall',
          label: 'Thu hồi với mọi người',
          onPress: () => runAction(() => handle.recall(id), 'Không thu hồi được'),
        });
      }

      if (message.sent && isUuid(id)) {
        actions.push({
          destructive: true,
          icon: 'eye-off-outline',
          key: 'hide',
          label: 'Xóa phía tôi',
          onPress: () => runAction(() => handle.hideForMe(id), 'Không xóa được'),
        });
      }

      if (actions.length) {
        setMenu({ actions, title: null });
      }
    },
    [runAction]
  );

  const confirmClearChat = useCallback(() => {
    const handle = handleRef.current;

    if (!handle) {
      return;
    }

    Alert.alert(
      'Xóa cuộc trò chuyện?',
      'Mọi tin hiện có sẽ bị ẩn trên tài khoản của bạn. Người khác vẫn thấy tin của họ.',
      [
        { style: 'cancel', text: 'Hủy' },
        {
          onPress: () => runAction(() => handle.clearChat(), 'Không xóa được'),
          style: 'destructive',
          text: 'Xóa',
        },
      ]
    );
  }, [runAction]);

  const openSafety = useCallback(async () => {
    const handle = handleRef.current;

    if (!handle) {
      return;
    }

    setSafety({ error: null, info: null, loading: true, visible: true });

    try {
      const info = await handle.getSafetyInfo();
      setSafety({ error: null, info, loading: false, visible: true });
    } catch (error) {
      setSafety({
        error: 'Không lấy được danh sách thiết bị để tính mã an toàn.',
        info: null,
        loading: false,
        visible: true,
      });
    }
  }, []);

  const verifySafety = useCallback(
    async (displayedInfo) => {
      const handle = handleRef.current;

      if (!handle || typeof handle.markSafetyVerified !== 'function') {
        return;
      }

      try {
        const updated = await handle.markSafetyVerified(displayedInfo || safety.info);
        setSafety((previous) => ({ ...previous, error: null, info: updated }));
      } catch (error) {
        if (
          error &&
          error.code === 'SAFETY_ROSTER_MISMATCH' &&
          typeof handle.getSafetyInfo === 'function'
        ) {
          handle
            .getSafetyInfo()
            .then((latest) => {
              setSafety((previous) => ({ ...previous, info: latest }));
            })
            .catch(() => {});
        }

        throw error;
      }
    },
    [safety.info]
  );

  const acceptPendingKeys = useCallback(
    async (displayedAlert) => {
      const handle = handleRef.current;

      if (!handle || typeof handle.acceptPendingKeys !== 'function') {
        return;
      }

      try {
        await handle.acceptPendingKeys(displayedAlert || view.keyAlert);

        if (safety.visible && typeof handle.getSafetyInfo === 'function') {
          const updated = await handle.getSafetyInfo();
          setSafety((previous) => ({ ...previous, error: null, info: updated }));
        }
      } catch (error) {
        if (
          error &&
          error.code === 'PENDING_ROSTER_MISMATCH' &&
          safety.visible &&
          typeof handle.getSafetyInfo === 'function'
        ) {
          handle
            .getSafetyInfo()
            .then((latest) => {
              setSafety((previous) => ({ ...previous, info: latest }));
            })
            .catch(() => {});
        }

        Alert.alert('Lỗi', sendErrorText(error));
      }
    },
    [safety.visible, view.keyAlert]
  );

  const confirmResetCorrupted = useCallback(() => {
    Alert.alert(
      'Đặt lại khóa tin cậy?',
      'Dữ liệu khóa tin cậy trên máy đang bị hỏng. Nếu đặt lại, toàn bộ khóa đã ghim và trạng thái đã xác minh sẽ bị xóa và mọi người sẽ được coi là chưa xác minh. Chỉ tiếp tục nếu bạn chủ động muốn đặt lại.',
      [
        { style: 'cancel', text: 'Hủy' },
        {
          onPress: async () => {
            const handle = handleRef.current;

            if (handle && typeof handle.resetCorruptedKeyDirectory === 'function') {
              await handle.resetCorruptedKeyDirectory().catch(() => {});

              if (safety.visible && typeof handle.getSafetyInfo === 'function') {
                handle
                  .getSafetyInfo()
                  .then((latest) => setSafety((prev) => ({ ...prev, error: null, info: latest })))
                  .catch(() => {});
              }
            }
          },
          style: 'destructive',
          text: 'Xác nhận đặt lại',
        },
      ]
    );
  }, [safety.visible]);

  const retryKeyLoad = useCallback(() => {
    const handle = handleRef.current;

    if (handle && typeof handle.retryKeyDirectory === 'function') {
      handle.retryKeyDirectory().catch(() => {});
    }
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
    if (busy) {
      return <Text style={styles.statusBanner}>Đang mã hóa và tải tệp lên...</Text>;
    }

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
  }, [busy, failedCount, sendingCount]);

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
    <SafeAreaView edges={['bottom']} style={styles.screen}>
      <View style={styles.topBar}>
        <IconButton
          icon={searchOpen ? 'close-outline' : 'search-outline'}
          label={searchOpen ? 'Đóng tìm kiếm' : 'Tìm trong cuộc trò chuyện'}
          onPress={() => {
            setSearchOpen((open) => !open);
            setSearchQuery('');
          }}
          testID="chat-search-toggle"
        />
        <IconButton
          icon="shield-checkmark-outline"
          label="Mã an toàn"
          onPress={openSafety}
          testID="chat-safety-open"
        />
        <IconButton icon="trash-outline" label="Xóa cuộc trò chuyện phía tôi" onPress={confirmClearChat} />
      </View>
      <SafetyNumberBanner
        alert={view.keyAlert}
        memberNames={resolvedMemberNames}
        onAcceptPending={acceptPendingKeys}
        onDismiss={() => handleRef.current && handleRef.current.acknowledgeKeyAlert()}
        onPress={openSafety}
        onResetCorrupted={confirmResetCorrupted}
        onRetryKeyLoad={retryKeyLoad}
      />
      {searchOpen ? (
        <View style={styles.searchPanel}>
          <AppTextInput
            accessibilityLabel="Từ khóa tìm kiếm"
            autoFocus
            onChangeText={setSearchQuery}
            placeholder="Tìm trong tin đã giải mã trên máy này"
            style={styles.searchInput}
            value={searchQuery}
          />
          <FlatList
            data={searchResults}
            keyExtractor={(item) => item.messageId}
            keyboardShouldPersistTaps="handled"
            ListEmptyComponent={
              searchQuery.trim() ? <Text style={styles.searchEmpty}>Không tìm thấy.</Text> : null
            }
            renderItem={({ item }) => (
              <View style={styles.searchRow}>
                <Text numberOfLines={2} style={styles.searchText}>
                  {item.attachment ? `📎 ${item.attachment.filename}` : item.text}
                </Text>
                <Text style={styles.searchTime}>
                  {new Date(item.createdAt || item.clientSentAt || 0).toLocaleString()}
                </Text>
              </View>
            )}
            style={styles.searchList}
          />
          <Text style={styles.searchNote}>
            Chỉ tìm trong tin đã tải và giải mã trên máy này; từ khóa không gửi lên máy chủ.
          </Text>
        </View>
      ) : null}
      <GiftedChat
        messages={messages}
        onSend={onSend}
        user={{ _id: myUserId || '__me__' }}
        showAvatarForEveryMessage={false}
        showUserAvatar={false}
        renderBubble={(props) => (
          <ChatMessageBubble
            {...props}
            attachmentStates={attachmentStates}
            onOpenAttachment={openAttachment}
          />
        )}
        renderInputToolbar={(props) =>
          RenderInputToolbar(props, {
            onAttach: openAttach,
            onEmoji: handleEmojiPanel,
            onTimer: cycleExpiry,
            timerLabel: expiryOption.ttlMs ? expiryOption.label : '',
          })
        }
        renderTicks={renderTicks}
        renderChatFooter={renderFooter}
        renderLoading={RenderLoading}
        isLoadingEarlier={view.loadingOlder}
        loadEarlier={view.hasMore && !initialLoading}
        onLoadEarlier={onLoadEarlier}
        infiniteScroll
        onLongPress={handleMessageLongPress}
        messagesContainerStyle={styles.messagesContainer}
        text={draft}
        onInputTextChanged={setDraft}
        placeholder="Nhập tin nhắn..."
        placeholderTextColor={colors.placeholder}
        dateFormat="DD/MM/YYYY"
        timeFormat="HH:mm"
        textInputProps={{ placeholderTextColor: colors.placeholder }}
        textInputStyle={styles.textInput}
        minInputToolbarHeight={56}
        scrollToBottom
        scrollToBottomStyle={styles.scrollToBottomStyle}
      />
      {initialLoading && messages.length === 0 && <RenderLoading />}

      <ChatMessageMenu
        actions={menu ? menu.actions : []}
        onClose={() => setMenu(null)}
        title={menu ? menu.title : null}
        visible={Boolean(menu)}
      />
      <SafetyNumber
        error={safety.error}
        info={safety.info}
        loading={safety.loading}
        memberNames={resolvedMemberNames}
        onAcceptPending={acceptPendingKeys}
        onClose={() => setSafety({ error: null, info: null, loading: false, visible: false })}
        onResetCorrupted={confirmResetCorrupted}
        onRetryKeyLoad={retryKeyLoad}
        onVerify={verifySafety}
        visible={safety.visible}
      />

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
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  actionsRow: {
    alignItems: 'center',
    flexDirection: 'row',
  },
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
    maxWidth: 396,
    width: '94%',
  },
  emojiModal: {},
  iconBadge: {
    color: colors.teal,
    fontSize: 9,
    fontWeight: '700',
    position: 'absolute',
    right: 0,
    top: 2,
  },
  iconButton: {
    alignItems: 'center',
    height: 44,
    justifyContent: 'center',
    width: 40,
  },
  inputToolbar: {
    alignItems: 'center',
    backgroundColor: 'white',
    borderColor: colors.grey,
    borderRadius: 22,
    borderWidth: 0.5,
    flex: 1,
    flexDirection: 'row',
    marginHorizontal: 8,
    paddingHorizontal: 4,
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
  screen: {
    backgroundColor: '#fff',
    flex: 1,
  },
  scrollToBottomStyle: {
    backgroundColor: colors.primary,
  },
  searchEmpty: {
    color: '#64748B',
    padding: 12,
  },
  searchInput: {
    backgroundColor: '#F1F5F9',
    borderRadius: 18,
    fontSize: 15,
    marginHorizontal: 12,
    marginVertical: 8,
    minHeight: 40,
    paddingHorizontal: 14,
  },
  searchList: {
    maxHeight: 220,
  },
  searchNote: {
    color: '#64748B',
    fontSize: 11,
    paddingBottom: 6,
    paddingHorizontal: 14,
  },
  searchPanel: {
    backgroundColor: 'white',
    borderBottomWidth: 1,
    borderColor: '#E2E8F0',
  },
  searchRow: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: '#E2E8F0',
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  searchText: {
    color: '#0F172A',
    fontSize: 14,
  },
  searchTime: {
    color: '#475569',
    fontSize: 11,
    marginTop: 2,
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
    color: colors.text,
  },
  toolbarRow: {
    alignItems: 'center',
    backgroundColor: 'white',
    flexDirection: 'row',
    paddingVertical: 4,
  },
  topBar: {
    backgroundColor: 'white',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: '#E2E8F0',
    flexDirection: 'row',
    justifyContent: 'flex-end',
    paddingHorizontal: 8,
  },
});

Chat.propTypes = {
  route: PropTypes.shape({
    params: PropTypes.shape({
      chatName: PropTypes.string,
      chatType: PropTypes.string,
      id: PropTypes.string.isRequired,
      peerUserId: PropTypes.string,
    }).isRequired,
  }).isRequired,
};

export default Chat;
