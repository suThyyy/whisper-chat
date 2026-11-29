/*
 * Ciphertext file volume: <root>/objects/<random>.bin, uploads streamed to <root>/tmp first and
 * moved into place with an atomic rename. There is no static route over this directory; every
 * read goes through the authorized download handler.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, type ReadStream } from 'node:fs';
import { mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { FILE_MAGIC, isObjectKey } from './constants.js';

export class UploadBodyError extends Error {
  constructor(readonly reason: 'TOO_LARGE' | 'BAD_MAGIC') {
    super(reason);
    this.name = 'UploadBodyError';
  }
}

export interface ReceivedUpload {
  tmpPath: string;
  bytes: number;
  /** b64url SHA-256 of the whole blob. */
  sha256: string;
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

export class FileVolume {
  readonly objectsDir: string;
  readonly tmpDir: string;

  constructor(readonly root: string) {
    this.objectsDir = join(root, 'objects');
    this.tmpDir = join(root, 'tmp');
  }

  async init(): Promise<void> {
    await mkdir(this.objectsDir, { recursive: true, mode: 0o700 });
    await mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
  }

  objectPath(objectKey: string): string {
    if (!isObjectKey(objectKey)) throw new Error('invalid object key');
    return join(this.objectsDir, `${objectKey}.bin`);
  }

  /**
   * Streams the body into a fresh temp file. Rejects as soon as the body exceeds maxBytes or the
   * first bytes are not the WCFILE1 magic. The temp file is removed on any failure.
   */
  async receive(source: Readable, maxBytes: number): Promise<ReceivedUpload> {
    const tmpPath = join(this.tmpDir, `${randomBytes(16).toString('hex')}.part`);
    const handle = await open(tmpPath, 'wx', 0o600);
    const hash = createHash('sha256');
    let bytes = 0;
    let head = Buffer.alloc(0);
    let ok = false;
    try {
      // Stopping early must not destroy the request stream, or the error response is lost.
      for await (const raw of source.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer | Uint8Array | string>) {
        const chunk = typeof raw === 'string' ? Buffer.from(raw, 'latin1') : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        bytes += chunk.length;
        if (bytes > maxBytes) throw new UploadBodyError('TOO_LARGE');
        if (head.length < FILE_MAGIC.length) {
          head = Buffer.concat([head, chunk.subarray(0, FILE_MAGIC.length - head.length)]);
          if (!FILE_MAGIC.subarray(0, head.length).equals(head)) throw new UploadBodyError('BAD_MAGIC');
        }
        hash.update(chunk);
        await handle.write(chunk);
      }
      if (head.length < FILE_MAGIC.length) throw new UploadBodyError('BAD_MAGIC');
      await handle.sync();
      ok = true;
    } finally {
      await handle.close();
      if (!ok) await unlink(tmpPath).catch(() => undefined);
    }
    return { tmpPath, bytes, sha256: hash.digest('base64url') };
  }

  /** Atomic move of a received temp file to its final object path. */
  async commit(tmpPath: string, objectKey: string): Promise<void> {
    await rename(tmpPath, this.objectPath(objectKey));
  }

  async discard(tmpPath: string): Promise<void> {
    await unlink(tmpPath).catch(() => undefined);
  }

  /** Read stream and size, or null when the object is not on disk. */
  async openObject(objectKey: string): Promise<{ stream: ReadStream; size: number } | null> {
    const path = this.objectPath(objectKey);
    try {
      const info = await stat(path);
      return { stream: createReadStream(path), size: info.size };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async exists(objectKey: string): Promise<boolean> {
    return (await this.openObjectStat(objectKey)) !== null;
  }

  private async openObjectStat(objectKey: string): Promise<number | null> {
    try {
      return (await stat(this.objectPath(objectKey))).size;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  /** Removes the object; a missing file is not an error (job retries are idempotent). */
  async remove(objectKey: string): Promise<void> {
    try {
      await unlink(this.objectPath(objectKey));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  /** Deletes temp files left behind by a crash mid-upload. */
  async sweepTmp(olderThan: Date): Promise<number> {
    let removed = 0;
    let names: string[];
    try {
      names = await readdir(this.tmpDir);
    } catch (error) {
      if (isMissing(error)) return 0;
      throw error;
    }
    for (const name of names) {
      if (!/^[0-9a-f]{32}\.part$/.test(name)) continue;
      const path = join(this.tmpDir, name);
      try {
        if ((await stat(path)).mtimeMs < olderThan.getTime()) {
          await unlink(path);
          removed += 1;
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return removed;
  }
}
