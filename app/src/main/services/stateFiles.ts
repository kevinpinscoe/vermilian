// Synchronous durable-file helpers for the state database (VERM-175).
//
// The state database's backups and its installation ID file must be durably
// published: written, flushed, atomically renamed into place, and the parent
// directory flushed where the platform supports it (ADR-0014 §5). On Windows
// a directory cannot be opened for flushing, so that last step is skipped
// there, under the approved VERM-169 wording.

import { closeSync, fsyncSync, linkSync, openSync, promises as fsp, renameSync, rmSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';

/** True where a directory can be flushed after a rename. */
export function directorySyncSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32';
}

/** Flushes a file's contents to storage. */
export function fsyncFile(path: string): void {
  const fd = openSync(path, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Flushes a directory, making a rename in it durable. Throws on failure; callers decide. */
export function fsyncDirectory(dir: string): void {
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** fsyncFile without blocking the event loop (the flush runs on the libuv pool). */
export async function fsyncFileAsync(path: string): Promise<void> {
  const handle = await fsp.open(path, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** fsyncDirectory without blocking the event loop. Throws on failure; callers decide. */
export async function fsyncDirectoryAsync(dir: string): Promise<void> {
  const handle = await fsp.open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Writes `data` to `file` through a private temporary file: written, flushed,
 * renamed into place, and the directory flushed where supported. With
 * `exclusive`, an existing `file` is never replaced (the call returns quietly,
 * leaving the existing file).
 */
export function writeFileAtomicSync(file: string, data: string, opts: { exclusive?: boolean; platform?: NodeJS.Platform } = {}): void {
  const tmp = `${file}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw err;
  }
  closeSync(fd);
  try {
    if (opts.exclusive) {
      // link() refuses an existing name, so a concurrent writer's file is kept.
      try {
        linkSync(tmp, file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      rmSync(tmp, { force: true });
    } else {
      renameSync(tmp, file);
    }
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  if (directorySyncSupported(opts.platform)) {
    try {
      fsyncDirectory(dirname(file));
    } catch {
      /* the file is in place; a directory that cannot be flushed is the platform's limit */
    }
  }
}
