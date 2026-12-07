import React from 'react';
import PropTypes from 'prop-types';
import { Ionicons } from '@expo/vector-icons';
import { Text, View, Modal, Pressable, StyleSheet, TouchableOpacity } from 'react-native';

import { colors } from '../config/constants';

/* Bottom action sheet for one message (Alert on Android only supports three buttons). */
const ChatMessageMenu = ({ visible, title, actions, onClose }) => (
  <Modal animationType="fade" onRequestClose={onClose} transparent visible={visible}>
    <Pressable accessibilityLabel="Đóng" onPress={onClose} style={styles.backdrop}>
      <View style={styles.sheet} testID="chat-message-menu">
        {title ? <Text style={styles.title}>{title}</Text> : null}
        {actions.map((action) => (
          <TouchableOpacity
            accessibilityRole="button"
            key={action.key}
            onPress={() => {
              onClose();
              action.onPress();
            }}
            style={styles.row}
            testID={`chat-message-menu-${action.key}`}
          >
            <Ionicons
              name={action.icon}
              size={20}
              color={action.destructive ? colors.red : colors.teal}
              style={styles.icon}
            />
            <Text style={[styles.label, action.destructive && styles.destructive]}>
              {action.label}
            </Text>
          </TouchableOpacity>
        ))}
        <TouchableOpacity accessibilityRole="button" onPress={onClose} style={styles.row}>
          <Ionicons name="close-outline" size={20} color="#64748B" style={styles.icon} />
          <Text style={styles.label}>Hủy</Text>
        </TouchableOpacity>
      </View>
    </Pressable>
  </Modal>
);

const styles = StyleSheet.create({
  backdrop: {
    backgroundColor: 'rgba(15, 23, 42, 0.4)',
    flex: 1,
    justifyContent: 'flex-end',
  },
  destructive: {
    color: colors.red,
  },
  icon: {
    marginRight: 14,
  },
  label: {
    color: '#0F172A',
    fontSize: 16,
  },
  row: {
    alignItems: 'center',
    flexDirection: 'row',
    minHeight: 48,
    paddingHorizontal: 20,
  },
  sheet: {
    backgroundColor: 'white',
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    paddingBottom: 28,
    paddingTop: 8,
  },
  title: {
    color: '#64748B',
    fontSize: 13,
    paddingHorizontal: 20,
    paddingVertical: 8,
  },
});

ChatMessageMenu.propTypes = {
  actions: PropTypes.arrayOf(
    PropTypes.shape({
      destructive: PropTypes.bool,
      icon: PropTypes.string.isRequired,
      key: PropTypes.string.isRequired,
      label: PropTypes.string.isRequired,
      onPress: PropTypes.func.isRequired,
    })
  ).isRequired,
  onClose: PropTypes.func.isRequired,
  title: PropTypes.string,
  visible: PropTypes.bool.isRequired,
};

export default ChatMessageMenu;
