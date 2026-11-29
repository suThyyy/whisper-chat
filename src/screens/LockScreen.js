import PropTypes from 'prop-types';
import { Ionicons } from '@expo/vector-icons';
import { SafeAreaView } from 'react-native-safe-area-context';
import React, { useRef, useEffect, useContext, useCallback } from 'react';
import {
  Text,
  View,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';

import { colors, layout, spacing } from '../config/constants';
import { BIOMETRIC_ERROR } from '../platform/security/biometricGate';
import { BiometricLockContext } from '../contexts/BiometricLockContext';
import { AuthenticatedUserContext } from '../contexts/AuthenticatedUserContext';

const ERROR_MESSAGES = {
  [BIOMETRIC_ERROR.CANCELLED]:
    'Xác thực sinh trắc đã bị hủy. Vui lòng thử lại hoặc đăng xuất.',
  [BIOMETRIC_ERROR.FAILED]:
    'Xác thực sinh trắc không thành công. Vui lòng thử lại hoặc đăng xuất.',
  [BIOMETRIC_ERROR.UNAVAILABLE]:
    'Thiết bị chưa bật sinh trắc học. Không thể mở khóa ứng dụng.',
};

const LockScreen = ({
  autoPrompt = true,
  errorReason: injectedError,
  onLogout: injectedLogout,
  onUnlock: injectedUnlock,
}) => {
  const { authenticating, lastError, unlock } = useContext(BiometricLockContext);
  const { logout } = useContext(AuthenticatedUserContext);
  const promptedRef = useRef(false);

  const runUnlock = injectedUnlock || unlock;
  const runLogout = injectedLogout || logout;
  const activeError = injectedError !== undefined ? injectedError : lastError;

  const handleUnlock = useCallback(async () => {
    if (typeof runUnlock === 'function') {
      await runUnlock();
    }
  }, [runUnlock]);

  const handleLogout = useCallback(async () => {
    if (typeof runLogout === 'function') {
      await runLogout();
    }
  }, [runLogout]);

  useEffect(() => {
    if (!autoPrompt || promptedRef.current) {
      return;
    }

    promptedRef.current = true;
    handleUnlock();
  }, [autoPrompt, handleUnlock]);

  const errorMessage = activeError
    ? ERROR_MESSAGES[activeError] || ERROR_MESSAGES[BIOMETRIC_ERROR.FAILED]
    : '';

  return (
    <SafeAreaView style={styles.container} testID="lock-screen">
      <View style={styles.card}>
        <View style={styles.iconWrap}>
          <Ionicons name="lock-closed" size={36} color={colors.primary} />
        </View>

        <Text style={styles.title}>WhisperChat đã khóa</Text>
        <Text style={styles.subtitle}>
          Xác thực sinh trắc học để mở khóa và xem nội dung trò chuyện.
        </Text>

        {errorMessage ? (
          <Text accessibilityRole="alert" style={styles.errorText}>
            {errorMessage}
          </Text>
        ) : null}

        <TouchableOpacity
          accessibilityLabel="Mở khóa bằng sinh trắc"
          accessibilityRole="button"
          disabled={authenticating}
          onPress={handleUnlock}
          style={styles.primaryButton}
        >
          {authenticating ? (
            <ActivityIndicator color="white" />
          ) : (
            <Text style={styles.primaryLabel}>Mở khóa bằng sinh trắc</Text>
          )}
        </TouchableOpacity>

        <TouchableOpacity
          accessibilityLabel="Đăng xuất"
          accessibilityRole="button"
          disabled={authenticating}
          onPress={handleLogout}
          style={styles.logoutButton}
        >
          <Text style={styles.logoutLabel}>Đăng xuất</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  card: {
    alignItems: 'center',
    backgroundColor: 'white',
    borderRadius: layout.cardRadius,
    padding: spacing.xl,
    width: '100%',
  },
  container: {
    alignItems: 'center',
    backgroundColor: '#0F172A',
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: layout.pageInset,
  },
  errorText: {
    color: colors.red,
    fontSize: 14,
    marginBottom: spacing.md,
    textAlign: 'center',
  },
  iconWrap: {
    alignItems: 'center',
    backgroundColor: '#EBF5FF',
    borderRadius: 36,
    height: 72,
    justifyContent: 'center',
    marginBottom: spacing.md,
    width: 72,
  },
  logoutButton: {
    marginTop: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  logoutLabel: {
    color: colors.red,
    fontSize: 15,
    fontWeight: '600',
  },
  primaryButton: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: 10,
    height: 48,
    justifyContent: 'center',
    width: '100%',
  },
  primaryLabel: {
    color: 'white',
    fontSize: 16,
    fontWeight: '600',
  },
  subtitle: {
    color: '#475569',
    fontSize: 14,
    lineHeight: 20,
    marginBottom: spacing.md,
    textAlign: 'center',
  },
  title: {
    color: '#0F172A',
    fontSize: 22,
    fontWeight: 'bold',
    marginBottom: spacing.xs,
  },
});

LockScreen.propTypes = {
  autoPrompt: PropTypes.bool,
  errorReason: PropTypes.string,
  onLogout: PropTypes.func,
  onUnlock: PropTypes.func,
};

export default LockScreen;
