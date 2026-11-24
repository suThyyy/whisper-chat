/*
 * Boundaries this module depends on but does not own.
 *
 * - AccessTokenVerifier: JWT + session/device state (auth/sessions/devices module).
 * - DeviceKeyDirectory: approved device bundles and key history (devices module).
 * - ChatDirectory: membership and current roster (chats/groups module).
 *
 * Until those modules land, the gateway runs with the fail-closed defaults below; tests use
 * contract-shaped fixtures.
 */
import type { CurrentRoster } from '../crypto-verification/index.js';
import type { RosterRevision } from '../crypto-verification/index.js';

export interface AuthContext {
  userId: string;
  sessionId: string;
  deviceId: string;
}

export interface AccessTokenVerifier {
  /**
   * Returns the context for a valid access token whose session is active and whose device is
   * approved, otherwise null. Must not throw on bad input.
   */
  verifyAccessToken(accessToken: string): Promise<AuthContext | null>;
}

export interface DeviceSigningKey {
  ed25519Public: string;
  /** Device approved and not revoked. */
  approved: boolean;
  /** keyVersion is the device's current key version. */
  current: boolean;
}

export interface DeviceKeyDirectory {
  /** Public signing key for this exact (user, device, keyVersion), including history. */
  getSigningKey(userId: string, deviceId: string, keyVersion: number): Promise<DeviceSigningKey | null>;
}

export interface ChatDirectory {
  /** Chat exists, is not dissolved and the user is an active member. */
  isActiveMember(chatId: string, userId: string): Promise<boolean>;
  /** Current roster snapshot (active members, approved devices), or null for an unknown chat. */
  getRoster(chatId: string): Promise<CurrentRoster | null>;
}

/** Re-read of the roster revision inside the commit transaction (in-memory store only). */
export type RosterRevisionSource = (chatId: string) => Promise<RosterRevision | null>;

export const denyAllTokens: AccessTokenVerifier = {
  verifyAccessToken: async () => null
};

export const emptyDeviceKeys: DeviceKeyDirectory = {
  getSigningKey: async () => null
};

export const emptyChats: ChatDirectory = {
  isActiveMember: async () => false,
  getRoster: async () => null
};
