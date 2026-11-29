import { isUuid } from '../crypto-verification/index.js';
import type { AuthStore } from '../auth/store.js';
import type { DeviceKeyDirectory, DeviceSigningKey } from '../messages/ports.js';

/** DeviceKeyDirectory backed by AuthStore (Prisma or in-memory), including historical key versions. */
export class StoreDeviceKeyDirectory implements DeviceKeyDirectory {
  constructor(private readonly store: AuthStore) {}

  async getSigningKey(userId: string, deviceId: string, keyVersion: number): Promise<DeviceSigningKey | null> {
    if (!isUuid(userId) || !isUuid(deviceId) || !Number.isSafeInteger(keyVersion) || keyVersion < 1) {
      return null;
    }
    const found = await this.store.getDeviceKey(userId, deviceId, keyVersion);
    if (!found) return null;
    return {
      ed25519Public: found.key.ed25519Public,
      approved: found.status === 'APPROVED',
      current: found.currentKeyVersion === keyVersion
    };
  }
}
