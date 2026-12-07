import { useNavigation } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import React, { useMemo, useState, useEffect, useContext, useCallback } from 'react';
import { Text, View, ScrollView, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';

import Avatar from '../components/Avatar';
import { groupsApi } from '../api/groupsApi';
import { usePresence } from '../realtime/presenceStore';
import { colors, layout, spacing } from '../config/constants';
import { friendsApi, ACTION_FAILED_MESSAGE } from '../api/friendsApi';
import { AuthenticatedUserContext } from '../contexts/AuthenticatedUserContext';

const Friends = () => {
  const navigation = useNavigation();
  const { avatarVersion = 0 } = useContext(AuthenticatedUserContext);
  const [friends, setFriends] = useState([]);
  const [incomingRequests, setIncomingRequests] = useState([]);
  const [outgoingRequests, setOutgoingRequests] = useState([]);
  const [blockedUsers, setBlockedUsers] = useState([]);
  const [groupInvites, setGroupInvites] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [busyKey, setBusyKey] = useState(null);
  const [errorMessage, setErrorMessage] = useState('');

  const friendIds = useMemo(() => friends.map((friend) => friend.id), [friends]);
  const presenceMap = usePresence(friendIds);

  const loadFriends = useCallback(async () => {
    const response = await friendsApi.listFriends();

    setFriends(response.data?.items ?? []);
  }, []);

  useEffect(() => {
    let isActive = true;

    Promise.all([
      friendsApi.listFriends(),
      friendsApi.listFriendRequests({ direction: 'incoming' }),
      friendsApi.listFriendRequests({ direction: 'outgoing' }),
      friendsApi.listBlocks(),
      groupsApi.listGroupInvites(),
    ])
      .then(([friendsRes, incomingRes, outgoingRes, blocksRes, invitesRes]) => {
        if (!isActive) {
          return;
        }

        setFriends(friendsRes.data?.items ?? []);
        setIncomingRequests(incomingRes.data?.items ?? []);
        setOutgoingRequests(outgoingRes.data?.items ?? []);
        setBlockedUsers(blocksRes.data?.items ?? []);
        setGroupInvites(invitesRes.data?.items ?? []);
      })
      .catch(() => {
        if (isActive) {
          setErrorMessage(ACTION_FAILED_MESSAGE);
        }
      })
      .finally(() => {
        if (isActive) {
          setIsLoading(false);
        }
      });

    return () => {
      isActive = false;
    };
  }, []);

  const runAction = useCallback(async (key, action) => {
    setBusyKey(key);
    setErrorMessage('');

    try {
      await action();
    } catch (error) {
      setErrorMessage(ACTION_FAILED_MESSAGE);
    } finally {
      setBusyKey(null);
    }
  }, []);

  const acceptRequest = useCallback(
    (request) =>
      runAction(`request-${request.id}`, async () => {
        await friendsApi.acceptFriendRequest({ requestId: request.id });
        setIncomingRequests((previous) => previous.filter((item) => item.id !== request.id));
        await loadFriends();
      }),
    [loadFriends, runAction]
  );

  const rejectRequest = useCallback(
    (request) =>
      runAction(`request-${request.id}`, async () => {
        await friendsApi.rejectFriendRequest({ requestId: request.id });
        setIncomingRequests((previous) => previous.filter((item) => item.id !== request.id));
      }),
    [runAction]
  );

  const acceptGroupInvite = useCallback(
    (invite) =>
      runAction(`invite-${invite.id}`, async () => {
        const response = await groupsApi.acceptGroupInvite({ inviteId: invite.id });

        setGroupInvites((previous) => previous.filter((item) => item.id !== invite.id));
        navigation.navigate('Chat', {
          chatName: response.data?.name ?? invite.chatName ?? 'Nhóm',
          id: response.data?.id ?? invite.chatId,
        });
      }),
    [navigation, runAction]
  );

  const rejectGroupInvite = useCallback(
    (invite) =>
      runAction(`invite-${invite.id}`, async () => {
        await groupsApi.rejectGroupInvite({ inviteId: invite.id });
        setGroupInvites((previous) => previous.filter((item) => item.id !== invite.id));
      }),
    [runAction]
  );

  const openDirectChat = useCallback(
    (friend) =>
      runAction(`friend-${friend.id}`, async () => {
        const response = await friendsApi.createDirectChat({ otherUserId: friend.id });

        navigation.navigate('Chat', {
          chatName: friend.displayName,
          id: response.data.id,
          peerUserId: friend.id,
        });
      }),
    [navigation, runAction]
  );

  const blockFriend = useCallback(
    (friend) =>
      runAction(`friend-${friend.id}`, async () => {
        await friendsApi.blockUser({ userId: friend.id });
        setFriends((previous) => previous.filter((item) => item.id !== friend.id));
        setIncomingRequests((previous) =>
          previous.filter((item) => item.requesterId !== friend.id)
        );
        setOutgoingRequests((previous) =>
          previous.filter((item) => item.recipientId !== friend.id)
        );
        setBlockedUsers((previous) =>
          previous.some((item) => item.id === friend.id) ? previous : [friend, ...previous]
        );
      }),
    [runAction]
  );

  const unblockUser = useCallback(
    (user) =>
      runAction(`block-${user.id}`, async () => {
        await friendsApi.unblockUser({ userId: user.id });
        setBlockedUsers((previous) => previous.filter((item) => item.id !== user.id));
      }),
    [runAction]
  );

  const renderIncomingRequest = (request) => {
    const isBusy = busyKey === `request-${request.id}`;
    const displayName = request.user?.displayName ?? '';

    return (
      <View key={request.id} style={styles.row}>
        <View style={styles.rowMain}>
          <Text style={styles.name}>{displayName}</Text>
        </View>
        <View style={styles.actions}>
          <TouchableOpacity
            accessibilityLabel={`Chấp nhận lời mời từ ${displayName}`}
            accessibilityRole="button"
            disabled={isBusy}
            onPress={() => acceptRequest(request)}
            style={styles.actionButton}
          >
            <Text style={styles.actionLabel}>Chấp nhận</Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityLabel={`Từ chối lời mời từ ${displayName}`}
            accessibilityRole="button"
            disabled={isBusy}
            onPress={() => rejectRequest(request)}
            style={styles.actionButton}
          >
            <Text style={styles.actionLabel}>Từ chối</Text>
          </TouchableOpacity>
        </View>
        {isBusy && <ActivityIndicator color={colors.teal} />}
      </View>
    );
  };

  const renderOutgoingRequest = (request) => (
    <View key={request.id} style={styles.row}>
      <View style={styles.rowMain}>
        <Text style={styles.name}>{request.user?.displayName ?? ''}</Text>
      </View>
      <Text style={styles.statusText}>Đang chờ</Text>
    </View>
  );

  const renderGroupInvite = (invite) => {
    const isBusy = busyKey === `invite-${invite.id}`;
    const groupTitle = invite.chatName || 'Nhóm';

    return (
      <View key={invite.id} style={styles.row}>
        <View style={styles.rowMain}>
          <Text style={styles.name}>{groupTitle}</Text>
          {invite.inviterName ? (
            <Text style={styles.subtitle}>Mời bởi {invite.inviterName}</Text>
          ) : null}
        </View>
        <View style={styles.actions}>
          <TouchableOpacity
            accessibilityLabel={`Chấp nhận lời mời vào nhóm ${groupTitle}`}
            accessibilityRole="button"
            disabled={isBusy}
            onPress={() => acceptGroupInvite(invite)}
            style={styles.actionButton}
          >
            <Text style={styles.actionLabel}>Chấp nhận</Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityLabel={`Từ chối lời mời vào nhóm ${groupTitle}`}
            accessibilityRole="button"
            disabled={isBusy}
            onPress={() => rejectGroupInvite(invite)}
            style={styles.actionButton}
          >
            <Text style={styles.actionLabel}>Từ chối</Text>
          </TouchableOpacity>
        </View>
        {isBusy && <ActivityIndicator color={colors.teal} />}
      </View>
    );
  };

  const renderFriend = (friend) => {
    const isBusy = busyKey === `friend-${friend.id}`;
    const isOnline = Boolean(presenceMap[friend.id]?.online);

    return (
      <View key={friend.id} style={styles.row}>
        <Avatar
          displayName={friend.displayName}
          refreshKey={avatarVersion}
          size={44}
          style={styles.friendAvatar}
          userId={friend.id}
        />
        <TouchableOpacity
          accessibilityLabel={`Nhắn tin với ${friend.displayName}`}
          accessibilityRole="button"
          disabled={isBusy}
          onPress={() => openDirectChat(friend)}
          style={styles.rowMain}
        >
          <Text style={styles.name}>{friend.displayName}</Text>
          <View style={styles.presenceRow}>
            <View
              style={[styles.presenceDot, isOnline ? styles.onlineDot : styles.offlineDot]}
            />
            <Text
              style={[styles.presenceText, isOnline ? styles.onlineText : styles.offlineText]}
            >
              {isOnline ? 'Trực tuyến' : 'Ngoại tuyến'}
            </Text>
          </View>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityLabel={`Chặn ${friend.displayName}`}
          accessibilityRole="button"
          disabled={isBusy}
          onPress={() => blockFriend(friend)}
          style={styles.actionButton}
        >
          <Text style={styles.actionLabel}>Chặn</Text>
        </TouchableOpacity>
        {isBusy && <ActivityIndicator color={colors.teal} />}
      </View>
    );
  };

  const renderBlockedUser = (user) => {
    const isBusy = busyKey === `block-${user.id}`;

    return (
      <View key={user.id} style={styles.row}>
        <View style={styles.rowMain}>
          <Text style={styles.name}>{user.displayName}</Text>
        </View>
        <TouchableOpacity
          accessibilityLabel={`Bỏ chặn ${user.displayName}`}
          accessibilityRole="button"
          disabled={isBusy}
          onPress={() => unblockUser(user)}
          style={styles.actionButton}
        >
          <Text style={styles.actionLabel}>Bỏ chặn</Text>
        </TouchableOpacity>
        {isBusy && <ActivityIndicator color={colors.teal} />}
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        {errorMessage ? <Text style={styles.errorText}>{errorMessage}</Text> : null}

        {isLoading ? (
          <ActivityIndicator color={colors.teal} style={styles.loading} />
        ) : (
          <>
            {incomingRequests.length > 0 && (
              <>
                <Text style={styles.sectionTitle}>Lời mời kết bạn</Text>
                <View style={styles.card}>{incomingRequests.map(renderIncomingRequest)}</View>
              </>
            )}

            {outgoingRequests.length > 0 && (
              <>
                <Text style={styles.sectionTitle}>Lời mời đã gửi</Text>
                <View style={styles.card}>{outgoingRequests.map(renderOutgoingRequest)}</View>
              </>
            )}

            {groupInvites.length > 0 && (
              <>
                <Text style={styles.sectionTitle}>Lời mời vào nhóm</Text>
                <View style={styles.card}>{groupInvites.map(renderGroupInvite)}</View>
              </>
            )}

            <Text style={styles.sectionTitle}>Bạn bè</Text>
            <View style={styles.card}>
              {friends.length === 0 ? (
                <Text style={styles.emptyText}>Bạn chưa có bạn bè nào.</Text>
              ) : (
                friends.map(renderFriend)
              )}
            </View>

            {blockedUsers.length > 0 && (
              <>
                <Text style={styles.sectionTitle}>Đã chặn</Text>
                <View style={styles.card}>{blockedUsers.map(renderBlockedUser)}</View>
              </>
            )}
          </>
        )}
      </ScrollView>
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
  card: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    marginBottom: spacing.md,
    marginHorizontal: layout.pageInset,
    overflow: 'hidden',
  },
  container: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  content: {
    paddingBottom: spacing.lg,
    paddingTop: layout.pageTopInset,
  },
  emptyText: {
    fontSize: 16,
    fontWeight: '300',
    padding: spacing.md,
    textAlign: 'center',
  },
  errorText: {
    color: colors.red,
    fontSize: 14,
    marginBottom: spacing.xs,
    marginHorizontal: layout.pageInset,
  },
  friendAvatar: {
    marginRight: spacing.sm,
  },
  loading: {
    marginTop: spacing.lg,
  },
  name: {
    color: '#333',
    fontSize: 16,
    fontWeight: '500',
  },
  offlineDot: {
    backgroundColor: '#94A3B8',
  },
  offlineText: {
    color: '#64748B',
  },
  onlineDot: {
    backgroundColor: '#22C55E',
  },
  onlineText: {
    color: '#15803D',
  },
  presenceDot: {
    borderRadius: 4,
    height: 8,
    marginRight: 6,
    width: 8,
  },
  presenceRow: {
    alignItems: 'center',
    flexDirection: 'row',
    marginTop: 2,
  },
  presenceText: {
    fontSize: 12,
    fontWeight: '500',
  },
  row: {
    alignItems: 'center',
    borderBottomColor: '#eee',
    borderBottomWidth: 1,
    flexDirection: 'row',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  rowMain: {
    flex: 1,
    paddingVertical: spacing.xs,
  },
  sectionTitle: {
    color: '#333',
    fontSize: 18,
    fontWeight: 'bold',
    marginBottom: spacing.sm,
    marginHorizontal: layout.pageInset,
    marginTop: spacing.sm,
  },
  statusText: {
    color: '#666',
    fontSize: 14,
  },
  subtitle: {
    color: '#666',
    fontSize: 13,
    marginTop: 2,
  },
});

export default Friends;
