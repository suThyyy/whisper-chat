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
        message: 'Khám phá WhisperChat — ứng dụng nhắn tin mã hóa đầu-cuối.',
      });
    } catch (error) {
      Alert.alert('Không thể chia sẻ', error.message);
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
            name={user?.displayName || 'Chưa có tên'}
            subtitle={user?.email || 'Chưa có email'}
            style={styles.contactRow}
            onPress={handleOpenProfile}
          />
        </View>

        <View style={styles.card}>
          <Cell
            title="Tài khoản"
            subtitle="Đổi mật khẩu, đăng xuất và xóa tài khoản"
            icon="key-outline"
            onPress={handleOpenAccount}
            iconColor="black"
            accessibilityHint="Mở cài đặt tài khoản"
          />

          <Cell
            title="Thiết bị & Phiên"
            subtitle="Quản lý thiết bị tin cậy và phiên đang hoạt động"
            icon="phone-portrait-outline"
            onPress={handleOpenDevices}
            iconColor="black"
            accessibilityHint="Mở quản lý thiết bị và phiên"
          />

          {user?.globalRole === 'admin' ? (
            <Cell
              title="Quản trị"
              subtitle="Nhật ký kiểm tra và quản lý người dùng"
              icon="shield-checkmark-outline"
              onPress={handleOpenAdmin}
              iconColor="black"
              accessibilityHint="Mở công cụ quản trị"
            />
          ) : null}

          <Cell
            title="Trợ giúp"
            subtitle="Hỗ trợ, kết nối bảo mật và xử lý sự cố"
            icon="help-circle-outline"
            iconColor="black"
            onPress={handleOpenHelp}
            accessibilityHint="Mở trợ giúp và hỗ trợ"
          />

          <Cell
            title="Giới thiệu"
            subtitle="Thông tin ứng dụng và bảo mật WhisperChat"
            icon="information-circle-outline"
            iconColor="black"
            onPress={handleOpenAbout}
            accessibilityHint="Mở thông tin ứng dụng"
          />
        </View>

        <View style={styles.card}>
          <Cell
            title="Mời bạn bè"
            subtitle="Chia sẻ ứng dụng với người bạn tin cậy"
            icon="people-outline"
            iconColor="black"
            onPress={handleInviteFriend}
            showForwardIcon={false}
            accessibilityHint="Mở hộp thoại chia sẻ"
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
