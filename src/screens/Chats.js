import { Ionicons } from '@expo/vector-icons';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import React, { useRef, useState, useEffect, useContext, useCallback } from 'react';
import {
  Text,
  View,
  FlatList,
  StyleSheet,
  RefreshControl,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';

import ContactRow from '../components/ContactRow';
import { chatDisplayName } from '../services/l2Chats';
import { getL2ChatRuntime } from '../realtime/l2ChatRuntime';
import { colors, layout, spacing } from '../config/constants';
import { resolveDirectChatPeers } from '../services/chatNames';
import { hasL2Session, subscribeL2Session } from '../services/l2Session';
import { UnreadMessagesContext } from '../contexts/UnreadMessagesContext';

/*
 * Chat list from GET /chats (ChatPage) through the Lát 2 chats adapter (src/services/l2Chats.js).
 * The contract carries no preview/unread data (the server never sees message text), so rows show
 * the chat name/type and creation date only.
 */
const formatDate = (timestamp) => {
  if (!Number.isFinite(timestamp)) {
    return '';
  }

  return new Date(timestamp).toLocaleDateString('vi-VN', {
    day: 'numeric',
    month: 'numeric',
    year: '2-digit',
  });
};

const mergeChats = (current, incoming) => {
  const byId = new Map(current.map((chat) => [chat.id, chat]));
  incoming.forEach((chat) => {
    if (chat && typeof chat.id === 'string') {
      byId.set(chat.id, chat);
    }
  });

  return [...byId.values()];
};

const Chats = () => {
  const navigation = useNavigation();
  const { unreadByChat } = useContext(UnreadMessagesContext);
  const [sessionReady, setSessionReady] = useState(hasL2Session());
  const [chats, setChats] = useState([]);
  const [peers, setPeers] = useState({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const nextCursorRef = useRef(null);
  const loadingMoreRef = useRef(false);

  useEffect(() => subscribeL2Session(({ ready }) => setSessionReady(ready)), []);

  const loadFirstPage = useCallback(async () => {
    if (!hasL2Session()) {
      setLoading(false);
      return;
    }

    const runtime = getL2ChatRuntime();

    try {
      const page = await runtime.listChats();
      nextCursorRef.current = page.nextCursor;
      setChats(page.items);
      setError(null);
      runtime.start().catch(() => {});
    } catch (loadError) {
      setError('Không tải được danh sách trò chuyện.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  const loadMore = useCallback(async () => {
    if (!nextCursorRef.current || loadingMoreRef.current || !hasL2Session()) {
      return;
    }

    loadingMoreRef.current = true;

    try {
      const page = await getL2ChatRuntime().listChats({ cursor: nextCursorRef.current });
      nextCursorRef.current = page.nextCursor;
      setChats((current) => mergeChats(current, page.items));
    } catch (loadError) {
      // keep the current list; the next scroll retries
    } finally {
      loadingMoreRef.current = false;
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      loadFirstPage();
    }, [loadFirstPage])
  );

  useEffect(() => {
    if (sessionReady) {
      loadFirstPage();
    }
  }, [loadFirstPage, sessionReady]);

  useEffect(() => {
    let active = true;

    if (hasL2Session() && chats.length > 0) {
      resolveDirectChatPeers(chats, { keyDirectory: getL2ChatRuntime().keyDirectory })
        .then((next) => active && setPeers(next))
        .catch(() => {});
    }

    return () => {
      active = false;
    };
  }, [chats]);

  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    loadFirstPage();
  }, [loadFirstPage]);

  const handleChatPress = useCallback(
    (chat) =>
      navigation.navigate('Chat', {
        chatName: peers[chat.id]?.name || chatDisplayName(chat),
        chatType: chat.type,
        id: chat.id,
        peerUserId: peers[chat.id]?.peerUserId,
      }),
    [navigation, peers]
  );

  const handleFabPress = useCallback(() => navigation.navigate('Users'), [navigation]);

  const renderChat = useCallback(
    ({ item }) => (
      <ContactRow
        name={peers[item.id]?.name || chatDisplayName(item)}
        newMessageCount={(unreadByChat && unreadByChat[item.id]) || 0}
        subtitle={item.type === 'group' ? 'Nhóm · mã hóa đầu-cuối' : 'Mã hóa đầu-cuối'}
        subtitle2={formatDate(item.createdAt)}
        onPress={() => handleChatPress(item)}
        showForwardIcon={false}
      />
    ),
    [handleChatPress, peers, unreadByChat]
  );

  const renderEmpty = useCallback(
    () => (
      <View style={styles.emptyStateContainer}>
        <Text style={styles.textContainer}>{error || 'Chưa có cuộc trò chuyện nào'}</Text>
      </View>
    ),
    [error]
  );

  if (!sessionReady) {
    return (
      <View style={[styles.container, styles.centered]}>
        <Ionicons name="lock-closed-outline" size={32} color={colors.teal} />
        <Text style={styles.textContainer}>
          Phiên bảo mật chưa sẵn sàng. Đăng nhập và đăng ký thiết bị để xem các cuộc trò chuyện.
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {loading ? (
        <ActivityIndicator size="large" color={colors.teal} style={styles.loadingContainer} />
      ) : (
        <View style={styles.pageContent}>
          <View style={styles.listCard}>
            <FlatList
              data={chats}
              renderItem={renderChat}
              keyExtractor={(item) => item.id}
              ListEmptyComponent={renderEmpty}
              onEndReached={loadMore}
              onEndReachedThreshold={0.5}
              refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />}
              contentContainerStyle={styles.listContent}
            />
          </View>
          <Text style={styles.disclaimerText}>
            <Ionicons name="lock-closed" size={12} color={colors.teal} /> Tin nhắn được{' '}
            <Text style={styles.disclaimerEmphasis}>mã hóa đầu-cuối</Text>
          </Text>
        </View>
      )}
      <TouchableOpacity
        accessibilityLabel="Trò chuyện mới"
        accessibilityRole="button"
        style={styles.fab}
        onPress={handleFabPress}
      >
        <View style={styles.fabContainer}>
          <Ionicons name="chatbox-ellipses" size={24} color="white" />
        </View>
      </TouchableOpacity>
    </View>
  );
};

const styles = StyleSheet.create({
  centered: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
  },
  container: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  disclaimerEmphasis: {
    color: colors.teal,
  },
  disclaimerText: {
    fontSize: 12,
    lineHeight: 18,
    marginBottom: spacing.lg,
    marginHorizontal: layout.pageInset,
    marginTop: spacing.sm,
    textAlign: 'center',
  },
  emptyStateContainer: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
  },
  fab: {
    bottom: layout.fabOffset,
    position: 'absolute',
    right: layout.fabOffset,
  },
  fabContainer: {
    alignItems: 'center',
    backgroundColor: colors.teal,
    borderRadius: 28,
    height: 56,
    justifyContent: 'center',
    width: 56,
  },
  listCard: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    flex: 1,
    overflow: 'hidden',
  },
  listContent: {
    flexGrow: 1,
    paddingBottom: 88,
  },
  loadingContainer: {
    alignItems: 'center',
    flex: 1,
    justifyContent: 'center',
  },
  pageContent: {
    flex: 1,
    paddingHorizontal: layout.pageInset,
    paddingTop: layout.pageTopInset,
  },
  textContainer: {
    color: '#565656',
    fontSize: 16,
    marginTop: spacing.sm,
    textAlign: 'center',
  },
});

export default Chats;
