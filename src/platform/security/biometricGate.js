import * as LocalAuthentication from 'expo-local-authentication';

export const LOCK_TIMEOUT_MS = 30000;

export const BIOMETRIC_ERROR = {
  CANCELLED: 'cancelled',
  FAILED: 'failed',
  UNAVAILABLE: 'biometric_unavailable',
};

const CANCEL_ERRORS = new Set(['app_cancel', 'system_cancel', 'user_cancel']);

export const authenticateBiometric = async ({
  localAuth = LocalAuthentication,
  promptMessage = 'Xác thực sinh trắc để mở khóa WhisperChat',
  cancelLabel = 'Hủy',
  disableDeviceFallback = false,
} = {}) => {
  try {
    if (
      !localAuth ||
      typeof localAuth.hasHardwareAsync !== 'function' ||
      typeof localAuth.isEnrolledAsync !== 'function' ||
      typeof localAuth.authenticateAsync !== 'function'
    ) {
      return { ok: false, reason: BIOMETRIC_ERROR.UNAVAILABLE };
    }

    const [hasHardware, isEnrolled] = await Promise.all([
      localAuth.hasHardwareAsync(),
      localAuth.isEnrolledAsync(),
    ]);

    if (!hasHardware || !isEnrolled) {
      return { ok: false, reason: BIOMETRIC_ERROR.UNAVAILABLE };
    }

    const result = await localAuth.authenticateAsync({
      cancelLabel,
      disableDeviceFallback,
      promptMessage,
    });

    if (result && result.success === true) {
      return { ok: true, reason: null };
    }

    if (result && CANCEL_ERRORS.has(result.error)) {
      return { ok: false, reason: BIOMETRIC_ERROR.CANCELLED };
    }

    return { ok: false, reason: BIOMETRIC_ERROR.FAILED };
  } catch (error) {
    return { ok: false, reason: BIOMETRIC_ERROR.FAILED };
  }
};

export const createBiometricGate = ({
  lockTimeoutMs = LOCK_TIMEOUT_MS,
  now = Date.now,
  localAuth = LocalAuthentication,
  initialLocked = true,
} = {}) => {
  const listeners = new Set();
  let backgroundedAt = null;
  let state = {
    authenticating: false,
    covered: false,
    lastError: null,
    locked: Boolean(initialLocked),
  };

  const emit = (patch) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => {
      try {
        listener(state);
      } catch (error) {
        // listener errors must not disrupt lock state
      }
    });
  };

  const lock = () => {
    emit({ lastError: null, locked: true });
  };

  const markUnlocked = () => {
    backgroundedAt = null;
    emit({ authenticating: false, covered: false, lastError: null, locked: false });
  };

  const resetOnLogout = () => {
    backgroundedAt = null;
    emit({ authenticating: false, covered: false, lastError: null, locked: false });
  };

  const onAppStateChange = (nextAppState) => {
    if (nextAppState === 'background' || nextAppState === 'inactive') {
      if (backgroundedAt === null) {
        backgroundedAt = now();
      }

      if (!state.covered) {
        emit({ covered: true });
      }

      return;
    }

    if (nextAppState === 'active') {
      const elapsed = backgroundedAt === null ? 0 : now() - backgroundedAt;
      backgroundedAt = null;

      if (elapsed > lockTimeoutMs) {
        emit({ covered: false, lastError: null, locked: true });
      } else if (state.covered) {
        emit({ covered: false });
      }
    }
  };

  const unlock = async () => {
    if (state.authenticating) {
      return { ok: false, reason: state.lastError || BIOMETRIC_ERROR.FAILED };
    }

    emit({ authenticating: true, lastError: null });
    const result = await authenticateBiometric({ localAuth });

    if (result.ok) {
      backgroundedAt = null;
      emit({ authenticating: false, lastError: null, locked: false });

      return result;
    }

    emit({ authenticating: false, lastError: result.reason, locked: true });

    return result;
  };

  return {
    getState: () => state,
    lock,
    markUnlocked,
    onAppStateChange,
    resetOnLogout,
    subscribe: (listener) => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    unlock,
  };
};
