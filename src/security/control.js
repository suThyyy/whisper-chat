/*
 * Signed recall control (plan section 5 "File và control messages").
 * Signed bytes: UTF8("whisperchat/control/v1") || 0x00 || UTF8(JCS(control without signature)),
 * mirroring the envelope signature construction.
 */
import { parseStrictJson } from './jcs';
import { domainBytes } from './envelope';
import { toBase64Url, fromBase64Url } from './bytes';
import { VERSION, validateRecallControl } from './schema';
import { KEY_BYTES, ed25519Sign, ed25519Verify } from './primitives';
import { formatFail, E2EEInputError, E2EEVerificationError } from './errors';

export const DOMAIN_CONTROL = 'whisperchat/control/v1';

const unsigned = (c) => ({
  version: c.version,
  domain: c.domain,
  action: c.action,
  chatId: c.chatId,
  messageId: c.messageId,
  actorUid: c.actorUid,
  actorDid: c.actorDid,
  actorKeyVersion: c.actorKeyVersion,
  controlId: c.controlId,
  issuedAt: c.issuedAt,
});

export const controlSigningBytes = (c) => domainBytes(DOMAIN_CONTROL, unsigned(c));

/**
 * @param {{actor:{userId,deviceId,keyVersion,keys}, chatId, messageId, controlId, issuedAt}} p
 * @returns {object} signed recall control (schema recallControl)
 */
export function createRecallControl(p) {
  const c = {
    version: VERSION,
    domain: DOMAIN_CONTROL,
    action: 'recall',
    chatId: p.chatId,
    messageId: p.messageId,
    actorUid: p.actor && p.actor.userId,
    actorDid: p.actor && p.actor.deviceId,
    actorKeyVersion: p.actor && p.actor.keyVersion,
    controlId: p.controlId,
    issuedAt: p.issuedAt,
    signature: 'A'.repeat(86),
  };
  try {
    validateRecallControl(c);
  } catch (e) {
    throw new E2EEInputError(e.message);
  }
  c.signature = toBase64Url(ed25519Sign(controlSigningBytes(c), p.actor.keys.ed25519Seed));
  return c;
}

/**
 * @param {string|Uint8Array|object} input
 * @param {{actorEd25519Public:string, expectedChatId?:string, expectedMessageId?:string}} p
 *        actorEd25519Public: trusted key of (actorUid, actorDid, actorKeyVersion) from the roster
 * @returns {object} the validated control
 * @throws {E2EEVerificationError}
 */
export function verifyRecallControl(input, p) {
  try {
    const c =
      typeof input === 'string' || input instanceof Uint8Array
        ? parseStrictJson(input, { maxLength: 4096 })
        : input;
    validateRecallControl(c);
    if (p.expectedChatId !== undefined && c.chatId !== p.expectedChatId) formatFail('chat');
    if (p.expectedMessageId !== undefined && c.messageId !== p.expectedMessageId) formatFail('mid');
    const pub = fromBase64Url(p.actorEd25519Public, KEY_BYTES);
    if (!ed25519Verify(fromBase64Url(c.signature, 64), controlSigningBytes(c), pub)) {
      formatFail('signature');
    }
    return c;
  } catch (e) {
    throw new E2EEVerificationError();
  }
}
