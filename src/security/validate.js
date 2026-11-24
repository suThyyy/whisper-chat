/*
 * Small structural validators shared by schema/roster/file/control code.
 * All failures throw FormatError (internal); API boundaries convert it.
 */
import { formatFail } from './errors';
import { fromBase64Url } from './bytes';

// Lowercase canonical UUID text (plan section 5: "UUID dạng lowercase canonical").
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COUNTER_RE = /^(0|[1-9][0-9]*)$/;

export const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

export function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Object with exactly these own keys (no more, no less). */
export function expectExactKeys(obj, keys, name = 'object') {
  if (!isPlainObject(obj)) formatFail(`${name} must be an object`);
  const own = Object.keys(obj);
  if (own.length !== keys.length) formatFail(`${name} has unknown or missing fields`);
  for (let i = 0; i < keys.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(obj, keys[i])) {
      formatFail(`${name} missing ${keys[i]}`);
    }
  }
  return obj;
}

export function expectUuid(v, name = 'uuid') {
  if (!isUuid(v)) formatFail(`${name} must be a lowercase UUID`);
  return v;
}

export function expectInt(v, min, name = 'integer') {
  if (!Number.isSafeInteger(v) || v < min) formatFail(`${name} must be an integer >= ${min}`);
  return v;
}

export function expectCounter(v, name = 'counter') {
  if (typeof v !== 'string' || v.length > 40 || !COUNTER_RE.test(v)) {
    formatFail(`${name} must be a canonical decimal string`);
  }
  return v;
}

export function expectB64(v, length, name = 'bytes') {
  if (typeof v !== 'string' || v.length === 0) formatFail(`${name} must be base64url`);
  return fromBase64Url(v, length);
}

export function expectArray(v, min, max, name = 'array') {
  if (!Array.isArray(v) || v.length < min || v.length > max) {
    formatFail(`${name} must have ${min}..${max} items`);
  }
  return v;
}

/** Device reference order: (userId, deviceId, keyVersion). */
export function compareDeviceRef(a, b) {
  if (a.userId !== b.userId) return a.userId < b.userId ? -1 : 1;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  return a.keyVersion - b.keyVersion;
}

export const sameDeviceRef = (a, b) =>
  a.userId === b.userId && a.deviceId === b.deviceId && a.keyVersion === b.keyVersion;
