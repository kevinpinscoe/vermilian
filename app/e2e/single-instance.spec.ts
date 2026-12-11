import { test, expect, type ElectronApplication } from '@playwright/test';
import fs from 'fs';
import os from 'os';
import { createHash } from 'crypto';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type { IsolatedProcess } from './helpers/electronLaunch';
import { freshUserDataDir, launchAppWithUserDataDir, launchSecondInstance, startInstance } from './helpers/launch';

// VERM-174 (ADR-0014 §10): one Vermilian process per application data
// directory. A second launch on the same directory, however the directory is
// spelled, exits by itself and the first instance shows and focuses its window;
// separate directories run side by side; a killed instance never blocks the
// next launch. Every launch is isolated (VERM-154): private display, fresh
// profile directories, fake tracker.

const apps: ElectronApplication[] = [];

async function open(userDataDir: string): Promise<ElectronApplication> {
  const app = await launchAppWithUserDataDir(userDataDir);
  apps.push(app);
  await app.firstWindow();
  return app;
}

async function secondInstanceCount(app: ElectronApplication): Promise<number> {
  return app.evaluate(() => (globalThis as { __vermilianSecondInstances?: number }).__vermilianSecondInstances ?? 0);
}

async function windowState(app: ElectronApplication) {
  return app.evaluate(({ BrowserWindow }) => {
    const all = BrowserWindow.getAllWindows();
    const w = all[0];
    return { count: all.length, visible: w.isVisible(), minimized: w.isMinimized() };
  });
}

test.afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => undefined);
});

test('a second launch on the same data directory exits and the first is shown and focused', async () => {
  const dir = freshUserDataDir();
  const first = await open(dir);
  await first.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());

  const second = await launchSecondInstance(dir);

  expect(second.code, second.output).toBe(0);
  expect(second.signal).toBeNull();
  await expect.poll(() => secondInstanceCount(first)).toBe(1);
  // Restored (where the display has a window manager to minimize it at all) and shown.
  await expect.poll(() => windowState(first)).toEqual({ count: 1, visible: true, minimized: false });
  // The first instance is still the working one.
  await expect((await first.firstWindow()).locator('body')).toBeVisible();
});

test('a symbolic link, a trailing slash or a ".." path to the same directory cannot start a second instance', async () => {
  const dir = freshUserDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const link = `${dir}-link`;
  fs.symlinkSync(dir, link, 'dir');
  try {
    const first = await open(link);
    const spellings = [dir, `${dir}/`, path.join(dir, '..', path.basename(dir)), link];
    for (const [i, spelling] of spellings.entries()) {
      const second = await launchSecondInstance(spelling);
      expect(second.code, `${spelling}\n${second.output}`).toBe(0);
      await expect.poll(() => secondInstanceCount(first)).toBe(i + 1);
    }
    // The first instance was pointed at the real directory, not the link.
    const userData = await first.evaluate(({ app }) => app.getPath('userData'));
    expect(userData).toBe(fs.realpathSync.native(dir));
  } finally {
    fs.rmSync(link, { force: true });
  }
});

test('separate data directories run side by side', async () => {
  const a = await open(freshUserDataDir());
  const b = await open(freshUserDataDir());
  const [pathA, pathB] = await Promise.all([
    a.evaluate(({ app }) => app.getPath('userData')),
    b.evaluate(({ app }) => app.getPath('userData')),
  ]);
  expect(pathA).not.toBe(pathB);
  expect((await windowState(a)).count).toBe(1);
  expect((await windowState(b)).count).toBe(1);
  expect(await secondInstanceCount(a)).toBe(0);
  expect(await secondInstanceCount(b)).toBe(0);
});

test('an instance that was killed does not block the next launch on its directory', async () => {
  const dir = freshUserDataDir();
  const killed = await launchAppWithUserDataDir(dir);
  await killed.firstWindow();
  const exited = killed.waitForEvent('close');
  killed.process().kill('SIGKILL');
  await exited;

  const next = await open(dir);
  expect((await windowState(next)).count).toBe(1);
  // And the new one holds the directory in its turn.
  const second = await launchSecondInstance(dir);
  expect(second.code, second.output).toBe(0);
  await expect.poll(() => secondInstanceCount(next)).toBe(1);
});

// Every running process (the app and its Chromium helpers) whose command line
// names `dir`. Linux only, like the isolated display.
function processesUsing(dir: string): number[] {
  const pids: number[] = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf-8').split('\0');
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf-8');
      if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z')) continue;
      if (cmd.includes(`--user-data-dir=${dir}`)) pids.push(Number(entry));
    } catch {
      // The process ended while being read.
    }
  }
  return pids;
}

// Settles with `promise`, or fails after `ms` naming the step that did not
// finish and the state and output of both launches, so a hang is diagnosable.
async function step<T>(label: string, promise: Promise<T>, ms: number, procs: IsolatedProcess[], outputs: () => string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const state = procs.map((p) => `pid ${p.pid} ${p.running() ? 'running' : 'exited'}`).join(', ');
      reject(new Error(`${label}: not finished after ${ms} ms (${state})\n${outputs()}`));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function linkTarget(p: string): string {
  try {
    return fs.readlinkSync(p);
  } catch (err) {
    return `(${(err as NodeJS.ErrnoException).code ?? String(err)})`;
  }
}

// The kernel's view of a process and its threads, for a failure report (Linux).
function procState(pid: number): string {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
    const threads = fs.readdirSync(`/proc/${pid}/task`).map((t) => {
      const comm = fs.readFileSync(`/proc/${pid}/task/${t}/comm`, 'utf-8').trim();
      let wchan = '';
      try {
        wchan = fs.readFileSync(`/proc/${pid}/task/${t}/wchan`, 'utf-8').trim();
      } catch {
        // Not readable here.
      }
      return `${comm}:${wchan || '-'}`;
    });
    const children = fs
      .readdirSync('/proc')
      .filter((e) => /^\d+$/.test(e))
      .filter((e) => {
        try {
          const st = fs.readFileSync(`/proc/${e}/stat`, 'utf-8');
          return st.slice(st.lastIndexOf(')') + 2).split(' ')[1] === String(pid);
        } catch {
          return false;
        }
      });
    return `state ${stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3)}; children ${children.length}; threads ${threads.join(' ')}`;
  } catch (err) {
    return `(${(err as NodeJS.ErrnoException).code ?? String(err)})`;
  }
}

function readInitLog(file: string): number[] {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean).map(Number) : [];
}

test('two launches started at the same moment on one directory: one owner, one clean exit, one initialization', async () => {
  test.setTimeout(180_000);
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), 'vermilian-init-log-'));
  const started: IsolatedProcess[] = [];
  try {
    // Several rounds, so either launch can win the race.
    for (let round = 1; round <= 3; round++) {
      const dir = freshUserDataDir();
      const initLog = path.join(logs, `round-${round}.log`);
      const env = { VERMILIAN_E2E_INIT_LOG: initLog };
      // Chromium's own record of the lock handshake, for a failure report.
      const logArgs = ['--enable-logging=stderr', '--vmodule=process_singleton*=2'];

      // Both started back to back, neither waiting for anything.
      const a = startInstance(dir, env, logArgs);
      const b = startInstance(dir, env, logArgs);
      started.push(a, b);
      const outputs = () =>
        [
          `init log: ${JSON.stringify(readInitLog(initLog))}`,
          `lock: ${linkTarget(path.join(dir, 'SingletonLock'))}; socket: ${linkTarget(path.join(dir, 'SingletonSocket'))}`,
          ...[a, b].map((p) => `pid ${p.pid}: ${procState(p.pid)}`),
          `--- a (pid ${a.pid}) ---\n${a.output()}`,
          `--- b (pid ${b.pid}) ---\n${b.output()}`,
        ].join('\n');
      const at = (label: string) => `round ${round}: ${label}`;

      // Exactly one exits by itself, cleanly; the other keeps running.
      const first = await step(
        at('first exit'),
        Promise.race([a.exited.then((r) => ({ p: a, r })), b.exited.then((r) => ({ p: b, r }))]),
        30_000,
        [a, b],
        outputs,
      );
      const loser = first.p;
      const winner = loser === a ? b : a;
      expect(first.r.code, `round ${round}: the refused launch\n${first.r.output}`).toBe(0);
      expect(first.r.signal).toBeNull();
      await new Promise((r) => setTimeout(r, 2_000));
      expect(winner.running(), `round ${round}: the owner is still running`).toBe(true);

      // Only the owner reached normal initialization, once.
      await expect.poll(() => readInitLog(initLog), { timeout: 30_000 }).toEqual([winner.pid]);

      // The owner still holds the directory and answers: a third launch is refused.
      const third = await step(at('third launch'), launchSecondInstance(dir), 40_000, [a, b], outputs);
      expect(third.code, third.output).toBe(0);
      expect(readInitLog(initLog)).toEqual([winner.pid]);

      // It shuts down cleanly when asked, and leaves no process behind.
      process.kill(winner.pid, 'SIGTERM');
      const end = await step(at('owner exit after SIGTERM'), winner.exited, 30_000, [a, b], outputs);
      expect(end.code, end.output).toBe(0);
      await expect.poll(() => processesUsing(dir), { timeout: 15_000 }).toEqual([]);

      // Nothing was damaged: every database in the profile passes integrity_check,
      // and every JSON file parses.
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        if (name.endsWith('.sqlite')) {
          const db = new DatabaseSync(file, { readOnly: true });
          try {
            expect(db.prepare('PRAGMA integrity_check').get(), name).toEqual({ integrity_check: 'ok' });
          } finally {
            db.close();
          }
        } else if (name.endsWith('.json') && fs.statSync(file).isFile()) {
          expect(() => JSON.parse(fs.readFileSync(file, 'utf-8')), name).not.toThrow();
        }
      }

      // And the profile opens normally afterwards.
      const reopened = await step(at('reopen'), open(dir), 40_000, [a, b], outputs);
      expect((await windowState(reopened)).count).toBe(1);
      await reopened.close();
      apps.splice(apps.indexOf(reopened), 1);
    }
  } finally {
    for (const proc of started) if (proc.running()) process.kill(proc.pid, 'SIGKILL');
    fs.rmSync(logs, { recursive: true, force: true });
  }
});

// Vermilian's own files in a data directory (configuration, state and
// databases), with their size, modification time and a content hash; Chromium's
// cache and storage are not Vermilian's and are left out.
function vermilianFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (!/\.(json|sqlite|sqlite-wal|sqlite-shm|sqlite-journal)$/.test(name) || !fs.statSync(file).isFile()) continue;
    const st = fs.statSync(file);
    const sum = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    out[name] = `${st.size}:${st.mtimeMs}:${sum}`;
  }
  return out;
}

// Waits until the open instance has finished writing its own start-up files.
async function settled(dir: string): Promise<Record<string, string>> {
  let last = JSON.stringify(vermilianFiles(dir));
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const now = JSON.stringify(vermilianFiles(dir));
    if (now === last && i >= 3) return JSON.parse(now) as Record<string, string>;
    last = now;
  }
  throw new Error('the open instance never stopped writing its start-up files');
}

// The CI SQLite self-test (ADR-0011) is exempt from the lock on purpose: it
// works only in a temporary directory of its own, so it may run while an
// instance holds the data directory, and it never writes into that directory.
test('the SQLite self-test writes nothing into a data directory, whether or not an instance holds it', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'vermilian-selftest-e2e-'));
  try {
    // A directory no instance has opened: the self-test creates none of
    // Vermilian's files in it.
    const unused = freshUserDataDir();
    const alone = startInstance(unused, { VERMILIAN_SQLITE_SELFTEST_OUT: path.join(out, 'alone.json') });
    const aloneEnd = await alone.exited;
    expect(aloneEnd.code, `signal ${aloneEnd.signal}\n${aloneEnd.output}`).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(out, 'alone.json'), 'utf-8')).ok).toBe(true);
    expect(vermilianFiles(unused)).toEqual({});

    // Beside an open instance on the same directory: it runs, is not refused
    // by the lock, does not reach the instance, and changes none of its files.
    const dir = freshUserDataDir();
    const first = await open(dir);
    const before = await settled(dir);
    expect(Object.keys(before).length).toBeGreaterThan(0);

    const ok = startInstance(dir, { VERMILIAN_SQLITE_SELFTEST_OUT: path.join(out, 'beside.json') });
    const okEnd = await ok.exited;
    expect(okEnd.code, `signal ${okEnd.signal}\n${okEnd.output}`).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(out, 'beside.json'), 'utf-8')).ok).toBe(true);

    // Its result is refused anywhere inside the data directory.
    const inside = path.join(dir, 'selftest.json');
    const refused = startInstance(dir, { VERMILIAN_SQLITE_SELFTEST_OUT: inside });
    const refusedEnd = await refused.exited;
    expect(refusedEnd.code, `signal ${refusedEnd.signal}\n${refusedEnd.output}`).toBe(3);
    expect(fs.existsSync(inside)).toBe(false);

    // An existing result file is never overwritten: refused, unchanged (VERM-174).
    const existing = path.join(out, 'existing.json');
    fs.writeFileSync(existing, 'previous');
    const again = startInstance(dir, { VERMILIAN_SQLITE_SELFTEST_OUT: existing });
    const againEnd = await again.exited;
    expect(againEnd.code, `signal ${againEnd.signal}\n${againEnd.output}`).toBe(3);
    expect(fs.readFileSync(existing, 'utf-8')).toBe('previous');

    expect(await secondInstanceCount(first)).toBe(0);
    expect(vermilianFiles(dir)).toEqual(before);
    expect((await windowState(first)).count).toBe(1);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
