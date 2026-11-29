/* eslint-disable max-classes-per-file */
/*
 * wc-e2ee-v1 error types.
 *
 * Receiver side: every failure (schema, roster, signature, unwrap, GCM, parse) is reported as the
 * SAME E2EEVerificationError with a fixed message, so callers and logs cannot learn which check
 * failed. Never attach the underlying cause, key material or plaintext.
 *
 * Sender side: E2EEInputError is thrown for invalid caller input (bad ids, roster without the
 * sender, oversized message...). Its message describes the input problem only, never secrets.
 */

export const E2EE_VERIFICATION_FAILED = 'E2EE_VERIFICATION_FAILED';
export const E2EE_INVALID_INPUT = 'E2EE_INVALID_INPUT';

export class E2EEVerificationError extends Error {
  constructor() {
    super('E2EE verification failed');
    this.name = 'E2EEVerificationError';
    this.code = E2EE_VERIFICATION_FAILED;
  }
}

export class E2EEInputError extends Error {
  constructor(message) {
    super(message || 'Invalid E2EE input');
    this.name = 'E2EEInputError';
    this.code = E2EE_INVALID_INPUT;
  }
}

/** Internal: structural/format failure. Converted to a generic error at API boundaries. */
export class FormatError extends Error {
  constructor(message) {
    super(message || 'Invalid format');
    this.name = 'FormatError';
  }
}

export const formatFail = (message) => {
  throw new FormatError(message);
};
