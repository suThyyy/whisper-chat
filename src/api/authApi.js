import { ApiError, createHttpClient } from './messagesApi';

export const getGatewayHost = () => process.env.EXPO_PUBLIC_GATEWAY_HOST || '10.0.2.2';
export const getApiBaseUrl = () => `https://${getGatewayHost()}:8443/v1`;
export const getSocketUrl = () => `https://${getGatewayHost()}:8443`;

const invalidResponse = () =>
  new ApiError({ code: 'INVALID_RESPONSE', message: 'Unexpected response from the server' });

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isText = (value, minLength = 1) => typeof value === 'string' && value.length >= minLength;
const isTimestamp = (value) => Number.isFinite(value) && value >= 0;

export const parseAuthTokens = (data) => {
  if (
    !isObject(data) ||
    !isText(data.accessToken, 20) ||
    !isText(data.refreshToken, 43) ||
    !isTimestamp(data.accessExpiresAt) ||
    !isText(data.sessionId) ||
    !isText(data.deviceId)
  ) {
    throw invalidResponse();
  }

  return {
    accessExpiresAt: data.accessExpiresAt,
    accessToken: data.accessToken,
    deviceId: data.deviceId,
    refreshToken: data.refreshToken,
    sessionId: data.sessionId,
  };
};

export const parsePendingEnrollment = (data) => {
  if (
    !isObject(data) ||
    data.status !== 'pending' ||
    !isText(data.enrollmentId) ||
    !isText(data.deviceId) ||
    !isTimestamp(data.expiresAt)
  ) {
    throw invalidResponse();
  }

  return {
    deviceId: data.deviceId,
    enrollmentId: data.enrollmentId,
    expiresAt: data.expiresAt,
    status: 'pending',
  };
};

const parseChallenge = (data) => {
  if (
    !isObject(data) ||
    !isText(data.challengeId) ||
    !isText(data.challenge) ||
    !isTimestamp(data.expiresAt)
  ) {
    throw invalidResponse();
  }

  return {
    challenge: data.challenge,
    challengeId: data.challengeId,
    expiresAt: data.expiresAt,
  };
};

const parseProfile = (data) => {
  if (!isObject(data) || !isText(data.id) || !isText(data.displayName)) {
    throw invalidResponse();
  }

  return data;
};

const parseReauth = (data) => {
  if (!isObject(data) || !isText(data.reauthToken, 20) || !isTimestamp(data.expiresAt)) {
    throw invalidResponse();
  }

  return {
    expiresAt: data.expiresAt,
    reauthToken: data.reauthToken,
  };
};

/**
 * Gateway auth endpoints (contracts/openapi.yaml). Request/response bodies are never logged.
 * Errors are ApiError (messagesApi); 429 carries retryAfterSeconds from Retry-After.
 */
export const createAuthApi = ({ baseUrl, getAccessToken, fetchImpl, request } = {}) => {
  const client = request
    ? { request }
    : createHttpClient({ baseUrl: baseUrl || getApiBaseUrl(), getAccessToken, fetchImpl });

  const createChallenge = async (purpose) => {
    const response = await client.request({
      auth: false,
      body: { purpose },
      method: 'POST',
      path: '/auth/challenge',
    });

    return parseChallenge(response.data);
  };

  const register = async ({ email, password, displayName, deviceBundle, proof }) => {
    const response = await client.request({
      auth: false,
      body: { deviceBundle, displayName, email, password, proof },
      method: 'POST',
      path: '/auth/register',
    });

    return parseAuthTokens(response.data);
  };

  /** @returns {{kind:'tokens', tokens} | {kind:'pending', pending}} */
  const login = async ({ email, password, deviceBundle, proof }) => {
    const response = await client.request({
      auth: false,
      body: { deviceBundle, email, password, proof },
      method: 'POST',
      path: '/auth/login',
    });

    if (response.status === 202) {
      return { kind: 'pending', pending: parsePendingEnrollment(response.data) };
    }

    return { kind: 'tokens', tokens: parseAuthTokens(response.data) };
  };

  const refresh = async ({ refreshToken, proof }) => {
    const response = await client.request({
      auth: false,
      body: { proof, refreshToken },
      method: 'POST',
      path: '/auth/refresh',
    });

    return parseAuthTokens(response.data);
  };

  const reauth = async ({ password, proof }) => {
    const response = await client.request({
      body: { password, proof },
      method: 'POST',
      path: '/auth/reauth',
    });

    return parseReauth(response.data);
  };

  const logout = async () => {
    await client.request({ method: 'POST', path: '/auth/logout' });
  };

  const me = async () => {
    const response = await client.request({ method: 'GET', path: '/me' });

    return parseProfile(response.data);
  };

  return { createChallenge, login, logout, me, reauth, refresh, register };
};
