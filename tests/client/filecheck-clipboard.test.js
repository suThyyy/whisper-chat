const {
  checkFile,
  sniffMime,
  MAX_FILE_BYTES,
  sanitizeFilename,
  fileCheckMessage,
  contentMatchesMime,
} = require('../../src/services/fileCheck');
const { createClipboardGuard, CLIPBOARD_CLEAR_MS } = require('../../src/components/ChatClipboard');

const bytes = (...values) => new Uint8Array(values);
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46);
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0);
const PDF = new Uint8Array(Buffer.from('%PDF-1.7\n%...'));
const EXE = bytes(0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00);
const WEBP = new Uint8Array(Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'latin1'));

describe('client file checks', () => {
  it('accepts allowed types whose content matches the extension and MIME', () => {
    expect(checkFile({ bytes: JPEG, declaredMime: 'image/jpeg', filename: 'a.JPG' }).mime).toBe('image/jpeg');
    expect(checkFile({ bytes: PNG, declaredMime: 'image/png', filename: 'b.png' }).mime).toBe('image/png');
    expect(checkFile({ bytes: WEBP, filename: 'c.webp' }).mime).toBe('image/webp');
    expect(checkFile({ bytes: PDF, declaredMime: 'application/pdf', filename: 'd.pdf' }).mime).toBe('application/pdf');
    expect(
      checkFile({ bytes: new Uint8Array(Buffer.from('Xin chào\n')), declaredMime: 'text/plain; charset=utf-8', filename: 'e.txt' }).mime
    ).toBe('text/plain');
  });

  it('blocks a Windows executable renamed to .jpg with a clear message', () => {
    let error;

    try {
      checkFile({ bytes: EXE, declaredMime: 'image/jpeg', filename: 'anh-dep.jpg' });
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({ code: 'FILE_TYPE_MISMATCH', name: 'FileCheckError' });
    expect(fileCheckMessage(error)).toMatch(/không khớp/);
    expect(sniffMime(EXE)).toBeNull();
  });

  it.each([
    ['.exe extension', { bytes: EXE, filename: 'setup.exe' }, 'FILE_TYPE_NOT_ALLOWED'],
    ['disallowed declared MIME', { bytes: PNG, declaredMime: 'application/x-msdownload', filename: 'x.png' }, 'FILE_TYPE_NOT_ALLOWED'],
    ['MIME/extension disagree', { bytes: PNG, declaredMime: 'image/jpeg', filename: 'x.png' }, 'FILE_TYPE_MISMATCH'],
    ['PNG bytes named .pdf', { bytes: PNG, filename: 'x.pdf' }, 'FILE_TYPE_MISMATCH'],
    ['binary named .txt', { bytes: bytes(0x00, 0x01, 0x02), filename: 'x.txt' }, 'FILE_TYPE_MISMATCH'],
    ['zip named .txt', { bytes: bytes(0x50, 0x4b, 0x03, 0x04, 0x41), filename: 'x.txt' }, 'FILE_TYPE_MISMATCH'],
    ['empty file', { bytes: new Uint8Array(0), filename: 'x.txt' }, 'FILE_EMPTY'],
    ['over the server cap', { bytes: new Uint8Array(MAX_FILE_BYTES + 1), filename: 'x.txt' }, 'FILE_TOO_LARGE'],
  ])('rejects %s', (_label, file, code) => {
    expect(() => checkFile(file)).toThrow(expect.objectContaining({ code }));
  });

  it('size cap equals the contract blob maximum minus the WCFILE1 overhead', () => {
    expect(MAX_FILE_BYTES).toBe(10485789 - 35);
  });

  it('sanitizes names and checks decrypted content against the signed MIME', () => {
    expect(sanitizeFilename('../../etc/pass‮wd.txt')).toBe('passwd.txt');
    expect(sanitizeFilename('', 'png')).toBe('tep.png');
    expect(sanitizeFilename(`${'a'.repeat(300)}.pdf`)).toHaveLength(255);
    expect(contentMatchesMime(PNG, 'image/png')).toBe(true);
    expect(contentMatchesMime(EXE, 'image/png')).toBe(false);
    expect(contentMatchesMime(PNG, 'application/x-sh')).toBe(false);
  });
});

describe('clipboard auto-clear', () => {
  const makeClipboard = () => {
    let value = '';

    return {
      getStringAsync: jest.fn(async () => value),
      setStringAsync: jest.fn(async (next) => {
        value = next;
      }),
      value: () => value,
    };
  };

  const flush = async () => {
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.resolve();
    }
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('wipes the copied message after 30 seconds', async () => {
    const clipboard = makeClipboard();
    const guard = createClipboardGuard({ clipboard, timers: { clearTimeout, setTimeout } });

    await guard.copy('mã OTP 123456');
    expect(clipboard.value()).toBe('mã OTP 123456');

    jest.advanceTimersByTime(CLIPBOARD_CLEAR_MS - 1);
    await flush();
    expect(clipboard.value()).toBe('mã OTP 123456');

    jest.advanceTimersByTime(1);
    await flush();
    expect(CLIPBOARD_CLEAR_MS).toBe(30000);
    expect(clipboard.value()).toBe('');
  });

  it('leaves the clipboard alone when the user copied something else meanwhile', async () => {
    const clipboard = makeClipboard();
    const guard = createClipboardGuard({ clipboard, timers: { clearTimeout, setTimeout } });

    await guard.copy('tin bí mật');
    await clipboard.setStringAsync('địa chỉ khác');
    jest.advanceTimersByTime(CLIPBOARD_CLEAR_MS);
    await flush();

    expect(clipboard.value()).toBe('địa chỉ khác');
  });

  it('a second copy restarts the 30 s window', async () => {
    const clipboard = makeClipboard();
    const guard = createClipboardGuard({ clipboard, timers: { clearTimeout, setTimeout } });

    await guard.copy('một');
    jest.advanceTimersByTime(20000);
    await guard.copy('hai');
    jest.advanceTimersByTime(20000);
    await flush();
    expect(clipboard.value()).toBe('hai');

    jest.advanceTimersByTime(10000);
    await flush();
    expect(clipboard.value()).toBe('');
  });
});
