import PropTypes from 'prop-types';
import React, { useMemo, useState, useEffect, useCallback, createContext } from 'react';

import { createAuthSession } from '../platform/security/authSession';

export const AuthenticatedUserContext = createContext({});

let sharedSession = null;

/** The app-wide gateway session; created on first use so importing this module has no side effects. */
export const getAuthSession = () => {
  if (!sharedSession) {
    sharedSession = createAuthSession();
  }

  return sharedSession;
};

/*
 * `user` keeps its old meaning for App.js: undefined while the stored session is being restored,
 * null when signed out (or waiting for device approval), {uid, email, displayName} when signed in.
 */
export const AuthenticatedUserProvider = ({ children, session: injectedSession }) => {
  const session = useMemo(() => injectedSession || getAuthSession(), [injectedSession]);
  const [snapshot, setSnapshot] = useState(() => session.getSnapshot());

  useEffect(() => {
    const unsubscribe = session.subscribe(setSnapshot);

    setSnapshot(session.getSnapshot());
    session.restore();

    return unsubscribe;
  }, [session]);

  const login = useCallback((credentials) => session.login(credentials), [session]);
  const register = useCallback((details) => session.register(details), [session]);
  const logout = useCallback(() => session.logout(), [session]);
  const dismissPending = useCallback(() => session.dismissPending(), [session]);

  const value = useMemo(
    () => ({
      dismissPending,
      login,
      logout,
      pending: snapshot.pending,
      register,
      status: snapshot.status,
      user: snapshot.user,
    }),
    [snapshot, login, register, logout, dismissPending]
  );

  return (
    <AuthenticatedUserContext.Provider value={value}>{children}</AuthenticatedUserContext.Provider>
  );
};

AuthenticatedUserProvider.propTypes = {
  children: PropTypes.node.isRequired,
  session: PropTypes.object,
};
