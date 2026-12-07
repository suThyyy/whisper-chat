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

import { adminApi } from '../api/adminApi';
import AppTextInput from '../components/AppTextInput';
import { colors, layout, spacing } from '../config/constants';
import { AuthenticatedUserContext } from '../contexts/AuthenticatedUserContext';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const formatTime = (value) => {
  if (!Number.isFinite(value)) {
    return '';
  }

  const ms = value < 1e11 ? value * 1000 : value;

  return new Date(ms).toLocaleString();
};

const Admin = ({ api = adminApi, reauthenticate: injectedReauth }) => {
  const { reauthenticate: contextReauth, user } = useContext(AuthenticatedUserContext);
  const runReauth = injectedReauth || contextReauth;
  const isAdmin = user?.globalRole === 'admin';

  const [events, setEvents] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [isLoading, setIsLoading] = useState(isAdmin);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [targetUserId, setTargetUserId] = useState('');
  const [reason, setReason] = useState('');
  const [showReauth, setShowReauth] = useState(false);
  const [reauthPassword, setReauthPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  const loadAudit = useCallback(
    async (cursor = null) => {
      if (!isAdmin) {
        return;
      }

      if (cursor) {
        setIsLoadingMore(true);
      } else {
        setIsLoading(true);
      }

      setErrorMessage('');

      try {
        const response = await api.listAuditEvents(cursor ? { cursor } : {});
        const items = Array.isArray(response?.data?.items) ? response.data.items : [];
        const next = response?.data?.nextCursor ?? null;

        setEvents((prev) => (cursor ? [...prev, ...items] : items));
        setNextCursor(next);
      } catch (error) {
        setErrorMessage(
          error?.status === 403
            ? 'Không có quyền xem nhật ký quản trị.'
            : 'Không tải được nhật ký kiểm tra.'
        );
      } finally {
        setIsLoading(false);
        setIsLoadingMore(false);
      }
    },
    [api, isAdmin]
  );

  useEffect(() => {
    if (isAdmin) {
      loadAudit();
    }
  }, [isAdmin, loadAudit]);

  const handleOpenReauth = () => {
    setErrorMessage('');
    setSuccessMessage('');

    const trimmedId = targetUserId.trim();
    const trimmedReason = reason.trim();

    if (!UUID_PATTERN.test(trimmedId)) {
      setErrorMessage('User ID phải là UUID hợp lệ.');
      return;
    }

    if (trimmedReason.length < 3 || trimmedReason.length > 300) {
      setErrorMessage('Lý do khóa phải từ 3 đến 300 ký tự.');
      return;
    }

    setReauthPassword('');
    setShowReauth(true);
  };

  const handleConfirmDisable = async () => {
    if (submitting) {
      return;
    }

    if (!reauthPassword) {
      setErrorMessage('Vui lòng nhập lại mật khẩu để xác nhận.');
      return;
    }

    setSubmitting(true);
    setErrorMessage('');
    setSuccessMessage('');

    const passwordCopy = reauthPassword;
    setReauthPassword('');

    try {
      const reauthResult = await runReauth(passwordCopy);

      await api.disableUser({
        reason: reason.trim(),
        reauthToken: reauthResult.reauthToken,
        userId: targetUserId.trim(),
      });

      setShowReauth(false);
      setTargetUserId('');
      setReason('');
      setSuccessMessage('Đã khóa tài khoản thành công.');
      await loadAudit();
    } catch (error) {
      if (error?.status === 401) {
        setErrorMessage('Mật khẩu xác nhận không đúng.');
      } else if (error?.status === 403) {
        setErrorMessage('Không có quyền khóa tài khoản này.');
      } else {
        setErrorMessage('Không thể khóa tài khoản. Vui lòng thử lại.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const renderAuditContent = () => {
    if (isLoading) {
      return <ActivityIndicator color={colors.teal} style={styles.loading} />;
    }

    if (events.length === 0) {
      return <Text style={styles.emptyText}>Chưa có sự kiện audit nào.</Text>;
    }

    return events.map((event) => (
      <View key={event.id} style={styles.auditRow}>
        <Text style={styles.auditAction}>
          {event.action} · {event.outcome}
        </Text>
        {event.actorUserId ? (
          <Text style={styles.auditMeta}>Actor: {event.actorUserId}</Text>
        ) : null}
        {event.targetType || event.targetId ? (
          <Text style={styles.auditMeta}>
            Target: {event.targetType || '-'} / {event.targetId || '-'}
          </Text>
        ) : null}
        <Text style={styles.auditMeta}>
          {formatTime(event.createdAt)} · Req: {event.requestId}
        </Text>
      </View>
    ));
  };

  if (!isAdmin) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.deniedBox}>
          <Text style={styles.deniedText}>Bạn không có quyền truy cập khu vực quản trị.</Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        {errorMessage ? (
          <Text accessibilityRole="alert" style={styles.errorText}>
            {errorMessage}
          </Text>
        ) : null}

        {successMessage ? <Text style={styles.successText}>{successMessage}</Text> : null}

        <Text style={styles.sectionTitle}>Khóa tài khoản người dùng</Text>
        <View style={styles.card}>
          <AppTextInput
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={setTargetUserId}
            placeholder="Nhập User ID (UUID)"
            style={styles.input}
            value={targetUserId}
          />
          <AppTextInput
            onChangeText={setReason}
            placeholder="Nhập lý do khóa (tối thiểu 3 ký tự)"
            style={styles.input}
            value={reason}
          />

          {!showReauth ? (
            <TouchableOpacity
              accessibilityLabel="Khóa người dùng"
              accessibilityRole="button"
              onPress={handleOpenReauth}
              style={styles.dangerButton}
            >
              <Text style={styles.buttonLabel}>Khóa người dùng</Text>
            </TouchableOpacity>
          ) : (
            <View style={styles.reauthBox}>
              <Text style={styles.reauthTitle}>Xác thực lại (Reauth)</Text>
              <Text style={styles.reauthHint}>
                Nhập lại mật khẩu tài khoản quản trị để xác nhận khóa người dùng.
              </Text>
              <AppTextInput
                autoCapitalize="none"
                autoCorrect={false}
                onChangeText={setReauthPassword}
                placeholder="Nhập lại mật khẩu để xác nhận"
                secureTextEntry
                style={styles.input}
                value={reauthPassword}
              />
              <View style={styles.reauthActions}>
                <TouchableOpacity
                  accessibilityLabel="Xác nhận khóa"
                  accessibilityRole="button"
                  disabled={submitting}
                  onPress={handleConfirmDisable}
                  style={styles.dangerButton}
                >
                  {submitting ? (
                    <ActivityIndicator color="white" size="small" />
                  ) : (
                    <Text style={styles.buttonLabel}>Xác nhận khóa</Text>
                  )}
                </TouchableOpacity>
                <TouchableOpacity
                  accessibilityLabel="Hủy xác nhận"
                  accessibilityRole="button"
                  disabled={submitting}
                  onPress={() => {
                    setShowReauth(false);
                    setReauthPassword('');
                  }}
                  style={styles.cancelButton}
                >
                  <Text style={styles.cancelLabel}>Hủy</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}
        </View>

        <View style={styles.auditHeader}>
          <Text style={styles.sectionTitle}>Nhật ký kiểm tra (Audit Log)</Text>
          <TouchableOpacity
            accessibilityLabel="Làm mới nhật ký"
            accessibilityRole="button"
            disabled={isLoading}
            onPress={() => loadAudit()}
            style={styles.refreshButton}
          >
            <Text style={styles.refreshLabel}>Làm mới</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.card}>
          {renderAuditContent()}

          {nextCursor ? (
            <TouchableOpacity
              accessibilityLabel="Tải thêm nhật ký"
              accessibilityRole="button"
              disabled={isLoadingMore}
              onPress={() => loadAudit(nextCursor)}
              style={styles.loadMoreButton}
            >
              {isLoadingMore ? (
                <ActivityIndicator color={colors.primary} size="small" />
              ) : (
                <Text style={styles.refreshLabel}>Tải thêm</Text>
              )}
            </TouchableOpacity>
          ) : null}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  auditAction: {
    color: '#0F172A',
    fontSize: 14,
    fontWeight: '600',
  },
  auditHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginRight: layout.pageInset,
  },
  auditMeta: {
    color: '#64748B',
    fontSize: 12,
    marginTop: 2,
  },
  auditRow: {
    borderBottomColor: '#E2E8F0',
    borderBottomWidth: 1,
    paddingVertical: spacing.sm,
  },
  buttonLabel: {
    color: 'white',
    fontSize: 15,
    fontWeight: '600',
  },
  cancelButton: {
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: spacing.xs,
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
    padding: spacing.md,
  },
  container: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  content: {
    paddingBottom: spacing.lg,
    paddingTop: layout.pageTopInset,
  },
  dangerButton: {
    alignItems: 'center',
    backgroundColor: colors.red,
    borderRadius: 10,
    height: 44,
    justifyContent: 'center',
  },
  deniedBox: {
    alignItems: 'center',
    flex: 1,
    justifyContent: 'center',
    padding: spacing.xl,
  },
  deniedText: {
    color: '#475569',
    fontSize: 16,
    textAlign: 'center',
  },
  emptyText: {
    color: '#64748B',
    fontSize: 14,
    paddingVertical: spacing.md,
    textAlign: 'center',
  },
  errorText: {
    color: colors.red,
    fontSize: 14,
    marginBottom: spacing.sm,
    marginHorizontal: layout.pageInset,
  },
  input: {
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
    fontSize: 14,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 10,
  },
  loadMoreButton: {
    alignItems: 'center',
    paddingVertical: spacing.sm,
  },
  loading: {
    marginVertical: spacing.md,
  },
  reauthActions: {
    marginTop: spacing.xxs,
  },
  reauthBox: {
    backgroundColor: '#FFF7ED',
    borderRadius: 10,
    marginTop: spacing.xs,
    padding: spacing.sm,
  },
  reauthHint: {
    color: '#475569',
    fontSize: 13,
    marginBottom: spacing.xs,
  },
  reauthTitle: {
    color: '#9A3412',
    fontSize: 15,
    fontWeight: 'bold',
    marginBottom: 4,
  },
  refreshButton: {
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.xxs,
  },
  refreshLabel: {
    color: colors.primary,
    fontSize: 14,
    fontWeight: '600',
  },
  sectionTitle: {
    color: '#334155',
    fontSize: 16,
    fontWeight: 'bold',
    marginBottom: spacing.xs,
    marginHorizontal: layout.pageInset,
    marginTop: spacing.sm,
  },
  successText: {
    color: '#15803D',
    fontSize: 14,
    marginBottom: spacing.sm,
    marginHorizontal: layout.pageInset,
  },
});

Admin.propTypes = {
  api: PropTypes.object,
  reauthenticate: PropTypes.func,
};

export default Admin;
