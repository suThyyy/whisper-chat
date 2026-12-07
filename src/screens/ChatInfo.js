import PropTypes from 'prop-types';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import React, { useState, useEffect, useContext, useCallback } from 'react';
import {
  Text,
  View,
  Alert,
  Modal,
  FlatList,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';

import Cell from '../components/Cell';
import { groupsApi } from '../api/groupsApi';
import { buildInitials } from '../utils/chat';
import { l2Session } from '../services/l2Session';
import AppTextInput from '../components/AppTextInput';
import { resolveChatsAdapter } from '../services/l2Chats';
import { getL2ChatRuntime } from '../realtime/l2ChatRuntime';
import { colors, layout, spacing } from '../config/constants';
import { AuthenticatedUserContext } from '../contexts/AuthenticatedUserContext';
import { friendsApi, createSessionRequest, ACTION_FAILED_MESSAGE } from '../api/friendsApi';

const ROLE_LABELS = {
  admin: 'Quản trị viên',
  member: 'Thành viên',
  owner: 'Chủ nhóm',
};

const findChatType = async (adapter, chatId, cursor) => {
  const page = await adapter.listChats({ cursor });
  const chat = page.items.find((item) => item.id === chatId);

  if (chat) {
    return chat.type;
  }

  return page.nextCursor ? findChatType(adapter, chatId, page.nextCursor) : null;
};

const ChatInfo = ({ route, reauthenticate: injectedReauth }) => {
  const navigation = useNavigation();
  const { chatId, chatName } = route.params;
  const { reauthenticate: contextReauth } = useContext(AuthenticatedUserContext);
  const runReauth = injectedReauth || contextReauth;
  const [chatType, setChatType] = useState(null);
  const [myRole, setMyRole] = useState(null);
  const [members, setMembers] = useState([]);
  const [selfId, setSelfId] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [busyUserId, setBusyUserId] = useState(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [pendingReauth, setPendingReauth] = useState(null);
  const [reauthPassword, setReauthPassword] = useState('');
  const [reauthError, setReauthError] = useState('');
  const [reauthSubmitting, setReauthSubmitting] = useState(false);

  useEffect(() => {
    let isActive = true;

    const load = async () => {
      const identity = await l2Session.getDeviceIdentity();

      if (!isActive) {
        return;
      }

      setSelfId(identity.userId);

      try {
        const response = await groupsApi.listGroupMembers({ chatId });

        if (!isActive) {
          return;
        }

        setChatType('group');
        setMyRole(response.data?.myRole ?? null);
        setMembers(response.data?.members ?? []);
        return;
      } catch (error) {
        if (error?.status !== 404) {
          throw error;
        }
      }

      const adapter = resolveChatsAdapter({ request: createSessionRequest() });
      const type = await findChatType(adapter, chatId);

      if (type !== 'direct') {
        throw new Error('CHAT_NOT_FOUND');
      }

      const roster = await adapter.getRoster(chatId);
      const ids = [...new Set((roster.devices ?? []).map((device) => device.userId))];
      let friendNames = {};

      try {
        const friends = await friendsApi.listFriends();

        friendNames = Object.fromEntries(
          (friends.data?.items ?? []).map((friend) => [friend.id, friend.displayName])
        );
      } catch (error) {
        friendNames = {};
      }

      if (!isActive) {
        return;
      }

      setChatType('direct');
      setMyRole(null);
      setMembers(
        ids.map((userId) => ({
          displayName: friendNames[userId] ?? 'Thành viên',
          role: null,
          userId,
        }))
      );
    };

    load()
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
  }, [chatId]);

  const isGroup = chatType === 'group';
  const isOwner = isGroup && myRole === 'owner';
  const canLeave = isGroup && Boolean(myRole) && myRole !== 'owner';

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

  const removeMember = (userId) => {
    Alert.alert('Xóa thành viên', 'Xóa thành viên này khỏi nhóm?', [
      { style: 'cancel', text: 'Hủy' },
      {
        style: 'destructive',
        text: 'Xóa',
        onPress: () =>
          runAction(userId, async () => {
            await groupsApi.removeGroupMember({ chatId, userId });
            await getL2ChatRuntime().forgetMember(chatId, userId);
            setMembers((previous) => previous.filter((member) => member.userId !== userId));
          }),
      },
    ]);
  };

  const changeRole = (userId, role) =>
    runAction(userId, async () => {
      const response = await groupsApi.changeGroupRole({ chatId, role, userId });
      const nextRole = response.data?.role ?? role;

      setMembers((previous) =>
        previous.map((member) =>
          member.userId === userId ? { ...member, role: nextRole } : member
        )
      );
    });

  const leaveGroup = () => {
    Alert.alert('Rời nhóm', 'Bạn có chắc muốn rời nhóm này?', [
      { style: 'cancel', text: 'Hủy' },
      {
        style: 'destructive',
        text: 'Rời nhóm',
        onPress: () =>
          runAction(selfId, async () => {
            await groupsApi.leaveGroup({ chatId });
            navigation.popToTop();
          }),
      },
    ]);
  };

  const openReauth = (action) => {
    setReauthPassword('');
    setReauthError('');
    setPendingReauth(action);
  };

  const closeReauth = () => {
    if (reauthSubmitting) {
      return;
    }

    setReauthPassword('');
    setReauthError('');
    setPendingReauth(null);
  };

  const handleConfirmReauth = async () => {
    if (!pendingReauth || reauthSubmitting) {
      return;
    }

    if (!reauthPassword) {
      setReauthError('Vui lòng nhập mật khẩu để xác nhận.');
      return;
    }

    if (typeof runReauth !== 'function') {
      setReauthError(ACTION_FAILED_MESSAGE);
      return;
    }

    const passwordCopy = reauthPassword;
    setReauthPassword('');
    setReauthError('');
    setReauthSubmitting(true);

    try {
      const reauthResult = await runReauth(passwordCopy);
      const reauthToken = reauthResult && reauthResult.reauthToken;

      if (!reauthToken) {
        setReauthError(ACTION_FAILED_MESSAGE);
        return;
      }

      if (pendingReauth.type === 'transfer') {
        const targetId = pendingReauth.userId;
        await groupsApi.transferGroupOwner({
          chatId,
          newOwnerUserId: targetId,
          reauthToken,
        });
        setMyRole('admin');
        setMembers((previous) =>
          previous.map((member) => {
            if (member.userId === selfId) {
              return { ...member, role: 'admin' };
            }

            if (member.userId === targetId) {
              return { ...member, role: 'owner' };
            }

            return member;
          })
        );
        setPendingReauth(null);
      } else if (pendingReauth.type === 'dissolve') {
        await groupsApi.dissolveGroup({ chatId, reauthToken });
        setPendingReauth(null);
        navigation.popToTop();
      }
    } catch (error) {
      if (error && error.status === 401) {
        setReauthError('Mật khẩu xác nhận không đúng.');
      } else {
        setReauthError(ACTION_FAILED_MESSAGE);
      }
    } finally {
      setReauthSubmitting(false);
    }
  };

  const renderMember = ({ item: member }) => {
    const isSelf = member.userId === selfId;
    const isBusy = busyUserId === member.userId;
    const { role } = member;
    const showRoleAction = isOwner && !isSelf && role !== 'owner';
    const showRemoveAction =
      isGroup &&
      !isSelf &&
      (myRole === 'owner' || (myRole === 'admin' && role === 'member'));
    const displayName = isSelf ? 'Bạn' : member.displayName || 'Thành viên';

    return (
      <View style={styles.memberRow}>
        <Ionicons name="person-outline" size={30} color={colors.primary} />
        <View style={styles.memberInfo}>
          <Text style={styles.memberName}>{displayName}</Text>
          {role && ROLE_LABELS[role] ? (
            <Text style={styles.memberRole}>{ROLE_LABELS[role]}</Text>
          ) : null}
        </View>

        {isBusy && <ActivityIndicator color={colors.teal} />}

        {showRoleAction && (
          <TouchableOpacity
            accessibilityLabel={`${role === 'admin' ? 'Gỡ quản trị' : 'Đặt quản trị'} ${displayName}`}
            accessibilityRole="button"
            disabled={isBusy}
            onPress={() => changeRole(member.userId, role === 'admin' ? 'member' : 'admin')}
            style={styles.actionButton}
          >
            <Text style={styles.actionLabel}>
              {role === 'admin' ? 'Gỡ quản trị' : 'Đặt quản trị'}
            </Text>
          </TouchableOpacity>
        )}

        {showRoleAction && (
          <TouchableOpacity
            accessibilityLabel={`Chuyển chủ nhóm cho ${displayName}`}
            accessibilityRole="button"
            disabled={isBusy}
            onPress={() =>
              openReauth({ displayName, type: 'transfer', userId: member.userId })
            }
            style={styles.actionButton}
          >
            <Text style={styles.actionLabel}>Chuyển chủ nhóm</Text>
          </TouchableOpacity>
        )}

        {showRemoveAction && (
          <TouchableOpacity
            accessibilityLabel={`Xóa ${displayName}`}
            accessibilityRole="button"
            disabled={isBusy}
            onPress={() => removeMember(member.userId)}
            style={styles.actionButton}
          >
            <Text style={[styles.actionLabel, styles.dangerLabel]}>Xóa</Text>
          </TouchableOpacity>
        )}
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.headerSection}>
        <View style={styles.avatar}>
          <Text style={styles.avatarLabel}>{buildInitials(chatName)}</Text>
        </View>
        <View style={styles.chatHeader}>
          {isGroup ? <Text style={styles.groupLabel}>Nhóm</Text> : null}
          <Text style={styles.chatTitle}>{chatName}</Text>
        </View>
      </View>

      <Cell
        title="Thông tin"
        subtitle={isGroup ? 'Nhóm mã hóa đầu-cuối' : 'Trò chuyện 1-1 mã hóa đầu-cuối'}
        icon="information-circle-outline"
        iconColor={colors.primary}
        showForwardIcon={false}
        style={styles.cell}
      />

      {errorMessage ? <Text style={styles.errorText}>{errorMessage}</Text> : null}

      <Text style={styles.usersTitle}>Thành viên</Text>
      {isLoading ? (
        <ActivityIndicator color={colors.teal} style={styles.loading} />
      ) : (
        <FlatList
          data={members}
          renderItem={renderMember}
          keyExtractor={(member) => member.userId}
          contentContainerStyle={styles.usersList}
        />
      )}

      {isGroup && (myRole === 'owner' || myRole === 'admin') && (
        <TouchableOpacity
          accessibilityRole="button"
          onPress={() => navigation.navigate('Group', { chatName, inviteChatId: chatId })}
          style={styles.leaveButton}
        >
          <Text style={styles.actionLabel}>Mời thêm bạn bè</Text>
        </TouchableOpacity>
      )}

      {canLeave && (
        <TouchableOpacity
          accessibilityRole="button"
          disabled={busyUserId !== null}
          onPress={leaveGroup}
          style={styles.leaveButton}
        >
          <Text style={styles.leaveLabel}>Rời nhóm</Text>
        </TouchableOpacity>
      )}

      {isOwner && (
        <TouchableOpacity
          accessibilityLabel="Giải tán nhóm"
          accessibilityRole="button"
          disabled={busyUserId !== null || reauthSubmitting}
          onPress={() => openReauth({ type: 'dissolve' })}
          style={styles.leaveButton}
        >
          <Text style={styles.leaveLabel}>Giải tán nhóm</Text>
        </TouchableOpacity>
      )}

      <Modal
        animationType="fade"
        onRequestClose={closeReauth}
        transparent
        visible={Boolean(pendingReauth)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>
              {pendingReauth && pendingReauth.type === 'transfer'
                ? 'Chuyển quyền chủ nhóm'
                : 'Giải tán nhóm'}
            </Text>
            <Text style={styles.modalHint}>
              {pendingReauth && pendingReauth.type === 'transfer'
                ? `Nhập mật khẩu tài khoản để chuyển quyền chủ nhóm cho ${pendingReauth.displayName}.`
                : 'Nhóm sẽ bị giải tán vĩnh viễn cho mọi thành viên. Nhập mật khẩu để xác nhận.'}
            </Text>
            <AppTextInput
              autoCapitalize="none"
              autoCorrect={false}
              editable={!reauthSubmitting}
              onChangeText={setReauthPassword}
              placeholder="Nhập mật khẩu để xác nhận"
              secureTextEntry
              style={styles.modalInput}
              value={reauthPassword}
            />
            {reauthError ? (
              <Text accessibilityRole="alert" style={styles.errorText}>
                {reauthError}
              </Text>
            ) : null}
            <View style={styles.modalActions}>
              <TouchableOpacity
                accessibilityLabel="Hủy xác nhận"
                accessibilityRole="button"
                disabled={reauthSubmitting}
                onPress={closeReauth}
                style={styles.cancelButton}
              >
                <Text style={styles.cancelLabel}>Hủy</Text>
              </TouchableOpacity>
              <TouchableOpacity
                accessibilityLabel="Xác nhận mật khẩu"
                accessibilityRole="button"
                disabled={reauthSubmitting}
                onPress={handleConfirmReauth}
                style={styles.confirmButton}
              >
                {reauthSubmitting ? (
                  <ActivityIndicator color="white" size="small" />
                ) : (
                  <Text style={styles.confirmLabel}>Xác nhận</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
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
  avatar: {
    alignItems: 'center',
    alignSelf: 'center',
    backgroundColor: colors.primary,
    borderRadius: 48,
    height: 96,
    justifyContent: 'center',
    width: 96,
  },
  avatarLabel: {
    color: 'white',
    fontSize: 30,
    fontWeight: 'bold',
  },
  cancelButton: {
    alignItems: 'center',
    borderColor: '#CBD5E1',
    borderRadius: 10,
    borderWidth: 1,
    flex: 1,
    paddingVertical: 10,
  },
  cancelLabel: {
    color: '#334155',
    fontSize: 14,
    fontWeight: '600',
  },
  cell: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    marginBottom: spacing.sm,
    marginHorizontal: layout.pageInset,
    overflow: 'hidden',
  },
  chatHeader: {
    alignItems: 'center',
    marginTop: spacing.sm,
  },
  chatTitle: {
    color: '#333',
    fontSize: 20,
    fontWeight: '600',
    textAlign: 'center',
  },
  confirmButton: {
    alignItems: 'center',
    backgroundColor: colors.red,
    borderRadius: 10,
    flex: 1,
    paddingVertical: 10,
  },
  confirmLabel: {
    color: 'white',
    fontSize: 14,
    fontWeight: '600',
  },
  container: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  dangerLabel: {
    color: colors.red,
  },
  errorText: {
    color: colors.red,
    fontSize: 14,
    marginBottom: spacing.xs,
    marginHorizontal: layout.pageInset,
  },
  groupLabel: {
    color: colors.primary,
    fontSize: 16,
    fontWeight: '500',
    marginBottom: spacing.xxs,
  },
  headerSection: {
    marginBottom: spacing.md,
    marginTop: layout.pageTopInset,
  },
  leaveButton: {
    alignItems: 'center',
    marginHorizontal: layout.pageInset,
    marginTop: spacing.md,
    paddingVertical: spacing.sm,
  },
  leaveLabel: {
    color: colors.red,
    fontSize: 16,
    fontWeight: '500',
  },
  loading: {
    marginTop: spacing.lg,
  },
  memberInfo: {
    flex: 1,
    marginLeft: spacing.sm,
    minWidth: '75%',
  },
  memberName: {
    color: '#333',
    fontSize: 16,
    fontWeight: '500',
  },
  memberRole: {
    color: '#666',
    fontSize: 14,
  },
  memberRow: {
    alignItems: 'center',
    backgroundColor: 'white',
    borderBottomColor: '#eee',
    borderBottomWidth: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  modalActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  modalBackdrop: {
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    flex: 1,
    justifyContent: 'center',
    padding: spacing.lg,
  },
  modalCard: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    padding: spacing.lg,
  },
  modalHint: {
    color: '#475569',
    fontSize: 14,
    marginBottom: spacing.sm,
  },
  modalInput: {
    backgroundColor: '#F8FAFC',
    borderColor: '#CBD5E1',
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 10,
  },
  modalTitle: {
    color: '#0F172A',
    fontSize: 18,
    fontWeight: '700',
    marginBottom: spacing.xs,
  },
  usersList: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    marginHorizontal: layout.pageInset,
    overflow: 'hidden',
  },
  usersTitle: {
    color: '#333',
    fontSize: 18,
    fontWeight: 'bold',
    marginBottom: spacing.sm,
    marginHorizontal: layout.pageInset,
  },
});

ChatInfo.propTypes = {
  reauthenticate: PropTypes.func,
  route: PropTypes.object.isRequired,
};

export default ChatInfo;
