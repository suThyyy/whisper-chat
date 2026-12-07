import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { usePreventScreenCapture } from 'expo-screen-capture';
import { render, screen } from '@testing-library/react-native';

import { App, RootNavigator } from '../../src/App';
import { QA_BANNER_TEXT } from '../../src/components/QaBanner';
import { BiometricLockContext } from '../../src/contexts/BiometricLockContext';
import { AuthenticatedUserContext } from '../../src/contexts/AuthenticatedUserContext';

const withReleaseSigning = require('../../plugins/withReleaseSigning');
const withAndroidHardening = require('../../plugins/withAndroidHardening');
const appConfigModule = require('../../app.config');

/* eslint-disable global-require */
jest.mock('expo-secure-store', () => require('./auth-gateway').createMemorySecureStore());
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');

  return { SafeAreaView: View };
});

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));

jest.mock('expo-device', () => ({
  isDevice: true,
  isRootedExperimentalAsync: jest.fn(async () => false),
}));

jest.mock('expo-screen-capture', () => ({
  usePreventScreenCapture: jest.fn(),
}));

jest.mock('expo-notifications', () => ({
  AndroidImportance: { DEFAULT: 3 },
  getExpoPushTokenAsync: jest.fn(),
  getPermissionsAsync: jest.fn(async () => ({ granted: false })),
  requestPermissionsAsync: jest.fn(async () => ({ granted: false })),
  setNotificationChannelAsync: jest.fn(),
  setNotificationHandler: jest.fn(),
}));

jest.mock('react-native-emoji-modal', () => () => null);
jest.mock('../../src/screens/Chat', () => () => null);
jest.mock('../../src/screens/Chats', () => () => null);
jest.mock('../../src/screens/ChatInfo', () => () => null);
jest.mock('../../src/screens/Group', () => () => null);

jest.mock('react-native-popup-menu', () => ({
  Menu: ({ children }) => children,
  MenuOption: () => null,
  MenuOptions: ({ children }) => children,
  MenuProvider: ({ children }) => children,
  MenuTrigger: ({ children }) => children,
}));

jest.mock('@react-navigation/native', () => ({
  NavigationContainer: ({ children }) => children,
  useFocusEffect: jest.fn(),
  useNavigation: () => ({ navigate: jest.fn() }),
}));

/* eslint-disable react/prop-types */
jest.mock('@react-navigation/stack', () => ({
  createStackNavigator: () => ({
    Navigator: ({ children }) => children,
    Screen: ({ name }) => {
      const { Text } = require('react-native');

      return <Text>{`SCREEN:${name}`}</Text>;
    },
  }),
}));

jest.mock('@react-navigation/bottom-tabs', () => ({
  createBottomTabNavigator: () => ({
    Navigator: ({ children }) => children,
    Screen: () => null,
  }),
}));
/* eslint-enable react/prop-types */

jest.mock('expo-constants', () => ({
  appOwnership: 'standalone',
  executionEnvironment: 'bare',
}));

jest.mock('../../src/services/notificationService', () => ({
  configureNotifications: jest.fn(),
}));
/* eslint-enable global-require */

const SAMPLE_BUILD_GRADLE = `
android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            signingConfig signingConfigs.debug
            minifyEnabled enableMinifyInReleaseBuilds
        }
    }
}
`;

describe('P4 QA capture gate, permissions, and release signing plugins', () => {
  const originalQaEnv = process.env.EXPO_PUBLIC_QA_CAPTURE;

  afterEach(() => {
    if (originalQaEnv === undefined) {
      delete process.env.EXPO_PUBLIC_QA_CAPTURE;
    } else {
      process.env.EXPO_PUBLIC_QA_CAPTURE = originalQaEnv;
    }
    jest.clearAllMocks();
  });

  it('keeps screen capture prevention ON and QA banner OFF when EXPO_PUBLIC_QA_CAPTURE is unset', () => {
    delete process.env.EXPO_PUBLIC_QA_CAPTURE;

    render(<App />);

    expect(usePreventScreenCapture).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('qa-build-banner')).toBeNull();
    expect(screen.queryByText(QA_BANNER_TEXT)).toBeNull();
  });

  it('keeps debuggable=false in release build.gradle when EXPO_PUBLIC_QA_CAPTURE is unset', () => {
    delete process.env.EXPO_PUBLIC_QA_CAPTURE;

    expect(withAndroidHardening.isQaCaptureEnabled({})).toBe(false);
    expect(withAndroidHardening.isQaCaptureEnabled({ EXPO_PUBLIC_QA_CAPTURE: '0' })).toBe(false);

    const gradle = withAndroidHardening.applyQaDebuggableGradle(SAMPLE_BUILD_GRADLE, {});
    expect(gradle).not.toMatch(/debuggable\s+true/);
  });

  it('disables screen capture guard, shows QA banner, and enables debuggable only when EXPO_PUBLIC_QA_CAPTURE=1', () => {
    process.env.EXPO_PUBLIC_QA_CAPTURE = '1';

    render(<App />);
    expect(usePreventScreenCapture).not.toHaveBeenCalled();

    render(
      <AuthenticatedUserContext.Provider value={{ sessionId: null, status: 'anonymous', user: null }}>
        <BiometricLockContext.Provider value={{ covered: false, locked: false }}>
          <RootNavigator />
        </BiometricLockContext.Provider>
      </AuthenticatedUserContext.Provider>
    );

    expect(screen.getByTestId('qa-build-banner')).toBeTruthy();
    expect(screen.getByText(QA_BANNER_TEXT)).toBeTruthy();

    expect(withAndroidHardening.isQaCaptureEnabled({ EXPO_PUBLIC_QA_CAPTURE: '1' })).toBe(true);
    const gradle = withAndroidHardening.applyQaDebuggableGradle(SAMPLE_BUILD_GRADLE, {
      EXPO_PUBLIC_QA_CAPTURE: '1',
    });
    expect(gradle).toMatch(/release\s*\{\s*\n\s*debuggable true/);
  });

  it('fails closed when WHISPERCHAT_KEYSTORE_PROPERTIES points to a missing file', () => {
    const missingFile = path.join(os.tmpdir(), `missing-ks-${Date.now()}.properties`);
    expect(() => withReleaseSigning.validateReleaseSigningProperties(missingFile)).toThrow(
      /missing file/i
    );
  });

  it('validates properties + storeFile and injects release signing Gradle block', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-signing-test-'));
    try {
      const jksPath = path.join(tmpDir, 'test-release.jks');
      const propsPath = path.join(tmpDir, 'test-release.properties');
      fs.writeFileSync(jksPath, 'dummy-keystore', 'utf8');
      fs.writeFileSync(
        propsPath,
        [
          `storeFile=${jksPath.replace(/\\/g, '/')}`,
          'storePassword=test-pass',
          'keyAlias=whisperchat-release',
          'keyPassword=test-pass',
        ].join('\n'),
        'utf8'
      );

      const validated = withReleaseSigning.validateReleaseSigningProperties(propsPath);
      expect(validated.keyAlias).toBe('whisperchat-release');

      const gradle = withReleaseSigning.applyReleaseSigningGradle(SAMPLE_BUILD_GRADLE);
      expect(gradle).toContain('WHISPERCHAT_KEYSTORE_PROPERTIES');
      expect(gradle).toContain('throw new GradleException');
      expect(gradle).toContain('signingConfigs.release');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks SYSTEM_ALERT_WINDOW and RECORD_AUDIO and registers expo-camera without mic in app.config.js', () => {
    const expoConfig = (appConfigModule.default || appConfigModule).expo;

    expect(expoConfig.android.blockedPermissions).toEqual(
      expect.arrayContaining([
        'android.permission.SYSTEM_ALERT_WINDOW',
        'android.permission.RECORD_AUDIO',
      ])
    );

    const cameraPlugin = expoConfig.plugins.find(
      (entry) => Array.isArray(entry) && entry[0] === 'expo-camera'
    );
    expect(cameraPlugin).toBeTruthy();
    expect(cameraPlugin[1].microphonePermission).toBe(false);
    expect(cameraPlugin[1].recordAudioAndroid).toBe(false);
    expect(typeof cameraPlugin[1].cameraPermission).toBe('string');
    expect(cameraPlugin[1].cameraPermission.length).toBeGreaterThan(0);

    expect(expoConfig.plugins).toContain('./plugins/withReleaseSigning');
  });
});
