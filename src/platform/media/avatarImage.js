export const AVATAR_MAX_DIMENSION = 512;
export const AVATAR_MAX_BYTES = 512 * 1024;

const makeError = (code, message) => {
  const error = new Error(message);
  error.code = code;

  return error;
};

export const detectImageMime = (bytes) => {
  if (!(bytes instanceof Uint8Array) || bytes.length < 8) {
    return null;
  }

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  return null;
};

/* Strip APP1 (EXIF/XMP/GPS), APP13 (IPTC) and COM segments from a JPEG. */
export const stripJpegMetadata = (bytes) => {
  if (!(bytes instanceof Uint8Array) || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return bytes;
  }

  const kept = [bytes.subarray(0, 2)];
  let offset = 2;

  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      return null;
    }

    const marker = bytes[offset + 1];

    if (marker === 0xda) {
      kept.push(bytes.subarray(offset));
      break;
    }

    const length = bytes[offset + 2] * 256 + bytes[offset + 3];
    const end = offset + 2 + length;

    if (length < 2 || end > bytes.length) {
      return null;
    }

    if (marker !== 0xe1 && marker !== 0xed && marker !== 0xfe) {
      kept.push(bytes.subarray(offset, end));
    }

    offset = end;
  }

  const total = kept.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let position = 0;

  kept.forEach((part) => {
    out.set(part, position);
    position += part.length;
  });

  return out;
};

export const hasJpegMetadata = (bytes) => {
  if (!(bytes instanceof Uint8Array) || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return false;
  }

  let offset = 2;

  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1];

    if (marker === 0xda) {
      return false;
    }

    if (marker === 0xe1 || marker === 0xed || marker === 0xfe) {
      return true;
    }

    offset += 2 + (bytes[offset + 2] * 256 + bytes[offset + 3]);
  }

  return false;
};

/* eslint-disable global-require -- native modules loaded lazily so tests can inject fakes */
const defaultManipulator = () => require('expo-image-manipulator').ImageManipulator;

const defaultReadBytes = async (uri) => {
  const { File } = require('expo-file-system');

  return new File(uri).bytes();
};
/* eslint-enable global-require */

const buildSquareAndBoundedContext = (manipulator, asset) => {
  const context = manipulator.manipulate(asset.uri);
  const hasDimensions =
    Number.isFinite(asset.width) &&
    asset.width > 0 &&
    Number.isFinite(asset.height) &&
    asset.height > 0;

  if (hasDimensions) {
    const side = Math.min(asset.width, asset.height);

    if (asset.width !== asset.height) {
      context.crop({
        height: side,
        originX: Math.floor((asset.width - side) / 2),
        originY: Math.floor((asset.height - side) / 2),
        width: side,
      });
    }

    if (side > AVATAR_MAX_DIMENSION) {
      context.resize({ height: AVATAR_MAX_DIMENSION, width: AVATAR_MAX_DIMENSION });
    }
  } else {
    context.resize({ height: AVATAR_MAX_DIMENSION, width: AVATAR_MAX_DIMENSION });
  }

  return context;
};

/**
 * Crop square, resize to at most 512x512 and re-encode as JPEG without EXIF/metadata.
 */
export const prepareAvatarImage = async (asset, deps = {}) => {
  const manipulator = deps.manipulator || defaultManipulator();
  const readBytes = deps.readBytes || defaultReadBytes;

  if (!asset || typeof asset.uri !== 'string' || !asset.uri) {
    throw makeError('AVATAR_EMPTY', 'Vui lòng chọn một ảnh hợp lệ.');
  }

  // After the crop screen Android can still report the size of the original photo.
  const source = await manipulator.manipulate(asset.uri).renderAsync();
  const measured =
    Number.isFinite(source.width) && Number.isFinite(source.height)
      ? { height: source.height, uri: asset.uri, width: source.width }
      : asset;
  const qualities = [0.85, 0.6];
  let finalBytes = null;
  let finalUri = null;

  for (let index = 0; index < qualities.length; index += 1) {
    const context = buildSquareAndBoundedContext(manipulator, measured);
    // eslint-disable-next-line no-await-in-loop
    const rendered = await context.renderAsync();
    // eslint-disable-next-line no-await-in-loop
    const saved = await rendered.saveAsync({
      base64: false,
      compress: qualities[index],
      format: 'jpeg',
    });
    // eslint-disable-next-line no-await-in-loop
    const raw = await readBytes(saved.uri);
    const cleaned = stripJpegMetadata(raw instanceof Uint8Array ? raw : new Uint8Array(raw));

    if (!cleaned || detectImageMime(cleaned) !== 'image/jpeg' || hasJpegMetadata(cleaned)) {
      throw makeError('AVATAR_INVALID', 'Ảnh đại diện không hợp lệ hoặc không thể xử lý.');
    }

    finalBytes = cleaned;
    finalUri = saved.uri;

    if (cleaned.byteLength <= AVATAR_MAX_BYTES) {
      break;
    }
  }

  if (!finalBytes || finalBytes.byteLength > AVATAR_MAX_BYTES) {
    throw makeError('AVATAR_TOO_LARGE', 'Ảnh đại diện vượt quá giới hạn 512 KiB.');
  }

  return {
    bytes: finalBytes,
    contentType: 'image/jpeg',
    uri: finalUri,
  };
};

const bytesToBase64 = (bytes) => {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }

  let binary = '';

  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }

  return globalThis.btoa(binary);
};

export const avatarBytesToDataUri = (data) => {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data || 0);
  const mime = detectImageMime(bytes);

  if (!mime) {
    return null;
  }

  return `data:${mime};base64,${bytesToBase64(bytes)}`;
};
