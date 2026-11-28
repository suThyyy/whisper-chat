/*
 * Trusted public-key directory for the chat stack (TOFU pins), in memory for this session.
 *
 * - A device key is pinned per (userId, deviceId, keyVersion) the first time a roster shows it.
 * - A roster that shows DIFFERENT keys for an already pinned (userId, deviceId, keyVersion) is
 *   refused as a whole (TRUST_CONFLICT): nothing from it is learned and nothing is encrypted to it.
 * - A new keyVersion for a known device, or a new device of a known user, is reported through
 *   `onKeyEvent` so the key-change banner / safety-number task can surface it; it is accepted
 *   for this session.
 * - `rosterFor(recipients)` rebuilds the trusted roster of an envelope from pinned keys, so
 *   history sent under an older roster still verifies (decryptMessage re-checks rosterHash).
 * Public keys only; no secrets are kept here.
 */
const refKey = ({ userId, deviceId, keyVersion }) => `${userId}|${deviceId}|${keyVersion}`;
const deviceKey = ({ userId, deviceId }) => `${userId}|${deviceId}`;

const makeError = (code, message) => {
  const error = new Error(message);
  error.code = code;

  return error;
};

export const createKeyDirectory = ({ onKeyEvent } = {}) => {
  const pins = new Map();
  const latestVersion = new Map();
  const knownUsers = new Set();

  const emit = (event) => {
    if (typeof onKeyEvent === 'function') {
      try {
        onKeyEvent(event);
      } catch (error) {
        // listener errors never affect trust decisions
      }
    }
  };

  /** Pin every device of a (validated, normalized) roster; all-or-nothing. */
  const learn = (devices) => {
    const fresh = [];

    devices.forEach((device) => {
      const existing = pins.get(refKey(device));

      if (existing) {
        if (
          existing.x25519Public !== device.x25519Public ||
          existing.ed25519Public !== device.ed25519Public
        ) {
          emit({ deviceId: device.deviceId, type: 'trust-conflict', userId: device.userId });
          throw makeError('TRUST_CONFLICT', 'A pinned device key changed');
        }
      } else {
        fresh.push(device);
      }
    });

    fresh.forEach((device) => {
      const entry = {
        deviceId: device.deviceId,
        ed25519Public: device.ed25519Public,
        keyVersion: device.keyVersion,
        userId: device.userId,
        x25519Public: device.x25519Public,
      };
      const previousVersion = latestVersion.get(deviceKey(entry));

      if (previousVersion !== undefined && entry.keyVersion > previousVersion) {
        emit({ deviceId: entry.deviceId, type: 'key-version-changed', userId: entry.userId });
      } else if (previousVersion === undefined && knownUsers.has(entry.userId)) {
        emit({ deviceId: entry.deviceId, type: 'device-added', userId: entry.userId });
      }

      pins.set(refKey(entry), entry);
      latestVersion.set(deviceKey(entry), Math.max(previousVersion || 0, entry.keyVersion));
    });

    devices.forEach((device) => knownUsers.add(device.userId));
  };

  const lookup = (ref) => pins.get(refKey(ref)) || null;

  const rosterFor = (recipients) => {
    if (!Array.isArray(recipients) || recipients.length === 0) {
      return null;
    }

    const roster = [];

    for (let index = 0; index < recipients.length; index += 1) {
      const entry = lookup(recipients[index]);

      if (!entry) {
        return null;
      }

      roster.push(entry);
    }

    return roster;
  };

  return { learn, lookup, rosterFor };
};
