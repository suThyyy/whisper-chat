import { Ionicons } from '@expo/vector-icons';
import React, { useState, useEffect } from 'react';
import { useRoute, useNavigation } from '@react-navigation/native';
import {
  Text,
  View,
  Alert,
  Modal,
  FlatList,
  Pressable,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';

import { groupsApi } from '../api/groupsApi';
import ContactRow from '../components/ContactRow';
import AppTextInput from '../components/AppTextInput';
import { getL2ChatRuntime } from '../realtime/l2ChatRuntime';
import { colors, layout, spacing } from '../config/constants';
import { friendsApi, ACTION_FAILED_MESSAGE } from '../api/friendsApi';

const MAX_GROUP_MEMBERS = 10;

const Group = () => {
  const navigation = useNavigation();
  const route = useRoute();
  const inviteChatId = route?.params?.inviteChatId;
  const [friends, setFriends] = useState([]);
  const [selectedIds, setSelectedIds] = useState([]);
  const [modalVisible, setModalVisible] = useState(false);
  const [groupName, setGroupName] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [isCreatingGroup, setIsCreatingGroup] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  useEffect(() => {
    let isActive = true;

    friendsApi
      .listFriends()
      .then((response) => {
        if (isActive) {
          setFriends(response.data?.items ?? []);
        }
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

  useEffect(() => {
    navigation.setOptions({
      headerRight: () =>
        selectedIds.length > 0 ? <Text style={styles.itemCount}>{selectedIds.length}</Text> : null,
    });
  }, [navigation, selectedIds]);

  const toggleFriend = (friend) => {
    if (selectedIds.includes(friend.id)) {
      setSelectedIds(selectedIds.filter((id) => id !== friend.id));
      return;
    }

    if (selectedIds.length >= MAX_GROUP_MEMBERS - 1) {
      Alert.alert('Nhóm đã đủ thành viên', `Nhóm có tối đa ${MAX_GROUP_MEMBERS} thành viên.`);
      return;
    }

    setSelectedIds([...selectedIds, friend.id]);
  };

  const handleInvite = async () => {
    setIsCreatingGroup(true);

    const invites = await Promise.allSettled(
      selectedIds.map((userId) => groupsApi.createGroupInvite({ chatId: inviteChatId, userId }))
    );

    setIsCreatingGroup(false);
    setSelectedIds([]);

    if (invites.some((result) => result.status === 'rejected')) {
      Alert.alert('Chưa gửi hết lời mời', 'Có người đã ở trong nhóm hoặc không thể mời lúc này.');
      return;
    }

    Alert.alert('Đã gửi lời mời', 'Bạn bè sẽ vào nhóm sau khi chấp nhận.');
    navigation.goBack();
  };

  const handleCreateGroup = async () => {
    const name = groupName.trim();

    if (!name) {
      Alert.alert('Thiếu tên nhóm', 'Tên nhóm không được để trống.');
      return;
    }

    setIsCreatingGroup(true);

    try {
      const created = await groupsApi.createGroup({ name });
      const chat = created.data;

      // Pin the roster while we are its only member, so everyone who joins later must be confirmed.
      await getL2ChatRuntime()
        .getSafetyInfo(chat.id)
        .catch(() => {});

      const invites = await Promise.allSettled(
        selectedIds.map((userId) => groupsApi.createGroupInvite({ chatId: chat.id, userId }))
      );

      if (invites.some((result) => result.status === 'rejected')) {
        Alert.alert('Chưa gửi hết lời mời', ACTION_FAILED_MESSAGE);
      }

      navigation.navigate('Chat', { chatName: name, id: chat.id });
      setSelectedIds([]);
      setModalVisible(false);
      setGroupName('');
    } catch (error) {
      Alert.alert('Không thể tạo nhóm', ACTION_FAILED_MESSAGE);
    } finally {
      setIsCreatingGroup(false);
    }
  };

  const renderFriend = ({ item }) => {
    const isSelected = selectedIds.includes(item.id);

    return (
      <ContactRow
        style={isSelected ? styles.selectedContactRow : undefined}
        name={item.displayName}
        subtitle=""
        onPress={() => toggleFriend(item)}
        selected={isSelected}
        showForwardIcon={false}
      />
    );
  };

  const renderBody = () => {
    if (isLoading) {
      return <ActivityIndicator color={colors.teal} style={styles.loading} />;
    }

    if (friends.length === 0) {
      return (
        <View style={styles.blankContainer}>
          <Text style={styles.textContainer}>Bạn chưa có bạn bè để mời.</Text>
        </View>
      );
    }

    return (
      <FlatList
        data={friends}
        renderItem={renderFriend}
        keyExtractor={(item) => item.id}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.listContent}
      />
    );
  };

  return (
    <Pressable style={styles.container} onPress={() => setSelectedIds([])}>
      <View style={styles.pageContent}>
        {errorMessage ? <Text style={styles.errorText}>{errorMessage}</Text> : null}
        {friends.length > 0 ? (
          <Text style={styles.hint}>
            {inviteChatId
              ? 'Chọn bạn bè rồi bấm nút mũi tên để mời vào nhóm.'
              : 'Chọn bạn bè để mời, rồi bấm nút mũi tên để đặt tên nhóm.'}
          </Text>
        ) : null}
        <View style={styles.listCard}>{renderBody()}</View>
      </View>

      {selectedIds.length > 0 && (
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={inviteChatId ? 'Mời vào nhóm' : 'Tạo nhóm'}
          style={styles.fab}
          onPress={inviteChatId ? handleInvite : () => setModalVisible(true)}
          disabled={isCreatingGroup}
        >
          <View style={styles.fabContainer}>
            <Ionicons name="arrow-forward-outline" size={24} color="white" />
          </View>
        </TouchableOpacity>
      )}

      <Modal
        animationType="slide"
        transparent
        visible={modalVisible}
        onRequestClose={() => setModalVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalView}>
            <Text style={styles.modalText}>Nhập tên nhóm</Text>
            <AppTextInput
              style={styles.input}
              onChangeText={setGroupName}
              value={groupName}
              placeholder="Tên nhóm"
              editable={!isCreatingGroup}
              onSubmitEditing={handleCreateGroup}
            />
            <TouchableOpacity
              style={[styles.createButton, isCreatingGroup ? styles.createButtonDisabled : undefined]}
              onPress={handleCreateGroup}
              disabled={isCreatingGroup}
            >
              {isCreatingGroup ? (
                <ActivityIndicator color="white" />
              ) : (
                <Text style={styles.createButtonLabel}>Tạo nhóm</Text>
              )}
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </Pressable>
  );
};

const styles = StyleSheet.create({
  blankContainer: {
    alignItems: 'center',
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
  },
  container: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  createButton: {
    alignItems: 'center',
    backgroundColor: colors.teal,
    borderRadius: 12,
    paddingHorizontal: 20,
    paddingVertical: 12,
    width: '100%',
  },
  createButtonDisabled: {
    opacity: 0.7,
  },
  createButtonLabel: {
    color: 'white',
    fontSize: 16,
    fontWeight: '600',
  },
  errorText: {
    color: colors.red,
    fontSize: 14,
    marginBottom: spacing.xs,
  },
  fab: {
    bottom: layout.fabOffset + spacing.md,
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
  hint: {
    color: '#475569',
    fontSize: 14,
    marginBottom: spacing.sm,
  },
  input: {
    borderColor: '#cfcfcf',
    borderRadius: 12,
    borderWidth: 1,
    height: 48,
    marginBottom: spacing.md,
    paddingHorizontal: spacing.sm,
    width: '100%',
  },
  itemCount: {
    color: colors.teal,
    fontSize: 18,
    fontWeight: '400',
    marginRight: spacing.sm,
  },
  listCard: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    flex: 1,
    overflow: 'hidden',
  },
  listContent: {
    paddingBottom: 88,
    paddingTop: spacing.xs,
  },
  loading: {
    marginTop: spacing.lg,
  },
  modalBackdrop: {
    backgroundColor: 'rgba(0, 0, 0, 0.2)',
    flex: 1,
    justifyContent: 'center',
    padding: spacing.lg,
  },
  modalText: {
    fontSize: 20,
    fontWeight: 'bold',
    marginBottom: spacing.md,
    textAlign: 'center',
  },
  modalView: {
    alignItems: 'center',
    backgroundColor: 'white',
    borderRadius: layout.cardRadius + spacing.xxs,
    elevation: 5,
    padding: spacing.xl,
  },
  pageContent: {
    flex: 1,
    paddingHorizontal: layout.pageInset,
    paddingTop: layout.pageTopInset,
  },
  selectedContactRow: {
    backgroundColor: '#E0E0E0',
  },
  textContainer: {
    fontSize: 16,
    textAlign: 'center',
  },
});

export default Group;
