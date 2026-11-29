import React, { useState, useContext } from 'react';
import { SafeAreaView } from 'react-native-safe-area-context';
import { View, Alert, ScrollView, StyleSheet } from 'react-native';

import Cell from '../components/Cell';
import { colors, layout, spacing } from '../config/constants';
import { AuthenticatedUserContext } from '../contexts/AuthenticatedUserContext';

const Account = () => {
  const { logout } = useContext(AuthenticatedUserContext);
  const [activeAction, setActiveAction] = useState(null);

  const onSignOut = async () => {
    try {
      setActiveAction('logout');
      await logout();
    } catch (error) {
      Alert.alert('Logout failed', error?.message || 'Unable to sign out.');
    } finally {
      setActiveAction(null);
    }
  };

  const onDeleteAccount = () => {
    if (activeAction) {
      return;
    }

    Alert.alert('Chưa hỗ trợ', 'Chức năng xóa tài khoản chưa được hỗ trợ.');
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.card}>
          <Cell
            title="Logout"
            subtitle={activeAction === 'logout' ? 'Signing you out...' : 'Sign out of this device'}
            icon="log-out-outline"
            tintColor={colors.grey}
            accessibilityHint="Shows a confirmation before signing out"
            onPress={() => {
              if (activeAction) {
                return;
              }

              Alert.alert(
                'Logout?',
                'You will need to sign in again to access your chats.',
                [
                  {
                    text: 'Logout',
                    onPress: onSignOut,
                  },
                  {
                    text: 'Cancel',
                    style: 'cancel',
                  },
                ],
                { cancelable: true }
              );
            }}
            showForwardIcon={false}
          />
        </View>

        <View style={styles.card}>
          <Cell
            title="Delete my account"
            subtitle="Chưa hỗ trợ"
            icon="trash-outline"
            tintColor={colors.red}
            accessibilityHint="Account deletion is not supported yet"
            onPress={onDeleteAccount}
            showForwardIcon={false}
          />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  card: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    marginBottom: spacing.sm,
    overflow: 'hidden',
  },
  container: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  content: {
    paddingBottom: spacing.lg,
    paddingHorizontal: layout.pageInset,
    paddingTop: layout.pageTopInset,
  },
});

export default Account;
