// One Vermilian process per application data directory (VERM-174, ADR-0014 §10).
//
// Order matters, and is the whole point:
//
//   1. The data directory is resolved first: whatever Electron chose (its
//      default, or `--user-data-dir`), canonicalized to its real path, so a
//      symbolic link, a `..` segment, a trailing slash or (on Windows) a
//      different letter case cannot name the same directory differently.
//      Electron is then pointed at the canonical path.
//   2. The single-instance lock is requested for that directory, before any
//      database is opened, any timer is recovered, any journal is read or any
//      application file is written. main.ts calls this at module load, before
//      the `ready` handler that does all of those things.
//   3. A second process on the same directory exits at once (code 0) without
//      touching anything; the first is told (`second-instance`) and shows and
//      focuses its window.
//
// Electron's lock (Chromium's process singleton) is keyed on the user-data
// directory. On Linux and macOS it is a lock file inside that directory whose
// owner is a host name and process ID, so a process that crashed or was killed
// leaves a stale lock that the next launch on the same host detects and
// replaces; abnormal termination never blocks a later launch. Separate data
// directories have separate locks, so isolated test profiles and side-by-side
// instances keep working. It is not a lock between computers: Fedora and macOS
// each run on their own data directory, and a shared data directory is not
// supported (ADR-0014 §1).

import { mkdirSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

/** File-system calls the resolution uses; replaceable in tests. */
export interface DataDirFs {
  mkdir(path: string): void;
  realpath(path: string): string;
}

const nodeFs: DataDirFs = {
  mkdir: (path) => mkdirSync(path, { recursive: true }),
  // The native realpath resolves every symbolic link and, on Windows and
  // macOS, returns the directory's own spelling of each component.
  realpath: (path) => realpathSync.native(path),
};

/**
 * Returns the canonical absolute path of the data directory `dir`, creating it
 * first if it does not exist (Electron would create it anyway, and a directory
 * that does not exist has no real path to lock). Throws if it cannot be
 * created or resolved, so the caller never locks a guess.
 */
export function resolveDataDirectory(dir: string, fs: DataDirFs = nodeFs): string {
  const absolute = resolve(dir);
  fs.mkdir(absolute);
  return fs.realpath(absolute);
}

/** The parts of Electron's `app` this module uses; replaceable in tests. */
export interface SingleInstanceApp {
  getPath(name: 'userData'): string;
  setPath(name: 'userData', path: string): void;
  requestSingleInstanceLock(): boolean;
  exit(code?: number): void;
  on(event: 'second-instance', listener: () => void): unknown;
}

export interface SingleInstanceOptions {
  /** Shows and focuses the existing window (or opens one) when a second launch is refused. */
  focusExisting: () => void;
  fs?: DataDirFs;
}

export type SingleInstanceResult =
  | { primary: true; dataDir: string }
  | { primary: false; dataDir: string };

/**
 * Resolves the data directory, points Electron at its canonical path, and
 * takes the single-instance lock for it. Returns `primary: false` after asking
 * the process to exit when another instance already holds the directory; the
 * caller must then do nothing else. Must run before the `ready` event.
 */
export function enforceSingleInstance(app: SingleInstanceApp, opts: SingleInstanceOptions): SingleInstanceResult {
  const current = app.getPath('userData');
  const dataDir = resolveDataDirectory(current, opts.fs);
  if (dataDir !== current) app.setPath('userData', dataDir);
  if (!app.requestSingleInstanceLock()) {
    app.exit(0);
    return { primary: false, dataDir };
  }
  app.on('second-instance', () => opts.focusExisting());
  return { primary: true, dataDir };
}

/** The window calls `focusWindow` needs; replaceable in tests. */
export interface FocusableWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
}

/**
 * Restores, shows and focuses `window` where the platform allows it, or calls
 * `create` when there is no usable window (macOS keeps running with none).
 */
export function focusWindow(window: FocusableWindow | undefined, create: () => void): void {
  if (!window || window.isDestroyed()) {
    create();
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}
