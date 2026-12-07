import PropTypes from 'prop-types';
import { SafeAreaView } from 'react-native-safe-area-context';
import React, { useState, useEffect, useContext, useCallback } from 'react';
import {
  Text,
  View,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';

import { devicesApi } from '../api/devicesApi';
import AppTextInput from '../components/AppTextInput';
import { colors, layout, spacing } from '../config/constants';
import { describeAccountError } from '../platform/security/authInput';
import { AuthenticatedUserContext } from '../contexts/AuthenticatedUserContext';
import {
  deviceComparisonCode,
  verifyDeviceBundleSignature,
} from '../platform/security/authSigning';

const DEVICE_STATUS_LABEL = {
  approved: 'Đã duyệt',
  pending: 'Chờ duyệt',
  revoked: 'Đã thu hồi',
};

const LOAD_ERROR_MESSAGE = 'Không tải được danh sách thiết bị và phiên.';
const ACTION_ERROR_MESSAGE = 'Không thể thực hiện thao tác. Vui lòng thử lại.';
const BUNDLE_CHANGED_MESSAGE =
  'Khóa công khai của thiết bị đã thay đổi giữa lúc đối chiếu và ký duyệt. Đã hủy thao tác.';
const BUNDLE_INVALID_MESSAGE = 'Không thể xác minh khóa công khai của thiết bị chờ duyệt.';

const extractList = (response) => {
  const payload = response?.data;

  if (Array.isArray(payload)) {
    return payload;
  }

  if (payload && Array.isArray(payload.items)) {
    return payload.items;
  }

  return [];
};

const formatTime = (value) => {
  if (!Number.isFinite(value)) {
    return '';
  }

  const ms = value < 1e11 ? value * 1000 : value;

  return new Date(ms).toLocaleString();
};

const shortId = (id) => (typeof id === 'string' && id.length > 8 ? id.slice(0, 8) : String(id || ''));

const hasValidPendingBundle = (device) =>
  Boolean(
    device &&
      device.bundle &&
      device.bundle.deviceId === device.id &&
      device.bundle.keyVersion === device.keyVersion &&
      verifyDeviceBundleSignature(device.bundle)
  );

const bundlesEqual = (left, right) =>
  Boolean(left && right) &&
  left.deviceId === right.deviceId &&
  left.keyVersion === right.keyVersion &&
  left.x25519Public === right.x25519Public &&
  left.ed25519Public === right.ed25519Public &&
  left.bundleSignature === right.bundleSignature;

const Devices = ({
  api = devicesApi,
  reauthenticate: injectedReauth,
  signDeviceApproval: injectedSignApproval,
}) => {
  const {
    deviceId: currentDeviceId,
    logout,
    reauthenticate: contextReauth,
    sessionId: currentSessionId,
    signDeviceApproval: contextSignApproval,
  } = useContext(AuthenticatedUserContext);
  const runReauth = injectedReauth || contextReauth;
  const runSignApproval = injectedSignApproval || contextSignApproval;

  const [devices, setDevices] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [busyKey, setBusyKey] = useState(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [approvalDraft, setApprovalDraft] = useState(null);
  const [codeMatched, setCodeMatched] = useState(false);
  const [reauthPassword, setReauthPassword] = useState('');

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage('');

    try {
      const [devicesRes, sessionsRes] = await Promise.all([
        api.listDevices(),
        api.listSessions(),
      ]);

      const nextDevices = extractList(devicesRes);

      setDevices(nextDevices);
      setSessions(extractList(sessionsRes));

      setApprovalDraft((currentDraft) => {
        if (!currentDraft) {
          return null;
        }

        const refreshed = nextDevices.find((item) => item.id === currentDraft.deviceId);

        if (
          !refreshed ||
          refreshed.status !== 'pending' ||
          !hasValidPendingBundle(refreshed) ||
          !bundlesEqual(refreshed.bundle, currentDraft.bundle)
        ) {
          setCodeMatched(false);
          setReauthPassword('');
          setErrorMessage(BUNDLE_CHANGED_MESSAGE);
          return null;
        }

        return currentDraft;
      });
    } catch (error) {
      setErrorMessage(LOAD_ERROR_MESSAGE);
    } finally {
      setIsLoading(false);
    }
  }, [api]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleOpenApprove = useCallback((device) => {
    setErrorMessage('');
    setSuccessMessage('');

    if (!hasValidPendingBundle(device)) {
      setErrorMessage(BUNDLE_INVALID_MESSAGE);
      return;
    }

    const comparisonCode = deviceComparisonCode(device.bundle);
    const label = device.displayName || shortId(device.id);

    setCodeMatched(false);
    setReauthPassword('');
    setApprovalDraft({
      bundle: { ...device.bundle },
      comparisonCode,
      deviceId: device.id,
      label,
    });
  }, []);

  const handleCancelApprove = useCallback(() => {
    setApprovalDraft(null);
    setCodeMatched(false);
    setReauthPassword('');
  }, []);

  const handleConfirmApprove = useCallback(async () => {
    if (!approvalDraft || busyKey) {
      return;
    }

    if (!codeMatched) {
      setErrorMessage('Vui lòng xác nhận mã đối chiếu trên hai thiết bị trùng khớp.');
      return;
    }

    if (!reauthPassword) {
      setErrorMessage('Vui lòng nhập lại mật khẩu để duyệt thiết bị.');
      return;
    }

    if (typeof runReauth !== 'function' || typeof runSignApproval !== 'function') {
      setErrorMessage(ACTION_ERROR_MESSAGE);
      return;
    }

    const draft = approvalDraft;
    const passwordCopy = reauthPassword;

    setReauthPassword('');
    setBusyKey(`approve-${draft.deviceId}`);
    setErrorMessage('');
    setSuccessMessage('');

    try {
      if (!verifyDeviceBundleSignature(draft.bundle)) {
        setApprovalDraft(null);
        setCodeMatched(false);
        setErrorMessage(BUNDLE_INVALID_MESSAGE);
        return;
      }

      if (typeof api.listDevices === 'function') {
        const latestRes = await api.listDevices();
        const latestDevices = extractList(latestRes);
        const latestDevice = latestDevices.find((item) => item.id === draft.deviceId);

        if (
          !latestDevice ||
          latestDevice.status !== 'pending' ||
          !hasValidPendingBundle(latestDevice) ||
          !bundlesEqual(latestDevice.bundle, draft.bundle)
        ) {
          setDevices(latestDevices);
          setApprovalDraft(null);
          setCodeMatched(false);
          setErrorMessage(BUNDLE_CHANGED_MESSAGE);
          return;
        }
      }

      const { reauthToken } = await runReauth(passwordCopy);
      const { approvalSignature, approvingDeviceId } = runSignApproval(draft.bundle);

      await api.approveDevice({
        approvalSignature,
        approvingDeviceId,
        deviceId: draft.deviceId,
        reauthToken,
      });

      setApprovalDraft(null);
      setCodeMatched(false);
      setDevices((prev) =>
        prev.map((item) =>
          item.id === draft.deviceId ? { ...item, status: 'approved' } : item
        )
      );
      setSuccessMessage('Đã duyệt thiết bị thành công.');
    } catch (error) {
      setErrorMessage(describeAccountError(error));
    } finally {
      setBusyKey(null);
    }
  }, [api, approvalDraft, busyKey, codeMatched, reauthPassword, runReauth, runSignApproval]);

  const handleRevokeDevice = useCallback(
    async (device) => {
      const key = `device-${device.id}`;
      setBusyKey(key);
      setErrorMessage('');
      setSuccessMessage('');

      try {
        await api.revokeDevice({ deviceId: device.id });

        if (device.id === currentDeviceId && typeof logout === 'function') {
          await logout();
          return;
        }

        setDevices((prev) =>
          prev.map((item) =>
            item.id === device.id ? { ...item, status: 'revoked' } : item
          )
        );
        setSessions((prev) =>
          prev.map((item) =>
            item.deviceId === device.id ? { ...item, active: false } : item
          )
        );
      } catch (error) {
        setErrorMessage(ACTION_ERROR_MESSAGE);
      } finally {
        setBusyKey(null);
      }
    },
    [api, currentDeviceId, logout]
  );

  const handleRevokeSession = useCallback(
    async (sessionItem) => {
      const key = `session-${sessionItem.id}`;
      setBusyKey(key);
      setErrorMessage('');
      setSuccessMessage('');

      try {
        await api.revokeSession({ sessionId: sessionItem.id });

        if (sessionItem.id === currentSessionId && typeof logout === 'function') {
          await logout();
          return;
        }

        setSessions((prev) =>
          prev.map((item) =>
            item.id === sessionItem.id ? { ...item, active: false } : item
          )
        );
      } catch (error) {
        setErrorMessage(ACTION_ERROR_MESSAGE);
      } finally {
        setBusyKey(null);
      }
    },
    [api, currentSessionId, logout]
  );

  const deviceNameById = Object.fromEntries(
    devices.map((item) => [item.id, item.displayName || shortId(item.id)])
  );

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.headerRow}>
          <Text style={styles.pageTitle}>Thiết bị & Phiên</Text>
          <TouchableOpacity
            accessibilityLabel="Làm mới danh sách thiết bị"
            accessibilityRole="button"
            disabled={isLoading}
            onPress={loadData}
            style={styles.refreshButton}
          >
            <Text style={styles.refreshLabel}>Làm mới</Text>
          </TouchableOpacity>
        </View>

        {errorMessage ? (
          <Text accessibilityRole="alert" style={styles.errorText}>
            {errorMessage}
          </Text>
        ) : null}

        {successMessage ? <Text style={styles.successText}>{successMessage}</Text> : null}

        {approvalDraft ? (
          <View style={styles.approvalBox} testID="device-approval-panel">
            <Text style={styles.approvalTitle}>Duyệt thiết bị: {approvalDraft.label}</Text>
            <Text style={styles.approvalHint}>
              So sánh mã đối chiếu 30 chữ số này với màn hình trên thiết bị mới. Chỉ tiếp tục nếu hai
              mã trùng khớp hoàn toàn.
            </Text>
            <View style={styles.codeBox}>
              <Text style={styles.codeText} testID="device-approval-code">
                {approvalDraft.comparisonCode}
              </Text>
            </View>
            <TouchableOpacity
              accessibilityLabel="Xác nhận mã đối chiếu trùng khớp"
              accessibilityRole="checkbox"
              accessibilityState={{ checked: codeMatched }}
              onPress={() => setCodeMatched((prev) => !prev)}
              style={[styles.matchButton, codeMatched && styles.matchButtonActive]}
              testID="confirm-code-match"
            >
              <Text style={[styles.matchLabel, codeMatched && styles.matchLabelActive]}>
                {codeMatched
                  ? '[✓] Tôi xác nhận mã trên hai thiết bị trùng khớp'
                  : '[ ] Tôi xác nhận mã trên hai thiết bị trùng khớp'}
              </Text>
            </TouchableOpacity>
            <AppTextInput
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={setReauthPassword}
              placeholder="Nhập lại mật khẩu để duyệt thiết bị"
              secureTextEntry
              style={styles.input}
              value={reauthPassword}
            />
            <View style={styles.approvalActions}>
              <TouchableOpacity
                accessibilityLabel="Xác nhận duyệt thiết bị"
                accessibilityRole="button"
                disabled={!codeMatched || !reauthPassword || Boolean(busyKey)}
                onPress={handleConfirmApprove}
                style={[
                  styles.confirmApproveButton,
                  (!codeMatched || !reauthPassword) && styles.disabledButton,
                ]}
              >
                {busyKey === `approve-${approvalDraft.deviceId}` ? (
                  <ActivityIndicator color="white" size="small" />
                ) : (
                  <Text style={styles.confirmApproveLabel}>Xác nhận duyệt</Text>
                )}
              </TouchableOpacity>
              <TouchableOpacity
                accessibilityLabel="Hủy duyệt thiết bị"
                accessibilityRole="button"
                disabled={Boolean(busyKey)}
                onPress={handleCancelApprove}
                style={styles.cancelButton}
              >
                <Text style={styles.cancelLabel}>Hủy</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : null}

        {isLoading ? (
          <ActivityIndicator color={colors.teal} style={styles.loading} />
        ) : (
          <>
            <Text style={styles.sectionTitle}>Thiết bị của tôi</Text>
            <View style={styles.card}>
              {devices.length === 0 ? (
                <Text style={styles.emptyText}>Chưa có thiết bị nào.</Text>
              ) : (
                devices.map((device) => {
                  const isCurrent = device.id === currentDeviceId;
                  const isBusy =
                    busyKey === `device-${device.id}` || busyKey === `approve-${device.id}`;
                  const label = device.displayName || shortId(device.id);
                  const canApprove = device.status === 'pending' && hasValidPendingBundle(device);

                  return (
                    <View key={device.id} style={styles.row}>
                      <View style={styles.rowMain}>
                        <Text style={styles.name}>
                          {label}
                          {isCurrent ? ' (Thiết bị hiện tại)' : ''}
                        </Text>
                        <Text style={styles.subtitle}>
                          Trạng thái: {DEVICE_STATUS_LABEL[device.status] || device.status} · Khóa v
                          {device.keyVersion}
                        </Text>
                        {Number.isFinite(device.enrolledAt) ? (
                          <Text style={styles.meta}>Đăng ký: {formatTime(device.enrolledAt)}</Text>
                        ) : null}
                        {device.status === 'pending' && !canApprove ? (
                          <Text style={styles.warnMeta}>{BUNDLE_INVALID_MESSAGE}</Text>
                        ) : null}
                      </View>
                      <View style={styles.rowActions}>
                        {canApprove ? (
                          <TouchableOpacity
                            accessibilityLabel={`Duyệt thiết bị ${label}`}
                            accessibilityRole="button"
                            disabled={isBusy}
                            onPress={() => handleOpenApprove(device)}
                            style={styles.approveButton}
                          >
                            <Text style={styles.approveLabel}>Duyệt</Text>
                          </TouchableOpacity>
                        ) : null}
                        {device.status !== 'revoked' ? (
                          <TouchableOpacity
                            accessibilityLabel={`Thu hồi thiết bị ${label}`}
                            accessibilityRole="button"
                            disabled={isBusy}
                            onPress={() => handleRevokeDevice(device)}
                            style={styles.revokeButton}
                          >
                            {busyKey === `device-${device.id}` ? (
                              <ActivityIndicator color={colors.red} size="small" />
                            ) : (
                              <Text style={styles.revokeLabel}>Thu hồi</Text>
                            )}
                          </TouchableOpacity>
                        ) : null}
                      </View>
                    </View>
                  );
                })
              )}
            </View>

            <Text style={styles.sectionTitle}>Phiên hoạt động</Text>
            <View style={styles.card}>
              {sessions.length === 0 ? (
                <Text style={styles.emptyText}>Chưa có phiên nào.</Text>
              ) : (
                sessions.map((sessionItem) => {
                  const isCurrent = sessionItem.id === currentSessionId;
                  const isBusy = busyKey === `session-${sessionItem.id}`;
                  const deviceLabel =
                    deviceNameById[sessionItem.deviceId] || shortId(sessionItem.deviceId);

                  return (
                    <View key={sessionItem.id} style={styles.row}>
                      <View style={styles.rowMain}>
                        <Text style={styles.name}>
                          Phiên {shortId(sessionItem.id)}
                          {isCurrent ? ' (Phiên hiện tại)' : ''}
                        </Text>
                        <Text style={styles.subtitle}>
                          Thiết bị: {deviceLabel} ·{' '}
                          {sessionItem.active ? 'Đang hoạt động' : 'Đã thu hồi'}
                        </Text>
                        {Number.isFinite(sessionItem.lastSeenAt || sessionItem.createdAt) ? (
                          <Text style={styles.meta}>
                            Hoạt động: {formatTime(sessionItem.lastSeenAt || sessionItem.createdAt)}
                          </Text>
                        ) : null}
                      </View>
                      {sessionItem.active ? (
                        <TouchableOpacity
                          accessibilityLabel={`Thu hồi phiên ${shortId(sessionItem.id)}`}
                          accessibilityRole="button"
                          disabled={isBusy}
                          onPress={() => handleRevokeSession(sessionItem)}
                          style={styles.revokeButton}
                        >
                          {isBusy ? (
                            <ActivityIndicator color={colors.red} size="small" />
                          ) : (
                            <Text style={styles.revokeLabel}>Thu hồi phiên</Text>
                          )}
                        </TouchableOpacity>
                      ) : null}
                    </View>
                  );
                })
              )}
            </View>
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  approvalActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  approvalBox: {
    backgroundColor: '#EFF6FF',
    borderColor: '#BFDBFE',
    borderRadius: layout.cardRadius,
    borderWidth: 1,
    marginBottom: spacing.md,
    marginHorizontal: layout.pageInset,
    padding: spacing.md,
  },
  approvalHint: {
    color: '#334155',
    fontSize: 13,
    lineHeight: 18,
    marginBottom: spacing.sm,
  },
  approvalTitle: {
    color: '#1E3A8A',
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 4,
  },
  approveButton: {
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.xs,
  },
  approveLabel: {
    color: colors.teal,
    fontSize: 14,
    fontWeight: '600',
  },
  cancelButton: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  cancelLabel: {
    color: '#475569',
    fontSize: 14,
    fontWeight: '600',
  },
  card: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    marginBottom: spacing.md,
    marginHorizontal: layout.pageInset,
    overflow: 'hidden',
  },
  codeBox: {
    backgroundColor: 'white',
    borderColor: '#CBD5E1',
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: spacing.sm,
    padding: spacing.sm,
  },
  codeText: {
    color: '#0F172A',
    fontFamily: 'monospace',
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: 1,
    textAlign: 'center',
  },
  confirmApproveButton: {
    alignItems: 'center',
    backgroundColor: colors.teal,
    borderRadius: 10,
    flex: 1,
    height: 44,
    justifyContent: 'center',
  },
  confirmApproveLabel: {
    color: 'white',
    fontSize: 14,
    fontWeight: '600',
  },
  container: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  content: {
    paddingBottom: spacing.lg,
    paddingTop: layout.pageTopInset,
  },
  disabledButton: {
    opacity: 0.5,
  },
  emptyText: {
    color: '#64748B',
    fontSize: 14,
    padding: spacing.md,
    textAlign: 'center',
  },
  errorText: {
    color: colors.red,
    fontSize: 14,
    marginBottom: spacing.sm,
    marginHorizontal: layout.pageInset,
  },
  headerRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: spacing.xs,
    marginHorizontal: layout.pageInset,
  },
  input: {
    backgroundColor: 'white',
    borderColor: '#CBD5E1',
    borderRadius: 8,
    borderWidth: 1,
    color: '#0F172A',
    fontSize: 14,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 10,
  },
  loading: {
    marginTop: spacing.lg,
  },
  matchButton: {
    backgroundColor: 'white',
    borderColor: '#CBD5E1',
    borderRadius: 8,
    borderWidth: 1,
    marginBottom: spacing.sm,
    padding: spacing.sm,
  },
  matchButtonActive: {
    backgroundColor: '#ECFDF5',
    borderColor: colors.teal,
  },
  matchLabel: {
    color: '#334155',
    fontSize: 13,
    fontWeight: '600',
  },
  matchLabelActive: {
    color: '#0F766E',
  },
  meta: {
    color: '#64748B',
    fontSize: 12,
    marginTop: 2,
  },
  name: {
    color: '#0F172A',
    fontSize: 15,
    fontWeight: '600',
  },
  pageTitle: {
    color: '#0F172A',
    fontSize: 20,
    fontWeight: 'bold',
  },
  refreshButton: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
  },
  refreshLabel: {
    color: colors.primary,
    fontSize: 14,
    fontWeight: '600',
  },
  revokeButton: {
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.xs,
  },
  revokeLabel: {
    color: colors.red,
    fontSize: 14,
    fontWeight: '600',
  },
  row: {
    alignItems: 'center',
    borderBottomColor: '#E2E8F0',
    borderBottomWidth: 1,
    flexDirection: 'row',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  rowActions: {
    alignItems: 'center',
    flexDirection: 'row',
  },
  rowMain: {
    flex: 1,
    paddingRight: spacing.xs,
  },
  sectionTitle: {
    color: '#334155',
    fontSize: 16,
    fontWeight: 'bold',
    marginBottom: spacing.xs,
    marginHorizontal: layout.pageInset,
    marginTop: spacing.sm,
  },
  subtitle: {
    color: '#475569',
    fontSize: 13,
    marginTop: 2,
  },
  successText: {
    color: '#15803D',
    fontSize: 14,
    marginBottom: spacing.sm,
    marginHorizontal: layout.pageInset,
  },
  warnMeta: {
    color: '#B91C1C',
    fontSize: 12,
    marginTop: 4,
  },
});

Devices.propTypes = {
  api: PropTypes.object,
  reauthenticate: PropTypes.func,
  signDeviceApproval: PropTypes.func,
};

export default Devices;
