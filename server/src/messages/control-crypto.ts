/*
 * Signed recall control (contracts/e2ee-envelope.schema.json#/$defs/recallControl).
 * Signed bytes: UTF8("whisperchat/control/v1") || 0x00 || UTF8(JCS(control without signature)),
 * identical to src/security/control.js (golden vector tests/security/vectors.json "recall").
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  canonicalBytes,
  concatBytes,
  formatFail,
  fromBase64Url,
  isPlainObject,
  isUuid,
  utf8Encode,
  VERSION
} from '../crypto-verification/index.js';

export const DOMAIN_CONTROL = 'whisperchat/control/v1';
const KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;

export interface RecallControl {
  version: string;
  domain: string;
  action: 'recall';
  chatId: string;
  messageId: string;
  actorUid: string;
  actorDid: string;
  actorKeyVersion: number;
  controlId: string;
  issuedAt: number;
  signature: string;
}

const RECALL_KEYS = [
  'action',
  'actorDid',
  'actorKeyVersion',
  'actorUid',
  'chatId',
  'controlId',
  'domain',
  'issuedAt',
  'messageId',
  'signature',
  'version'
];

const isInt = (value: unknown, min: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min;

/** Exact-schema check; throws FormatError. */
export function validateRecallControl(value: unknown): RecallControl {
  if (!isPlainObject(value)) formatFail('recallControl');
  const keys = Object.keys(value).sort();
  if (keys.length !== RECALL_KEYS.length || keys.some((k, i) => k !== RECALL_KEYS[i])) formatFail('recallControl keys');
  const c = value;
  if (c.version !== VERSION) formatFail('version');
  if (c.domain !== DOMAIN_CONTROL) formatFail('domain');
  if (c.action !== 'recall') formatFail('action');
  for (const field of ['chatId', 'messageId', 'actorUid', 'actorDid', 'controlId'] as const) {
    if (!isUuid(c[field])) formatFail(field);
  }
  if (!isInt(c.actorKeyVersion, 1)) formatFail('actorKeyVersion');
  if (!isInt(c.issuedAt, 0)) formatFail('issuedAt');
  fromBase64Url(c.signature, SIGNATURE_BYTES);
  return c as unknown as RecallControl;
}

export function controlSigningBytes(control: RecallControl): Uint8Array {
  const { signature: _signature, ...unsigned } = control;
  void _signature;
  return concatBytes(utf8Encode(DOMAIN_CONTROL), Uint8Array.of(0), canonicalBytes(unsigned));
}

/** Strict RFC 8032 verification (zip215 off, as for envelopes). Never throws. */
export function verifyRecallSignature(control: RecallControl, actorEd25519Public: string): boolean {
  try {
    const publicKey = fromBase64Url(actorEd25519Public, KEY_BYTES);
    const signature = fromBase64Url(control.signature, SIGNATURE_BYTES);
    return ed25519.verify(signature, controlSigningBytes(control), publicKey, { zip215: false }) === true;
  } catch {
    return false;
  }
}
