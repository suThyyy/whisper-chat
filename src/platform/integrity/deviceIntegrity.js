import * as Device from 'expo-device';

export const INTEGRITY_KIND = Object.freeze({
  EMULATOR: 'emulator',
  ROOTED: 'rooted',
});

export const INTEGRITY_WARNINGS = Object.freeze({
  [INTEGRITY_KIND.EMULATOR]:
    'Cảnh báo: Ứng dụng đang chạy trên trình giả lập (emulator). Dữ liệu cục bộ có thể kém an toàn hơn.',
  [INTEGRITY_KIND.ROOTED]:
    'Cảnh báo: Thiết bị có dấu hiệu đã root/jailbreak. Khóa và nội dung giải mã có thể bị đọc khi mở khóa.',
});

/**
 * Inspect device integrity using expo-device without ever blocking the app.
 * Any failure from native checks is treated safely as undetected.
 */
export const checkDeviceIntegrity = async ({ device = Device } = {}) => {
  const isEmulator = Boolean(device && device.isDevice === false);
  let isRooted = false;

  if (device && typeof device.isRootedExperimentalAsync === 'function') {
    try {
      isRooted = Boolean(await device.isRootedExperimentalAsync());
    } catch (error) {
      isRooted = false;
    }
  }

  const kinds = [];

  if (isRooted) {
    kinds.push(INTEGRITY_KIND.ROOTED);
  }

  if (isEmulator) {
    kinds.push(INTEGRITY_KIND.EMULATOR);
  }

  return {
    isEmulator,
    isRooted,
    kinds,
  };
};

/**
 * Report detected integrity findings to POST /security-events.
 * Errors (429, network, unauthenticated) are ignored silently so the app is never blocked.
 */
export const reportIntegrityFindings = async ({ kinds = [], reportEvent } = {}) => {
  if (!Array.isArray(kinds) || kinds.length === 0 || typeof reportEvent !== 'function') {
    return;
  }

  await Promise.allSettled(
    kinds.map(async (kind) => {
      if (kind !== INTEGRITY_KIND.ROOTED && kind !== INTEGRITY_KIND.EMULATOR) {
        return;
      }

      try {
        await reportEvent({ kind });
      } catch (error) {
        // never block or surface errors from best-effort security telemetry
      }
    })
  );
};
