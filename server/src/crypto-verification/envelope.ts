/*
 * wc-e2ee-v1 envelope: structural validation (contracts/e2ee-envelope.schema.json plus the
 * FROZEN.md rules JSON Schema cannot express), hashing and Ed25519 signature verification.
 *
 * The server never decrypts: payload and wraps are only length-checked ciphertext.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  canonicalBytes,
  concatBytes,
  formatFail,
  fromBase64Url,
  isPlainObject,
  toBase64Url,
  utf8Encode
} from './encoding.js';

export const VERSION = 'wc-e2ee-v1';
export const SUITE = 'X25519-HKDFSHA256-A256GCM-Ed25519';
export const DOMAIN_ENVELOPE_SIGNATURE = 'whisperchat/envelope/v1';
export const MAX_ENVELOPE_BYTES = 256 * 1024;
export const MAX_PAYLOAD_CIPHERTEXT_CHARS = 16384;
export const MAX_ROSTER_DEVICES = 30;
/** DECIMAL(39,0) column bound for senderCounter. */
export const MAX_COUNTER = 10n ** 39n - 1n;

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SIGNATURE_BYTES = 64;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COUNTER_RE = /^(0|[1-9][0-9]*)$/;

export interface DeviceRef {
  userId: string;
  deviceId: string;
  keyVersion: number;
}

export interface RosterRevision {
  membershipVersion: number;
  deviceVersions: Array<{ userId: string; version: number }>;
}

export interface EnvelopeHeader {
  chatId: string;
  messageId: string;
  senderUserId: string;
  senderDeviceId: string;
  senderKeyVersion: number;
  senderCounter: string;
  type: 'text' | 'attachment';
  clientSentAt: number;
  expiresAt: number | null;
  rosterRevision: RosterRevision;
  rosterHash: string;
}

export interface Sealed {
  nonce: string;
  ciphertext: string;
  tag: string;
}

export interface Wrap extends DeviceRef {
  salt: string;
  nonce: string;
  ciphertext: string;
  tag: string;
}

export interface Envelope {
  version: typeof VERSION;
  suite: typeof SUITE;
  header: EnvelopeHeader;
  recipients: DeviceRef[];
  payload: Sealed;
  wraps: Wrap[];
  signature: string;
}

/** Public roster entry, as returned by GET /chats/:id/roster. */
export interface RosterDevice extends DeviceRef {
  x25519Public: string;
  ed25519Public: string;
}

export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_RE.test(value);

function expectExactKeys(value: unknown, keys: readonly string[], name: string): Record<string, unknown> {
  if (!isPlainObject(value)) formatFail(`${name} must be an object`);
  const own = Object.keys(value);
  if (own.length !== keys.length || !keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))) {
    formatFail(`${name} has unknown or missing fields`);
  }
  return value;
}

function expectUuid(value: unknown, name: string): string {
  if (!isUuid(value)) formatFail(`${name} must be a lowercase UUID`);
  return value;
}

function expectInt(value: unknown, min: number, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    formatFail(`${name} must be an integer >= ${min}`);
  }
  return value;
}

function expectArray(value: unknown, min: number, max: number, name: string): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    formatFail(`${name} must have ${min}..${max} items`);
  }
  return value;
}

function expectB64(value: unknown, length: number | undefined, name: string): void {
  if (typeof value !== 'string' || value.length === 0) formatFail(`${name} must be base64url`);
  fromBase64Url(value, length);
}

export function compareDeviceRef(a: DeviceRef, b: DeviceRef): number {
  if (a.userId !== b.userId) return a.userId < b.userId ? -1 : 1;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  return a.keyVersion - b.keyVersion;
}

export const sameDeviceRef = (a: DeviceRef, b: DeviceRef): boolean =>
  a.userId === b.userId && a.deviceId === b.deviceId && a.keyVersion === b.keyVersion;

function validateRosterRevision(value: unknown): void {
  const rev = expectExactKeys(value, ['membershipVersion', 'deviceVersions'], 'rosterRevision');
  expectInt(rev.membershipVersion, 1, 'membershipVersion');
  const versions = expectArray(rev.deviceVersions, 1, 10, 'deviceVersions');
  let previous: string | null = null;
  for (const item of versions) {
    const dv = expectExactKeys(item, ['userId', 'version'], 'deviceVersion');
    const userId = expectUuid(dv.userId, 'deviceVersion.userId');
    expectInt(dv.version, 1, 'deviceVersion.version');
    if (previous !== null && !(previous < userId)) formatFail('deviceVersions must be sorted and unique');
    previous = userId;
  }
}

const HEADER_KEYS = [
  'chatId',
  'messageId',
  'senderUserId',
  'senderDeviceId',
  'senderKeyVersion',
  'senderCounter',
  'type',
  'clientSentAt',
  'expiresAt',
  'rosterRevision',
  'rosterHash'
] as const;

function validateHeader(value: unknown): void {
  const h = expectExactKeys(value, HEADER_KEYS, 'header');
  expectUuid(h.chatId, 'chatId');
  expectUuid(h.messageId, 'messageId');
  expectUuid(h.senderUserId, 'senderUserId');
  expectUuid(h.senderDeviceId, 'senderDeviceId');
  expectInt(h.senderKeyVersion, 1, 'senderKeyVersion');
  if (typeof h.senderCounter !== 'string' || h.senderCounter.length > 40 || !COUNTER_RE.test(h.senderCounter)) {
    formatFail('senderCounter must be a canonical decimal string');
  }
  if (BigInt(h.senderCounter) > MAX_COUNTER) formatFail('senderCounter out of range');
  if (h.type !== 'text' && h.type !== 'attachment') formatFail('header.type');
  expectInt(h.clientSentAt, 0, 'clientSentAt');
  if (h.expiresAt !== null) expectInt(h.expiresAt, 0, 'expiresAt');
  validateRosterRevision(h.rosterRevision);
  expectB64(h.rosterHash, KEY_BYTES, 'rosterHash');
}

function validateDeviceRef(value: unknown, keys: readonly string[], name: string): DeviceRef {
  const ref = expectExactKeys(value, keys, name);
  return {
    userId: expectUuid(ref.userId, `${name}.userId`),
    deviceId: expectUuid(ref.deviceId, `${name}.deviceId`),
    keyVersion: expectInt(ref.keyVersion, 1, `${name}.keyVersion`)
  };
}

const WRAP_KEYS = ['userId', 'deviceId', 'keyVersion', 'salt', 'nonce', 'ciphertext', 'tag'] as const;

/**
 * Full structural validation (no crypto). Throws FormatError. The result is the same object,
 * narrowed to Envelope.
 */
export function validateEnvelope(value: unknown): Envelope {
  const env = expectExactKeys(
    value,
    ['version', 'suite', 'header', 'recipients', 'payload', 'wraps', 'signature'],
    'envelope'
  );
  if (env.version !== VERSION) formatFail('unsupported version');
  if (env.suite !== SUITE) formatFail('unsupported suite');
  validateHeader(env.header);
  const header = env.header as EnvelopeHeader;

  const recipients = expectArray(env.recipients, 1, MAX_ROSTER_DEVICES, 'recipients').map((r) =>
    validateDeviceRef(r, ['userId', 'deviceId', 'keyVersion'], 'recipient')
  );
  for (let i = 1; i < recipients.length; i += 1) {
    const prev = recipients[i - 1] as DeviceRef;
    const cur = recipients[i] as DeviceRef;
    if (compareDeviceRef(prev, cur) >= 0) formatFail('recipients must be sorted and unique');
    if (prev.userId === cur.userId && prev.deviceId === cur.deviceId) formatFail('recipient device listed twice');
  }
  const senderRef = {
    userId: header.senderUserId,
    deviceId: header.senderDeviceId,
    keyVersion: header.senderKeyVersion
  };
  if (!recipients.some((r) => sameDeviceRef(r, senderRef))) formatFail('sender device must be a recipient');

  const payload = expectExactKeys(env.payload, ['nonce', 'ciphertext', 'tag'], 'payload');
  expectB64(payload.nonce, NONCE_BYTES, 'payload.nonce');
  if (typeof payload.ciphertext !== 'string' || payload.ciphertext.length > MAX_PAYLOAD_CIPHERTEXT_CHARS) {
    formatFail('payload.ciphertext too large');
  }
  expectB64(payload.ciphertext, undefined, 'payload.ciphertext');
  expectB64(payload.tag, TAG_BYTES, 'payload.tag');

  const wraps = expectArray(env.wraps, 1, MAX_ROSTER_DEVICES, 'wraps');
  if (wraps.length !== recipients.length) formatFail('wraps must match recipients');
  wraps.forEach((item, i) => {
    const ref = validateDeviceRef(item, WRAP_KEYS, 'wrap');
    if (!sameDeviceRef(ref, recipients[i] as DeviceRef)) formatFail('wraps must match recipients one-to-one');
    const wrap = item as Record<string, unknown>;
    expectB64(wrap.salt, KEY_BYTES, 'wrap.salt');
    expectB64(wrap.nonce, NONCE_BYTES, 'wrap.nonce');
    expectB64(wrap.ciphertext, KEY_BYTES, 'wrap.ciphertext');
    expectB64(wrap.tag, TAG_BYTES, 'wrap.tag');
  });
  expectB64(env.signature, SIGNATURE_BYTES, 'signature');
  return env as unknown as Envelope;
}

export function sha256B64(bytes: Uint8Array): string {
  return toBase64Url(sha256(bytes));
}

/** envelopeHash = b64url(SHA256(UTF8(JCS(envelope)))). */
export function computeEnvelopeHash(env: Envelope): string {
  return sha256B64(canonicalBytes(env));
}

/** UTF8("whisperchat/envelope/v1") || 0x00 || UTF8(JCS(envelope without signature)). */
export function envelopeSigningBytes(env: Envelope): Uint8Array {
  const { signature: _signature, ...unsigned } = env;
  void _signature;
  return concatBytes(utf8Encode(DOMAIN_ENVELOPE_SIGNATURE), Uint8Array.of(0), canonicalBytes(unsigned));
}

/** Strict RFC 8032 Ed25519 verification (zip215 off, same as the client core). Never throws. */
export function verifyEnvelopeSignature(env: Envelope, senderEd25519Public: string): boolean {
  try {
    const publicKey = fromBase64Url(senderEd25519Public, KEY_BYTES);
    const signature = fromBase64Url(env.signature, SIGNATURE_BYTES);
    return ed25519.verify(signature, envelopeSigningBytes(env), publicKey, { zip215: false }) === true;
  } catch {
    return false;
  }
}

/** Sorted copy of the public roster with exactly the five public fields. */
export function normalizeRoster(roster: readonly RosterDevice[]): RosterDevice[] {
  if (roster.length < 1 || roster.length > MAX_ROSTER_DEVICES) formatFail('roster size');
  const copy = roster.map((e) => ({
    userId: expectUuid(e.userId, 'roster.userId'),
    deviceId: expectUuid(e.deviceId, 'roster.deviceId'),
    keyVersion: expectInt(e.keyVersion, 1, 'roster.keyVersion'),
    x25519Public: e.x25519Public,
    ed25519Public: e.ed25519Public
  }));
  for (const entry of copy) {
    expectB64(entry.x25519Public, KEY_BYTES, 'roster.x25519Public');
    expectB64(entry.ed25519Public, KEY_BYTES, 'roster.ed25519Public');
  }
  copy.sort(compareDeviceRef);
  for (let i = 1; i < copy.length; i += 1) {
    const prev = copy[i - 1] as RosterDevice;
    const cur = copy[i] as RosterDevice;
    if (prev.userId === cur.userId && prev.deviceId === cur.deviceId) formatFail('roster: duplicate device');
  }
  return copy;
}

/** rosterHash = b64url(SHA256(UTF8(JCS(sorted public roster)))). */
export function computeRosterHash(roster: readonly RosterDevice[]): string {
  return sha256B64(canonicalBytes(normalizeRoster(roster)));
}
