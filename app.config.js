import 'dotenv/config';
import fs from 'fs';
import process from 'process';

export default {
  expo: {
    name: 'WhisperChat',
    slug: 'whisperchat',
    version: '1.0.0',
    orientation: 'portrait',
    icon: 'src/assets/icon.png',
    userInterfaceStyle: 'light',
    entryPoint: './src/App.js',
    splash: {
      image: 'src/assets/splash.png',
      resizeMode: 'contain',
      backgroundColor: '#ffffff',
    },
    assetBundlePatterns: ['**/*'],
    ios: {
      supportsTablet: true,
    },
    android: {
      adaptiveIcon: {
        foregroundImage: 'src/assets/adaptive-icon.png',
        backgroundColor: '#ffffff',
      },
      package: 'com.whisperchat.app',
      blockedPermissions: [
        'android.permission.SYSTEM_ALERT_WINDOW',
        'android.permission.RECORD_AUDIO',
      ],
      ...(fs.existsSync('./google-services.json')
        ? { googleServicesFile: './google-services.json' }
        : {}),
    },
    web: {
      favicon: 'src/assets/favicon.png',
    },
    newArchEnabled: true,
    plugins: [
      'expo-font',
      'expo-notifications',
      'expo-video',
      'expo-secure-store',
      [
        'expo-camera',
        {
          cameraPermission:
            'Cho phép WhisperChat truy cập camera để quét mã QR Safety Number.',
          microphonePermission: false,
          recordAudioAndroid: false,
          barcodeScannerEnabled: true,
        },
      ],
      './plugins/withGradleArch',
      './plugins/withNetworkSecurity',
      './plugins/withAndroidHardening',
      './plugins/withReleaseSigning',
    ],
    extra: {
      apiKey: process.env.EXPO_PUBLIC_API_KEY,
      authDomain: process.env.EXPO_PUBLIC_AUTH_DOMAIN,
      projectId: process.env.EXPO_PUBLIC_PROJECT_ID,
      storageBucket: process.env.EXPO_PUBLIC_STORAGE_BUCKET,
      messagingSenderId: process.env.EXPO_PUBLIC_MESSAGING_SENDER_ID,
      appId: process.env.EXPO_PUBLIC_APP_ID,
      measurementId: process.env.EXPO_PUBLIC_MEASUREMENT_ID,
      eas: {
        projectId: process.env.EXPO_PUBLIC_EAS_PROJECT_ID,
      },
    },
  },
};
