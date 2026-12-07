import PropTypes from 'prop-types';
import React, { useMemo, useState, useEffect, useCallback, createContext } from 'react';

import { presenceStore } from '../realtime/presenceStore';
import { getAuthSession } from '../api/authSessionClient';
import { AUTH_STATUS } from '../platform/security/authSession';
import { subscribeServerEvents } from '../realtime/socketClient';

export { getAuthSession };

export const AuthenticatedUserContext = createContext({});

/*
 * `user` keeps its old meaning for App.js: undefined while the stored session is being restored,
 * null when signed out (or waiting for device approval), {uid, email, displayName, globalRole?} when signed in.
 */
export const AuthenticatedUserProvider = ({ children, session: injectedSession }) => {
  const session = useMemo(() => injectedSession || getAuthSession(), [injectedSession]);
  const [snapshot, setSnapshot] = useState(() => session.getSnapshot());
  const [avatarVersion, setAvatarVersion] = useState(0);

  useEffect(() => {
    const unsubscribe = session.subscribe((next) => {
      if (next.status === AUTH_STATUS.SIGNED_OUT) {
        presenceStore.clear();
        setAvatarVersion((prev) => prev + 1);
      }

      setSnapshot(next);
    });

    setSnapshot(session.getSnapshot());
    session.restore();

    return unsubscribe;
  }, [session]);

  useEffect(
    () =>
      subscribeServerEvents((name, payload) => {
        if (name === 'session.revoked' && typeof session.handleSessionRevoked === 'function') {
          session.handleSessionRevoked(payload);
        }
      }),
    [session]
  );

  const login = useCallback((credentials) => session.login(credentials), [session]);
  const register = useCallback((details) => session.register(details), [session]);
  const logout = useCallback(() => session.logout(), [session]);
  const dismissPending = useCallback(() => session.dismissPending(), [session]);
  const reauthenticate = useCallback(
    (password) => session.reauthenticate(password),
    [session]
  );
  const signDeviceApproval = useCallback(
    (bundle) => session.signDeviceApproval(bundle),
    [session]
  );
  const updateProfile = useCallback(
    (fields) => session.updateProfile(fields),
    [session]
  );
  const changePassword = useCallback(
    (payload) => session.changePassword(payload),
    [session]
  );
  const deleteAccount = useCallback(
    (payload) => session.deleteAccount(payload),
    [session]
  );
  const bumpAvatarVersion = useCallback(() => setAvatarVersion((prev) => prev + 1), []);

  const value = useMemo(
    () => ({
      avatarVersion,
      bumpAvatarVersion,
      changePassword,
      deleteAccount,
      deviceId: snapshot.deviceId ?? null,
      dismissPending,
      login,
      logout,
      pending: snapshot.pending,
      reauthenticate,
      register,
      sessionId: snapshot.sessionId ?? null,
      signDeviceApproval,
      status: snapshot.status,
      updateProfile,
      user: snapshot.user,
    }),
    [
      avatarVersion,
      bumpAvatarVersion,
      changePassword,
      deleteAccount,
      dismissPending,
      login,
      logout,
      reauthenticate,
      register,
      signDeviceApproval,
      snapshot,
      updateProfile,
    ]
  );

  return (
    <AuthenticatedUserContext.Provider value={value}>{children}</AuthenticatedUserContext.Provider>
  );
};

AuthenticatedUserProvider.propTypes = {
  children: PropTypes.node.isRequired,
  session: PropTypes.object,
};
