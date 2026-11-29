/*
 * Secrets of the auth module live ONLY in expo-secure-store (Android Keystore-backed): device private
 * keys, refresh token and the 32-byte local root key. The access token never reaches this file.
 * Key names use only [A-Za-z0-9._-] as SecureStore requires.
 */
import * as SecureStore from 'expo-secure-store';

import { sha256Bytes } from '../../security/primitives';
import {
  utf8Encode,
  toBase64Url,
  fromBase64Url,
  secureRandomBytes,
  exportDeviceSecrets,
  importDeviceSecrets,
} from '../../security';

const LOCAL_ROOT_KEY_BYTES = 32;

const slot = (...parts) => ['wc', ...parts].join('.');

const emailSlot = (email) =>
  slot('idx', toBase64Url(sha256Bytes(utf8Encode(String(email).trim().toLowerCase()))));

const deviceSlot = ({ userId, deviceId, keyVersion }) =>
  userId
    ? slot('dev', userId, deviceId, keyVersion)
    : slot('stage', deviceId, keyVersion);

const parseJson = (text) => {
  if (!text) {
    return null;
  }

  try {
    const value = JSON.parse(text);

    return value && typeof value === 'object' ? value : null;
  } catch (error) {
    return null;
  }
};

export const createSecureStorage = ({ backend = SecureStore } = {}) => {
  const options = { keychainAccessible: backend.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

  const read = (key) => backend.getItemAsync(key, options);
  const write = (key, value) => backend.setItemAsync(key, value, options);
  const remove = (key) => backend.deleteItemAsync(key, options);

  /* userId null => staging slot, used until the account id is known from /me. */
  const saveDeviceSecrets = ({ userId = null, deviceId, keyVersion, keys }) =>
    write(deviceSlot({ userId, deviceId, keyVersion }), JSON.stringify(exportDeviceSecrets(keys)));

  const loadDeviceSecrets = async (ref) => {
    const stored = parseJson(await read(deviceSlot(ref)));

    if (!stored) {
      return null;
    }

    try {
      return importDeviceSecrets(stored);
    } catch (error) {
      return null;
    }
  };

  const deleteDeviceSecrets = (ref) => remove(deviceSlot(ref));

  const saveRefreshToken = ({ userId, deviceId }, token) => write(slot('rt', userId, deviceId), token);
  const loadRefreshToken = ({ userId, deviceId }) => read(slot('rt', userId, deviceId));
  const deleteRefreshToken = ({ userId, deviceId }) => remove(slot('rt', userId, deviceId));

  const getOrCreateLocalRootKey = async ({ userId, deviceId }) => {
    const key = slot('root', userId, deviceId);
    const stored = await read(key);

    if (stored) {
      try {
        return fromBase64Url(stored, LOCAL_ROOT_KEY_BYTES);
      } catch (error) {
        // unreadable root key: regenerate, local history encrypted with it is unrecoverable anyway
      }
    }

    const fresh = secureRandomBytes(LOCAL_ROOT_KEY_BYTES);
    await write(key, toBase64Url(fresh));

    return fresh;
  };

  const saveCurrent = (current) => write(slot('current'), JSON.stringify(current));
  const loadCurrent = async () => parseJson(await read(slot('current')));
  const clearCurrent = () => remove(slot('current'));

  const saveDeviceIndex = (email, entry) => write(emailSlot(email), JSON.stringify(entry));
  const loadDeviceIndex = async (email) => parseJson(await read(emailSlot(email)));
  const deleteDeviceIndex = (email) => remove(emailSlot(email));

  return {
    clearCurrent,
    deleteDeviceIndex,
    deleteDeviceSecrets,
    deleteRefreshToken,
    getOrCreateLocalRootKey,
    loadCurrent,
    loadDeviceIndex,
    loadDeviceSecrets,
    loadRefreshToken,
    saveCurrent,
    saveDeviceIndex,
    saveDeviceSecrets,
    saveRefreshToken,
  };
};
