import PropTypes from 'prop-types';
import { AppState } from 'react-native';
import React, {
  useRef,
  useMemo,
  useState,
  useEffect,
  useContext,
  useCallback,
  createContext,
} from 'react';

import { AUTH_STATUS } from '../platform/security/authSession';
import { AuthenticatedUserContext } from './AuthenticatedUserContext';
import { createBiometricGate } from '../platform/security/biometricGate';

export const BiometricLockContext = createContext({
  authenticating: false,
  covered: false,
  lastError: null,
  lock: () => {},
  locked: false,
  unlock: async () => ({ ok: false }),
});

export const BiometricLockProvider = ({ children, gate: injectedGate }) => {
  const { status } = useContext(AuthenticatedUserContext);
  const gate = useMemo(() => injectedGate || createBiometricGate(), [injectedGate]);
  const [lockState, setLockState] = useState(() => gate.getState());
  const prevStatusRef = useRef(status);

  useEffect(() => {
    setLockState(gate.getState());

    return gate.subscribe(setLockState);
  }, [gate]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextAppState) => {
      gate.onAppStateChange(nextAppState);
    });

    return () => {
      if (subscription && typeof subscription.remove === 'function') {
        subscription.remove();
      }
    };
  }, [gate]);

  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;

    if (status === AUTH_STATUS.SIGNED_OUT || status === AUTH_STATUS.PENDING) {
      gate.resetOnLogout();
    } else if (
      status === AUTH_STATUS.AUTHENTICATED &&
      (prev === AUTH_STATUS.SIGNED_OUT || prev === AUTH_STATUS.PENDING)
    ) {
      gate.markUnlocked();
    }
  }, [gate, status]);

  const lock = useCallback(() => gate.lock(), [gate]);
  const unlock = useCallback(() => gate.unlock(), [gate]);

  const value = useMemo(
    () => ({
      authenticating: lockState.authenticating,
      covered: lockState.covered,
      lastError: lockState.lastError,
      lock,
      locked: lockState.locked,
      unlock,
    }),
    [lockState, lock, unlock]
  );

  return <BiometricLockContext.Provider value={value}>{children}</BiometricLockContext.Provider>;
};

BiometricLockProvider.propTypes = {
  children: PropTypes.node.isRequired,
  gate: PropTypes.object,
};
