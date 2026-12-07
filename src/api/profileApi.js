import { ApiError, createHttpClient } from './messagesApi';
import { createAuthSessionRequest } from './authSessionClient';
import { AVATAR_MAX_BYTES } from '../platform/media/avatarImage';

const encodeSegment = (value) => encodeURIComponent(String(value));

const ALLOWED_AVATAR_MIMES = new Set(['image/jpeg', 'image/png']);

const invalidArg = (message) =>
  Promise.reject(new ApiError({ code: 'INVALID_ARGUMENT', message }));

export const createProfileApi = ({ baseUrl, getAccessToken, fetchImpl, request } = {}) => {
  const client = request ? { request } : createHttpClient({ baseUrl, getAccessToken, fetchImpl });

  const getMe = () => client.request({ method: 'GET', path: '/me' });

  const updateMe = ({ about, displayName } = {}) => {
    const body = {};

    if (displayName !== undefined) {
      body.displayName = displayName;
    }

    if (about !== undefined) {
      body.about = about;
    }

    if (Object.keys(body).length === 0) {
      return invalidArg('At least one profile field is required');
    }

    return client.request({
      body,
      method: 'PATCH',
      path: '/me',
    });
  };

  const changePassword = ({ currentPassword, newPassword, reauthToken } = {}) =>
    client.request({
      body: { currentPassword, newPassword, reauthToken },
      method: 'POST',
      path: '/me/password',
    });

  const deleteAccount = ({ confirmation, reauthToken } = {}) =>
    client.request({
      body: { confirmation, reauthToken },
      method: 'POST',
      path: '/me/delete',
    });

  const uploadAvatar = ({ bytes, contentType = 'image/jpeg' } = {}) => {
    if (!ALLOWED_AVATAR_MIMES.has(contentType)) {
      return invalidArg('Avatar contentType must be image/jpeg or image/png');
    }

    if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer)) {
      return invalidArg('Avatar bytes must be a Uint8Array or ArrayBuffer');
    }

    if (bytes.byteLength === 0 || bytes.byteLength > AVATAR_MAX_BYTES) {
      return Promise.reject(
        new ApiError({
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Avatar exceeds maximum size',
          status: 413,
        })
      );
    }

    return client.request({
      headers: { 'Content-Type': contentType },
      method: 'PUT',
      path: '/me/avatar',
      rawBody: bytes,
    });
  };

  const deleteAvatar = () => client.request({ method: 'DELETE', path: '/me/avatar' });

  const getUserAvatar = ({ userId, signal } = {}) => {
    if (!userId) {
      return invalidArg('userId is required');
    }

    return client.request({
      headers: { Accept: 'image/jpeg, image/png' },
      method: 'GET',
      path: `/users/${encodeSegment(userId)}/avatar`,
      responseType: 'arrayBuffer',
      signal,
    });
  };

  return {
    changePassword,
    deleteAccount,
    deleteAvatar,
    getMe,
    getUserAvatar,
    updateMe,
    uploadAvatar,
  };
};

export const profileApi = createProfileApi({ request: createAuthSessionRequest() });
