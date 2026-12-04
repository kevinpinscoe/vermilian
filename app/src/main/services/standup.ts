// Saving a stand-up to the daily notes (VERM-167). The notes are the user's
// own file: a save only ever adds to it, and an entry that could not be added
// whole is taken back out.
//
// Saves run one after another in this process. The file itself is never
// replaced, so an editor that has it open, a symbolic link and its permissions
// all keep working.

import { app } from 'electron';
import { promises as fs, constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { writeFileAtomic } from './atomicFile';

let queue: Promise<unknown> = Promise.resolve();

export function saveToFile(markdown: string, folder: string, dateStr: string, timeStr: string): Promise<void> {
  const next = queue.then(() => save(markdown, path.join(folder, `standup-${dateStr}.md`), timeStr));
  queue = next.catch(() => undefined);
  return next;
}

const code = (e: unknown) => (e as NodeJS.ErrnoException).code;

async function save(markdown: string, file: string, timeStr: string): Promise<void> {
  try {
    if ((await finishInterrupted(file, markdown)) === 'already-saved') return;
    // Twice, in case the file appears or goes between the two steps.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await append(file, markdown, timeStr)) return;
      if (await create(file, markdown)) return;
    }
    throw new Error('the file keeps changing');
  } catch (e) {
    throw new Error(`The stand-up was not saved: ${reason(e)}. ${e instanceof PartLeft ? e.detail : 'Your notes are unchanged.'}`, { cause: e });
  }
}

class PartLeft extends Error {
  constructor(readonly cause: unknown) { super('part left'); }
  readonly detail = 'It may have left part of the entry at the end of the file; the next save removes that part first.';
}

function reason(e: unknown): string {
  const cause = e instanceof PartLeft ? e.cause : e;
  switch (code(cause)) {
    case 'ENOENT': return 'the daily notes folder does not exist';
    case 'EACCES': case 'EPERM': return 'permission denied';
    case 'ENOSPC': case 'EDQUOT': return 'the disk is full';
    case 'EROFS': return 'the disk is read-only';
    case 'EISDIR': return 'a directory has that name';
    default: return code(cause) ?? (cause instanceof Error ? cause.message : 'unknown error');
  }
}

// ─── Adding to an existing file ──────────────────────────────────────────────

/** False when the file does not exist. Any other problem throws. */
async function append(file: string, markdown: string, timeStr: string): Promise<boolean> {
  let handle: fs.FileHandle;
  try {
    // No O_CREAT: only a genuinely missing file is "missing".
    handle = await fs.open(file, constants.O_RDWR | constants.O_APPEND);
  } catch (e) {
    if (code(e) === 'ENOENT') return false;
    throw e;
  }
  try {
    const { size } = await handle.stat();
    const text = size === 0 ? markdown : `\n\n---\n\n## Stand-up (${timeStr})\n\n${markdown}`;
    await writeWithRecord(handle, file, size, text, markdown);
  } finally {
    await handle.close();
  }
  return true;
}

/** Writes `text` at the end, `size` bytes in, or takes out what was written. */
async function writeWithRecord(handle: fs.FileHandle, file: string, size: number, text: string, markdown: string): Promise<void> {
  const data = Buffer.from(text, 'utf8');
  // What is being added, so that a crash part-way can be undone (finishInterrupted).
  await writeFileAtomic(recordPath(), JSON.stringify({ file, size, text, markdown } satisfies PendingRecord));
  try {
    await handle.writeFile(data);
    await handle.sync();
  } catch (e) {
    let undone = false;
    try {
      undone = (await takeBack(handle, size, data)) !== 'not-ours';
    } catch { /* reported below; the record stays for the next save */ }
    if (!undone) throw new PartLeft(e);
    await clearRecord();
    throw e;
  }
  await clearRecord();
}

type TakeBack = 'removed' | 'nothing' | 'whole' | 'not-ours';

/** Removes what follows `size` only when it is the beginning of `data`. */
async function takeBack(handle: fs.FileHandle, size: number, data: Buffer, keepWhole = false): Promise<TakeBack> {
  const now = (await handle.stat()).size;
  if (now === size) return 'nothing';
  if (now < size || now > size + data.length) return 'not-ours';
  const tail = Buffer.alloc(now - size);
  let read = 0;
  while (read < tail.length) {
    const r = await handle.read(tail, read, tail.length - read, size + read);
    if (r.bytesRead === 0) return 'not-ours';
    read += r.bytesRead;
  }
  if (!tail.equals(data.subarray(0, tail.length))) return 'not-ours';
  if (keepWhole && tail.length === data.length) return 'whole';
  await handle.truncate(size);
  await handle.sync();
  return 'removed';
}

// ─── Creating the file ───────────────────────────────────────────────────────

/** False when the file exists after all. */
async function create(file: string, markdown: string): Promise<boolean> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  let made = false;
  try {
    const handle = await fs.open(tmp, 'wx');
    made = true;
    try {
      await handle.writeFile(Buffer.from(markdown, 'utf8'));
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Appears whole, and fails if the name exists.
    await fs.link(tmp, file);
    return true;
  } catch (e) {
    if (made && code(e) === 'EEXIST') return false;
    if (made && (e as NodeJS.ErrnoException).syscall !== 'write' && ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL', 'UNKNOWN', 'EMLINK'].includes(code(e) ?? '')) {
      return await createWithoutLink(file, markdown);
    }
    throw e;
  } finally {
    if (made) await fs.unlink(tmp).catch(() => undefined);
  }
}

async function createWithoutLink(file: string, markdown: string): Promise<boolean> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, 'wx+');
  } catch (e) {
    if (code(e) === 'EEXIST') return false;
    throw e;
  }
  try {
    await writeWithRecord(handle, file, 0, markdown, markdown);
    return true;
  } catch (e) {
    // Only if nobody has written to it since.
    if ((await handle.stat().catch(() => null))?.size === 0) await fs.unlink(file).catch(() => undefined);
    throw e;
  } finally {
    await handle.close();
  }
}

// ─── An append that was interrupted ──────────────────────────────────────────

interface PendingRecord {
  file: string;
  size: number; // before the entry
  text: string; // the entry as it was being added
  markdown: string;
}

// Private, in the profile, and there only while an entry is being added.
function recordPath(): string {
  return path.join(app.getPath('userData'), 'standup-pending.json');
}

async function clearRecord(): Promise<void> {
  // Left behind it does no harm: the next save compares it with the file.
  await fs.unlink(recordPath()).catch(() => undefined);
}

async function readRecord(): Promise<PendingRecord | null> {
  let raw: string;
  try {
    raw = await fs.readFile(recordPath(), 'utf8');
  } catch (e) {
    if (code(e) === 'ENOENT') return null;
    throw e;
  }
  try {
    const r = JSON.parse(raw) as Partial<PendingRecord> | null;
    const ok = r && typeof r.file === 'string' && Number.isSafeInteger(r.size) && (r.size as number) >= 0
      && typeof r.text === 'string' && typeof r.markdown === 'string';
    return ok ? (r as PendingRecord) : null;
  } catch {
    return null;
  }
}

/**
 * Takes out the part of an entry an earlier save left behind. When that entry
 * is all there and this is the same report again, it is already saved.
 */
async function finishInterrupted(file: string, markdown: string): Promise<'already-saved' | 'clear'> {
  const record = await readRecord();
  if (!record) return 'clear';
  let found: TakeBack = 'nothing';
  try {
    const handle = await fs.open(record.file, 'r+');
    try {
      found = await takeBack(handle, record.size, Buffer.from(record.text, 'utf8'), true);
    } finally {
      await handle.close();
    }
  } catch (e) {
    // Another day's file that cannot be opened now must not stop this save,
    // but its record is kept only while nothing needs the record's place.
    if (code(e) !== 'ENOENT' && record.file === file) throw e;
  }
  await clearRecord();
  return found === 'whole' && record.file === file && record.markdown === markdown ? 'already-saved' : 'clear';
}
