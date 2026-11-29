import React from 'react';
import { Text, View } from 'react-native';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react-native';

import LockScreen from '../../src/screens/LockScreen';
import { BiometricLockContext } from '../../src/contexts/BiometricLockContext';
import { AuthenticatedUserContext } from '../../src/contexts/AuthenticatedUserContext';
import {
  BIOMETRIC_ERROR,
  LOCK_TIMEOUT_MS,
  createBiometricGate,
} from '../../src/platform/security/biometricGate';

jest.mock('react-native-safe-area-context', () => {
  // eslint-disable-next-line global-require
  const { View: RNView } = require('react-native');

  return { SafeAreaView: RNView };
});

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));

jest.mock('expo-local-authentication', () => ({
  authenticateAsync: jest.fn(),
  hasHardwareAsync: jest.fn(),
  isEnrolledAsync: jest.fn(),
}));

jest.setTimeout(30000);

const makeLocalAuth = ({
  hasHardware = true,
  isEnrolled = true,
  result = { error: 'user_cancel', success: false },
} = {}) => ({
  authenticateAsync: jest.fn(async () => result),
  hasHardwareAsync: jest.fn(async () => hasHardware),
  isEnrolledAsync: jest.fn(async () => isEnrolled),
});

const GateHarness = ({ gate, logout }) => {
  const [state, setState] = React.useState(() => gate.getState());

  React.useEffect(() => gate.subscribe(setState), [gate]);

  const lockValue = React.useMemo(
    () => ({
      authenticating: state.authenticating,
      covered: state.covered,
      lastError: state.lastError,
      lock: () => gate.lock(),
      locked: state.locked,
      unlock: () => gate.unlock(),
    }),
    [gate, state]
  );

  const authValue = React.useMemo(() => ({ logout }), [logout]);

  return (
    <AuthenticatedUserContext.Provider value={authValue}>
      <BiometricLockContext.Provider value={lockValue}>
        {state.locked ? (
          <LockScreen />
        ) : (
          <View testID="protected-content">
            <Text>Secret Chats</Text>
          </View>
        )}
        {state.covered ? <View testID="privacy-cover" /> : null}
      </BiometricLockContext.Provider>
    </AuthenticatedUserContext.Provider>
  );
};

describe('Biometric lock gate & LockScreen (S7)', () => {
  it('fails closed when biometric prompt is cancelled and allows logout', async () => {
    const localAuth = makeLocalAuth({ result: { error: 'user_cancel', success: false } });
    const gate = createBiometricGate({ initialLocked: true, localAuth });
    const logout = jest.fn(async () => {});

    render(<GateHarness gate={gate} logout={logout} />);

    await waitFor(() =>
      expect(
        screen.getByText('Xác thực sinh trắc đã bị hủy. Vui lòng thử lại hoặc đăng xuất.')
      ).toBeTruthy()
    );

    expect(gate.getState().locked).toBe(true);
    expect(gate.getState().lastError).toBe(BIOMETRIC_ERROR.CANCELLED);
    expect(screen.queryByTestId('protected-content')).toBeNull();
    expect(screen.queryByText('Secret Chats')).toBeNull();

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Đăng xuất'));
    });

    expect(logout).toHaveBeenCalledTimes(1);
  });

  it('fails closed when biometric hardware or enrollment is unavailable', async () => {
    const localAuth = makeLocalAuth({ hasHardware: true, isEnrolled: false });
    const gate = createBiometricGate({ initialLocked: true, localAuth });
    const logout = jest.fn(async () => {});

    render(<GateHarness gate={gate} logout={logout} />);

    await waitFor(() =>
      expect(
        screen.getByText('Thiết bị chưa bật sinh trắc học. Không thể mở khóa ứng dụng.')
      ).toBeTruthy()
    );

    expect(localAuth.authenticateAsync).not.toHaveBeenCalled();
    expect(gate.getState().locked).toBe(true);
    expect(screen.queryByText('Secret Chats')).toBeNull();
  });

  it('unlocks when biometric succeeds, covers immediately on background, and re-locks after >30s', async () => {
    let nowMs = 100000;
    const localAuth = makeLocalAuth({ result: { success: true } });
    const gate = createBiometricGate({
      initialLocked: true,
      localAuth,
      lockTimeoutMs: LOCK_TIMEOUT_MS,
      now: () => nowMs,
    });
    const logout = jest.fn(async () => {});

    render(<GateHarness gate={gate} logout={logout} />);

    await waitFor(() => expect(screen.getByText('Secret Chats')).toBeTruthy());
    expect(gate.getState().locked).toBe(false);

    // Background immediately covers content.
    act(() => {
      gate.onAppStateChange('background');
    });
    expect(gate.getState().covered).toBe(true);
    expect(screen.getByTestId('privacy-cover')).toBeTruthy();

    // Return within <= 30s stays unlocked and removes cover.
    nowMs += LOCK_TIMEOUT_MS;
    act(() => {
      gate.onAppStateChange('active');
    });
    expect(gate.getState().covered).toBe(false);
    expect(gate.getState().locked).toBe(false);
    expect(screen.getByText('Secret Chats')).toBeTruthy();

    // Background for > 30s re-locks on return.
    localAuth.authenticateAsync.mockResolvedValueOnce({ error: 'user_cancel', success: false });
    act(() => {
      gate.onAppStateChange('background');
    });
    expect(gate.getState().covered).toBe(true);

    nowMs += LOCK_TIMEOUT_MS + 1;
    act(() => {
      gate.onAppStateChange('active');
    });

    await waitFor(() =>
      expect(
        screen.getByText('Xác thực sinh trắc đã bị hủy. Vui lòng thử lại hoặc đăng xuất.')
      ).toBeTruthy()
    );

    expect(gate.getState().covered).toBe(false);
    expect(gate.getState().locked).toBe(true);
    expect(screen.queryByText('Secret Chats')).toBeNull();
    expect(screen.getByTestId('lock-screen')).toBeTruthy();
  });
});
