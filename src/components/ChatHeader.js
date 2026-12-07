import PropTypes from 'prop-types';
import { useNavigation } from '@react-navigation/native';
import React, { useMemo, useState, useEffect } from 'react';
import { Text, View, StyleSheet, TouchableOpacity } from 'react-native';

import { buildInitials } from '../utils/chat';
import { colors, spacing } from '../config/constants';
import { usePresence } from '../realtime/presenceStore';
import { createSessionRequest } from '../api/friendsApi';
import { resolveChatsAdapter } from '../services/l2Chats';
import { l2Session, hasL2Session } from '../services/l2Session';

const ChatHeader = ({ chatName, chatId, peerUserId, presenceApi }) => {
  const navigation = useNavigation();
  const [resolvedPeerId, setResolvedPeerId] = useState(null);

  useEffect(() => {
    let active = true;

    if (peerUserId || !chatId || !hasL2Session()) {
      setResolvedPeerId(null);
      return () => {
        active = false;
      };
    }

    const adapter = resolveChatsAdapter({ request: createSessionRequest() });

    Promise.all([l2Session.getDeviceIdentity(), adapter.getRoster(chatId)])
      .then(([identity, roster]) => {
        if (!active) {
          return;
        }

        const peers = [
          ...new Set(
            (roster?.devices || [])
              .map((device) => device.userId)
              .filter((userId) => userId && userId !== identity.userId)
          ),
        ];

        setResolvedPeerId(peers.length === 1 ? peers[0] : null);
      })
      .catch(() => {
        if (active) {
          setResolvedPeerId(null);
        }
      });

    return () => {
      active = false;
    };
  }, [chatId, peerUserId]);

  const targetUserId = peerUserId || resolvedPeerId;
  const userIds = useMemo(() => (targetUserId ? [targetUserId] : []), [targetUserId]);
  const presenceOptions = useMemo(
    () => (presenceApi ? { api: presenceApi } : undefined),
    [presenceApi]
  );
  const presenceMap = usePresence(userIds, presenceOptions);
  const isOnline = Boolean(targetUserId && presenceMap[targetUserId]?.online);

  const handleOpenChatInfo = () => navigation.navigate('ChatInfo', { chatId, chatName });

  return (
    <TouchableOpacity
      accessibilityHint="Mở thông tin cuộc trò chuyện"
      accessibilityLabel={`${chatName}. Mở thông tin cuộc trò chuyện`}
      accessibilityRole="button"
      style={styles.container}
      onPress={handleOpenChatInfo}
    >
      <View style={styles.avatar}>
        <View>
          <Text style={styles.avatarLabel}>{buildInitials(chatName)}</Text>
        </View>
      </View>

      <View style={styles.titleBlock}>
        <Text numberOfLines={1} style={styles.chatName}>
          {chatName}
        </Text>
        {targetUserId ? (
          <View style={styles.presenceRow}>
            <View style={[styles.dot, isOnline ? styles.onlineDot : styles.offlineDot]} />
            <Text style={[styles.presenceText, isOnline ? styles.onlineText : styles.offlineText]}>
              {isOnline ? 'Trực tuyến' : 'Ngoại tuyến'}
            </Text>
          </View>
        ) : null}
      </View>
    </TouchableOpacity>
  );
};

const styles = StyleSheet.create({
  avatar: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: 20,
    height: 40,
    justifyContent: 'center',
    marginRight: spacing.sm,
    width: 40,
  },
  avatarLabel: {
    color: 'white',
    fontSize: 20,
  },
  chatName: {
    color: 'black',
    fontSize: 18,
    fontWeight: 'bold',
  },
  container: {
    alignItems: 'center',
    flexDirection: 'row',
    minHeight: 44,
    paddingHorizontal: spacing.sm,
  },
  dot: {
    borderRadius: 4,
    height: 8,
    marginRight: 5,
    width: 8,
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
  presenceRow: {
    alignItems: 'center',
    flexDirection: 'row',
    marginTop: 1,
  },
  presenceText: {
    fontSize: 12,
    fontWeight: '500',
  },
  titleBlock: {
    flexShrink: 1,
    justifyContent: 'center',
  },
});

ChatHeader.propTypes = {
  chatId: PropTypes.string.isRequired,
  chatName: PropTypes.string.isRequired,
  peerUserId: PropTypes.string,
  presenceApi: PropTypes.object,
};

export default ChatHeader;
