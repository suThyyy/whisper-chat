import { FormatError, fromBase64Url, isPlainObject, isUuid } from '../crypto-verification/index.js';
import { authBadRequest } from './errors.js';
import { PASSWORD_MAX_CHARS, PASSWORD_MIN_CHARS, passwordLength } from './password.js';
import { AUTH_PURPOSES, type AuthPurpose } from './signing.js';

const KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;
const MAX_EMAIL_LEN = 254;
const MAX_DISPLAY_NAME_LEN = 100;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export interface ValidatedDeviceBundle {
  deviceId: string;
  keyVersion: number;
  x25519Public: string;
  ed25519Public: string;
  bundleSignature: string;
  displayName?: string;
}

export interface ValidatedDeviceProof {
  challengeId: string;
  signature: string;
}

export interface ValidatedChallengeRequest {
  purpose: AuthPurpose;
}

export interface ValidatedRegisterRequest {
  normalizedEmail: string;
  password: string;
  displayName: string;
  deviceBundle: ValidatedDeviceBundle;
  proof: ValidatedDeviceProof;
}

export interface ValidatedLoginRequest {
  normalizedEmail: string;
  password: string;
  deviceBundle: ValidatedDeviceBundle;
  proof: ValidatedDeviceProof;
}

export interface ValidatedRefreshRequest {
  refreshToken: string;
  proof: ValidatedDeviceProof;
}

export interface ValidatedReauthRequest {
  password: string;
  proof: ValidatedDeviceProof;
}

export interface ValidatedPushTokenRequest {
  provider: 'expo' | 'fcm';
  token: string;
}

export interface ValidatedProfilePatch {
  displayName?: string;
  about?: string;
}

export interface ValidatedPasswordChangeRequest {
  currentPassword: string;
  newPassword: string;
  reauthToken: string;
}

export interface ValidatedDeleteAccountRequest {
  reauthToken: string;
}

export interface ValidatedDeviceEnrollRequest {
  enrollmentToken: string;
  deviceBundle: ValidatedDeviceBundle;
  proof: ValidatedDeviceProof;
}

export interface ValidatedDeviceApprovalRequest {
  approvalSignature: string;
  approvingDeviceId: string;
  reauthToken: string;
}

export type SecurityEventKind = 'rooted' | 'emulator';

export interface ValidatedSecurityEventRequest {
  kind: SecurityEventKind;
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

function expectObject(value: unknown, name: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw authBadRequest('BAD_REQUEST', `${name} must be an object`);
  return value;
}

function assertExactKeys(obj: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw authBadRequest('BAD_REQUEST', 'Unknown request field');
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      throw authBadRequest('BAD_REQUEST', `Missing field: ${key}`);
    }
  }
}

function expectEmail(value: unknown): string {
  if (typeof value !== 'string' || CONTROL_CHAR_RE.test(value)) {
    throw authBadRequest('INVALID_EMAIL', 'Invalid email address');
  }
  const normalized = normalizeEmail(value);
  if (normalized.length < 3 || normalized.length > MAX_EMAIL_LEN || !EMAIL_RE.test(normalized)) {
    throw authBadRequest('INVALID_EMAIL', 'Invalid email address');
  }
  return normalized;
}

function expectDisplayName(value: unknown, field: string): string {
  if (typeof value !== 'string' || CONTROL_CHAR_RE.test(value)) {
    throw authBadRequest('BAD_REQUEST', `${field} must be a valid string`);
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_DISPLAY_NAME_LEN) {
    throw authBadRequest('BAD_REQUEST', `${field} must be 1..${MAX_DISPLAY_NAME_LEN} characters`);
  }
  return trimmed;
}

function expectB64Bytes(value: unknown, length: number, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw authBadRequest('BAD_REQUEST', `${field} must be base64url`);
  }
  try {
    fromBase64Url(value, length);
  } catch (error) {
    if (error instanceof FormatError) throw authBadRequest('BAD_REQUEST', `Invalid ${field}`);
    throw error;
  }
  return value;
}

function validateDeviceBundle(value: unknown): ValidatedDeviceBundle {
  const obj = expectObject(value, 'deviceBundle');
  assertExactKeys(
    obj,
    ['deviceId', 'keyVersion', 'x25519Public', 'ed25519Public', 'bundleSignature'],
    ['displayName']
  );
  if (!isUuid(obj.deviceId)) throw authBadRequest('BAD_REQUEST', 'deviceBundle.deviceId must be a UUID');
  if (typeof obj.keyVersion !== 'number' || !Number.isSafeInteger(obj.keyVersion) || obj.keyVersion < 1) {
    throw authBadRequest('BAD_REQUEST', 'deviceBundle.keyVersion must be an integer >= 1');
  }
  const x25519Public = expectB64Bytes(obj.x25519Public, KEY_BYTES, 'deviceBundle.x25519Public');
  const ed25519Public = expectB64Bytes(obj.ed25519Public, KEY_BYTES, 'deviceBundle.ed25519Public');
  const bundleSignature = expectB64Bytes(obj.bundleSignature, SIGNATURE_BYTES, 'deviceBundle.bundleSignature');
  const bundle: ValidatedDeviceBundle = {
    deviceId: obj.deviceId,
    keyVersion: obj.keyVersion,
    x25519Public,
    ed25519Public,
    bundleSignature
  };
  if (obj.displayName !== undefined) {
    bundle.displayName = expectDisplayName(obj.displayName, 'deviceBundle.displayName');
  }
  return bundle;
}

function validateDeviceProof(value: unknown): ValidatedDeviceProof {
  const obj = expectObject(value, 'proof');
  assertExactKeys(obj, ['challengeId', 'signature']);
  if (!isUuid(obj.challengeId)) throw authBadRequest('BAD_REQUEST', 'proof.challengeId must be a UUID');
  const signature = expectB64Bytes(obj.signature, SIGNATURE_BYTES, 'proof.signature');
  return { challengeId: obj.challengeId, signature };
}

export function validateChallengeRequest(body: unknown): ValidatedChallengeRequest {
  const obj = expectObject(body, 'body');
  assertExactKeys(obj, ['purpose']);
  if (typeof obj.purpose !== 'string' || !(AUTH_PURPOSES as readonly string[]).includes(obj.purpose)) {
    throw authBadRequest('BAD_REQUEST', 'Invalid challenge purpose');
  }
  return { purpose: obj.purpose as AuthPurpose };
}

export function validateRegisterRequest(body: unknown): ValidatedRegisterRequest {
  const obj = expectObject(body, 'body');
  assertExactKeys(obj, ['email', 'password', 'displayName', 'deviceBundle', 'proof']);
  const normalizedEmail = expectEmail(obj.email);
  if (typeof obj.password !== 'string') throw authBadRequest('INVALID_PASSWORD', 'Invalid password');
  const len = passwordLength(obj.password);
  if (len < PASSWORD_MIN_CHARS || len > PASSWORD_MAX_CHARS) {
    throw authBadRequest('INVALID_PASSWORD', `Password must be ${PASSWORD_MIN_CHARS}..${PASSWORD_MAX_CHARS} characters`);
  }
  const displayName = expectDisplayName(obj.displayName, 'displayName');
  const deviceBundle = validateDeviceBundle(obj.deviceBundle);
  const proof = validateDeviceProof(obj.proof);
  return { normalizedEmail, password: obj.password, displayName, deviceBundle, proof };
}

export function validateLoginRequest(body: unknown): ValidatedLoginRequest {
  const obj = expectObject(body, 'body');
  assertExactKeys(obj, ['email', 'password', 'deviceBundle', 'proof']);
  const normalizedEmail = expectEmail(obj.email);
  if (typeof obj.password !== 'string') throw authBadRequest('BAD_REQUEST', 'Invalid password');
  const len = passwordLength(obj.password);
  if (len < 1 || len > PASSWORD_MAX_CHARS) {
    throw authBadRequest('BAD_REQUEST', 'Invalid password');
  }
  const deviceBundle = validateDeviceBundle(obj.deviceBundle);
  const proof = validateDeviceProof(obj.proof);
  return { normalizedEmail, password: obj.password, deviceBundle, proof };
}

export function validateRefreshRequest(body: unknown): ValidatedRefreshRequest {
  const obj = expectObject(body, 'body');
  assertExactKeys(obj, ['refreshToken', 'proof']);
  if (typeof obj.refreshToken !== 'string' || obj.refreshToken.length < 43 || obj.refreshToken.length > 512) {
    throw authBadRequest('BAD_REQUEST', 'Invalid refreshToken');
  }
  const proof = validateDeviceProof(obj.proof);
  return { refreshToken: obj.refreshToken, proof };
}

export function validateReauthRequest(body: unknown): ValidatedReauthRequest {
  const obj = expectObject(body, 'body');
  assertExactKeys(obj, ['password', 'proof']);
  if (typeof obj.password !== 'string') throw authBadRequest('BAD_REQUEST', 'Invalid password');
  const len = passwordLength(obj.password);
  if (len < 1 || len > PASSWORD_MAX_CHARS) {
    throw authBadRequest('BAD_REQUEST', 'Invalid password');
  }
  const proof = validateDeviceProof(obj.proof);
  return { password: obj.password, proof };
}

export function validatePushTokenRequest(body: unknown): ValidatedPushTokenRequest {
  const obj = expectObject(body, 'body');
  assertExactKeys(obj, ['provider', 'token']);
  if (obj.provider !== 'expo' && obj.provider !== 'fcm') {
    throw authBadRequest('BAD_REQUEST', 'provider must be expo or fcm');
  }
  if (
    typeof obj.token !== 'string' ||
    obj.token.length < 10 ||
    obj.token.length > 4096 ||
    CONTROL_CHAR_RE.test(obj.token)
  ) {
    throw authBadRequest('BAD_REQUEST', 'Invalid push token');
  }
  return { provider: obj.provider, token: obj.token };
}

function expectReauthToken(value: unknown): string {
  if (typeof value !== 'string' || value.length < 20 || value.length > 2048 || CONTROL_CHAR_RE.test(value)) {
    throw authBadRequest('BAD_REQUEST', 'Invalid reauthToken');
  }
  return value;
}

export function validateProfilePatch(body: unknown): ValidatedProfilePatch {
  const obj = expectObject(body, 'body');
  assertExactKeys(obj, [], ['displayName', 'about']);
  if (Object.keys(obj).length === 0) {
    throw authBadRequest('BAD_REQUEST', 'At least one profile field is required');
  }
  const out: ValidatedProfilePatch = {};
  if (obj.displayName !== undefined) {
    out.displayName = expectDisplayName(obj.displayName, 'displayName');
  }
  if (obj.about !== undefined) {
    if (typeof obj.about !== 'string' || CONTROL_CHAR_RE.test(obj.about)) {
      throw authBadRequest('BAD_REQUEST', 'about must be a valid string');
    }
    const trimmed = obj.about.trim();
    if (trimmed.length > 500) {
      throw authBadRequest('BAD_REQUEST', 'about must be <= 500 characters');
    }
    out.about = trimmed;
  }
  return out;
}

export function validatePasswordChangeRequest(body: unknown): ValidatedPasswordChangeRequest {
  const obj = expectObject(body, 'body');
  assertExactKeys(obj, ['currentPassword', 'newPassword', 'reauthToken']);
  if (typeof obj.currentPassword !== 'string') {
    throw authBadRequest('BAD_REQUEST', 'Invalid currentPassword');
  }
  const curLen = passwordLength(obj.currentPassword);
  if (curLen < 1 || curLen > PASSWORD_MAX_CHARS) {
    throw authBadRequest('BAD_REQUEST', 'Invalid currentPassword');
  }
  if (typeof obj.newPassword !== 'string') {
    throw authBadRequest('INVALID_PASSWORD', 'Invalid newPassword');
  }
  const newLen = passwordLength(obj.newPassword);
  if (newLen < PASSWORD_MIN_CHARS || newLen > PASSWORD_MAX_CHARS) {
    throw authBadRequest('INVALID_PASSWORD', `Password must be ${PASSWORD_MIN_CHARS}..${PASSWORD_MAX_CHARS} characters`);
  }
  return {
    currentPassword: obj.currentPassword,
    newPassword: obj.newPassword,
    reauthToken: expectReauthToken(obj.reauthToken)
  };
}

export function validateDeleteAccountRequest(body: unknown): ValidatedDeleteAccountRequest {
  const obj = expectObject(body, 'body');
  assertExactKeys(obj, ['reauthToken', 'confirmation']);
  if (obj.confirmation !== 'DELETE_MY_ACCOUNT') {
    throw authBadRequest('BAD_REQUEST', 'Invalid confirmation');
  }
  return { reauthToken: expectReauthToken(obj.reauthToken) };
}

export function validateDeviceEnrollRequest(body: unknown): ValidatedDeviceEnrollRequest {
  const obj = expectObject(body, 'body');
  assertExactKeys(obj, ['enrollmentToken', 'deviceBundle', 'proof']);
  if (
    typeof obj.enrollmentToken !== 'string' ||
    obj.enrollmentToken.length < 20 ||
    obj.enrollmentToken.length > 2048 ||
    CONTROL_CHAR_RE.test(obj.enrollmentToken)
  ) {
    throw authBadRequest('BAD_REQUEST', 'Invalid enrollmentToken');
  }
  return {
    enrollmentToken: obj.enrollmentToken,
    deviceBundle: validateDeviceBundle(obj.deviceBundle),
    proof: validateDeviceProof(obj.proof)
  };
}

export function validateDeviceApprovalRequest(body: unknown): ValidatedDeviceApprovalRequest {
  const obj = expectObject(body, 'body');
  assertExactKeys(obj, ['approvalSignature', 'approvingDeviceId', 'reauthToken']);
  const approvalSignature = expectB64Bytes(obj.approvalSignature, SIGNATURE_BYTES, 'approvalSignature');
  if (!isUuid(obj.approvingDeviceId)) {
    throw authBadRequest('BAD_REQUEST', 'approvingDeviceId must be a UUID');
  }
  return {
    approvalSignature,
    approvingDeviceId: obj.approvingDeviceId,
    reauthToken: expectReauthToken(obj.reauthToken)
  };
}

export function validateSecurityEventRequest(body: unknown): ValidatedSecurityEventRequest {
  const obj = expectObject(body, 'body');
  assertExactKeys(obj, ['kind']);
  if (obj.kind !== 'rooted' && obj.kind !== 'emulator') {
    throw authBadRequest('BAD_REQUEST', 'kind must be rooted or emulator');
  }
  return { kind: obj.kind };
}
