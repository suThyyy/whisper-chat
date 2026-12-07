import React from 'react';
import { Text, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

export const QA_BANNER_TEXT = 'QA BUILD - KHÔNG DÙNG DEMO';

export function isQaCaptureEnabled() {
  return process.env.EXPO_PUBLIC_QA_CAPTURE === '1';
}

export default function QaBanner() {
  if (!isQaCaptureEnabled()) {
    return null;
  }

  return (
    <SafeAreaView
      accessibilityRole="alert"
      edges={['top']}
      style={styles.banner}
      testID="qa-build-banner"
    >
      <Text style={styles.text}>{QA_BANNER_TEXT}</Text>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  banner: {
    alignItems: 'center',
    backgroundColor: '#B91C1C',
    justifyContent: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  text: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.4,
  },
});
