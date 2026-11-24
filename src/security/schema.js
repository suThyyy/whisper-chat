/*
 * Hand-written validator for contracts/e2ee-envelope.schema.json (envelope + recallControl)
 * plus the rules JSON Schema cannot express (contracts/FROZEN.md): exact decoded byte lengths,
 * canonical base64url, sorted unique recipients, wraps one-to-one with recipients, sorted
 * rosterRevision.deviceVersions, sender device present in recipients.
 *
 * No ajv in product code: keeps the bundle small and behaviour identical on Hermes.
 */
import { formatFail } from './errors';
import { MAX_ROSTER_DEVICES } from './roster';
import { TAG_BYTES, KEY_BYTES, SALT_BYTES, NONCE_BYTES, SIGNATURE_BYTES } from './primitives';
import {
  expectB64,
  expectInt,
  expectUuid,
  expectArray,
  sameDeviceRef,
  expectCounter,
  expectExactKeys,
  compareDeviceRef,
} from './validate';

export const VERSION = 'wc-e2ee-v1';
export const SUITE = 'X25519-HKDFSHA256-A256GCM-Ed25519';
export const MAX_PAYLOAD_CIPHERTEXT_CHARS = 16384;
export const MAX_ENVELOPE_BYTES = 256 * 1024;
export const MESSAGE_TYPES = ['text', 'attachment'];

const ENVELOPE_KEYS = ['version', 'suite', 'header', 'recipients', 'payload', 'wraps', 'signature'];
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
  'rosterHash',
];
const RECIPIENT_KEYS = ['userId', 'deviceId', 'keyVersion'];
const WRAP_KEYS = ['userId', 'deviceId', 'keyVersion', 'salt', 'nonce', 'ciphertext', 'tag'];
const RECALL_KEYS = [
  'version',
  'domain',
  'action',
  'chatId',
  'messageId',
  'actorUid',
  'actorDid',
  'actorKeyVersion',
  'controlId',
  'issuedAt',
  'signature',
];

export function validateRosterRevision(rev) {
  expectExactKeys(rev, ['membershipVersion', 'deviceVersions'], 'rosterRevision');
  expectInt(rev.membershipVersion, 1, 'membershipVersion');
  expectArray(rev.deviceVersions, 1, 10, 'deviceVersions');
  for (let i = 0; i < rev.deviceVersions.length; i += 1) {
    const dv = rev.deviceVersions[i];
    expectExactKeys(dv, ['userId', 'version'], 'deviceVersion');
    expectUuid(dv.userId, 'deviceVersion.userId');
    expectInt(dv.version, 1, 'deviceVersion.version');
    if (i > 0 && !(rev.deviceVersions[i - 1].userId < dv.userId)) {
      formatFail('deviceVersions must be sorted by userId without duplicates');
    }
  }
  return rev;
}

export function validateHeader(h) {
  expectExactKeys(h, HEADER_KEYS, 'header');
  expectUuid(h.chatId, 'chatId');
  expectUuid(h.messageId, 'messageId');
  expectUuid(h.senderUserId, 'senderUserId');
  expectUuid(h.senderDeviceId, 'senderDeviceId');
  expectInt(h.senderKeyVersion, 1, 'senderKeyVersion');
  expectCounter(h.senderCounter, 'senderCounter');
  if (!MESSAGE_TYPES.includes(h.type)) formatFail('header.type');
  expectInt(h.clientSentAt, 0, 'clientSentAt');
  if (h.expiresAt !== null) expectInt(h.expiresAt, 0, 'expiresAt');
  validateRosterRevision(h.rosterRevision);
  expectB64(h.rosterHash, KEY_BYTES, 'rosterHash');
  return h;
}

export function validateRecipients(recipients) {
  expectArray(recipients, 1, MAX_ROSTER_DEVICES, 'recipients');
  for (let i = 0; i < recipients.length; i += 1) {
    const r = recipients[i];
    expectExactKeys(r, RECIPIENT_KEYS, 'recipient');
    expectUuid(r.userId, 'recipient.userId');
    expectUuid(r.deviceId, 'recipient.deviceId');
    expectInt(r.keyVersion, 1, 'recipient.keyVersion');
    if (i > 0 && compareDeviceRef(recipients[i - 1], r) >= 0) {
      formatFail('recipients must be sorted and unique');
    }
    if (
      i > 0 &&
      recipients[i - 1].userId === r.userId &&
      recipients[i - 1].deviceId === r.deviceId
    ) {
      formatFail('recipients: device listed twice');
    }
  }
  return recipients;
}

export function validateSealed(p) {
  expectExactKeys(p, ['nonce', 'ciphertext', 'tag'], 'payload');
  expectB64(p.nonce, NONCE_BYTES, 'payload.nonce');
  if (typeof p.ciphertext !== 'string' || p.ciphertext.length > MAX_PAYLOAD_CIPHERTEXT_CHARS) {
    formatFail('payload.ciphertext too large');
  }
  expectB64(p.ciphertext, undefined, 'payload.ciphertext');
  expectB64(p.tag, TAG_BYTES, 'payload.tag');
  return p;
}

export function validateWraps(wraps, recipients) {
  expectArray(wraps, 1, MAX_ROSTER_DEVICES, 'wraps');
  if (wraps.length !== recipients.length) formatFail('wraps must match recipients');
  for (let i = 0; i < wraps.length; i += 1) {
    const w = wraps[i];
    expectExactKeys(w, WRAP_KEYS, 'wrap');
    expectUuid(w.userId, 'wrap.userId');
    expectUuid(w.deviceId, 'wrap.deviceId');
    expectInt(w.keyVersion, 1, 'wrap.keyVersion');
    if (!sameDeviceRef(w, recipients[i])) formatFail('wraps must match recipients one-to-one');
    expectB64(w.salt, SALT_BYTES, 'wrap.salt');
    expectB64(w.nonce, NONCE_BYTES, 'wrap.nonce');
    expectB64(w.ciphertext, KEY_BYTES, 'wrap.ciphertext');
    expectB64(w.tag, TAG_BYTES, 'wrap.tag');
  }
  return wraps;
}

/** Full structural validation of a wc-e2ee-v1 message envelope (no crypto). */
export function validateEnvelope(env) {
  expectExactKeys(env, ENVELOPE_KEYS, 'envelope');
  if (env.version !== VERSION) formatFail('unsupported version');
  if (env.suite !== SUITE) formatFail('unsupported suite');
  validateHeader(env.header);
  validateRecipients(env.recipients);
  const senderRef = {
    userId: env.header.senderUserId,
    deviceId: env.header.senderDeviceId,
    keyVersion: env.header.senderKeyVersion,
  };
  if (!env.recipients.some((r) => sameDeviceRef(r, senderRef))) {
    formatFail('sender device must be a recipient');
  }
  validateSealed(env.payload);
  validateWraps(env.wraps, env.recipients);
  expectB64(env.signature, SIGNATURE_BYTES, 'signature');
  return env;
}

/** Structural validation of a signed recall control. */
export function validateRecallControl(c) {
  expectExactKeys(c, RECALL_KEYS, 'recallControl');
  if (c.version !== VERSION) formatFail('unsupported version');
  if (c.domain !== 'whisperchat/control/v1') formatFail('domain');
  if (c.action !== 'recall') formatFail('action');
  expectUuid(c.chatId, 'chatId');
  expectUuid(c.messageId, 'messageId');
  expectUuid(c.actorUid, 'actorUid');
  expectUuid(c.actorDid, 'actorDid');
  expectInt(c.actorKeyVersion, 1, 'actorKeyVersion');
  expectUuid(c.controlId, 'controlId');
  expectInt(c.issuedAt, 0, 'issuedAt');
  expectB64(c.signature, SIGNATURE_BYTES, 'signature');
  return c;
}
