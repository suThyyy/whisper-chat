import { SafeAreaView } from 'react-native-safe-area-context';
import React, { useState, useContext, useCallback } from 'react';
import {
  Text,
  View,
  Alert,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';

import Cell from '../components/Cell';
import AppTextInput from '../components/AppTextInput';
import { colors, layout, spacing } from '../config/constants';
import { AuthenticatedUserContext } from '../contexts/AuthenticatedUserContext';
import {
  PASSWORD_MAX_LENGTH,
  describeAccountError,
  validateDeleteAccountInput,
  DELETE_ACCOUNT_CONFIRMATION,
  validatePasswordChangeInput,
} from '../platform/security/authInput';

const Account = () => {
  const { changePassword, deleteAccount, logout } = useContext(AuthenticatedUserContext);
  const [activeAction, setActiveAction] = useState(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showDeleteForm, setShowDeleteForm] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  const onSignOut = useCallback(async () => {
    try {
      setActiveAction('logout');
      await logout();
    } catch (error) {
      Alert.alert('Đăng xuất thất bại', error?.message || 'Không thể đăng xuất. Vui lòng thử lại.');
    } finally {
      setActiveAction(null);
    }
  }, [logout]);

  const onChangePassword = useCallback(async () => {
    if (activeAction) {
      return;
    }

    setErrorMessage('');
    setSuccessMessage('');

    const validationError = validatePasswordChangeInput({
      confirmPassword,
      currentPassword,
      newPassword,
    });

    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    const currentCopy = currentPassword;
    const nextCopy = newPassword;

    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setActiveAction('password');

    try {
      await changePassword({ currentPassword: currentCopy, newPassword: nextCopy });
      setSuccessMessage('Đã đổi mật khẩu. Các phiên trên thiết bị khác đã được thu hồi.');
    } catch (error) {
      setErrorMessage(describeAccountError(error));
    } finally {
      setActiveAction(null);
    }
  }, [activeAction, changePassword, confirmPassword, currentPassword, newPassword]);

  const onConfirmDelete = useCallback(async () => {
    if (activeAction) {
      return;
    }

    setErrorMessage('');
    setSuccessMessage('');

    const validationError = validateDeleteAccountInput({
      confirmation: deleteConfirmText,
      password: deletePassword,
    });

    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    const passwordCopy = deletePassword;
    const confirmationCopy = deleteConfirmText.trim();

    setDeletePassword('');
    setActiveAction('delete');

    try {
      await deleteAccount({ confirmation: confirmationCopy, password: passwordCopy });
    } catch (error) {
      setErrorMessage(describeAccountError(error));
    } finally {
      setActiveAction(null);
    }
  }, [activeAction, deleteAccount, deleteConfirmText, deletePassword]);

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        {errorMessage ? (
          <Text accessibilityRole="alert" style={styles.errorText}>
            {errorMessage}
          </Text>
        ) : null}

        {successMessage ? <Text style={styles.successText}>{successMessage}</Text> : null}

        <View style={styles.card}>
          <Cell
            title="Đăng xuất"
            subtitle={activeAction === 'logout' ? 'Đang đăng xuất...' : 'Đăng xuất khỏi thiết bị này'}
            icon="log-out-outline"
            tintColor={colors.grey}
            accessibilityHint="Hiển thị xác nhận trước khi đăng xuất"
            onPress={() => {
              if (activeAction) {
                return;
              }

              Alert.alert(
                'Đăng xuất?',
                'Bạn sẽ cần đăng nhập lại để truy cập các cuộc trò chuyện.',
                [
                  {
                    text: 'Đăng xuất',
                    onPress: onSignOut,
                  },
                  {
                    text: 'Hủy',
                    style: 'cancel',
                  },
                ],
                { cancelable: true }
              );
            }}
            showForwardIcon={false}
          />
        </View>

        <Text style={styles.sectionTitle}>Đổi mật khẩu</Text>
        <View style={styles.formCard}>
          <AppTextInput
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={PASSWORD_MAX_LENGTH}
            onChangeText={setCurrentPassword}
            placeholder="Mật khẩu hiện tại"
            secureTextEntry
            style={styles.input}
            value={currentPassword}
          />
          <AppTextInput
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={PASSWORD_MAX_LENGTH}
            onChangeText={setNewPassword}
            placeholder="Mật khẩu mới (12-128 ký tự)"
            secureTextEntry
            style={styles.input}
            value={newPassword}
          />
          <AppTextInput
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={PASSWORD_MAX_LENGTH}
            onChangeText={setConfirmPassword}
            placeholder="Nhập lại mật khẩu mới"
            secureTextEntry
            style={styles.input}
            value={confirmPassword}
          />
          <TouchableOpacity
            accessibilityLabel="Cập nhật mật khẩu"
            accessibilityRole="button"
            disabled={Boolean(activeAction)}
            onPress={onChangePassword}
            style={styles.primaryButton}
          >
            {activeAction === 'password' ? (
              <ActivityIndicator color="white" size="small" />
            ) : (
              <Text style={styles.buttonLabel}>Đổi mật khẩu</Text>
            )}
          </TouchableOpacity>
        </View>

        <Text style={styles.sectionTitle}>Xóa tài khoản</Text>
        <View style={styles.card}>
          <Cell
            title="Xóa tài khoản của tôi"
            subtitle="Xóa vĩnh viễn tài khoản, khóa thiết bị, token và outbox cục bộ"
            icon="trash-outline"
            tintColor={colors.red}
            accessibilityHint="Mở biểu mẫu xác nhận xóa tài khoản"
            onPress={() => {
              if (activeAction) {
                return;
              }

              setErrorMessage('');
              setSuccessMessage('');
              setShowDeleteForm((prev) => !prev);
            }}
            showForwardIcon={false}
          />

          {showDeleteForm ? (
            <View style={styles.dangerBox}>
              <Text style={styles.dangerText}>
                Hành động này không thể hoàn tác. Nếu bạn đang là chủ nhóm, hãy chuyển quyền sở hữu
                hoặc giải tán nhóm trước khi xóa tài khoản.
              </Text>
              <AppTextInput
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={PASSWORD_MAX_LENGTH}
                onChangeText={setDeletePassword}
                placeholder="Nhập lại mật khẩu để xác nhận xóa"
                secureTextEntry
                style={styles.input}
                value={deletePassword}
              />
              <AppTextInput
                autoCapitalize="characters"
                autoCorrect={false}
                onChangeText={setDeleteConfirmText}
                placeholder={`Nhập ${DELETE_ACCOUNT_CONFIRMATION} để xác nhận`}
                style={styles.input}
                value={deleteConfirmText}
              />
              <TouchableOpacity
                accessibilityLabel="Xác nhận xóa tài khoản"
                accessibilityRole="button"
                disabled={Boolean(activeAction)}
                onPress={onConfirmDelete}
                style={styles.dangerButton}
              >
                {activeAction === 'delete' ? (
                  <ActivityIndicator color="white" size="small" />
                ) : (
                  <Text style={styles.buttonLabel}>Xác nhận xóa tài khoản</Text>
                )}
              </TouchableOpacity>
            </View>
          ) : null}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  buttonLabel: {
    color: 'white',
    fontSize: 15,
    fontWeight: '600',
  },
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
  dangerBox: {
    backgroundColor: '#FFF1F2',
    borderTopColor: '#FECDD3',
    borderTopWidth: 1,
    padding: spacing.md,
  },
  dangerButton: {
    alignItems: 'center',
    backgroundColor: colors.red,
    borderRadius: 10,
    height: 44,
    justifyContent: 'center',
  },
  dangerText: {
    color: '#9F1239',
    fontSize: 13,
    lineHeight: 18,
    marginBottom: spacing.sm,
  },
  errorText: {
    color: colors.red,
    fontSize: 14,
    marginBottom: spacing.sm,
  },
  formCard: {
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    marginBottom: spacing.md,
    padding: spacing.md,
  },
  input: {
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
    color: '#0F172A',
    fontSize: 14,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 10,
  },
  primaryButton: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: 10,
    height: 44,
    justifyContent: 'center',
  },
  sectionTitle: {
    color: '#334155',
    fontSize: 16,
    fontWeight: 'bold',
    marginBottom: spacing.xs,
    marginTop: spacing.sm,
  },
  successText: {
    color: '#15803D',
    fontSize: 14,
    marginBottom: spacing.sm,
  },
});

export default Account;
