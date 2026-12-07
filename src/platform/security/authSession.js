/*
 * Gateway auth session: sign-in (register / login with device proof), RAM-only access token,
 * single-flight refresh, 401 -> refresh -> one retry, logout. Secrets live in secureStorage; after a
 * sign-in the Lát 2 chat stack is attached with setL2SessionProvider and detached when the session ends.
 * Nothing in this file logs tokens, passwords or keys.
 */
import * as Device from 'expo-device';

import { generateDeviceKeys } from '../../security';
import { createSecureStorage } from './secureStorage';
import { ApiError, createHttpClient } from '../../api/messagesApi';
import { getSocketUrl, createAuthApi, getApiBaseUrl } from '../../api/authApi';
import { randomUuid, setL2SessionProvider, clearL2SessionProvider } from '../../services/l2Session';
import {
  registerDevicePushToken,
  unregisterDevicePushToken,
} from '../../services/notificationService';
import {
  signAuthProof,
  signDeviceBundle,
  signDeviceApproval,
  deviceComparisonCode,
  verifyDeviceBundleSignature,
} from './authSigning';

const localDeviceName = () => {
  const name = Device.modelName;

  return typeof name === 'string' && name.trim() ? name.trim().slice(0, 60) : undefined;
};

export const AUTH_STATUS = {
  AUTHENTICATED: 'authenticated',
  PENDING: 'pending',
  RESTORING: 'restoring',
  SIGNED_OUT: 'signedOut',
};

const FIRST_KEY_VERSION = 1;
const EXPIRY_SKEW_MS = 30000;
const SERVER_LOGOUT_TIMEOUT_MS = 5000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const normalizeEmail = (email) => String(email).trim().toLowerCase();

const normalizeRole = (role) => {
  if (typeof role !== 'string') {
    return null;
  }

  const normalized = role.trim().toLowerCase();

  return normalized === 'admin' || normalized === 'user' ? normalized : null;
};

const buildUser = ({ displayName, email, globalRole, userId }) => ({
  displayName,
  email,
  ...(globalRole ? { globalRole } : {}),
  uid: userId,
});

// The contract only says "integer"; values below 1e11 are epoch seconds, otherwise milliseconds.
const toEpochMs = (value) => (value < 1e11 ? value * 1000 : value);

const unauthenticated = () =>
  new ApiError({ code: 'UNAUTHENTICATED', message: 'Not signed in', status: 401 });

const invalidResponse = () =>
  new ApiError({ code: 'INVALID_RESPONSE', message: 'Unexpected response from the server' });

// A failure that may or may not have been processed by the server (lost response, 5xx).
const isAmbiguous = (error) =>
  !(error instanceof ApiError) || error.code === 'NETWORK_ERROR' || error.status >= 500;

const withTimeout = (promise, ms) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });

export const createAuthSession = ({
  baseUrl = getApiBaseUrl(),
  socketUrl = getSocketUrl(),
  fetchImpl,
  storage = createSecureStorage(),
  l2 = { clear: clearL2SessionProvider, set: setL2SessionProvider },
  push = { register: registerDevicePushToken, unregister: unregisterDevicePushToken },
  now = Date.now,
  newDeviceId = randomUuid,
} = {}) => {
  const listeners = new Set();
  let snapshot = {
    deviceId: null,
    pending: null,
    sessionId: null,
    status: AUTH_STATUS.RESTORING,
    user: undefined,
  };
  let access = null;
  let device = null;
  let l2Active = false;
  let refreshInFlight = null;
  let restoreInFlight = null;

  const setSnapshot = (next) => {
    snapshot = next;
    listeners.forEach((listener) => {
      try {
        listener(snapshot);
      } catch (error) {
        // one failing listener must not break the others
      }
    });
  };

  const signedOutSnapshot = () => ({
    deviceId: null,
    pending: null,
    sessionId: null,
    status: AUTH_STATUS.SIGNED_OUT,
    user: null,
  });

  const toAccess = (tokens) => ({
    expiresAt: toEpochMs(tokens.accessExpiresAt),
    token: tokens.accessToken,
  });

  const getAccessToken = async () => {
    if (!access) {
      return null;
    }

    if (access.expiresAt - EXPIRY_SKEW_MS > now()) {
      return access.token;
    }

    // eslint-disable-next-line no-use-before-define
    return refreshTokens();
  };

  const http = createHttpClient({ baseUrl, fetchImpl, getAccessToken: () => getAccessToken() });

  const refreshAfterRejection = async (staleToken) => {
    if (access && access.token !== staleToken) {
      return access.token;
    }

    // eslint-disable-next-line no-use-before-define
    return refreshTokens();
  };

  /* Authenticated request: one 401 => (single-flight) refresh => exactly one retry. */
  const authorizedRequest = async (options = {}) => {
    if (options.auth === false) {
      return http.request(options);
    }

    const staleToken = access ? access.token : null;

    try {
      return await http.request(options);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401 || !device) {
        throw error;
      }
    }

    await refreshAfterRejection(staleToken);

    return http.request(options);
  };

  const api = createAuthApi({ request: authorizedRequest });

  const endSession = async (bound) => {
    if (device !== bound) {
      return;
    }

    device = null;
    access = null;

    if (l2Active) {
      l2Active = false;
      l2.clear();
    }

    setSnapshot(signedOutSnapshot());

    const results = await Promise.allSettled([
      storage.deleteRefreshToken(bound),
      storage.clearCurrent(),
    ]);
    const failed = results.find((result) => result.status === 'rejected');

    if (failed) {
      throw failed.reason;
    }
  };

  const performRefresh = async () => {
    const bound = device;

    if (!bound) {
      throw unauthenticated();
    }

    const refreshToken = await storage.loadRefreshToken(bound);

    if (!refreshToken) {
      await endSession(bound).catch(() => {});
      throw unauthenticated();
    }

    let tokens;

    try {
      const challenge = await api.createChallenge('refresh');
      const proof = signAuthProof({
        challenge,
        deviceId: bound.deviceId,
        keys: bound.keys,
        purpose: 'refresh',
      });

      tokens = await api.refresh({ proof, refreshToken });

      if (tokens.deviceId !== bound.deviceId) {
        throw unauthenticated();
      }
    } catch (error) {
      // 401 invalid/expired/reused refresh token, 409 conflict: the session is over, sign in again.
      if (error instanceof ApiError && (error.status === 401 || error.status === 409)) {
        await endSession(bound).catch(() => {});
      }

      throw error;
    }

    if (device !== bound) {
      throw unauthenticated();
    }

    await storage.saveRefreshToken(bound, tokens.refreshToken);

    if (device !== bound) {
      await storage.deleteRefreshToken(bound);
      throw unauthenticated();
    }

    access = toAccess(tokens);
    bound.sessionId = tokens.sessionId;

    return access.token;
  };

  const refreshTokens = () => {
    if (!refreshInFlight) {
      refreshInFlight = performRefresh().finally(() => {
        refreshInFlight = null;
      });
    }

    return refreshInFlight;
  };

  const activateL2 = (bound) => {
    l2.set({
      getAccessToken: async () => (device === bound ? getAccessToken() : null),
      getApiBaseUrl: async () => baseUrl,
      getDeviceIdentity: async () => ({
        deviceId: bound.deviceId,
        displayName: bound.displayName,
        keyVersion: bound.keyVersion,
        keys: bound.keys,
        userId: bound.userId,
      }),
      getLocalStorageKey: async () => bound.localKey,
      getSocketUrl: async () => socketUrl,
    });
    l2Active = true;
  };

  const revokeServerSession = async () => {
    try {
      await withTimeout(api.logout(), SERVER_LOGOUT_TIMEOUT_MS);
    } catch (error) {
      // best effort: local cleanup does not depend on it
    }
  };

  const syncPushRegister = async (bound) => {
    if (!push || typeof push.register !== 'function' || !bound) {
      return;
    }

    try {
      await withTimeout(
        push.register({ deviceId: bound.deviceId, request: authorizedRequest }),
        SERVER_LOGOUT_TIMEOUT_MS
      );
    } catch (error) {
      // silent: push failure must never block authentication
    }
  };

  const syncPushUnregister = async (bound) => {
    if (!push || typeof push.unregister !== 'function' || !bound) {
      return;
    }

    try {
      await withTimeout(
        push.unregister({ deviceId: bound.deviceId, request: http.request }),
        SERVER_LOGOUT_TIMEOUT_MS
      );
    } catch (error) {
      // silent: push cleanup must never block logout
    }
  };

  /* Tokens received: learn the account id (/me), persist secrets under it, attach the chat stack. */
  const completeSignIn = async ({ email, tokens, candidate }) => {
    if (tokens.deviceId !== candidate.deviceId) {
      throw invalidResponse();
    }

    access = toAccess(tokens);

    let ref = null;

    try {
      const profile = await api.me();

      if (!UUID_PATTERN.test(profile.id)) {
        throw invalidResponse();
      }

      const globalRole = normalizeRole(profile.globalRole);

      ref = {
        deviceId: candidate.deviceId,
        keyVersion: candidate.keyVersion,
        userId: profile.id,
      };

      await storage.saveDeviceSecrets({ ...ref, keys: candidate.keys });
      await storage.saveRefreshToken(ref, tokens.refreshToken);

      const localKey = await storage.getOrCreateLocalRootKey(ref);

      await storage.saveCurrent({
        ...ref,
        displayName: profile.displayName,
        email,
      });
      await storage.saveDeviceIndex(email, ref);

      if (!candidate.userId) {
        await storage.deleteDeviceSecrets({ ...ref, userId: null });
      }

      device = {
        ...ref,
        displayName: profile.displayName,
        email,
        globalRole,
        keys: candidate.keys,
        localKey,
        sessionId: tokens.sessionId,
      };
    } catch (error) {
      await revokeServerSession();
      access = null;
      device = null;

      if (ref) {
        await Promise.allSettled([storage.deleteRefreshToken(ref), storage.clearCurrent()]);
      }

      throw error;
    }

    setSnapshot({
      deviceId: device.deviceId,
      pending: null,
      sessionId: device.sessionId,
      status: AUTH_STATUS.AUTHENTICATED,
      user: buildUser(device),
    });
    activateL2(device);
    await syncPushRegister(device);

    return { status: AUTH_STATUS.AUTHENTICATED };
  };

  const resolveLoginDevice = async (email) => {
    const entry = await storage.loadDeviceIndex(email);

    if (entry && UUID_PATTERN.test(entry.deviceId) && Number.isSafeInteger(entry.keyVersion)) {
      const ref = {
        deviceId: entry.deviceId,
        keyVersion: entry.keyVersion,
        userId: entry.userId || null,
      };
      const keys = await storage.loadDeviceSecrets(ref);

      if (keys) {
        return { ...ref, isNew: false, keys };
      }
    }

    const fresh = {
      deviceId: newDeviceId(),
      isNew: true,
      keyVersion: FIRST_KEY_VERSION,
      keys: generateDeviceKeys(),
      userId: null,
    };

    await storage.saveDeviceSecrets(fresh);
    await storage.saveDeviceIndex(email, {
      deviceId: fresh.deviceId,
      keyVersion: fresh.keyVersion,
      userId: null,
    });

    return fresh;
  };

  const dismissPending = () => {
    if (snapshot.status === AUTH_STATUS.PENDING) {
      setSnapshot(signedOutSnapshot());
    }
  };

  const login = async ({ email, password }) => {
    const normalized = normalizeEmail(email);
    const candidate = await resolveLoginDevice(normalized);
    const previousPending = snapshot.status === AUTH_STATUS.PENDING ? snapshot.pending : null;
    let deviceBundle;
    let result;

    try {
      const challenge = await api.createChallenge('login');
      deviceBundle = signDeviceBundle({ ...candidate, displayName: localDeviceName() });
      const proof = signAuthProof({
        challenge,
        deviceId: candidate.deviceId,
        keys: candidate.keys,
        purpose: 'login',
      });

      result = await api.login({ deviceBundle, email: normalized, password, proof });
    } catch (error) {
      if (candidate.isNew && !isAmbiguous(error)) {
        await storage.deleteDeviceSecrets(candidate).catch(() => {});
        await storage.deleteDeviceIndex(normalized).catch(() => {});
        dismissPending();
      } else if (!previousPending || previousPending.deviceId !== candidate.deviceId) {
        dismissPending();
      }

      throw error;
    }

    if (result.kind === 'pending') {
      if (result.pending.deviceId !== candidate.deviceId) {
        throw invalidResponse();
      }

      // Comparison code MUST be computed from local keys, never from server-returned data.
      const pending = {
        ...result.pending,
        comparisonCode: deviceComparisonCode(deviceBundle),
      };

      setSnapshot({ pending, status: AUTH_STATUS.PENDING, user: null });

      return { pending, status: AUTH_STATUS.PENDING };
    }

    return completeSignIn({ candidate, email: normalized, tokens: result.tokens });
  };

  const register = async ({ email, password, displayName }) => {
    dismissPending();

    const normalized = normalizeEmail(email);
    const candidate = {
      deviceId: newDeviceId(),
      isNew: true,
      keyVersion: FIRST_KEY_VERSION,
      keys: generateDeviceKeys(),
      userId: null,
    };
    const stageRef = {
      deviceId: candidate.deviceId,
      keyVersion: candidate.keyVersion,
      userId: null,
    };

    await storage.saveDeviceSecrets(candidate);

    let tokens;

    try {
      const challenge = await api.createChallenge('enroll');
      const deviceBundle = signDeviceBundle({ ...candidate, displayName: localDeviceName() });
      const proof = signAuthProof({
        challenge,
        deviceId: candidate.deviceId,
        keys: candidate.keys,
        purpose: 'enroll',
      });

      tokens = await api.register({ deviceBundle, displayName, email: normalized, password, proof });
    } catch (error) {
      // A lost response may still have created the account: keep the device keys reachable for a
      // later login, unless the email already maps to a device on this phone.
      const keep =
        isAmbiguous(error) && !(await storage.loadDeviceIndex(normalized).catch(() => null));

      if (keep) {
        await storage.saveDeviceIndex(normalized, stageRef).catch(() => {});
      } else {
        await storage.deleteDeviceSecrets(candidate).catch(() => {});
      }

      throw error;
    }

    await storage.saveDeviceIndex(normalized, stageRef);

    return completeSignIn({ candidate, email: normalized, tokens });
  };

  const performRestore = async () => {
    try {
      const current = await storage.loadCurrent();

      if (
        !current ||
        !UUID_PATTERN.test(current.userId) ||
        !UUID_PATTERN.test(current.deviceId) ||
        !Number.isSafeInteger(current.keyVersion)
      ) {
        setSnapshot(signedOutSnapshot());

        return snapshot;
      }

      const ref = {
        deviceId: current.deviceId,
        keyVersion: current.keyVersion,
        userId: current.userId,
      };
      const keys = await storage.loadDeviceSecrets(ref);
      const refreshToken = await storage.loadRefreshToken(ref);

      if (!keys || !refreshToken) {
        await storage.clearCurrent();
        setSnapshot(signedOutSnapshot());

        return snapshot;
      }

      const localKey = await storage.getOrCreateLocalRootKey(ref);
      const bound = {
        ...ref,
        displayName: current.displayName,
        email: current.email,
        globalRole: 'user',
        keys,
        localKey,
        sessionId: null,
      };

      device = bound;
      await refreshTokens();

      if (device !== bound) {
        return snapshot;
      }

      try {
        const profile = await api.me();

        bound.displayName = profile.displayName;
        bound.globalRole = normalizeRole(profile.globalRole) || 'user';
      } catch (error) {
        bound.globalRole = 'user';
      }

      if (device !== bound) {
        return snapshot;
      }

      setSnapshot({
        deviceId: bound.deviceId,
        pending: null,
        sessionId: bound.sessionId,
        status: AUTH_STATUS.AUTHENTICATED,
        user: buildUser(bound),
      });
      activateL2(bound);
      await syncPushRegister(bound);
    } catch (error) {
      // Rejected refresh already ended the session; offline keeps the stored refresh token.
      device = null;
      access = null;
      setSnapshot(signedOutSnapshot());
    }

    return snapshot;
  };

  const restore = () => {
    if (!restoreInFlight) {
      restoreInFlight = performRestore();
    }

    return restoreInFlight;
  };

  const reauthenticate = async (password) => {
    const bound = device;

    if (!bound) {
      throw unauthenticated();
    }

    const challenge = await api.createChallenge('reauth');
    const proof = signAuthProof({
      challenge,
      deviceId: bound.deviceId,
      keys: bound.keys,
      purpose: 'reauth',
    });

    return api.reauth({ password, proof });
  };

  const handleSessionRevoked = async (payload = {}) => {
    const bound = device;

    if (!bound) {
      return false;
    }

    if (
      payload &&
      typeof payload.sessionId === 'string' &&
      bound.sessionId &&
      payload.sessionId !== bound.sessionId
    ) {
      return false;
    }

    if (payload && payload.reason === 'access_expired') {
      await refreshTokens().catch(() => {});

      return false;
    }

    await endSession(bound).catch(() => {});

    return true;
  };

  const signPendingApproval = (bundle) => {
    const bound = device;

    if (!bound) {
      throw unauthenticated();
    }

    if (!verifyDeviceBundleSignature(bundle)) {
      throw new ApiError({
        code: 'INVALID_DEVICE_BUNDLE',
        message: 'Device bundle signature verification failed',
      });
    }

    return {
      approvalSignature: signDeviceApproval({
        approvingDeviceId: bound.deviceId,
        bundle,
        keys: bound.keys,
        userId: bound.userId,
      }),
      approvingDeviceId: bound.deviceId,
    };
  };

  const updateProfile = async ({ displayName, about } = {}) => {
    const bound = device;

    if (!bound) {
      throw unauthenticated();
    }

    const body = {};

    if (displayName !== undefined) {
      body.displayName = displayName;
    }

    if (about !== undefined) {
      body.about = about;
    }

    const response = await authorizedRequest({
      body,
      method: 'PATCH',
      path: '/me',
    });
    const updated = response.data;

    if (device !== bound) {
      throw unauthenticated();
    }

    if (updated && typeof updated.displayName === 'string' && updated.displayName) {
      bound.displayName = updated.displayName;
      await storage.saveCurrent({
        deviceId: bound.deviceId,
        displayName: bound.displayName,
        email: bound.email,
        keyVersion: bound.keyVersion,
        userId: bound.userId,
      });
      setSnapshot({
        ...snapshot,
        user: buildUser(bound),
      });
    }

    return updated;
  };

  const changePassword = async ({ currentPassword, newPassword } = {}) => {
    const bound = device;

    if (!bound) {
      throw unauthenticated();
    }

    const { reauthToken } = await reauthenticate(currentPassword);

    await authorizedRequest({
      body: { currentPassword, newPassword, reauthToken },
      method: 'POST',
      path: '/me/password',
    });
  };

  const deleteAccount = async ({ password, confirmation } = {}) => {
    const bound = device;

    if (!bound) {
      throw unauthenticated();
    }

    const { reauthToken } = await reauthenticate(password);
    const response = await authorizedRequest({
      body: { confirmation, reauthToken },
      method: 'POST',
      path: '/me/delete',
    });

    if (device === bound) {
      device = null;
      access = null;

      if (l2Active) {
        l2Active = false;
        l2.clear();
      }

      setSnapshot(signedOutSnapshot());

      if (typeof storage.wipeAccountData === 'function') {
        await storage.wipeAccountData({
          deviceId: bound.deviceId,
          email: bound.email,
          keyVersion: bound.keyVersion,
          userId: bound.userId,
        });
      } else {
        await Promise.allSettled([
          storage.deleteRefreshToken(bound),
          storage.deleteDeviceSecrets(bound),
          storage.clearCurrent(),
        ]);
      }
    }

    return response.data;
  };

  const logout = async () => {
    const bound = device;

    if (!bound) {
      setSnapshot(signedOutSnapshot());

      return;
    }

    await syncPushUnregister(bound);
    await revokeServerSession();
    await endSession(bound);
  };

  return {
    authorizedRequest,
    changePassword,
    deleteAccount,
    dismissPending,
    getAccessToken,
    getSnapshot: () => snapshot,
    handleSessionRevoked,
    login,
    logout,
    reauthenticate,
    register,
    restore,
    signDeviceApproval: signPendingApproval,
    subscribe: (listener) => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    updateProfile,
  };
};
