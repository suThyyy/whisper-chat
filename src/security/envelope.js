/*
 * wc-e2ee-v1 message envelope (docs/plan/02-final-plan.md section 5).
 *
 * Sender: CK=random(32), payload nonce=random(12), payload=GCM(CK,nonce,UTF8(JCS(plaintext)),AAD);
 * for EVERY device in the roster (sender's own devices included):
 *   Z=X25519(senderX, recipientX) (reject all-zero), salt=random(32),
 *   KW=HKDF-SHA256(Z, salt, "whisperchat/keywrap/v1"||0x00||JCS(context), 32),
 *   wrap=GCM(KW, random(12), CK, wrapAAD);
 * signature=Ed25519(senderSeed, "whisperchat/envelope/v1"||0x00||JCS(envelope w/o signature)).
 *
 * Receiver order: strict parse + schema -> roster/identity -> signature -> unwrap -> GCM ->
 * UTF-8/JSON parse. Any failure -> one E2EEVerificationError.
 */
import { resolveRandom } from './random';
import { canonicalize, canonicalBytes, parseStrictJson } from './jcs';
import { formatFail, E2EEInputError, E2EEVerificationError } from './errors';
import { normalizeRoster, findRosterEntry, computeRosterHash } from './roster';
import {
  isUuid,
  expectInt,
  expectUuid,
  isPlainObject,
  expectCounter,
  sameDeviceRef,
} from './validate';
import {
  wipe,
  utf8Encode,
  utf8Decode,
  equalBytes,
  concatBytes,
  toBase64Url,
  fromBase64Url,
} from './bytes';
import {
  SUITE,
  VERSION,
  MESSAGE_TYPES,
  validateEnvelope,
  MAX_ENVELOPE_BYTES,
  validateRecipients,
  validateRosterRevision,
} from './schema';
import {
  gcmOpen,
  gcmSeal,
  KEY_BYTES,
  SALT_BYTES,
  hkdfSha256,
  NONCE_BYTES,
  ed25519Sign,
  sha256Bytes,
  ed25519Verify,
  x25519PublicKey,
  ed25519PublicKey,
  x25519SharedSecret,
} from './primitives';

export const DOMAIN_CONTENT = 'whisperchat/content/v1';
export const DOMAIN_KEYWRAP_INFO = 'whisperchat/keywrap/v1';
export const DOMAIN_KEYWRAP_AAD = 'whisperchat/keywrap-aad/v1';
export const DOMAIN_ENVELOPE_SIGNATURE = 'whisperchat/envelope/v1';

const NUL = Uint8Array.of(0);

/** Domain-separated bytes: UTF8(domain) || 0x00 || UTF8(JCS(value)). */
export function domainBytes(domain, value) {
  return concatBytes(utf8Encode(domain), NUL, canonicalBytes(value));
}

/** AAD = UTF8(JCS({domain, version, suite, header, recipients})). */
export function buildContentAad({ version, suite, header, recipients }) {
  return canonicalBytes({ domain: DOMAIN_CONTENT, version, suite, header, recipients });
}

export function buildWrapContext(header, recipient) {
  return {
    version: VERSION,
    chatId: header.chatId,
    messageId: header.messageId,
    senderUserId: header.senderUserId,
    senderDeviceId: header.senderDeviceId,
    senderKeyVersion: header.senderKeyVersion,
    recipientUserId: recipient.userId,
    recipientDeviceId: recipient.deviceId,
    recipientKeyVersion: recipient.keyVersion,
    rosterHash: header.rosterHash,
  };
}

/** HKDF info = UTF8("whisperchat/keywrap/v1") || 0x00 || UTF8(JCS(context)). */
export const buildWrapInfo = (context) => domainBytes(DOMAIN_KEYWRAP_INFO, context);

/** wrapAAD = UTF8(JCS({domain, contentAADHash: b64url(SHA256(AAD)), context})). */
export function buildWrapAad(contentAad, context) {
  return canonicalBytes({
    domain: DOMAIN_KEYWRAP_AAD,
    contentAADHash: toBase64Url(sha256Bytes(contentAad)),
    context,
  });
}

export function deriveWrapKey(sharedSecret, salt, context) {
  return hkdfSha256(sharedSecret, salt, buildWrapInfo(context), KEY_BYTES);
}

function withoutSignature(env) {
  return {
    version: env.version,
    suite: env.suite,
    header: env.header,
    recipients: env.recipients,
    payload: env.payload,
    wraps: env.wraps,
  };
}

/** Bytes signed by the sender: "whisperchat/envelope/v1" || 0x00 || JCS(envelope w/o signature). */
export const envelopeSigningBytes = (env) =>
  domainBytes(DOMAIN_ENVELOPE_SIGNATURE, withoutSignature(env));

/** Canonical wire text of an envelope (what the client POSTs and persists in its outbox). */
export const serializeEnvelope = (env) => canonicalize(env);

/** envelopeHash = b64url(SHA256(UTF8(JCS(envelope)))) — idempotency comparison. */
export const computeEnvelopeHash = (env) => toBase64Url(sha256Bytes(canonicalBytes(env)));

/** Strict parse + structural validation. Throws E2EEVerificationError on any problem. */
export function parseEnvelope(input) {
  try {
    const env =
      typeof input === 'string' || input instanceof Uint8Array
        ? parseStrictJson(input, { maxLength: MAX_ENVELOPE_BYTES })
        : input;
    return validateEnvelope(env);
  } catch (e) {
    throw new E2EEVerificationError();
  }
}

/**
 * Verify the sender signature of an already-validated envelope against a public key
 * (base64url or bytes). Returns boolean. Used by the server and by decryptMessage.
 */
export function verifyEnvelopeSignature(env, senderEd25519Public) {
  try {
    const pub =
      typeof senderEd25519Public === 'string'
        ? fromBase64Url(senderEd25519Public, KEY_BYTES)
        : senderEd25519Public;
    return ed25519Verify(fromBase64Url(env.signature, 64), envelopeSigningBytes(env), pub);
  } catch (e) {
    return false;
  }
}

const refOf = (u, d, k) => ({ userId: u, deviceId: d, keyVersion: k });

function checkLocalKeys(keys, entry) {
  return (
    equalBytes(x25519PublicKey(keys.x25519SecretKey), fromBase64Url(entry.x25519Public, 32)) &&
    equalBytes(ed25519PublicKey(keys.ed25519Seed), fromBase64Url(entry.ed25519Public, 32))
  );
}

/**
 * Encrypt + sign one message for all devices of `roster`.
 *
 * @param {object} p
 * @param {{userId:string,deviceId:string,keyVersion:number,keys:object}} p.sender
 *        keys = generateDeviceKeys()/deviceKeysFromSecrets() result of the sending device.
 * @param {string} p.chatId
 * @param {string} p.messageId
 * @param {string|bigint} p.senderCounter canonical decimal (string recommended)
 * @param {'text'|'attachment'} p.type
 * @param {number} p.clientSentAt integer ms
 * @param {number|null} [p.expiresAt] integer ms or null
 * @param {{membershipVersion:number,deviceVersions:Array}} p.rosterRevision
 * @param {Array} p.roster public roster: [{userId,deviceId,keyVersion,x25519Public,ed25519Public}]
 * @param {object} p.plaintext JSON object (see plaintext.js helpers)
 * @param {object} [options] { randomBytes } — TESTS ONLY (golden vectors)
 * @returns {object} envelope (plain object, schema-valid)
 */
export function encryptMessage(p, options) {
  const random = resolveRandom(options);
  let roster;
  let header;
  let senderEntry;
  try {
    if (!isPlainObject(p) || !isPlainObject(p.sender)) formatFail('missing sender');
    const { sender } = p;
    expectUuid(sender.userId, 'sender.userId');
    expectUuid(sender.deviceId, 'sender.deviceId');
    expectInt(sender.keyVersion, 1, 'sender.keyVersion');
    if (!isUuid(p.chatId) || !isUuid(p.messageId)) formatFail('chatId/messageId must be UUIDs');
    const counter =
      typeof p.senderCounter === 'bigint' ? p.senderCounter.toString() : p.senderCounter;
    expectCounter(counter, 'senderCounter');
    if (!MESSAGE_TYPES.includes(p.type)) formatFail('type must be text|attachment');
    expectInt(p.clientSentAt, 0, 'clientSentAt');
    const expiresAt = p.expiresAt === undefined ? null : p.expiresAt;
    if (expiresAt !== null) expectInt(expiresAt, 0, 'expiresAt');
    validateRosterRevision(p.rosterRevision);
    if (!isPlainObject(p.plaintext)) formatFail('plaintext must be a JSON object');

    roster = normalizeRoster(p.roster);
    const found = findRosterEntry(roster, sender);
    if (!found) formatFail('roster must include the sender device');
    senderEntry = found.entry;
    if (!checkLocalKeys(sender.keys, senderEntry)) formatFail('sender keys do not match roster');

    header = {
      chatId: p.chatId,
      messageId: p.messageId,
      senderUserId: sender.userId,
      senderDeviceId: sender.deviceId,
      senderKeyVersion: sender.keyVersion,
      senderCounter: counter,
      type: p.type,
      clientSentAt: p.clientSentAt,
      expiresAt,
      rosterRevision: {
        membershipVersion: p.rosterRevision.membershipVersion,
        deviceVersions: p.rosterRevision.deviceVersions.map((d) => ({
          userId: d.userId,
          version: d.version,
        })),
      },
      rosterHash: computeRosterHash(roster),
    };
  } catch (e) {
    if (e instanceof E2EEInputError) throw e;
    throw new E2EEInputError(e && e.message ? e.message : 'invalid message input');
  }

  const recipients = roster.map((r) => refOf(r.userId, r.deviceId, r.keyVersion));
  validateRecipients(recipients);
  const ck = random(KEY_BYTES);
  const nonce = random(NONCE_BYTES);
  const aad = buildContentAad({ version: VERSION, suite: SUITE, header, recipients });
  let pt;
  try {
    pt = canonicalBytes(p.plaintext);
  } catch (e) {
    wipe(ck);
    throw new E2EEInputError('plaintext is not canonicalizable JSON');
  }
  const sealed = gcmSeal(ck, nonce, pt, aad);
  wipe(pt);

  const wraps = [];
  try {
    for (let i = 0; i < roster.length; i += 1) {
      const r = roster[i];
      const z = x25519SharedSecret(
        p.sender.keys.x25519SecretKey,
        fromBase64Url(r.x25519Public, 32)
      );
      const salt = random(SALT_BYTES);
      const context = buildWrapContext(header, recipients[i]);
      const kw = deriveWrapKey(z, salt, context);
      const wrapNonce = random(NONCE_BYTES);
      const w = gcmSeal(kw, wrapNonce, ck, buildWrapAad(aad, context));
      wipe(z, kw);
      wraps.push({
        userId: r.userId,
        deviceId: r.deviceId,
        keyVersion: r.keyVersion,
        salt: toBase64Url(salt),
        nonce: toBase64Url(wrapNonce),
        ciphertext: toBase64Url(w.ciphertext),
        tag: toBase64Url(w.tag),
      });
    }
  } catch (e) {
    throw new E2EEInputError('invalid recipient public key');
  } finally {
    wipe(ck);
  }

  const env = {
    version: VERSION,
    suite: SUITE,
    header,
    recipients,
    payload: {
      nonce: toBase64Url(nonce),
      ciphertext: toBase64Url(sealed.ciphertext),
      tag: toBase64Url(sealed.tag),
    },
    wraps,
  };
  env.signature = toBase64Url(ed25519Sign(envelopeSigningBytes(env), p.sender.keys.ed25519Seed));
  try {
    validateEnvelope(env);
  } catch (e) {
    throw new E2EEInputError('message too large or invalid');
  }
  return env;
}

/**
 * Verify + decrypt an envelope for the local device.
 *
 * @param {string|Uint8Array|object} input envelope JSON text/bytes (preferred) or parsed object
 * @param {object} p
 * @param {{userId:string,deviceId:string,keyVersion:number,keys:object}} p.recipient local device
 * @param {Array} p.roster TRUSTED public roster the message was sent to (caller has applied
 *        TOFU/key-change policy). Must hash to header.rosterHash and equal the recipients set.
 * @param {string} [p.expectedChatId] reject if the envelope is for another chat
 * @param {string} [p.expectedMessageId] reject if the envelope has another messageId
 * @returns {{header:object, plaintext:object, envelope:object}}
 * @throws {E2EEVerificationError} for every failure, without detail
 */
export function decryptMessage(input, p) {
  let ck;
  let z;
  let kw;
  try {
    // 1. strict parse + schema
    const env =
      typeof input === 'string' || input instanceof Uint8Array
        ? parseStrictJson(input, { maxLength: MAX_ENVELOPE_BYTES })
        : input;
    validateEnvelope(env);
    const { header } = env;
    if (p.expectedChatId !== undefined && header.chatId !== p.expectedChatId) formatFail('chat');
    if (p.expectedMessageId !== undefined && header.messageId !== p.expectedMessageId) {
      formatFail('messageId');
    }

    // 2. roster identity: trusted roster must be exactly the signed audience
    const roster = normalizeRoster(p.roster);
    if (computeRosterHash(roster) !== header.rosterHash) formatFail('rosterHash');
    if (roster.length !== env.recipients.length) formatFail('recipients');
    for (let i = 0; i < roster.length; i += 1) {
      if (!sameDeviceRef(roster[i], env.recipients[i])) formatFail('recipients');
    }
    const senderRef = refOf(header.senderUserId, header.senderDeviceId, header.senderKeyVersion);
    const sender = findRosterEntry(roster, senderRef);
    if (!sender) formatFail('sender');

    // 3. signature before any secret-key operation
    if (!verifyEnvelopeSignature(env, sender.entry.ed25519Public)) formatFail('signature');

    // 4. unwrap content key for this device
    const { recipient } = p;
    const me = findRosterEntry(
      roster,
      refOf(recipient.userId, recipient.deviceId, recipient.keyVersion)
    );
    if (!me) formatFail('not a recipient');
    if (
      !equalBytes(
        x25519PublicKey(recipient.keys.x25519SecretKey),
        fromBase64Url(me.entry.x25519Public, 32)
      )
    ) {
      formatFail('local key mismatch');
    }
    const wrap = env.wraps[me.index];
    const aad = buildContentAad(env);
    const context = buildWrapContext(header, env.recipients[me.index]);
    z = x25519SharedSecret(
      recipient.keys.x25519SecretKey,
      fromBase64Url(sender.entry.x25519Public, 32)
    );
    kw = deriveWrapKey(z, fromBase64Url(wrap.salt, SALT_BYTES), context);
    ck = gcmOpen(
      kw,
      fromBase64Url(wrap.nonce, NONCE_BYTES),
      fromBase64Url(wrap.ciphertext, KEY_BYTES),
      fromBase64Url(wrap.tag, 16),
      buildWrapAad(aad, context)
    );

    // 5. content GCM, then 6. parse
    const pt = gcmOpen(
      ck,
      fromBase64Url(env.payload.nonce, NONCE_BYTES),
      fromBase64Url(env.payload.ciphertext),
      fromBase64Url(env.payload.tag, 16),
      aad
    );
    const plaintext = parseStrictJson(utf8Decode(pt));
    wipe(pt);
    if (!isPlainObject(plaintext)) formatFail('plaintext');
    return { header, plaintext, envelope: env };
  } catch (e) {
    throw new E2EEVerificationError();
  } finally {
    wipe(ck, z, kw);
  }
}
