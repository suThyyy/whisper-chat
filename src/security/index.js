/*
 * Public API of the wc-e2ee-v1 client core. Pure JS on @noble/*; runs on Hermes and Node.
 * React Native: `react-native-get-random-values` must be imported before use (src/App.js does).
 */
export {
  E2EEInputError,
  E2EEVerificationError,
  E2EE_INVALID_INPUT,
  E2EE_VERIFICATION_FAILED,
} from './errors';
export { canonicalize, canonicalBytes, parseStrictJson } from './jcs';
export { toBase64Url, fromBase64Url, utf8Encode, utf8Decode } from './bytes';
export { secureRandomBytes } from './random';
export {
  generateDeviceKeys,
  deviceKeysFromSecrets,
  exportDeviceSecrets,
  importDeviceSecrets,
  makePublicBundle,
} from './keys';
export { normalizeRoster, computeRosterHash, validateRosterEntry } from './roster';
export {
  VERSION,
  SUITE,
  MAX_ENVELOPE_BYTES,
  validateEnvelope,
  validateRecallControl,
} from './schema';
export {
  encryptMessage,
  decryptMessage,
  parseEnvelope,
  serializeEnvelope,
  computeEnvelopeHash,
  verifyEnvelopeSignature,
  envelopeSigningBytes,
  buildContentAad,
  buildWrapContext,
  buildWrapInfo,
  buildWrapAad,
} from './envelope';
export {
  FILE_MAGIC,
  FILE_OVERHEAD,
  encryptFile,
  decryptFile,
  buildFileAad,
  computeBlobHash,
} from './file';
export { createRecallControl, verifyRecallControl, controlSigningBytes } from './control';
export { deviceFingerprint, formatFingerprint, safetyNumber } from './fingerprint';
export {
  makeTextPlaintext,
  makeAttachmentPlaintext,
  parseTextPlaintext,
  parseAttachmentPlaintext,
} from './plaintext';
