import { useNavigation } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import React, { useState, useEffect, useCallback } from 'react';
import {
  Text,
  View,
  FlatList,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';

import Cell from '../components/Cell';
import { l2Session } from '../services/l2Session';
import AppTextInput from '../components/AppTextInput';
import { colors, layout, spacing } from '../config/constants';
import { friendsApi, ACTION_FAILED_MESSAGE } from '../api/friendsApi';

const MIN_QUERY_LENGTH = 3;

const Users = () => {
  const navigation = useNavigation();
  const [query, setQuery] = useState('');
  const [users, setUsers] = useState([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [selfId, setSelfId] = useState(null);
  const [sentRequestIds, setSentRequestIds] = useState([]);
  const [blockedIds, setBlockedIds] = useState([]);
  const [busyUserId, setBusyUserId] = useState(null);

  useEffect(() => {
    let isActive = true;

    l2Session
      .getDeviceIdentity()
      .then((identity) => {
        if (isActive) {
          setSelfId(identity.userId);
        }
      })
      .catch(() => {});

    if (typeof friendsApi.listBlocks === 'function') {
      friendsApi
        .listBlocks()
        .then((response) => {
          if (isActive) {
            setBlockedIds((response.data?.items ?? []).map((user) => user.id));
          }
        })
        .catch(() => {});
    }

    if (typeof friendsApi.listFriendRequests === 'function') {
      friendsApi
        .listFriendRequests({ direction: 'outgoing' })
        .then((response) => {
          if (isActive) {
            setSentRequestIds((response.data?.items ?? []).map((request) => request.recipientId));
          }
        })
        .catch(() => {});
    }

    return () => {
      isActive = false;
    };
  }, []);

  const handleSearch = useCallback(async () => {
    const term = query.trim();

    if (term.length < MIN_QUERY_LENGTH) {
      setErrorMessage(`Nhập ít nhất ${MIN_QUERY_LENGTH} ký tự để tìm kiếm.`);
      return;
    }

    setErrorMessage('');
    setIsSearching(true);

    try {
      const response = await friendsApi.searchUsers({ query: term });
      setUsers(response.data?.items ?? []);
    } catch (error) {
      setUsers([]);
      setErrorMessage(ACTION_FAILED_MESSAGE);
    } finally {
      setIsSearching(false);
      setHasSearched(true);
    }
  }, [query]);

  const runAction = useCallback(async (userId, action) => {
    setBusyUserId(userId);
    setErrorMessage('');

    try {
      await action();
    } catch (error) {
      setErrorMessage(ACTION_FAILED_MESSAGE);
    } finally {
      setBusyUserId(null);
    }
  }, []);

  const openDirectChat = useCallback(
    (user) =>
      runAction(user.id, async () => {
        const response = await friendsApi.createDirectChat({ otherUserId: user.id });

        navigation.navigate('Chat', {
          chatName: user.displayName,
          chatType: 'direct',
          id: response.data.id,
          peerUserId: user.id,
        });
      }),
    [navigation, runAction]
  );

  const sendFriendRequest = useCallback(
    (user) =>
      runAction(user.id, async () => {
        await friendsApi.createFriendRequest({ targetUserId: user.id });
        setSentRequestIds((previous) => [...previous, user.id]);
      }),
    [runAction]
  );

  const toggleBlock = useCallback(
    (user) =>
      runAction(user.id, async () => {
        if (blockedIds.includes(user.id)) {
          await friendsApi.unblockUser({ userId: user.id });
          setBlockedIds((previous) => previous.filter((id) => id !== user.id));
        } else {
          await friendsApi.blockUser({ userId: user.id });
          setBlockedIds((previous) => [...previous, user.id]);
        }
      }),
    [blockedIds, runAction]
  );

  const renderUser = ({ item }) => {
    const isSelf = item.id === selfId;
    const isBusy = busyUserId === item.id;
    const isSent = sentRequestIds.includes(item.id);
    const isBlocked = blockedIds.includes(item.id);

    return (
      <View style={styles.userRow}>
        <TouchableOpacity
          accessibilityLabel={`Nhắn tin với ${item.displayName}`}
          accessibilityRole="button"
          disabled={isBusy || isSelf}
          onPress={() => openDirectChat(item)}
          style={styles.userMain}
        >
          <Text style={styles.userName}>{item.displayName}</Text>
        </TouchableOpacity>

        {!isSelf && (
          <View style={styles.actions}>
            <TouchableOpacity
              accessibilityRole="button"
              disabled={isBusy || isSent}
              onPress={() => sendFriendRequest(item)}
              style={styles.actionButton}
            >
              <Text style={styles.actionLabel}>{isSent ? 'Đã gửi' : 'Kết bạn'}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              accessibilityRole="button"
              disabled={isBusy}
              onPress={() => toggleBlock(item)}
              style={styles.actionButton}
            >
              <Text style={styles.actionLabel}>{isBlocked ? 'Bỏ chặn' : 'Chặn'}</Text>
            </TouchableOpacity>
          </View>
        )}

        {isBusy && <ActivityIndicator color={colors.teal} />}
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      <Cell
        title="Nhóm mới"
        icon="people"
        tintColor={colors.teal}
        onPress={() => navigation.navigate('Group')}
        style={styles.menuCell}
      />
      <Cell
        title="Bạn bè"
        icon="person-add"
        tintColor={colors.primary}
        onPress={() => navigation.navigate('Friends')}
        style={styles.menuCell}
      />

      <View style={styles.searchRow}>
        <AppTextInput
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={setQuery}
          onSubmitEditing={handleSearch}
          placeholder={`Tìm người dùng (tối thiểu ${MIN_QUERY_LENGTH} ký tự)`}
          returnKeyType="search"
          style={styles.searchInput}
          value={query}
        />
        <TouchableOpacity
          accessibilityRole="button"
          disabled={isSearching}
          onPress={handleSearch}
          style={styles.searchButton}
        >
          <Text style={styles.searchButtonLabel}>Tìm</Text>
        </TouchableOpacity>
      </View>

      {errorMessage ? <Text style={styles.errorText}>{errorMessage}</Text> : null}

      <View style={styles.listCard}>
        {isSearching ? (
          <ActivityIndicator color={colors.teal} style={styles.loading} />
        ) : (
          <FlatList
            ListEmptyComponent={
              <Text style={styles.emptyText}>
                {hasSearched
                  ? 'Không tìm thấy người dùng nào.'
                  : 'Nhập tên hiển thị để tìm người dùng.'}
              </Text>
            }
            contentContainerStyle={styles.listContent}
            data={users}
            keyExtractor={(item) => item.id}
            keyboardShouldPersistTaps="handled"
            renderItem={renderUser}
          />
        )}
      </View>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  actionButton: {
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.xxs,
  },
  actionLabel: {
    color: colors.primary,
    fontSize: 14,
  },
  actions: {
    flexDirection: 'row',
  },
  container: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  emptyText: {
    fontSize: 16,
    fontWeight: '300',
    marginHorizontal: spacing.md,
    marginTop: spacing.md,
    textAlign: 'center',
  },
  errorText: {
    color: colors.red,
    fontSize: 14,
    marginHorizontal: layout.pageInset,
    marginTop: spacing.xs,
  },
  listCard: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    flex: 1,
    marginBottom: spacing.lg,
    marginHorizontal: layout.pageInset,
    overflow: 'hidden',
  },
  listContent: {
    paddingBottom: spacing.lg,
  },
  loading: {
    marginTop: spacing.lg,
  },
  menuCell: {
    borderRadius: layout.cardRadius,
    marginHorizontal: layout.pageInset,
    marginTop: layout.pageTopInset,
    overflow: 'hidden',
  },
  searchButton: {
    alignItems: 'center',
    backgroundColor: colors.teal,
    borderRadius: 12,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  searchButtonLabel: {
    color: 'white',
    fontSize: 16,
    fontWeight: '600',
  },
  searchInput: {
    backgroundColor: 'white',
    borderColor: '#cfcfcf',
    borderRadius: 12,
    borderWidth: 1,
    flex: 1,
    height: 44,
    marginRight: spacing.xs,
    paddingHorizontal: spacing.sm,
  },
  searchRow: {
    flexDirection: 'row',
    marginHorizontal: layout.pageInset,
    marginTop: spacing.md,
  },
  userMain: {
    flex: 1,
    paddingVertical: spacing.xs,
  },
  userName: {
    color: '#333',
    fontSize: 16,
    fontWeight: '500',
  },
  userRow: {
    alignItems: 'center',
    borderBottomColor: '#eee',
    borderBottomWidth: 1,
    flexDirection: 'row',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
});

export default Users;
