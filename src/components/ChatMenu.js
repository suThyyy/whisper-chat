import React from 'react';
import PropTypes from 'prop-types';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation } from '@react-navigation/native';
import { Text, View, StyleSheet, TouchableOpacity } from 'react-native';
import { Menu, MenuOption, MenuOptions, MenuTrigger } from 'react-native-popup-menu';

const ChatMenu = ({ chatName, chatId }) => {
  const navigation = useNavigation();

  return (
    <Menu>
      <MenuTrigger
        customStyles={menuTriggerStyles}
        testID="chat-menu-trigger"
      >
        <View
          accessible
          accessibilityHint="Opens chat actions"
          accessibilityLabel="More chat actions"
          accessibilityRole="button"
          style={styles.menuButton}
        >
          <Ionicons name="ellipsis-vertical" size={24} color="#373737" style={styles.menuIcon} />
        </View>
      </MenuTrigger>
      <MenuOptions customStyles={menuOptionsStyles}>
        <MenuOption
          onSelect={() => navigation.navigate('ChatInfo', { chatId, chatName })}
          style={styles.optionRow}
        >
          <Ionicons name="information-circle-outline" size={20} color="#008069" style={styles.optionIcon} />
          <Text style={styles.optionText}>Chat Info</Text>
        </MenuOption>
      </MenuOptions>
    </Menu>
  );
};

const styles = StyleSheet.create({
  menuButton: {
    alignItems: 'center',
    borderRadius: 22,
    height: 44,
    justifyContent: 'center',
    width: 44,
  },
  menuIcon: {
    marginRight: 0,
  },
  optionIcon: {
    marginRight: 18,
  },
  optionRow: {
    alignItems: 'center',
    flexDirection: 'row',
    paddingHorizontal: 18,
    paddingVertical: 12,
  },
  optionText: {
    color: '#373737',
    fontSize: 16,
    fontWeight: '500',
  },
});

const menuOptionsStyles = {
  optionsContainer: {
    borderRadius: 12,
    paddingVertical: 4,
    backgroundColor: '#fff',
    shadowColor: '#000',
    shadowOpacity: 0.11,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
    minWidth: 185,
  },
  optionWrapper: {
    backgroundColor: 'transparent',
  },
};

const menuTriggerStyles = {
  TriggerTouchableComponent: TouchableOpacity,
  triggerTouchable: {
    accessibilityHint: 'Opens chat actions',
    accessibilityLabel: 'More chat actions',
    accessibilityRole: 'button',
    hitSlop: { bottom: 6, left: 6, right: 6, top: 6 },
  },
};

ChatMenu.propTypes = {
  chatName: PropTypes.string.isRequired,
  chatId: PropTypes.string.isRequired,
};

export default ChatMenu;
