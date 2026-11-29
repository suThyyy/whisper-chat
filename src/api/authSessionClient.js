import { createAuthSession } from '../platform/security/authSession';

let sharedSession = null;

/** App-wide gateway session; created lazily on first use. */
export const getAuthSession = () => {
  if (!sharedSession) {
    sharedSession = createAuthSession();
  }

  return sharedSession;
};

export const createAuthSessionRequest = () => (options) =>
  getAuthSession().authorizedRequest(options);
