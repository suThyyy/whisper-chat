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
import { colors, layout, spacing } from '../config/constants';
import { AuthenticatedUserContext } from '../contexts/AuthenticatedUserContext';

const DEVICE_STATUS_LABEL = {
  approved: 'Đã duyệt',
  pending: 'Chờ duyệt',
  revoked: 'Đã thu hồi',
};

const LOAD_ERROR_MESSAGE = 'Không tải được danh sách thiết bị và phiên.';
const ACTION_ERROR_MESSAGE = 'Không thể thực hiện thao tác. Vui lòng thử lại.';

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

const Devices = ({ api = devicesApi }) => {
  const {
    deviceId: currentDeviceId,
    logout,
    sessionId: currentSessionId,
  } = useContext(AuthenticatedUserContext);
  const [devices, setDevices] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [busyKey, setBusyKey] = useState(null);
  const [errorMessage, setErrorMessage] = useState('');

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage('');

    try {
      const [devicesRes, sessionsRes] = await Promise.all([
        api.listDevices(),
        api.listSessions(),
      ]);

      setDevices(extractList(devicesRes));
      setSessions(extractList(sessionsRes));
    } catch (error) {
      setErrorMessage(LOAD_ERROR_MESSAGE);
    } finally {
      setIsLoading(false);
    }
  }, [api]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleRevokeDevice = useCallback(
    async (device) => {
      const key = `device-${device.id}`;
      setBusyKey(key);
      setErrorMessage('');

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
                  const isBusy = busyKey === `device-${device.id}`;
                  const label = device.displayName || shortId(device.id);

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
                      </View>
                      {device.status !== 'revoked' ? (
                        <TouchableOpacity
                          accessibilityLabel={`Thu hồi thiết bị ${label}`}
                          accessibilityRole="button"
                          disabled={isBusy}
                          onPress={() => handleRevokeDevice(device)}
                          style={styles.revokeButton}
                        >
                          {isBusy ? (
                            <ActivityIndicator color={colors.red} size="small" />
                          ) : (
                            <Text style={styles.revokeLabel}>Thu hồi</Text>
                          )}
                        </TouchableOpacity>
                      ) : null}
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
  card: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    marginBottom: spacing.md,
    marginHorizontal: layout.pageInset,
    overflow: 'hidden',
  },
  container: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  content: {
    paddingBottom: spacing.lg,
    paddingTop: layout.pageTopInset,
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
  loading: {
    marginTop: spacing.lg,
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
});

Devices.propTypes = {
  api: PropTypes.object,
};

export default Devices;
