import PropTypes from 'prop-types';
import qrcode from 'qrcode-generator';
import { Ionicons } from '@expo/vector-icons';
import React, { useState, useEffect } from 'react';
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
 * Safety number (60 digits) + QR code (qrcode-generator matrix of Views) + camera scanner
 * (expo-camera) for a direct chat, and per-device fingerprints for groups.
 */
export const KEY_ALERT_TEXT = {
  changed:
    'Một thiết bị trong cuộc trò chuyện vừa đổi khóa hoặc được thêm. Hãy so sánh lại mã an toàn.',
  conflict:
    'Khóa của một thiết bị đã thay đổi bất thường. Tin nhắn mới bị chặn cho đến khi xác minh lại.',
  corrupted:
    'Dữ liệu khóa tin cậy trên máy bị hỏng hoặc bị sửa đổi. Tin nhắn bị chặn để bảo vệ an toàn.',
  'direct-invalid':
    'Danh sách thành viên hoặc loại cuộc trò chuyện 1-1 không hợp lệ. Đã chặn gửi và không cho phép xác nhận.',
  'key-unavailable': 'Không đọc được khóa bảo mật từ thiết bị. Vui lòng thử lại.',
  pending:
    'Phát hiện thiết bị mới hoặc thay đổi khóa chưa được xác nhận. Tin nhắn tạm thời bị chặn.',
  'pending-members':
    'Phát hiện thành viên mới trong nhóm cần bạn xác nhận trước khi tiếp tục gửi.',
};

const formatPersonName = (device, memberNames) => {
  if (device && device.mine) {
    return 'Bạn';
  }

  if (memberNames && device && device.userId && memberNames[device.userId]) {
    return memberNames[device.userId];
  }

  return (device && device.userId) || 'Thành viên';
};

const formatDeviceLabel = (device) => {
  if (device && typeof device.displayName === 'string' && device.displayName.trim()) {
    return device.displayName.trim();
  }

  const shortId = device && device.deviceId ? String(device.deviceId).slice(0, 8) : 'không rõ';

  return `Thiết bị ${shortId}`;
};

const formatMemberItem = (member, memberNames) => {
  const name = formatPersonName({ mine: member.mine, userId: member.userId }, memberNames);
  const devices = Array.isArray(member.devices) ? member.devices : [];

  if (devices.length === 0) {
    return name;
  }

  const labels = devices.map(
    (device) => `${formatDeviceLabel(device)}${device.keyVersion ? ` (v${device.keyVersion})` : ''}`
  );

  return `${name} — ${labels.join(', ')}`;
};

const formatPendingSummary = (alert, memberNames) => {
  const parts = [];
  const members = Array.isArray(alert.pendingMembers) ? alert.pendingMembers : [];

  if (members.length > 0) {
    const memberLabels = members.map((member) => formatMemberItem(member, memberNames));
    parts.push(`Thành viên mới trong nhóm chờ chấp nhận: ${memberLabels.join(', ')}`);
  }

  const devices = Array.isArray(alert.pendingDevices) ? alert.pendingDevices : [];

  if (devices.length > 0 || (members.length === 0 && alert.type === 'pending')) {
    const list =
      devices.length > 0
        ? devices
        : [
            {
              deviceId: alert.deviceId,
              displayName: alert.displayName,
              keyVersion: alert.keyVersion,
              mine: alert.mine,
              userId: alert.userId,
            },
          ];
    const deviceLabels = list.map(
      (device) =>
        `${formatPersonName(device, memberNames)} — ${formatDeviceLabel(device)}${
          device.keyVersion ? ` (v${device.keyVersion})` : ''
        }`
    );
    parts.push(`Khóa/thiết bị mới chờ chấp nhận: ${deviceLabels.join(', ')}`);
  }

  return `${parts.join('. ')}. Tin nhắn đang bị chặn cho đến khi bạn xác nhận.`;
};

export const groupDigits = (number) => {
  const groups = String(number || '').split(' ');
  const rows = [];

  for (let index = 0; index < groups.length; index += 4) {
    rows.push(groups.slice(index, index + 4).join('  '));
  }

  return rows;
};

const groupedFingerprints = (devices) => {
  const byUser = new Map();

  (devices || []).forEach((device) => {
    if (!device || typeof device.userId !== 'string' || typeof device.fingerprint !== 'string') {
      return;
    }

    if (!byUser.has(device.userId)) {
      byUser.set(device.userId, []);
    }

    byUser.get(device.userId).push(device.fingerprint);
  });

  return [...byUser.keys()].sort().map((userId) => ({
    fingerprints: byUser.get(userId).slice().sort(),
    userId,
  }));
};

export const buildSafetyQrPayload = (info) => {
  if (!info || !info.number || !Array.isArray(info.devices) || info.devices.length === 0) {
    return null;
  }

  const users = groupedFingerprints(info.devices);

  if (users.length === 0) {
    return null;
  }

  return JSON.stringify({
    number: info.number,
    type: 'whisperchat-safety-v1',
    users,
    v: 1,
  });
};

export const buildQrMatrix = (payload) => {
  if (typeof payload !== 'string' || !payload) {
    return [];
  }

  const qr = qrcode(0, 'M');
  qr.addData(payload);
  qr.make();
  const count = qr.getModuleCount();
  const rows = [];

  for (let row = 0; row < count; row += 1) {
    const line = [];

    for (let col = 0; col < count; col += 1) {
      line.push(qr.isDark(row, col));
    }

    rows.push(line);
  }

  return rows;
};

export const compareSafetyQr = (scannedData, info) => {
  if (typeof scannedData !== 'string' || !info || !info.number) {
    return false;
  }

  let parsed;

  try {
    parsed = JSON.parse(scannedData);
  } catch (error) {
    return false;
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.v !== 1 ||
    parsed.type !== 'whisperchat-safety-v1' ||
    parsed.number !== info.number ||
    !Array.isArray(parsed.users)
  ) {
    return false;
  }

  const expected = groupedFingerprints(info.devices);

  if (parsed.users.length !== expected.length) {
    return false;
  }

  return expected.every((user, index) => {
    const candidate = parsed.users[index];

    return (
      Boolean(candidate) &&
      candidate.userId === user.userId &&
      Array.isArray(candidate.fingerprints) &&
      candidate.fingerprints.length === user.fingerprints.length &&
      user.fingerprints.every((fp, fpIndex) => candidate.fingerprints[fpIndex] === fp)
    );
  });
};

const loadExpoCamera = () => {
  try {
    // eslint-disable-next-line global-require
    return require('expo-camera');
  } catch (error) {
    return null;
  }
};

const SafetyQrView = ({ payload }) => {
  const matrix = buildQrMatrix(payload);

  if (!matrix.length) {
    return null;
  }

  const cellSize = Math.max(3, Math.floor(176 / matrix.length));

  return (
    <View style={styles.qrCard}>
      <View style={styles.qrFrame} testID="safety-qr-matrix">
        {matrix.map((row, rowIndex) => (
          <View key={rowIndex} style={styles.qrRow}>
            {row.map((dark, colIndex) => (
              <View
                key={colIndex}
                style={{
                  backgroundColor: dark ? '#0F172A' : '#FFFFFF',
                  height: cellSize,
                  width: cellSize,
                }}
              />
            ))}
          </View>
        ))}
      </View>
    </View>
  );
};

SafetyQrView.propTypes = {
  payload: PropTypes.string.isRequired,
};

export const SafetyNumberBanner = ({
  alert,
  memberNames,
  onAcceptPending,
  onDismiss,
  onPress,
  onResetCorrupted,
  onRetryKeyLoad,
}) => {
  if (!alert) {
    return null;
  }

  const isSevere =
    alert.type === 'conflict' ||
    alert.type === 'corrupted' ||
    alert.type === 'direct-invalid' ||
    alert.type === 'key-unavailable';
  const isPending = alert.type === 'pending' || alert.type === 'pending-members';
  const isCorrupted = alert.type === 'corrupted';
  const isKeyUnavailable = alert.type === 'key-unavailable';
  const canDismiss = alert.type === 'changed' && typeof onDismiss === 'function';
  const message = isPending
    ? formatPendingSummary(alert, memberNames)
    : KEY_ALERT_TEXT[alert.type] || KEY_ALERT_TEXT.changed;

  return (
    <View
      accessibilityRole="alert"
      style={[styles.banner, isSevere ? styles.bannerConflict : styles.bannerChanged]}
      testID="safety-number-banner"
    >
      <Ionicons
        name={isSevere || isPending ? 'warning-outline' : 'key-outline'}
        size={18}
        color={isSevere ? colors.red : '#92400E'}
      />
      <View style={styles.bannerBody}>
        <Text style={[styles.bannerText, isSevere && styles.bannerTextConflict]}>{message}</Text>
        <View style={styles.bannerActions}>
          {onPress && !isKeyUnavailable && alert.type !== 'direct-invalid' ? (
            <TouchableOpacity
              accessibilityRole="button"
              onPress={onPress}
              style={styles.bannerActionButton}
              testID="safety-banner-view-safety"
            >
              <Text style={styles.bannerLink}>Xem mã an toàn</Text>
            </TouchableOpacity>
          ) : null}
          {isPending && onAcceptPending ? (
            <TouchableOpacity
              accessibilityRole="button"
              onPress={() => onAcceptPending(alert)}
              style={styles.bannerAcceptButton}
              testID="safety-banner-accept-key"
            >
              <Text style={styles.bannerAcceptText}>Tôi đã hiểu, tiếp tục gửi</Text>
            </TouchableOpacity>
          ) : null}
          {isCorrupted && onResetCorrupted ? (
            <TouchableOpacity
              accessibilityRole="button"
              onPress={onResetCorrupted}
              style={styles.bannerDangerButton}
              testID="safety-banner-reset-corrupted"
            >
              <Text style={styles.bannerDangerText}>Đặt lại khóa tin cậy</Text>
            </TouchableOpacity>
          ) : null}
          {isKeyUnavailable && onRetryKeyLoad ? (
            <TouchableOpacity
              accessibilityRole="button"
              onPress={onRetryKeyLoad}
              style={styles.bannerActionButton}
              testID="safety-banner-retry-key"
            >
              <Text style={styles.bannerLink}>Thử lại</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      </View>
      {canDismiss ? (
        <TouchableOpacity accessibilityLabel="Đã xem" accessibilityRole="button" onPress={onDismiss}>
          <Ionicons name="close" size={18} color="#92400E" />
        </TouchableOpacity>
      ) : null}
    </View>
  );
};

SafetyNumberBanner.propTypes = {
  alert: PropTypes.shape({
    deviceId: PropTypes.string,
    displayName: PropTypes.string,
    keyVersion: PropTypes.number,
    mine: PropTypes.bool,
    pendingDevices: PropTypes.arrayOf(PropTypes.object),
    pendingMembers: PropTypes.arrayOf(PropTypes.object),
    type: PropTypes.string,
    userId: PropTypes.string,
  }),
  memberNames: PropTypes.object,
  onAcceptPending: PropTypes.func,
  onDismiss: PropTypes.func,
  onPress: PropTypes.func,
  onResetCorrupted: PropTypes.func,
  onRetryKeyLoad: PropTypes.func,
};

const SafetyNumber = ({
  visible,
  info,
  loading,
  error,
  memberNames,
  onAcceptPending,
  onClose,
  onResetCorrupted,
  onRetryKeyLoad,
  onVerify,
  camera,
}) => {
  const [scanning, setScanning] = useState(false);
  const [cameraDenied, setCameraDenied] = useState(false);
  const [scanResult, setScanResult] = useState(null);
  const [verifyError, setVerifyError] = useState(null);
  const [verifying, setVerifying] = useState(false);

  useEffect(() => {
    if (!visible) {
      setScanning(false);
      setCameraDenied(false);
      setScanResult(null);
      setVerifyError(null);
      setVerifying(false);
    }
  }, [visible]);

  const qrPayload = buildSafetyQrPayload(info);
  const isVerified = Boolean(
    !verifyError && ((info && info.verified) || scanResult === 'matched')
  );
  const camModule = camera || loadExpoCamera();
  const CameraViewComponent = camModule && camModule.CameraView;

  const requestScan = async () => {
    setScanResult(null);
    setVerifyError(null);
    setCameraDenied(false);

    const requester =
      (camModule && camModule.Camera && camModule.Camera.requestCameraPermissionsAsync) ||
      (camModule && camModule.requestCameraPermissionsAsync);

    if (typeof requester !== 'function') {
      setCameraDenied(true);
      return;
    }

    try {
      const permission = await requester();

      if (!permission || !permission.granted) {
        setCameraDenied(true);
        setScanning(false);
        return;
      }

      setScanning(true);
    } catch (err) {
      setCameraDenied(true);
      setScanning(false);
    }
  };

  const applyVerification = async () => {
    setVerifyError(null);

    if (typeof onVerify !== 'function') {
      setScanResult('matched');
      return;
    }

    setVerifying(true);

    try {
      await onVerify(info);
      setScanResult('matched');
    } catch (err) {
      setScanResult(null);
      setVerifyError(
        err && err.code === 'SAFETY_ROSTER_MISMATCH'
          ? 'Danh sách thiết bị vừa thay đổi. Vui lòng đối chiếu lại mã an toàn mới.'
          : 'Không thể xác minh mã an toàn lúc này. Hãy xác nhận thiết bị mới trước nếu có.'
      );
    } finally {
      setVerifying(false);
    }
  };

  const handleBarcodeScanned = async (event) => {
    const data = event && event.data;

    setScanning(false);

    if (compareSafetyQr(data, info)) {
      await applyVerification();
    } else {
      setVerifyError(null);
      setScanResult('mismatch');
    }
  };

  const handleManualVerify = async () => {
    if (typeof onVerify !== 'function' || verifying) {
      return;
    }

    await applyVerification();
  };

  return (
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
            {info.keyAlert ? (
              <SafetyNumberBanner
                alert={info.keyAlert}
                memberNames={memberNames}
                onAcceptPending={onAcceptPending}
                onResetCorrupted={onResetCorrupted}
                onRetryKeyLoad={onRetryKeyLoad}
              />
            ) : null}

            {isVerified && scanResult !== 'mismatch' ? (
              <View style={styles.verifiedBox} testID="safety-verified-badge">
                <Ionicons name="checkmark-circle" size={18} color="#15803D" />
                <Text style={styles.verifiedText}>Đã xác minh mã an toàn</Text>
              </View>
            ) : null}

            {verifyError ? (
              <View accessibilityRole="alert" style={styles.mismatchBox} testID="safety-verify-error">
                <Ionicons name="alert-circle" size={18} color="#B91C1C" />
                <Text style={styles.mismatchText}>{verifyError}</Text>
              </View>
            ) : null}

            {scanResult === 'mismatch' ? (
              <View accessibilityRole="alert" style={styles.mismatchBox} testID="safety-qr-mismatch">
                <Ionicons name="alert-circle" size={18} color="#B91C1C" />
                <Text style={styles.mismatchText}>
                  Cảnh báo: Mã QR không khớp! Khóa thiết bị có thể đã bị thay đổi hoặc không đúng
                  người nhận.
                </Text>
              </View>
            ) : null}

            {info.number ? (
              <>
                <Text style={styles.explain}>
                  Quét mã QR hoặc so sánh dãy số này với người kia (gặp trực tiếp hoặc qua kênh
                  khác). Nếu trùng khớp, cuộc trò chuyện được mã hóa đầu-cuối với đúng thiết bị của
                  họ.
                </Text>

                {qrPayload ? <SafetyQrView payload={qrPayload} /> : null}

                {scanning && CameraViewComponent ? (
                  <View style={styles.scannerBox}>
                    <CameraViewComponent
                      barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                      onBarcodeScanned={handleBarcodeScanned}
                      style={styles.camera}
                      testID="safety-camera-view"
                    />
                    <TouchableOpacity
                      accessibilityRole="button"
                      onPress={() => setScanning(false)}
                      style={styles.secondaryButton}
                    >
                      <Text style={styles.secondaryButtonText}>Đóng máy quét</Text>
                    </TouchableOpacity>
                  </View>
                ) : (
                  <View style={styles.qrActions}>
                    <TouchableOpacity
                      accessibilityRole="button"
                      onPress={requestScan}
                      style={styles.primaryButton}
                      testID="safety-qr-scan-button"
                    >
                      <Ionicons name="qr-code-outline" size={18} color="white" />
                      <Text style={styles.primaryButtonText}>Quét mã QR</Text>
                    </TouchableOpacity>
                    {!isVerified && onVerify ? (
                      <TouchableOpacity
                        accessibilityRole="button"
                        disabled={verifying}
                        onPress={handleManualVerify}
                        style={styles.secondaryButton}
                        testID="safety-manual-verify-button"
                      >
                        <Text style={styles.secondaryButtonText}>Đánh dấu đã xác minh</Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                )}

                {cameraDenied ? (
                  <Text style={styles.cameraDeniedText} testID="safety-camera-denied">
                    Không có quyền camera. Bạn vẫn có thể so sánh dãy 60 chữ số bên dưới.
                  </Text>
                ) : null}

                <View style={styles.numberBox} testID="safety-number-digits">
                  {groupDigits(info.number).map((row) => (
                    <Text key={row} selectable={false} style={styles.digits}>
                      {row}
                    </Text>
                  ))}
                </View>
              </>
            ) : (
              <Text style={styles.explain}>
                {info.peerHasNoDevices || info.chatType === 'direct'
                  ? 'Đối phương hiện chưa có thiết bị hoạt động nên chưa có mã an toàn chung.'
                  : 'Nhóm chat không có một mã an toàn chung. Hãy so sánh dấu vân tay từng thiết bị bên dưới.'}
              </Text>
            )}
            <Text style={styles.section}>Thiết bị trong cuộc trò chuyện</Text>
            {info.devices.map((device) => (
              <View
                key={`${device.userId}|${device.deviceId}|${device.keyVersion}`}
                style={styles.device}
              >
                <Text style={styles.deviceTitle}>
                  {formatPersonName(device, memberNames)} · {formatDeviceLabel(device)} · khóa v
                  {device.keyVersion}
                  {device.pending ? ' · Chờ xác nhận' : ''}
                  {!device.mine && !device.pending && device.verified ? ' · Đã xác minh' : ''}
                </Text>
                <Text style={styles.fingerprint}>{device.fingerprint}</Text>
              </View>
            ))}
          </ScrollView>
        ) : null}
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  banner: {
    alignItems: 'center',
    borderBottomWidth: 1,
    flexDirection: 'row',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  bannerAcceptButton: {
    backgroundColor: '#92400E',
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  bannerAcceptText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '600',
  },
  bannerActionButton: {
    paddingVertical: 4,
  },
  bannerActions: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 6,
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
  bannerDangerButton: {
    backgroundColor: '#B91C1C',
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  bannerDangerText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '600',
  },
  bannerLink: {
    color: colors.teal,
    fontSize: 13,
    fontWeight: '600',
  },
  bannerText: {
    color: '#92400E',
    fontSize: 13,
  },
  bannerTextConflict: {
    color: '#B91C1C',
    fontWeight: '600',
  },
  camera: {
    borderRadius: 12,
    height: 220,
    width: '100%',
  },
  cameraDeniedText: {
    color: '#92400E',
    fontSize: 13,
    marginBottom: 10,
    textAlign: 'center',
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
  mismatchBox: {
    alignItems: 'center',
    backgroundColor: '#FEE2E2',
    borderColor: colors.red,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: 'row',
    marginTop: 10,
    padding: 10,
  },
  mismatchText: {
    color: '#B91C1C',
    flex: 1,
    fontSize: 13,
    fontWeight: '600',
    marginLeft: 8,
  },
  numberBox: {
    backgroundColor: '#F8FAFC',
    borderColor: '#CBD5E1',
    borderRadius: 12,
    borderWidth: 1,
    paddingVertical: 12,
  },
  primaryButton: {
    alignItems: 'center',
    backgroundColor: colors.teal,
    borderRadius: 10,
    flexDirection: 'row',
    justifyContent: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  primaryButtonText: {
    color: 'white',
    fontSize: 14,
    fontWeight: '600',
    marginLeft: 6,
  },
  qrActions: {
    alignItems: 'center',
    gap: 8,
    marginBottom: 12,
  },
  qrCard: {
    alignItems: 'center',
    marginBottom: 12,
  },
  qrFrame: {
    backgroundColor: '#FFFFFF',
    borderColor: '#CBD5E1',
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
  },
  qrRow: {
    flexDirection: 'row',
  },
  scannerBox: {
    gap: 10,
    marginBottom: 12,
  },
  secondaryButton: {
    alignItems: 'center',
    borderColor: '#CBD5E1',
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  secondaryButtonText: {
    color: '#0F172A',
    fontSize: 14,
    fontWeight: '600',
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
  verifiedBox: {
    alignItems: 'center',
    backgroundColor: '#DCFCE7',
    borderColor: '#16A34A',
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: 'row',
    marginTop: 10,
    padding: 10,
  },
  verifiedText: {
    color: '#15803D',
    fontSize: 13,
    fontWeight: '600',
    marginLeft: 8,
  },
});

SafetyNumber.propTypes = {
  camera: PropTypes.object,
  error: PropTypes.string,
  info: PropTypes.shape({
    chatType: PropTypes.string,
    devices: PropTypes.arrayOf(
      PropTypes.shape({
        deviceId: PropTypes.string,
        displayName: PropTypes.string,
        fingerprint: PropTypes.string,
        keyVersion: PropTypes.number,
        mine: PropTypes.bool,
        pending: PropTypes.bool,
        userId: PropTypes.string,
        verified: PropTypes.bool,
      })
    ).isRequired,
    keyAlert: PropTypes.shape({ type: PropTypes.string }),
    number: PropTypes.string,
    peerHasNoDevices: PropTypes.bool,
    verified: PropTypes.bool,
  }),
  loading: PropTypes.bool,
  memberNames: PropTypes.object,
  onAcceptPending: PropTypes.func,
  onClose: PropTypes.func.isRequired,
  onResetCorrupted: PropTypes.func,
  onRetryKeyLoad: PropTypes.func,
  onVerify: PropTypes.func,
  visible: PropTypes.bool.isRequired,
};

export default SafetyNumber;
