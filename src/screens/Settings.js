import PropTypes from 'prop-types';
import React, { useContext, useCallback } from 'react';
import { SafeAreaView } from 'react-native-safe-area-context';
import { View, Alert, Share, ScrollView, StyleSheet } from 'react-native';

import Cell from '../components/Cell';
import ContactRow from '../components/ContactRow';
import { layout, spacing } from '../config/constants';
import { AuthenticatedUserContext } from '../contexts/AuthenticatedUserContext';

const Settings = ({ navigation }) => {
  const { user } = useContext(AuthenticatedUserContext);

  const handleInviteFriend = useCallback(async () => {
    try {
      await Share.share({
        message: 'Check out WhisperChat, an end-to-end encrypted chat app.',
      });
    } catch (error) {
      Alert.alert('Unable to share', error.message);
    }
  }, []);

  const handleOpenProfile = useCallback(() => navigation.navigate('Profile'), [navigation]);
  const handleOpenAccount = useCallback(() => navigation.navigate('Account'), [navigation]);
  const handleOpenDevices = useCallback(() => navigation.navigate('Devices'), [navigation]);
  const handleOpenAdmin = useCallback(() => navigation.navigate('Admin'), [navigation]);
  const handleOpenHelp = useCallback(() => navigation.navigate('Help'), [navigation]);
  const handleOpenAbout = useCallback(() => navigation.navigate('About'), [navigation]);

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.card}>
          <ContactRow
            name={user?.displayName || 'No name'}
            subtitle={user?.email || 'No email'}
            style={styles.contactRow}
            onPress={handleOpenProfile}
          />
        </View>

        <View style={styles.card}>
          <Cell
            title="Account"
            subtitle="Privacy, logout, and account options"
            icon="key-outline"
            onPress={handleOpenAccount}
            iconColor="black"
            accessibilityHint="Opens account actions"
          />

          <Cell
            title="Devices & Sessions"
            subtitle="Manage active devices and sessions"
            icon="phone-portrait-outline"
            onPress={handleOpenDevices}
            iconColor="black"
            accessibilityHint="Opens device and session management"
          />

          {user?.globalRole === 'admin' ? (
            <Cell
              title="Admin"
              subtitle="Audit logs and user administration"
              icon="shield-checkmark-outline"
              onPress={handleOpenAdmin}
              iconColor="black"
              accessibilityHint="Opens admin tools"
            />
          ) : null}

          <Cell
            title="Help"
            subtitle="Support, troubleshooting, and project help"
            icon="help-circle-outline"
            iconColor="black"
            onPress={handleOpenHelp}
            accessibilityHint="Opens help and support"
          />

          <Cell
            title="About"
            subtitle="Project details and app information"
            icon="information-circle-outline"
            iconColor="black"
            onPress={handleOpenAbout}
            accessibilityHint="Opens app information"
          />
        </View>

        <View style={styles.card}>
          <Cell
            title="Invite a friend"
            subtitle="Share the app with someone you trust"
            icon="people-outline"
            iconColor="black"
            onPress={handleInviteFriend}
            showForwardIcon={false}
            accessibilityHint="Opens the system share sheet"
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
  contactRow: {
    backgroundColor: 'white',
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

Settings.propTypes = {
  navigation: PropTypes.object.isRequired,
};

export default Settings;
