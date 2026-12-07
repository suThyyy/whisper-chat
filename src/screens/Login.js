import PropTypes from 'prop-types';
import React, { useState, useContext } from 'react';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  Text,
  View,
  Image,
  Alert,
  Platform,
  StatusBar,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  KeyboardAvoidingView,
} from 'react-native';

import backImage from '../assets/background.png';
import { colors, spacing } from '../config/constants';
import AppTextInput from '../components/AppTextInput';
import { AuthenticatedUserContext } from '../contexts/AuthenticatedUserContext';
import {
  PENDING_TITLE,
  PENDING_MESSAGE,
  describeAuthError,
  validateLoginInput,
} from '../platform/security/authInput';

export default function Login({ navigation }) {
  const { dismissPending, login, pending } = useContext(AuthenticatedUserContext);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const onHandleLogin = async () => {
    if (submitting) {
      return;
    }

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      Alert.alert('Thiếu thông tin', 'Vui lòng nhập đầy đủ email và mật khẩu.');
      return;
    }

    const invalid = validateLoginInput({ email: trimmedEmail, password });
    if (invalid) {
      Alert.alert('Đăng nhập thất bại', invalid);
      return;
    }

    setSubmitting(true);
    try {
      await login({ email: trimmedEmail, password });
    } catch (error) {
      Alert.alert('Đăng nhập thất bại', describeAuthError(error, 'login'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <View style={styles.container}>
      <Image source={backImage} style={styles.backImage} />
      <View style={styles.whiteSheet}>
        <SafeAreaView edges={['bottom']} style={styles.form}>
          <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            style={styles.keyboardView}
          >
            <ScrollView
              contentContainerStyle={styles.scrollContent}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              <Text style={styles.title}>Đăng nhập</Text>
              {pending ? (
                <View style={styles.notice} accessibilityRole="alert">
                  <Text style={styles.noticeTitle}>{PENDING_TITLE}</Text>
                  <Text style={styles.noticeText}>{PENDING_MESSAGE}</Text>
                  {pending.comparisonCode ? (
                    <View style={styles.codeBox}>
                      <Text style={styles.codeLabel}>Mã đối chiếu thiết bị (30 chữ số):</Text>
                      <Text style={styles.codeText} testID="pending-comparison-code">
                        {pending.comparisonCode}
                      </Text>
                    </View>
                  ) : null}
                  <View style={styles.pendingActions}>
                    <TouchableOpacity
                      accessibilityLabel="Thử đăng nhập lại"
                      accessibilityRole="button"
                      disabled={submitting}
                      onPress={onHandleLogin}
                      style={styles.retryButton}
                    >
                      <Text style={styles.retryLabel}>Thử đăng nhập lại</Text>
                    </TouchableOpacity>
                    {typeof dismissPending === 'function' ? (
                      <TouchableOpacity
                        accessibilityLabel="Đóng thông báo chờ duyệt"
                        accessibilityRole="button"
                        disabled={submitting}
                        onPress={dismissPending}
                        style={styles.dismissButton}
                      >
                        <Text style={styles.dismissLabel}>Đóng</Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                </View>
              ) : null}
              <AppTextInput
                style={styles.input}
                placeholder="Nhập email"
                autoCapitalize="none"
                keyboardType="email-address"
                textContentType="emailAddress"
                autoFocus
                value={email}
                onChangeText={setEmail}
              />
              <AppTextInput
                style={styles.input}
                placeholder="Nhập mật khẩu"
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                textContentType="password"
                value={password}
                onChangeText={setPassword}
              />
              <TouchableOpacity style={styles.button} onPress={onHandleLogin} disabled={submitting}>
                <Text style={styles.buttonLabel}>Đăng nhập</Text>
              </TouchableOpacity>
              <View style={styles.footerRow}>
                <Text style={styles.footerText}>Chưa có tài khoản? </Text>
                <TouchableOpacity onPress={() => navigation.navigate('SignUp')}>
                  <Text style={styles.footerLink}>Đăng ký</Text>
                </TouchableOpacity>
              </View>
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </View>
      <StatusBar barStyle="light-content" />
    </View>
  );
}
const styles = StyleSheet.create({
  backImage: {
    height: 340,
    position: 'absolute',
    resizeMode: 'cover',
    top: 0,
    width: '100%',
  },
  button: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: 10,
    height: 58,
    justifyContent: 'center',
    marginTop: spacing.sm,
  },
  buttonLabel: {
    color: '#fff',
    fontSize: 18,
    fontWeight: 'bold',
  },
  codeBox: {
    backgroundColor: '#FFFFFF',
    borderColor: '#FDBA74',
    borderRadius: 8,
    borderWidth: 1,
    marginTop: spacing.xs,
    padding: spacing.xs,
  },
  codeLabel: {
    color: '#9A3412',
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 4,
  },
  codeText: {
    color: '#0F172A',
    fontFamily: 'monospace',
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: 1,
    textAlign: 'center',
  },
  container: {
    backgroundColor: '#fff',
    flex: 1,
  },
  dismissButton: {
    justifyContent: 'center',
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  dismissLabel: {
    color: '#64748B',
    fontSize: 13,
    fontWeight: '600',
  },
  footerLink: {
    color: colors.pink,
    fontSize: 14,
    fontWeight: '600',
  },
  footerRow: {
    alignItems: 'center',
    alignSelf: 'center',
    flexDirection: 'row',
    marginTop: spacing.lg,
  },
  footerText: {
    color: 'gray',
    fontSize: 14,
    fontWeight: '600',
  },
  form: {
    flex: 1,
    marginHorizontal: spacing.xl,
  },
  input: {
    backgroundColor: '#F6F7FB',
    borderRadius: 10,
    fontSize: 16,
    height: 58,
    marginBottom: spacing.sm,
    padding: 12,
  },
  keyboardView: {
    flex: 1,
  },
  notice: {
    backgroundColor: '#FFF4E5',
    borderRadius: 10,
    marginBottom: spacing.sm,
    padding: spacing.sm,
  },
  noticeText: {
    color: '#444',
    fontSize: 14,
  },
  noticeTitle: {
    color: 'black',
    fontSize: 16,
    fontWeight: 'bold',
    marginBottom: spacing.xxs,
  },
  pendingActions: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: spacing.xs,
  },
  retryButton: {
    backgroundColor: colors.teal,
    borderRadius: 8,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  retryLabel: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingVertical: spacing.lg,
  },
  title: {
    alignSelf: 'center',
    color: 'black',
    fontSize: 36,
    fontWeight: 'bold',
    marginBottom: spacing.lg,
  },
  whiteSheet: {
    backgroundColor: '#fff',
    borderTopLeftRadius: 60,
    flex: 1,
    marginTop: 150,
    overflow: 'hidden',
    width: '100%',
  },
});

Login.propTypes = {
  navigation: PropTypes.object.isRequired,
};
