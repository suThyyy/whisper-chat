import type { AccessClaims, AccessTokens } from '../auth/jwt.js';
import type { AuthStore } from '../auth/store.js';
import type { ReauthVerifier } from '../groups/service.js';
import type { AccessTokenVerifier, AuthContext } from '../messages/ports.js';

/**
 * Verifies an ES256 access JWT and checks live DB state: session active & unexpired,
 * device approved, and user not disabled/deleted. Never throws.
 */
export class SessionAccessTokenVerifier implements AccessTokenVerifier {
  constructor(
    private readonly tokens: AccessTokens,
    private readonly store: AuthStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  async verifyAccessTokenWithClaims(accessToken: string): Promise<AccessClaims | null> {
    if (typeof accessToken !== 'string' || accessToken.length < 20 || accessToken.length > 4096) {
      return null;
    }
    try {
      const claims = await this.tokens.verify(accessToken);
      if (!claims) return null;
      const usable = await this.store.isSessionUsable(claims.sessionId, claims.userId, claims.deviceId, this.now());
      return usable ? claims : null;
    } catch {
      return null;
    }
  }

  async verifyAccessToken(accessToken: string): Promise<AuthContext | null> {
    const claims = await this.verifyAccessTokenWithClaims(accessToken);
    if (!claims) return null;
    return { userId: claims.userId, sessionId: claims.sessionId, deviceId: claims.deviceId };
  }
}

/**
 * Verifies a recent-reauth ES256 proof (<=5 minutes) bound to the caller's exact session,
 * user and device, and checks that the session is still live in the DB. Never throws.
 */
export class SessionReauthVerifier implements ReauthVerifier {
  constructor(
    private readonly tokens: AccessTokens,
    private readonly store: AuthStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  async verify(auth: AuthContext, reauthToken: string): Promise<boolean> {
    if (typeof reauthToken !== 'string' || reauthToken.length < 20 || reauthToken.length > 2048) {
      return false;
    }
    try {
      const claims = await this.tokens.verifyReauth(reauthToken);
      if (!claims) return false;
      if (
        claims.userId !== auth.userId ||
        claims.sessionId !== auth.sessionId ||
        claims.deviceId !== auth.deviceId
      ) {
        return false;
      }
      return await this.store.isSessionUsable(auth.sessionId, auth.userId, auth.deviceId, this.now());
    } catch {
      return false;
    }
  }
}
