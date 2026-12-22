// VERM-174: data directory resolution, start-up order and focusing (vitest).
// The packaged behaviour (second process exits, first focused, separate
// directories side by side, crash recovery) is in e2e/single-instance.spec.ts.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Owner, Ownership } from './instanceLock';
import {
  focusWindow,
  OWNERSHIP_ERROR_EXIT,
  resolveDataDirectory,
  startSingleInstance,
  type FocusableWindow,
  type StartupApp,
  type StartupHooks,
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
function fakeApp(userData: string, userDataSwitch?: string) {
  const calls: string[] = [];
  let path = userData;
  let ready!: () => void;
  const readyP = new Promise<void>((r) => (ready = r));
  const app: StartupApp = {
    commandLine: {
      hasSwitch: (n) => n === 'user-data-dir' && userDataSwitch !== undefined,
      getSwitchValue: (n) => (n === 'user-data-dir' ? (userDataSwitch ?? '') : ''),
    },
    getPath: () => {
      calls.push('getPath');
      return path;
    },
    setPath: (name, p) => {
      calls.push(`setPath ${name} ${p}`);
      if (name === 'userData') path = p;
    },
    whenReady: () => readyP,
    exit: (code) => {
      calls.push(`exit ${code}`);
    },
  };
  return { app, calls, ready: () => ready() };
}

/** A fake owner whose activation queue behaves like instanceLock's. */
function fakeOwner() {
  const lost: Array<(r: string) => void> = [];
  let listener: (() => void) | undefined;
  const owner: Owner = {
    kind: 'owner',
    key: 'k',
    onActivate: (l) => (listener = l),
    onLost: (l) => void lost.push(l),
    activationAvailable: () => true,
    release: async () => undefined,
  };
  return { owner, lose: (r: string) => lost.forEach((l) => l(r)), activate: () => listener?.() };
}

function hooks(calls: string[], over: Partial<StartupHooks> = {}): StartupHooks {
  return {
    initialize: () => void calls.push('initialize'),
    activate: () => void calls.push('activate'),
    reportError: (m) => void calls.push(`reportError ${m}`),
    log: (m) => void calls.push(`log ${m}`),
    scratchProfile: () => '/scratch',
    ...over,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('startSingleInstance', () => {
  it('resolves the directory, points Electron at it, and only then claims it', async () => {
    const real = join(root, 'real');
    mkdirSync(real);
    const link = join(root, 'link');
    symlinkSync(real, link, 'dir');
    const { app, calls, ready } = fakeApp(link);
    const { owner } = fakeOwner();
    const r = startSingleInstance(app, hooks(calls, { claim: (d) => (calls.push(`claim ${d}`), { owner: true, outcome: Promise.resolve(owner) }) }));
    expect(r.owner).toBe(true);
    expect(calls).toEqual(['getPath', `setPath userData ${real}`, `claim ${real}`]);
    ready();
    expect(await r.settled).toBe('owner');
    expect(calls.slice(3)).toEqual(['initialize']);
  });

  it('initializes only after both ownership and ready, exactly once', async () => {
    const dir = join(root, 'Vermilian');
    const { app, calls, ready } = fakeApp(dir);
    const { owner, activate } = fakeOwner();
    let grant!: (o: Ownership) => void;
    const outcome = new Promise<Ownership>((r) => (grant = r));
    const r = startSingleInstance(app, hooks(calls, { claim: () => ({ owner: true, outcome }) }));
    ready();
    await tick();
    expect(calls).not.toContain('initialize'); // ready, but ownership not yet settled
    grant(owner);
    await r.settled;
    expect(calls.filter((c) => c === 'initialize')).toHaveLength(1);
    activate();
    activate();
    expect(calls.filter((c) => c === 'activate')).toHaveLength(2);
  });

  it('does not initialize before ready even when ownership is settled', async () => {
    const { app, calls, ready } = fakeApp(join(root, 'Vermilian'));
    const { owner } = fakeOwner();
    const r = startSingleInstance(app, hooks(calls, { claim: () => ({ owner: true, outcome: Promise.resolve(owner) }) }));
    await tick();
    expect(calls).not.toContain('initialize');
    ready();
    await r.settled;
    expect(calls).toContain('initialize');
  });

  it('a held directory: scratch profile at once, activation, exit 0, never initializes', async () => {
    const dir = join(root, 'Vermilian');
    const { app, calls } = fakeApp(dir);
    const asked: string[] = [];
    const r = startSingleInstance(
      app,
      hooks(calls, {
        claim: () => ({ owner: false, outcome: Promise.resolve({ kind: 'held', key: 'k' }) }),
        requestActivation: async (d) => (asked.push(d), true),
      }),
    );
    // Synchronously, before any await: Chromium is pointed away from the data directory.
    expect(calls).toEqual(['getPath', 'setPath userData /scratch', 'setPath sessionData /scratch']);
    expect(await r.settled).toBe('held');
    expect(asked).toEqual([dir]);
    expect(calls).toContain('exit 0');
    expect(calls).not.toContain('initialize');
  });

  it('a held directory whose owner does not answer still exits 0 without initializing', async () => {
    const { app, calls } = fakeApp(join(root, 'Vermilian'));
    const r = startSingleInstance(
      app,
      hooks(calls, {
        claim: () => ({ owner: false, outcome: Promise.resolve({ kind: 'held', key: 'k' }) }),
        requestActivation: async () => false,
      }),
    );
    expect(await r.settled).toBe('held');
    expect(calls.at(-1)).toBe('exit 0');
    expect(calls.some((c) => c.startsWith('log ') && c.includes('did not answer'))).toBe(true);
    expect(calls).not.toContain('initialize');
  });

  it('an acquisition error is reported after ready and exits with its own code, never initializing', async () => {
    const { app, calls, ready } = fakeApp(join(root, 'Vermilian'));
    const r = startSingleInstance(
      app,
      hooks(calls, { claim: () => ({ owner: false, outcome: Promise.resolve({ kind: 'error', message: 'boom', code: 'EIO' }) }) }),
    );
    await tick();
    expect(calls).not.toContain('reportError boom');
    ready();
    expect(await r.settled).toBe('error');
    expect(calls.slice(-2)).toEqual(['reportError boom', `exit ${OWNERSHIP_ERROR_EXIT}`]);
    expect(OWNERSHIP_ERROR_EXIT).not.toBe(0);
    expect(calls).not.toContain('initialize');
  });

  // Electron 45 crashed about 1 time in 30 when app.exit ran inside its ready event (VERM-268).
  it('an acquisition error never exits inside the ready event, only on a later turn', async () => {
    const { app, calls, ready } = fakeApp(join(root, 'Vermilian'));
    const r = startSingleInstance(
      app,
      hooks(calls, { claim: () => ({ owner: false, outcome: Promise.resolve({ kind: 'error', message: 'boom', code: 'EIO' }) }) }),
    );
    await tick();
    setImmediate(() => calls.push('ready event over'));
    ready();
    await r.settled;
    expect(calls.slice(-3)).toEqual(['ready event over', 'reportError boom', `exit ${OWNERSHIP_ERROR_EXIT}`]);
  });

  it('never claims when the directory cannot be resolved, and fails closed', async () => {
    const { app, calls, ready } = fakeApp(join(root, 'Vermilian'));
    let claimed = false;
    const r = startSingleInstance(
      app,
      hooks(calls, {
        claim: () => ((claimed = true), { owner: true, outcome: Promise.resolve(fakeOwner().owner) }),
        fs: {
          mkdir: () => {
            throw new Error('EACCES');
          },
          realpath: (p: string) => p,
        },
      }),
    );
    ready();
    expect(await r.settled).toBe('error');
    expect(claimed).toBe(false);
    expect(calls).toContain('setPath userData /scratch');
    expect(calls.at(-1)).toBe(`exit ${OWNERSHIP_ERROR_EXIT}`);
    expect(calls).not.toContain('initialize');
  });

  it('fails closed when --user-data-dir is unusable, never owning the fallback Electron reports', async () => {
    const file = join(root, 'a-file');
    writeFileSync(file, 'x');
    const fallback = join(root, 'default-profile');
    mkdirSync(fallback);
    const { app, calls, ready } = fakeApp(fallback, join(file, 'profile'));
    let claimed = false;
    const r = startSingleInstance(app, hooks(calls, { claim: () => ((claimed = true), { owner: true, outcome: Promise.resolve(fakeOwner().owner) }) }));
    ready();
    expect(await r.settled).toBe('error');
    expect(claimed).toBe(false);
    expect(calls).toContain('setPath userData /scratch');
    expect(calls.at(-1)).toBe(`exit ${OWNERSHIP_ERROR_EXIT}`);
  });

  it('fails closed on an empty --user-data-dir', async () => {
    const { app, calls, ready } = fakeApp(join(root, 'default-profile'), '');
    const r = startSingleInstance(app, hooks(calls, { claim: () => ({ owner: true, outcome: Promise.resolve(fakeOwner().owner) }) }));
    ready();
    expect(await r.settled).toBe('error');
  });

  it('uses --user-data-dir over the path Electron reports', async () => {
    const wanted = join(root, 'wanted');
    const { app, calls, ready } = fakeApp(join(root, 'default-profile'), wanted);
    const claimed: string[] = [];
    const r = startSingleInstance(app, hooks(calls, { claim: (d) => (claimed.push(d), { owner: true, outcome: Promise.resolve(fakeOwner().owner) }) }));
    ready();
    expect(await r.settled).toBe('owner');
    expect(claimed).toEqual([wanted]);
    expect(calls).toContain(`setPath userData ${wanted}`);
  });

  it('exits at once when a non-owner cannot get a scratch profile', async () => {
    const { app, calls } = fakeApp(join(root, 'Vermilian'));
    const r = startSingleInstance(
      app,
      hooks(calls, {
        claim: () => ({ owner: false, outcome: Promise.resolve({ kind: 'held', key: 'k' }) }),
        scratchProfile: () => {
          throw new Error('ENOSPC');
        },
      }),
    );
    expect(calls.at(-1)).toBe(`exit ${OWNERSHIP_ERROR_EXIT}`);
    expect(await r.settled).toBe('error');
  });

  it('stops the process if ownership is ever lost', async () => {
    const { app, calls, ready } = fakeApp(join(root, 'Vermilian'));
    const { owner, lose } = fakeOwner();
    const r = startSingleInstance(app, hooks(calls, { claim: () => ({ owner: true, outcome: Promise.resolve(owner) }) }));
    ready();
    await r.settled;
    lose('closed');
    expect(calls.at(-1)).toBe(`exit ${OWNERSHIP_ERROR_EXIT}`);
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
  it('claims the data directory at module load; all initialization is inside initialize()', () => {
    const src = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8');
    const claim = src.indexOf('startSingleInstance(app');
    const init = src.indexOf('function initialize(): void');
    expect(claim).toBeGreaterThan(0);
    expect(init).toBeGreaterThan(claim);
    for (const call of ['registerIpc()', 'ensureSettingsBackup()', 'encryptPlaintextSecrets()', 'createWindow();', 'registerQuitProtection()']) {
      expect(src.indexOf(call), call).toBeGreaterThan(init);
    }
    // Electron's own lock is gone, for authority and for activation.
    expect(src).not.toContain('requestSingleInstanceLock');
    expect(src).not.toContain("'second-instance'");
    expect(src).not.toContain("app.on('ready'");
  });
});
