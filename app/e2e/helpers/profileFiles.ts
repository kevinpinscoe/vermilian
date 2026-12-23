import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Reading a profile's files while the app that owns it is still writing them
// (VERM-268). A file not written yet, or removed while it is being read, is an
// answer the caller waits on, never an exception that ends the test. Any error
// other than "no such file" is still thrown.

const isMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * Vermilian's own files in a data directory (configuration, state and
 * databases), with their size, modification time and a content hash; Chromium's
 * cache and storage are not Vermilian's and are left out.
 *
 * SQLite removes its -journal at each commit, so an open instance can delete an
 * entry between the listing and the read. It is recorded as vanished, not
 * skipped: a caller waiting for writes to stop sees a change and keeps waiting,
 * and a snapshot that must equal another still differs.
 */
export function vermilianFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dir)) {
    if (!/\.(json|sqlite|sqlite-wal|sqlite-shm|sqlite-journal)$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      const sum = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      out[name] = `${st.size}:${st.mtimeMs}:${sum}`;
    } catch (e) {
      if (!isMissing(e)) throw e;
      out[name] = 'vanished';
    }
  }
  return out;
}

/**
 * The work time in the running timer's checkpoint, or null while there is none.
 * The renderer sends the checkpoint and the main process writes it later, so
 * expect.poll must be able to ask again: a callback that throws ends the poll.
 */
export function checkpointWorkMs(dir: string): number | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dir, 'timer-state.json'), 'utf8');
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
  return (JSON.parse(raw) as { checkpointWorkMs: number }).checkpointWorkMs;
}
