// VERM-174: data directory resolution, lock order and focusing (vitest).
// The packaged behaviour (second process exits, first focused, separate
// directories side by side, crash recovery) is in e2e/single-instance.spec.ts.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  enforceSingleInstance,
  focusWindow,
  resolveDataDirectory,
  type FocusableWindow,
  type SingleInstanceApp,
} from './singleInstance';

let root: string;

beforeEach(() => {
  // realpath: tmpdir() itself may be a link (macOS /var → /private/var).
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'vermilian-single-instance-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('resolveDataDirectory', () => {
  it('returns an existing directory unchanged', () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    expect(resolveDataDirectory(dir)).toBe(dir);
  });

  it('creates a missing directory, then returns its real path', () => {
    const dir = join(root, 'a', 'b', 'Vermilian');
    expect(resolveDataDirectory(dir)).toBe(dir);
    expect(existsSync(dir)).toBe(true);
  });

  it('resolves a symbolic link to the directory it points to', () => {
    const real = join(root, 'real-data');
    mkdirSync(real);
    const link = join(root, 'link-data');
    symlinkSync(real, link, 'dir');
    expect(resolveDataDirectory(link)).toBe(real);
  });

  it('resolves a link to a parent directory', () => {
    const realParent = join(root, 'real-parent');
    mkdirSync(join(realParent, 'Vermilian'), { recursive: true });
    const linkParent = join(root, 'link-parent');
    symlinkSync(realParent, linkParent, 'dir');
    expect(resolveDataDirectory(join(linkParent, 'Vermilian'))).toBe(join(realParent, 'Vermilian'));
  });

  it('gives every spelling of one directory the same path', () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    const link = join(root, 'alias');
    symlinkSync(dir, link, 'dir');
    const spellings = [dir, `${dir}/`, join(root, 'x', '..', 'Vermilian'), join(root, '.', 'Vermilian'), link, `${link}/`];
    expect(new Set(spellings.map((s) => resolveDataDirectory(s)))).toEqual(new Set([dir]));
  });

  it('resolves a relative path against the working directory', () => {
    const cwd = process.cwd();
    try {
      process.chdir(root);
      expect(resolveDataDirectory('rel-data')).toBe(join(root, 'rel-data'));
    } finally {
      process.chdir(cwd);
    }
  });

  it('keeps two different directories apart', () => {
    expect(resolveDataDirectory(join(root, 'one'))).not.toBe(resolveDataDirectory(join(root, 'two')));
  });

  it('throws rather than locking a guess when the path cannot be a directory', () => {
    const file = join(root, 'a-file');
    writeFileSync(file, 'x');
    expect(() => resolveDataDirectory(join(file, 'Vermilian'))).toThrow();
  });
});

/** A fake Electron app that records the order of calls. */
function fakeApp(userData: string, lockGranted: boolean) {
  const calls: string[] = [];
  const listeners: Array<() => void> = [];
  let path = userData;
  const app: SingleInstanceApp = {
    getPath: () => {
      calls.push('getPath');
      return path;
    },
    setPath: (_name, p) => {
      calls.push(`setPath ${p}`);
      path = p;
    },
    requestSingleInstanceLock: () => {
      calls.push(`lock ${path}`);
      return lockGranted;
    },
    exit: (code) => {
      calls.push(`exit ${code}`);
    },
    on: (event, listener) => {
      calls.push(`on ${event}`);
      listeners.push(listener);
    },
  };
  return { app, calls, listeners, path: () => path };
}

describe('enforceSingleInstance', () => {
  it('resolves the directory, points Electron at it, and only then takes the lock', () => {
    const real = join(root, 'real');
    mkdirSync(real);
    const link = join(root, 'link');
    symlinkSync(real, link, 'dir');
    const { app, calls } = fakeApp(link, true);
    const result = enforceSingleInstance(app, { focusExisting: () => undefined });
    expect(result).toEqual({ primary: true, dataDir: real });
    expect(calls).toEqual(['getPath', `setPath ${real}`, `lock ${real}`, 'on second-instance']);
  });

  it('does not call setPath when the path is already canonical', () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    const { app, calls } = fakeApp(dir, true);
    enforceSingleInstance(app, { focusExisting: () => undefined });
    expect(calls).toEqual(['getPath', `lock ${dir}`, 'on second-instance']);
  });

  it('exits with code 0 and registers nothing when another instance holds the directory', () => {
    const dir = join(root, 'Vermilian');
    const { app, calls } = fakeApp(dir, false);
    const result = enforceSingleInstance(app, { focusExisting: () => undefined });
    expect(result).toEqual({ primary: false, dataDir: dir });
    expect(calls).toEqual(['getPath', `lock ${dir}`, 'exit 0']);
  });

  it('focuses the existing window when a second launch is refused', () => {
    const { app, listeners } = fakeApp(join(root, 'Vermilian'), true);
    let focused = 0;
    enforceSingleInstance(app, { focusExisting: () => focused++ });
    listeners.forEach((l) => l());
    listeners.forEach((l) => l());
    expect(focused).toBe(2);
  });

  it('never takes the lock when the directory cannot be resolved', () => {
    const { app, calls } = fakeApp(join(root, 'Vermilian'), true);
    expect(() =>
      enforceSingleInstance(app, {
        focusExisting: () => undefined,
        fs: {
          mkdir: () => {
            throw new Error('EACCES');
          },
          realpath: (p) => p,
        },
      }),
    ).toThrow('EACCES');
    expect(calls).toEqual(['getPath']);
  });
});

describe('focusWindow', () => {
  function win(state: { destroyed?: boolean; minimized?: boolean } = {}) {
    const calls: string[] = [];
    const w: FocusableWindow = {
      isDestroyed: () => state.destroyed ?? false,
      isMinimized: () => state.minimized ?? false,
      restore: () => calls.push('restore'),
      show: () => calls.push('show'),
      focus: () => calls.push('focus'),
    };
    return { w, calls };
  }

  it('restores a minimized window, then shows and focuses it', () => {
    const { w, calls } = win({ minimized: true });
    focusWindow(w, () => calls.push('create'));
    expect(calls).toEqual(['restore', 'show', 'focus']);
  });

  it('shows and focuses a window that is not minimized', () => {
    const { w, calls } = win();
    focusWindow(w, () => calls.push('create'));
    expect(calls).toEqual(['show', 'focus']);
  });

  it('opens a window when there is none or it was destroyed', () => {
    let created = 0;
    focusWindow(undefined, () => created++);
    focusWindow(win({ destroyed: true }).w, () => created++);
    expect(created).toBe(2);
  });
});

describe('main.ts order', () => {
  it('takes the lock at module load, before the ready handler and before registerIpc', () => {
    const src = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8');
    const lock = src.indexOf('enforceSingleInstance(app');
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(src.indexOf("app.on('ready'"));
    expect(lock).toBeLessThan(src.indexOf('registerIpc()'));
    expect(lock).toBeLessThan(src.indexOf('ensureSettingsBackup()'));
  });
});
