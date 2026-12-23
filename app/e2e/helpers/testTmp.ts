import fs from 'fs';
import os from 'os';
import path from 'path';

// Keeps test temp files out of the home folder (FLDW-47).
//
// The unit tests write many small SQLite databases to the temp directory, and
// every commit is flushed to disk. With TMPDIR in the home folder of a machine
// whose home is on a spinning disk, that kept the disk 100% busy at about
// 1 MB/s and stalled everything else that uses it.
//
// Called while the Vitest and Playwright configs load, before any worker
// starts, so every worker and every app it launches inherits the change. The
// default /tmp, or any other place outside the home folder, is left alone.

/** Set to 1 to keep a TMPDIR inside the home folder, e.g. to measure that disk. */
export const KEEP_TMPDIR_ENV = 'VERMILIAN_KEEP_TMPDIR';

const TMP_VARS = ['TMPDIR', 'TMP', 'TEMP'] as const;

export interface TestTmpOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  target?: string;
  log?: (line: string) => void;
}

function real(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(real(parent), real(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function usable(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * On Linux, points TMPDIR, TMP and TEMP at /var/tmp when the temp directory is
 * inside the home folder. Returns true when it changed them.
 */
export function keepTestTmpOutOfHome(opts: TestTmpOptions = {}): boolean {
  const env = opts.env ?? process.env;
  const target = opts.target ?? '/var/tmp';
  if ((opts.platform ?? process.platform) !== 'linux' || env[KEEP_TMPDIR_ENV] === '1') return false;
  // The order os.tmpdir() reads them in.
  const current = env.TMPDIR || env.TMP || env.TEMP || '/tmp';
  const home = opts.home ?? os.homedir();
  if (!isInside(current, home) || isInside(target, home) || !usable(target)) return false;
  for (const name of TMP_VARS) env[name] = target;
  // stderr, so a JSON reporter's output on stdout stays valid.
  (opts.log ?? console.error)(
    `[test-tmp] ${current} is in the home folder; using ${target} instead (${KEEP_TMPDIR_ENV}=1 keeps it)`,
  );
  return true;
}
