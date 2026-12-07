/*
 * Avatar image storage (NOT E2EE): <root>/avatars/<random>.bin, staged atomically via
 * <root>/avatars-tmp/<random>.part. Never served statically; every read goes through the
 * authenticated GET /v1/users/:userId/avatar authorization check.
 */
import { randomBytes } from 'node:crypto';
import { createReadStream, type ReadStream } from 'node:fs';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export type AvatarMime = 'image/jpeg' | 'image/png';
export const MAX_AVATAR_BYTES = 512 * 1024;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const OBJECT_KEY_RE = /^[0-9a-f]{32}$/;

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

export function parseAvatarContentType(header: unknown): AvatarMime | null {
  if (typeof header !== 'string') return null;
  const mime = header.split(';')[0]?.trim().toLowerCase();
  if (mime === 'image/jpeg' || mime === 'image/png') return mime;
  return null;
}

export function matchesImageMagic(mime: AvatarMime, bytes: Buffer): boolean {
  if (mime === 'image/jpeg') {
    return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  return bytes.length >= PNG_MAGIC.length && bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
}

export class AvatarVolume {
  readonly avatarsDir: string;
  readonly tmpDir: string;

  constructor(readonly root: string) {
    this.avatarsDir = join(root, 'avatars');
    this.tmpDir = join(root, 'avatars-tmp');
  }

  private objectPath(objectKey: string): string {
    if (!OBJECT_KEY_RE.test(objectKey)) throw new Error('invalid avatar object key');
    return join(this.avatarsDir, `${objectKey}.bin`);
  }

  async save(bytes: Buffer): Promise<string> {
    await mkdir(this.avatarsDir, { recursive: true, mode: 0o700 });
    await mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    const objectKey = randomBytes(16).toString('hex');
    const tmpPath = join(this.tmpDir, `${randomBytes(16).toString('hex')}.part`);
    const handle = await open(tmpPath, 'wx', 0o600);
    let committed = false;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      await rename(tmpPath, this.objectPath(objectKey));
      committed = true;
      return objectKey;
    } finally {
      await handle.close().catch(() => undefined);
      if (!committed) await unlink(tmpPath).catch(() => undefined);
    }
  }

  async open(objectKey: string): Promise<{ stream: ReadStream; size: number } | null> {
    if (!OBJECT_KEY_RE.test(objectKey)) return null;
    const filePath = this.objectPath(objectKey);
    try {
      const info = await stat(filePath);
      return { stream: createReadStream(filePath), size: info.size };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async remove(objectKey: string | null | undefined): Promise<void> {
    if (!objectKey || !OBJECT_KEY_RE.test(objectKey)) return;
    try {
      await unlink(this.objectPath(objectKey));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
}
