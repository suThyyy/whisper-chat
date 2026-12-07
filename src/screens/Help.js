import React from 'react';
import { SafeAreaView } from 'react-native-safe-area-context';
import { View, Alert, ScrollView, StyleSheet } from 'react-native';

import Cell from '../components/Cell';
import { colors, layout, spacing } from '../config/constants';

const Help = () => {
  const openSupport = () => {
    Alert.alert(
      'Liên hệ hỗ trợ',
      'Vui lòng liên hệ quản trị viên WhisperChat và đính kèm mô tả lỗi cùng các bước tái hiện (không gửi mật khẩu, token hay khóa riêng).'
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.section}>
          <Cell
            title="Liên hệ hỗ trợ"
            subtitle="Báo lỗi và nhận trợ giúp kỹ thuật"
            icon="help-buoy-outline"
            tintColor={colors.primary}
            onPress={openSupport}
            accessibilityHint="Hiển thị hướng dẫn liên hệ hỗ trợ"
          />
          <Cell
            title="Kết nối & mã hóa đầu-cuối"
            subtitle="Xác minh chứng chỉ HTTPS/WSS và mã an toàn E2EE"
            icon="shield-checkmark-outline"
            tintColor={colors.teal}
            showForwardIcon={false}
            accessibilityHint="Hiển thị thông tin về kết nối bảo mật"
            onPress={() => {
              Alert.alert(
                'Kết nối & mã hóa đầu-cuối',
                'WhisperChat kết nối trực tiếp qua HTTPS/WSS với ghim khóa công khai SPKI. Tin nhắn và tệp đính kèm chỉ được giải mã trên các thiết bị đã duyệt.'
              );
            }}
          />
          <Cell
            title="Xử lý sự cố"
            subtitle="Kiểm tra kết nối mạng, đồng bộ và danh sách thiết bị"
            icon="construct-outline"
            tintColor={colors.pink}
            showForwardIcon={false}
            accessibilityHint="Hiển thị hướng dẫn xử lý sự cố"
            onPress={() => {
              Alert.alert(
                'Xử lý sự cố',
                'Nếu không gửi hoặc nhận được tin nhắn, hãy kiểm tra kết nối máy chủ, đối chiếu lại Mã an toàn trong cuộc trò chuyện hoặc kiểm tra trạng thái thiết bị tại mục Thiết bị & Phiên.'
              );
            }}
          />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  content: {
    paddingBottom: spacing.lg,
    paddingHorizontal: layout.pageInset,
    paddingTop: layout.pageTopInset,
  },
  section: {
    borderRadius: layout.cardRadius,
    overflow: 'hidden',
  },
});

export default Help;
