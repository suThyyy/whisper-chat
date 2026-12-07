import PropTypes from 'prop-types';
import React, { useState, useContext } from 'react';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  Text,
  View,
  Image,
  Alert,
  StatusBar,
  StyleSheet,
  TouchableOpacity,
} from 'react-native';

import backImage from '../assets/background.png';
import { colors, spacing } from '../config/constants';
import AppTextInput from '../components/AppTextInput';
import { AuthenticatedUserContext } from '../contexts/AuthenticatedUserContext';
import {
  EMAIL_MAX_LENGTH,
  describeAuthError,
  validateSignUpInput,
  PASSWORD_MAX_LENGTH,
  DISPLAY_NAME_MAX_LENGTH,
} from '../platform/security/authInput';

export default function SignUp({ navigation }) {
  const { register } = useContext(AuthenticatedUserContext);
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const onHandleSignup = async () => {
    if (submitting) {
      return;
    }

    const trimmedEmail = email.trim();
    const trimmedUsername = username.trim();

    if (!trimmedUsername || !trimmedEmail || !password) {
      Alert.alert('Missing details', 'Please enter your name, email, and password.');
      return;
    }

    const invalid = validateSignUpInput({
      displayName: trimmedUsername,
      email: trimmedEmail,
      password,
    });
    if (invalid) {
      Alert.alert('Signup failed', invalid);
      return;
    }

    setSubmitting(true);
    try {
      await register({ displayName: trimmedUsername, email: trimmedEmail, password });
    } catch (error) {
      Alert.alert('Signup failed', describeAuthError(error, 'register'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <View style={styles.container}>
      <Image source={backImage} style={styles.backImage} />
      <View style={styles.whiteSheet} />
      <SafeAreaView style={styles.form}>
        <Text style={styles.title}>Sign Up</Text>
        <AppTextInput
          style={styles.input}
          placeholder="Enter name"
          autoCapitalize="none"
          keyboardType="name-phone-pad"
          textContentType="name"
          autoFocus
          maxLength={DISPLAY_NAME_MAX_LENGTH}
          value={username}
          onChangeText={setUsername}
        />
        <AppTextInput
          style={styles.input}
          placeholder="Enter email"
          autoCapitalize="none"
          keyboardType="email-address"
          textContentType="emailAddress"
          maxLength={EMAIL_MAX_LENGTH}
          value={email}
          onChangeText={setEmail}
        />
        <AppTextInput
          style={styles.input}
          placeholder="Enter password (12-128 characters)"
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          textContentType="newPassword"
          maxLength={PASSWORD_MAX_LENGTH}
          value={password}
          onChangeText={setPassword}
        />
        <TouchableOpacity style={styles.button} onPress={onHandleSignup} disabled={submitting}>
          <Text style={styles.buttonLabel}>Sign Up</Text>
        </TouchableOpacity>
        <View style={styles.footerRow}>
          <Text style={styles.footerText}>
            Already have an account?{' '}
          </Text>
          <TouchableOpacity onPress={() => navigation.navigate('Login')}>
            <Text style={styles.footerLink}>Log In</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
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
  container: {
    backgroundColor: '#fff',
    flex: 1,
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
    justifyContent: 'center',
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
    bottom: 0,
    height: '75%',
    position: 'absolute',
    width: '100%',
  },
});

SignUp.propTypes = {
  navigation: PropTypes.object,
};
