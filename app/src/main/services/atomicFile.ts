// Replacing a local file without ever leaving a partial one (VERM-166). Used
// for the settings file and the workspace layout cache, and since VERM-167 the
// active workspace, storage mode, article identity, stand-up record and
// credential files.
//
// What this gives:
//   - a reader sees the old file or the new one, never part of one;
//   - the contents are flushed before the rename, and the directory after it
//     where the platform allows, so a completed write should survive a power
//     cut on a disk that honours a flush;
//   - writes to one file through this module run one after another, in call
//     order, IN THIS PROCESS ONLY. A second Vermilian on the same profile is
//     not waited for: unique temporary names keep its file whole, but the last
//     rename wins and the other process's change can be lost.
//   - a crash part-way can leave a temporary file behind. It is private (0600)
//     and is never read.

import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const queues = new Map<string, Promise<unknown>>();

export interface WriteOptions {
  /** The permissions to end with; otherwise the replaced file's own, owner only. */
  mode?: number;
  /** Makes the directory first when it is missing. */
  mkdir?: boolean;
}

/** Replaces `file` with `data`. On failure the file there before is unchanged. */
export function writeFileAtomic(file: string, data: string | Uint8Array, options: WriteOptions = {}): Promise<void> {
  return inTurn(file, async () => {
    if (options.mkdir) await fs.mkdir(path.dirname(file), { recursive: true });
    await replace(file, data, options.mode);
  });
}

/** Removes `file` in turn with its writes, so an earlier write cannot bring it back. Missing is success. */
export function removeFile(file: string): Promise<void> {
  return inTurn(file, () => fs.rm(file, { force: true }));
}

function inTurn(file: string, work: () => Promise<void>): Promise<void> {
  const previous = queues.get(file) ?? Promise.resolve();
  const next = previous.then(work);
  // A failed write reaches its own caller and does not block the next one.
  const settled = next.catch(() => undefined);
  queues.set(file, settled);
  void settled.then(() => {
    if (queues.get(file) === settled) queues.delete(file);
  });
  return next;
}

async function replace(file: string, data: string | Uint8Array, wanted?: number): Promise<void> {
  // Beside the destination, so the rename never crosses a filesystem.
  const tmp = `${file}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
  const mode = wanted ?? (await modeFor(file));
  let created = false;
  try {
    const handle = await fs.open(tmp, 'wx', 0o600);
    created = true;
    try {
      await (typeof data === 'string' ? handle.writeFile(data, 'utf8') : handle.writeFile(data));
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, file);
  } catch (e) {
    if (created) await fs.unlink(tmp).catch(() => undefined);
    throw e;
  }
  await syncDirectory(path.dirname(file));
}

// Owner-only: group and other access is dropped, and a file the owner made
// read-only stays so. The owner can always read it, or a recovery from a file
// without read permission would produce another unreadable one.
async function modeFor(file: string): Promise<number> {
  try {
    return ((await fs.stat(file)).mode & 0o600) | 0o400;
  } catch {
    return 0o600;
  }
}

// Makes the rename itself durable. Not supported everywhere (Windows cannot
// open a directory), and the new file is already in place, so never an error.
async function syncDirectory(dir: string): Promise<void> {
  try {
    const handle = await fs.open(dir, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    /* best effort */
  }
}

const stamp = () => new Date().toISOString().replace(/[-:]|\.\d+/g, '');

/**
 * Keeps the file's current bytes and permissions under `<file>.<label>-<UTC
 * time>-<random>` and returns that path. The original stays in place, so a
 * crash before it is replaced never makes it look missing. Never overwrites:
 * both a hard link and an exclusive copy fail when the name exists.
 */
export async function keepCopy(file: string, label: string): Promise<string> {
  const kept = `${file}.${label}-${stamp()}-${randomBytes(4).toString('hex')}`;
  try {
    // A hard link needs no read permission, and the later rename leaves it alone.
    await fs.link(file, kept);
  } catch {
    // No hard links here. An exclusive private copy, then the original's
    // permissions without group and other access.
    const { mode } = await fs.stat(file);
    const bytes = await fs.readFile(file);
    const handle = await fs.open(kept, 'wx', 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.chmod(mode & 0o600);
      await handle.sync();
    } catch (e) {
      await fs.unlink(kept).catch(() => undefined);
      throw e;
    } finally {
      await handle.close();
    }
  }
  await syncDirectory(path.dirname(file));
  return kept;
}

/** Why a file could not be read, in words, without any of its content. */
export function readFailureReason(e: unknown): string {
  switch ((e as NodeJS.ErrnoException).code) {
    case 'EACCES':
    case 'EPERM':
      return 'permission denied';
    case 'EISDIR':
      return 'it is a directory';
    case 'EIO':
      return 'the disk reported a read error';
    default:
      return (e as NodeJS.ErrnoException).code ?? 'it could not be read';
  }
}
