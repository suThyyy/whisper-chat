import React from 'react';
import PropTypes from 'prop-types';
import { Ionicons } from '@expo/vector-icons';
import {
  Text,
  View,
  Modal,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';

import { colors } from '../config/constants';

/*
 * Safety number (60 digits) of a direct chat and every device fingerprint, to compare in person
 * or over another channel. No QR library is installed, so only the digits are shown.
 */
export const KEY_ALERT_TEXT = {
  changed:
    'Một thiết bị trong cuộc trò chuyện vừa đổi khóa hoặc được thêm. Hãy so sánh lại mã an toàn.',
  conflict:
    'Khóa của một thiết bị đã thay đổi bất thường. Tin nhắn mới bị chặn cho đến khi xác minh lại.',
};

export const groupDigits = (number) => {
  const groups = String(number || '').split(' ');
  const rows = [];

  for (let index = 0; index < groups.length; index += 4) {
    rows.push(groups.slice(index, index + 4).join('  '));
  }

  return rows;
};

export const SafetyNumberBanner = ({ alert, onPress, onDismiss }) => {
  if (!alert) {
    return null;
  }

  const conflict = alert.type === 'conflict';

  return (
    <View
      accessibilityRole="alert"
      style={[styles.banner, conflict ? styles.bannerConflict : styles.bannerChanged]}
      testID="safety-number-banner"
    >
      <Ionicons
        name={conflict ? 'warning-outline' : 'key-outline'}
        size={18}
        color={conflict ? colors.red : '#92400E'}
      />
      <TouchableOpacity accessibilityRole="button" onPress={onPress} style={styles.bannerBody}>
        <Text style={[styles.bannerText, conflict && styles.bannerTextConflict]}>
          {KEY_ALERT_TEXT[alert.type] || KEY_ALERT_TEXT.changed}
        </Text>
        <Text style={styles.bannerLink}>Xem mã an toàn</Text>
      </TouchableOpacity>
      {!conflict && onDismiss ? (
        <TouchableOpacity accessibilityLabel="Đã xem" accessibilityRole="button" onPress={onDismiss}>
          <Ionicons name="close" size={18} color="#92400E" />
        </TouchableOpacity>
      ) : null}
    </View>
  );
};

SafetyNumberBanner.propTypes = {
  alert: PropTypes.shape({ type: PropTypes.string }),
  onDismiss: PropTypes.func,
  onPress: PropTypes.func,
};

const SafetyNumber = ({ visible, info, loading, error, onClose }) => (
  <Modal animationType="slide" onRequestClose={onClose} visible={visible}>
    <View style={styles.container} testID="safety-number">
      <View style={styles.header}>
        <Text style={styles.title}>Mã an toàn</Text>
        <TouchableOpacity accessibilityLabel="Đóng" accessibilityRole="button" onPress={onClose}>
          <Ionicons name="close" size={26} color="#0F172A" />
        </TouchableOpacity>
      </View>
      {loading ? <ActivityIndicator size="large" color={colors.teal} /> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {info ? (
        <ScrollView contentContainerStyle={styles.content}>
          {info.keyAlert ? <SafetyNumberBanner alert={info.keyAlert} /> : null}
          {info.number ? (
            <>
              <Text style={styles.explain}>
                So sánh dãy số này với người kia (gặp trực tiếp hoặc qua kênh khác). Nếu trùng khớp,
                cuộc trò chuyện được mã hóa đầu-cuối với đúng thiết bị của họ.
              </Text>
              <View style={styles.numberBox} testID="safety-number-digits">
                {groupDigits(info.number).map((row) => (
                  <Text key={row} selectable={false} style={styles.digits}>
                    {row}
                  </Text>
                ))}
              </View>
              <Text style={styles.note}>Chưa hỗ trợ mã QR trên bản này; hãy so sánh dãy số.</Text>
            </>
          ) : (
            <Text style={styles.explain}>
              Nhóm chat không có một mã an toàn chung. Hãy so sánh dấu vân tay từng thiết bị bên dưới.
            </Text>
          )}
          <Text style={styles.section}>Thiết bị trong cuộc trò chuyện</Text>
          {info.devices.map((device) => (
            <View key={`${device.userId}|${device.deviceId}|${device.keyVersion}`} style={styles.device}>
              <Text style={styles.deviceTitle}>
                {device.mine ? 'Thiết bị của bạn' : 'Thiết bị người khác'} · khóa v{device.keyVersion}
              </Text>
              <Text style={styles.fingerprint}>{device.fingerprint}</Text>
            </View>
          ))}
        </ScrollView>
      ) : null}
    </View>
  </Modal>
);

const styles = StyleSheet.create({
  banner: {
    alignItems: 'center',
    borderBottomWidth: 1,
    flexDirection: 'row',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  bannerBody: {
    flex: 1,
    marginHorizontal: 8,
  },
  bannerChanged: {
    backgroundColor: '#FEF3C7',
    borderColor: '#FCD34D',
  },
  bannerConflict: {
    backgroundColor: '#FFF1F2',
    borderColor: colors.red,
  },
  bannerLink: {
    color: colors.teal,
    fontSize: 13,
    fontWeight: '600',
    marginTop: 2,
  },
  bannerText: {
    color: '#92400E',
    fontSize: 13,
  },
  bannerTextConflict: {
    color: '#B91C1C',
    fontWeight: '600',
  },
  container: {
    backgroundColor: 'white',
    flex: 1,
    paddingTop: 16,
  },
  content: {
    paddingBottom: 32,
    paddingHorizontal: 20,
  },
  device: {
    borderColor: '#E2E8F0',
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 10,
    padding: 10,
  },
  deviceTitle: {
    color: '#334155',
    fontSize: 13,
    marginBottom: 4,
  },
  digits: {
    color: '#0F172A',
    fontFamily: 'monospace',
    fontSize: 20,
    letterSpacing: 1,
    lineHeight: 32,
    textAlign: 'center',
  },
  error: {
    color: '#B91C1C',
    padding: 20,
  },
  explain: {
    color: '#475569',
    fontSize: 14,
    marginVertical: 12,
  },
  fingerprint: {
    color: '#0F172A',
    fontFamily: 'monospace',
    fontSize: 13,
  },
  header: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingBottom: 8,
    paddingHorizontal: 20,
  },
  note: {
    color: '#64748B',
    fontSize: 12,
    marginTop: 8,
  },
  numberBox: {
    backgroundColor: '#F8FAFC',
    borderColor: '#CBD5E1',
    borderRadius: 12,
    borderWidth: 1,
    paddingVertical: 12,
  },
  section: {
    color: '#0F172A',
    fontSize: 15,
    fontWeight: '600',
    marginBottom: 8,
    marginTop: 20,
  },
  title: {
    color: '#0F172A',
    fontSize: 20,
    fontWeight: '700',
  },
});

SafetyNumber.propTypes = {
  error: PropTypes.string,
  info: PropTypes.shape({
    devices: PropTypes.arrayOf(
      PropTypes.shape({
        deviceId: PropTypes.string,
        fingerprint: PropTypes.string,
        keyVersion: PropTypes.number,
        mine: PropTypes.bool,
        userId: PropTypes.string,
      })
    ).isRequired,
    keyAlert: PropTypes.shape({ type: PropTypes.string }),
    number: PropTypes.string,
  }),
  loading: PropTypes.bool,
  onClose: PropTypes.func.isRequired,
  visible: PropTypes.bool.isRequired,
};

export default SafetyNumber;
