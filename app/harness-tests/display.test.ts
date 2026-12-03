import { ChildProcess, execFileSync, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { pickDisplay, pointerPosition, queryDisplay, startDisplay, sweepDeadRuns, usedDisplays } from '../e2e/helpers/display';
import { preflight } from '../e2e/helpers/displayPreflight';
import { processStart, sameProcess } from '../e2e/helpers/processes';

// Real Xvfb servers, no app and no desktop: each test starts its own.
const haveXvfb = process.platform === 'linux' && spawnSync('Xvfb', ['-help']).error === undefined;
const HELPERS = path.join(__dirname, '../e2e/helpers');

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function until(cond: () => boolean, ms = 10_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (cond()) return true;
  return false;
}
const socket = (n: number) => `/tmp/.X11-unix/X${n}`;
const lock = (n: number) => `/tmp/.X${n}-lock`;

async function decoyServer(): Promise<{ n: number; child: ChildProcess }> {
  const n = pickDisplay();
  const child = spawn('Xvfb', [`:${n}`, '-screen', '0', '640x480x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  cleanups.push(() => new Promise<void>((r) => {
    if (child.exitCode !== null || child.signalCode !== null) return r();
    child.once('exit', () => r());
    child.kill();
  }));
  expect(await until(() => fs.existsSync(lock(n)) && fs.existsSync(socket(n)))).toBe(true);
  return { n, child };
}

describe.skipIf(!haveXvfb)('the private display', () => {
  it('is new, is the requested size, refuses a stranger and goes away', async () => {
    const d = await startDisplay();
    const { display, dir, xvfbPid, xvfbStart } = d.run;
    expect(await queryDisplay(display!, d.cookie)).toMatchObject({ width: 1920, height: 1080 });
    // Parked: an Xvfb starts with its cursor in the middle, under the windows (VERM-159).
    expect(await pointerPosition(display!, d.cookie)).toEqual({ x: 1919, y: 1079 });
    await expect(queryDisplay(display!, Buffer.alloc(16))).rejects.toThrow(/refused/);
    expect(usedDisplays().has(display!)).toBe(true);
    await d.stop();
    expect(sameProcess(xvfbPid, xvfbStart)).toBe(false);
    for (const p of [dir, socket(display!), lock(display!)]) expect(fs.existsSync(p)).toBe(false);
  });

  it('a plain Xvfb starts with its cursor in the middle', async () => {
    const decoy = await decoyServer();
    expect(await pointerPosition(decoy.n, null)).toEqual({ x: 320, y: 240 });
  });

  it('never attaches to an existing server, and leaves it as it was', async () => {
    const decoy = await decoyServer();
    const before = fs.statSync(socket(decoy.n)).ino;
    const picks = [decoy.n, pickDisplay()]; // as if two runs raced for one number
    const d = await startDisplay({ pick: () => picks.shift()! });
    expect(d.run.display).not.toBe(decoy.n);
    await d.stop();
    expect(decoy.child.exitCode).toBeNull();
    expect(fs.statSync(socket(decoy.n)).ino).toBe(before);
    expect(Number(fs.readFileSync(lock(decoy.n), 'utf-8'))).toBe(decoy.child.pid);
  });

  it('counts a server whose lock and socket files were cleaned up as used', async () => {
    const decoy = await decoyServer();
    fs.rmSync(lock(decoy.n));
    fs.rmSync(socket(decoy.n));
    expect(usedDisplays().has(decoy.n)).toBe(true);
  });

  it('goes away when the runner is killed', async () => {
    const decoy = await decoyServer();
    const display = pickDisplay();
    const dir = fs.mkdtempSync('/tmp/vermilian-display-');
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'Xauthority'), '');
    const runner = spawn(process.execPath, ['-e', `
      const g = require('child_process').spawn(process.execPath,
        [${JSON.stringify(path.join(HELPERS, 'displayGuard.mjs'))}, ${JSON.stringify(JSON.stringify({ dir, display, width: 800, height: 600, xvfb: 'Xvfb' }))}],
        { stdio: ['pipe', 'pipe', 'ignore'], detached: true });
      g.stdout.on('data', (d) => process.stdout.write(d));
    `], { stdio: ['ignore', 'pipe', 'ignore'] });
    const out: string = await new Promise((r) => runner.stdout!.once('data', (d) => r(String(d))));
    const { type, xvfbPid } = JSON.parse(out) as { type: string; xvfbPid: number };
    expect(type).toBe('ready');
    const start = processStart(xvfbPid)!;
    expect(start).not.toBeNull();
    runner.kill('SIGKILL');
    expect(await until(() => !sameProcess(xvfbPid, start) && !fs.existsSync(dir))).toBe(true);
    expect(fs.existsSync(lock(display))).toBe(false);
    expect(decoy.child.exitCode).toBeNull();
  }, 20_000);

  it('refuses when the server cannot start', async () => {
    await expect(startDisplay({ xvfb: '/bin/false' })).rejects.toThrow(/could not start a private X display/);
  }, 20_000);

  it('the preflight fails a display of the wrong size', async () => {
    const d = await startDisplay({ width: 640, height: 480 });
    cleanups.push(d.stop);
    const checks = await preflight(d, process.execPath);
    expect(checks.find((c) => c.check === 'display size')).toMatchObject({ ok: false, observed: '640x480' });
  });

  it('the sweep leaves a live run and a directory without a record alone', async () => {
    const d = await startDisplay();
    cleanups.push(d.stop);
    const bare = fs.mkdtempSync('/tmp/vermilian-display-');
    cleanups.push(() => fs.rmSync(bare, { recursive: true, force: true }));
    const removed = sweepDeadRuns();
    expect(removed).not.toContain(d.run.dir);
    expect(removed).not.toContain(bare);
    expect(sameProcess(d.run.xvfbPid, d.run.xvfbStart)).toBe(true);
  });

  it('the sweep stops a dead run whose server is the recorded process', async () => {
    const decoy = await decoyServer();
    const runs = fs.mkdtempSync(path.join(os.tmpdir(), 'verm154-runs-'));
    cleanups.push(() => fs.rmSync(runs, { recursive: true, force: true }));
    const record = (name: string, start: string) => {
      const dir = path.join(runs, `vermilian-display-${name}`);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ id: name, mode: 'isolated', dir, runnerPid: 1, runnerStart: 'gone', xvfbPid: decoy.child.pid, xvfbStart: start }));
    };
    record('reused-pid', 'other');
    expect(sweepDeadRuns(runs)).toHaveLength(1);
    expect(decoy.child.exitCode).toBeNull();
    record('ours', processStart(decoy.child.pid)!);
    expect(sweepDeadRuns(runs)).toHaveLength(1);
    expect(await until(() => decoy.child.exitCode !== null || decoy.child.signalCode !== null)).toBe(true);
  });
});

describe.skipIf(process.platform !== 'linux')('the runner', () => {
  it('refuses physical mode when there is no terminal', () => {
    const r = spawnSync('setsid', ['--wait', 'node_modules/.bin/playwright', 'test', 'e2e/smoke.spec.ts'], {
      cwd: path.join(__dirname, '..'), encoding: 'utf-8', env: { ...process.env, VERMILIAN_PHYSICAL_SESSION: 'unit-test' },
    });
    expect(r.stdout + r.stderr).toMatch(/REFUSED: physical-desktop mode needs a person at a terminal/);
    expect(r.status).not.toBe(0);
  }, 60_000);

  it('refuses a UI mode window', () => {
    const r = spawnSync('node_modules/.bin/playwright', ['test', '--ui'], {
      cwd: path.join(__dirname, '..'), encoding: 'utf-8', timeout: 30_000,
    });
    expect(r.stderr).toMatch(/REFUSED: Playwright UI mode/);
    expect(r.status).toBe(1);
    const p = spawnSync('node_modules/.bin/playwright', ['test', '--ui', '--ui-port=0'], {
      cwd: path.join(__dirname, '..'), encoding: 'utf-8', timeout: 30_000, env: { ...process.env, VERMILIAN_PHYSICAL_SESSION: 'unit-test' },
    });
    expect(p.stderr).toMatch(/REFUSED: UI mode opens before/);
    expect(p.status).toBe(1);
  }, 60_000);

  it('the stop command ends a physical run and nothing else', async () => {
    const dir = fs.mkdtempSync('/tmp/vermilian-display-');
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const id = path.basename(dir).slice('vermilian-display-'.length);
    const sleeper = (...args: string[]) => {
      const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', ...args], { stdio: 'ignore', detached: true });
      cleanups.push(() => { try { process.kill(c.pid!, 'SIGKILL'); } catch { /* ended */ } });
      return c;
    };
    const runner = sleeper();
    const windowOfRun = sleeper(`--vermilian-display-run=${id}`);
    const bystander = sleeper('--vermilian-display-run=another');
    expect(await until(() => processStart(runner.pid) !== null)).toBe(true);
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ id, mode: 'physical', dir, session: 'unit', runnerPid: runner.pid, runnerStart: processStart(runner.pid) }));
    const out = execFileSync(process.execPath, [path.join(__dirname, '../e2e/stop.mjs'), `--run=${id}`], { encoding: 'utf-8' });
    expect(out).toContain(`stopped physical run ${id}`);
    expect(await until(() => processStart(runner.pid) === null && processStart(windowOfRun.pid) === null)).toBe(true);
    expect(processStart(bystander.pid)).not.toBeNull();
    expect(fs.existsSync(dir)).toBe(false);
  }, 30_000);
});
