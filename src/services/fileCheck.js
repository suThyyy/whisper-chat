/*
 * Client-side checks for an attachment BEFORE it is encrypted: size cap, MIME allowlist,
 * extension and magic bytes must all agree. The server only ever sees ciphertext, so this is the
 * only place a renamed executable (e.g. "x.exe" -> "x.jpg") can be stopped on the sender side;
 * the receiver runs the same sniff on the decrypted bytes before showing anything.
 */
import { FILE_OVERHEAD } from '../security';

// contracts UploadReservationRequest.ciphertextBytes maximum (server/src/files/constants.ts).
export const MAX_BLOB_BYTES = 10485789;
export const MAX_FILE_BYTES = MAX_BLOB_BYTES - FILE_OVERHEAD;
export const MAX_FILENAME_CHARS = 255;

export const ALLOWED_MIME = Object.freeze({
  'application/pdf': ['pdf'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/webp': ['webp'],
  'text/plain': ['txt'],
});

export const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

export const FILE_CHECK_MESSAGES = Object.freeze({
  FILE_EMPTY: 'Tệp rỗng, không gửi được.',
  FILE_TOO_LARGE: 'Tệp vượt quá giới hạn 10 MB.',
  FILE_TYPE_MISMATCH:
    'Nội dung tệp không khớp với loại tệp khai báo (ví dụ tệp chương trình bị đổi đuôi). Tệp đã bị chặn.',
  FILE_TYPE_NOT_ALLOWED: 'Loại tệp này không được hỗ trợ. Chỉ gửi được ảnh JPEG/PNG/WebP, PDF hoặc TXT.',
});

export class FileCheckError extends Error {
  constructor(code) {
    super(FILE_CHECK_MESSAGES[code] || 'Tệp không hợp lệ.');
    this.name = 'FileCheckError';
    this.code = code;
  }
}

const startsWith = (bytes, signature, offset = 0) =>
  bytes.length >= offset + signature.length &&
  signature.every((value, index) => bytes[offset + index] === value);

const ascii = (text) => [...text].map((char) => char.charCodeAt(0));

// Formats that must never pass as an allowed type, whatever the extension says.
const FORBIDDEN_SIGNATURES = [
  [0x4d, 0x5a], // MZ: Windows PE / DOS executable
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64
  [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O fat / Java class
  [0x50, 0x4b, 0x03, 0x04], // ZIP / APK / JAR
  [0x23, 0x21], // "#!" script
  [0x64, 0x65, 0x78, 0x0a], // "dex\n" Android DEX
];

const isUtf8Text = (bytes) => {
  let index = 0;

  while (index < bytes.length) {
    const byte = bytes[index];

    if (byte === 0x00 || (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d)) {
      return false;
    }

    let extra = 0;

    if (byte >= 0xc2 && byte <= 0xdf) extra = 1;
    else if (byte >= 0xe0 && byte <= 0xef) extra = 2;
    else if (byte >= 0xf0 && byte <= 0xf4) extra = 3;
    else if (byte >= 0x80) return false;

    for (let k = 1; k <= extra; k += 1) {
      const next = bytes[index + k];

      if (next === undefined || next < 0x80 || next > 0xbf) {
        return false;
      }
    }

    index += extra + 1;
  }

  return true;
};

/** MIME type recognised from the content, or null when it is none of the allowed types. */
export const sniffMime = (bytes) => {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    return null;
  }

  if (FORBIDDEN_SIGNATURES.some((signature) => startsWith(bytes, signature))) {
    return null;
  }

  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8)) return 'image/webp';
  if (startsWith(bytes, ascii('%PDF-'))) return 'application/pdf';

  const body = startsWith(bytes, [0xef, 0xbb, 0xbf]) ? bytes.subarray(3) : bytes;

  return isUtf8Text(body) ? 'text/plain' : null;
};

export const extensionOf = (filename) => {
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(String(filename || ''));

  return match ? match[1].toLowerCase() : '';
};

export const normalizeMime = (mime) =>
  String(mime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();

/** Display-safe file name: no path, no control or bidi characters, at most 255 chars. */
export const sanitizeFilename = (filename, fallbackExtension = '') => {
  const base = String(filename || '')
    .split(/[\\/]/)
    .pop()
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g, '')
    .trim();
  const name = base && base !== '.' && base !== '..' ? base : `tep${fallbackExtension ? `.${fallbackExtension}` : ''}`;

  if (name.length <= MAX_FILENAME_CHARS) {
    return name;
  }

  const extension = extensionOf(name);
  const keep = MAX_FILENAME_CHARS - (extension ? extension.length + 1 : 0);

  return extension ? `${name.slice(0, keep)}.${extension}` : name.slice(0, MAX_FILENAME_CHARS);
};

/**
 * @param {{bytes:Uint8Array, filename:string, declaredMime?:string}} file
 * @returns {{mime:string, filename:string, size:number}}
 * @throws {FileCheckError}
 */
export const checkFile = ({ bytes, filename, declaredMime } = {}) => {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new FileCheckError('FILE_EMPTY');
  }

  if (bytes.length > MAX_FILE_BYTES) {
    throw new FileCheckError('FILE_TOO_LARGE');
  }

  const extension = extensionOf(filename);
  const declared = normalizeMime(declaredMime);
  const byExtension = Object.keys(ALLOWED_MIME).find((mime) =>
    ALLOWED_MIME[mime].includes(extension)
  );

  if (!byExtension || (declared && !ALLOWED_MIME[declared])) {
    throw new FileCheckError('FILE_TYPE_NOT_ALLOWED');
  }

  if (declared && declared !== byExtension) {
    throw new FileCheckError('FILE_TYPE_MISMATCH');
  }

  const sniffed = sniffMime(bytes);

  if (sniffed !== byExtension) {
    throw new FileCheckError('FILE_TYPE_MISMATCH');
  }

  return { filename: sanitizeFilename(filename, extension), mime: sniffed, size: bytes.length };
};

/** Receiver side: the decrypted bytes must really be the MIME type the signed payload claims. */
export const contentMatchesMime = (bytes, mime) =>
  Boolean(ALLOWED_MIME[normalizeMime(mime)]) && sniffMime(bytes) === normalizeMime(mime);

export const fileCheckMessage = (error) =>
  (error && FILE_CHECK_MESSAGES[error.code]) || 'Tệp không hợp lệ.';
