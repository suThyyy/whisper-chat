import React from 'react';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Text, View, ScrollView, StyleSheet } from 'react-native';

import { layout, spacing } from '../config/constants';

const sections = [
  {
    title: 'WhisperChat Secure',
    body:
      'Ứng dụng nhắn tin mã hóa đầu-cuối (E2EE) hỗ trợ trò chuyện 1-1, nhóm, tệp đính kèm được mã hóa cục bộ và đồng bộ thời gian thực.',
  },
  {
    title: 'Bảo mật truyền tải & khóa thiết bị',
    body:
      'Mọi kết nối tới máy chủ đều dùng HTTPS/WSS kèm ghim chứng chỉ SPKI; khóa riêng của thiết bị và dữ liệu nhạy cảm được bảo vệ trong bộ nhớ an toàn trên thiết bị.',
  },
  {
    title: 'Xác minh danh tính & kiểm soát truy cập',
    body:
      'Hỗ trợ đối chiếu Mã an toàn 60 chữ số hoặc mã QR, duyệt thiết bị mới bằng mã 30 chữ số, khóa sinh trắc học và thu hồi phiên từ xa.',
  },
];

const About = () => (
  <SafeAreaView style={styles.container}>
    <ScrollView contentContainerStyle={styles.content}>
      {sections.map((section) => (
        <View key={section.title} style={styles.card}>
          <Text style={styles.cardTitle}>{section.title}</Text>
          <Text style={styles.cardBody}>{section.body}</Text>
        </View>
      ))}
    </ScrollView>
  </SafeAreaView>
);

const styles = StyleSheet.create({
  card: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    padding: spacing.md,
    width: '100%',
  },
  cardBody: {
    color: '#4B5563',
    fontSize: 14,
    lineHeight: 20,
    marginTop: 8,
  },
  cardTitle: {
    color: '#111827',
    fontSize: 16,
    fontWeight: '600',
  },
  container: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  content: {
    gap: spacing.sm,
    paddingBottom: spacing.lg,
    paddingHorizontal: layout.pageInset,
    paddingTop: layout.pageTopInset,
  },
});

export default About;
