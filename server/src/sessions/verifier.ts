import type { AccessClaims, AccessTokens } from '../auth/jwt.js';
import type { AuthStore } from '../auth/store.js';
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
