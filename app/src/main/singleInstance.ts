// One Vermilian process per application data directory (VERM-174, ADR-0014 §10).
//
// Order matters, and is the whole point:
//
//   1. The data directory is resolved first: `--user-data-dir` when given
//      (never Chromium's silent fallback when it is unusable), otherwise
//      Electron's default, canonicalized to its real path, and Electron is
//      pointed at the canonical path.
//   2. Ownership of that directory is claimed (instanceLock.ts) at module
//      load, synchronously: the kernel object is created or refused before
//      this returns, so before Electron goes on to initialize Chromium.
//   3. A process that is not the owner points Chromium at a private scratch
//      profile at once, so its Chromium start-up never writes into the
//      protected data directory, then asks the owner to show its window and
//      exits (code 0), or reports an acquisition error and exits with
//      OWNERSHIP_ERROR_EXIT.
//   4. The owner waits for both ownership and Electron's readiness, then runs
//      Vermilian's initialization exactly once: databases, timer recovery,
//      journals, IPC, tracker operations and the window come only after that.
//
// Ownership is held until the process ends; the operating system releases it
// then, however the process ends. Quitting, closing the window, SIGTERM,
// logout, timer checkpoints and database closure all happen while it is still
// held. Electron's own single-instance lock is not used at all: it is not
// exclusive under simultaneous start, and it kills an unresponsive owner.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { claimOwnership, requestActivation, type Claim, type Owner } from './instanceLock';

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
 * that does not exist has no identity to own). Throws if it cannot be created
 * or resolved, so the caller never claims a guess.
 */
export function resolveDataDirectory(dir: string, fs: DataDirFs = nodeFs): string {
  const absolute = resolve(dir);
  fs.mkdir(absolute);
  return fs.realpath(absolute);
}

/** Exit code of a launch that could not establish or verify ownership. */
export const OWNERSHIP_ERROR_EXIT = 5;

/** The parts of Electron's `app` this module uses; replaceable in tests. */
export interface StartupApp {
  commandLine: { hasSwitch(name: string): boolean; getSwitchValue(name: string): string };
  getPath(name: 'userData'): string;
  setPath(name: 'userData' | 'sessionData', path: string): void;
  whenReady(): Promise<unknown>;
  exit(code?: number): void;
}

export interface StartupHooks {
  /** Vermilian's normal initialization; called once, in the owner, after ready. */
  initialize(): void | Promise<void>;
  /** Shows and focuses the window (or opens one); called for each accepted activation. */
  activate(): void;
  /** Tells the user why this launch cannot start; called after ready. */
  reportError(message: string): void;
  /** Diagnostics (stderr in production). */
  log(message: string): void;
  claim?: (dataDir: string) => Claim;
  requestActivation?: (dataDir: string) => Promise<boolean>;
  /** Creates the scratch profile of a process that is not the owner. */
  scratchProfile?: () => string;
  fs?: DataDirFs;
}

export type StartupOutcome = 'owner' | 'held' | 'error';

function defaultScratch(): string {
  return mkdtempSync(join(tmpdir(), 'vermilian-not-owner-'));
}

/** Removes this launch's own scratch profile before it exits; best effort. */
function discard(dir: string | undefined): void {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Chromium may still hold files in it; it is in the temporary directory.
  }
}

/**
 * Resolves and claims the data directory (synchronously, at module load), then
 * settles: the owner initializes after ready; anything else never does.
 * Must be called before Electron's `ready` event.
 */
export function startSingleInstance(app: StartupApp, hooks: StartupHooks): { owner: boolean; settled: Promise<StartupOutcome> } {
  let dataDir: string | undefined;
  let claim: Claim;
  try {
    // An explicit --user-data-dir is authoritative. When it cannot be used,
    // Chromium silently falls back to the default profile and getPath reports
    // that one; Vermilian must fail closed instead of owning another directory.
    const requested = app.commandLine.hasSwitch('user-data-dir') ? app.commandLine.getSwitchValue('user-data-dir') : undefined;
    if (requested === '') throw new Error('--user-data-dir is empty');
    const current = app.getPath('userData');
    dataDir = resolveDataDirectory(requested ?? current, hooks.fs);
    if (dataDir !== current) app.setPath('userData', dataDir);
    claim = (hooks.claim ?? claimOwnership)(dataDir);
  } catch (err) {
    claim = {
      owner: false,
      outcome: Promise.resolve({ kind: 'error', message: `the data directory cannot be resolved: ${String(err)}` }),
    };
  }

  let scratch: string | undefined;
  if (!claim.owner) {
    // Before anything else runs: Chromium of a process that does not own the
    // directory must not open or write the protected profile.
    try {
      scratch = (hooks.scratchProfile ?? defaultScratch)();
      app.setPath('userData', scratch);
      app.setPath('sessionData', scratch);
    } catch (err) {
      hooks.log(`Vermilian cannot start: no private profile for a launch that does not own the data directory: ${String(err)}`);
      app.exit(OWNERSHIP_ERROR_EXIT);
      return { owner: false, settled: Promise.resolve('error') };
    }
  }

  const settled = (async (): Promise<StartupOutcome> => {
    const ownership = await claim.outcome;
    if (ownership.kind === 'owner') {
      watchOwnership(app, ownership, hooks);
      await app.whenReady();
      await hooks.initialize();
      ownership.onActivate(() => hooks.activate());
      return 'owner';
    }
    if (ownership.kind === 'held') {
      const accepted = dataDir !== undefined && (await (hooks.requestActivation ?? requestActivation)(dataDir));
      hooks.log(
        accepted
          ? 'Vermilian is already running for this data directory; its window was asked to show.'
          : 'Vermilian is already running for this data directory and did not answer; this launch exits and leaves it alone.',
      );
      if (!hooks.scratchProfile) discard(scratch);
      app.exit(0);
      return 'held';
    }
    hooks.log(`Vermilian cannot start: ${ownership.message}`);
    await app.whenReady();
    // Not inside the ready event: Electron is still starting its threads there,
    // and about 1 exit in 30 crashed instead of returning the code (VERM-268).
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    try {
      hooks.reportError(ownership.message);
    } finally {
      if (!hooks.scratchProfile) discard(scratch);
      app.exit(OWNERSHIP_ERROR_EXIT);
    }
    return 'error';
  })();
  return { owner: claim.owner, settled };
}

/** Ownership must never end silently while Vermilian keeps working. */
function watchOwnership(app: StartupApp, owner: Owner, hooks: StartupHooks): void {
  owner.onLost((reason) => {
    hooks.log(`Vermilian lost ownership of its data directory (${reason}) and stops now.`);
    app.exit(OWNERSHIP_ERROR_EXIT);
  });
  if (!owner.activationAvailable()) {
    hooks.log('Vermilian owns its data directory, but a second launch cannot reach it to show this window.');
  }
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
