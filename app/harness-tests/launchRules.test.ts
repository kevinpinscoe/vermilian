import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { DESKTOP_VARS, isolatedEnv, pickDisplay, RUN_FILE_ENV, RunRecord, withoutDesktop, writeRecord } from '../e2e/helpers/display';
import { currentRun, launchOptions } from '../e2e/helpers/electronLaunch';
import { setupDisplay } from '../e2e/helpers/displaySetup';
import { confirmPhysical } from '../e2e/helpers/physical';
import { processStart } from '../e2e/helpers/processes';

const APP = path.join(__dirname, '..');
const temps: string[] = [];
const temp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'verm154-')); temps.push(d); return d; };
afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  id: 'abc', mode: 'isolated', dir: '/tmp/vermilian-display-abc', display: 4321,
  runnerPid: process.pid, runnerStart: processStart(process.pid)!,
  xvfbPid: process.pid, xvfbStart: processStart(process.pid)!, ...over,
});

const HOSTILE = Object.fromEntries(DESKTOP_VARS.map((k) => [k, `/real/${k}`]));

describe('the environment an app is launched with', () => {
  it('drops every desktop variable and keeps the rest', () => {
    expect(withoutDesktop({ ...HOSTILE, KEEP: 'x', GONE: undefined })).toEqual({ KEEP: 'x' });
  });

  it('points only at the private display, runtime directory and no bus', () => {
    const env = isolatedEnv({ ...HOSTILE, KEEP: 'x' }, run());
    expect(Object.values(env).filter((v) => v.startsWith('/real/'))).toEqual([]);
    expect(env).toMatchObject({
      KEEP: 'x', DISPLAY: ':4321', XDG_SESSION_TYPE: 'x11',
      XDG_RUNTIME_DIR: '/tmp/vermilian-display-abc/runtime',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/vermilian-display-abc/runtime/no-session-bus',
    });
    expect(env).not.toHaveProperty('WAYLAND_DISPLAY');
    expect(env).not.toHaveProperty('WAYLAND_SOCKET');
  });

  it('cannot be overridden by a caller', () => {
    const o = launchOptions({ args: ['--ozone-platform=wayland', '--x'], env: { ...HOSTILE, A: '1' } as Record<string, string> }, run());
    expect(o.args).toEqual(['--x', '--vermilian-display-run=abc', '--ozone-platform=x11']);
    expect(o.env).toMatchObject({ A: '1', DISPLAY: ':4321' });
    expect(o.env).not.toHaveProperty('WAYLAND_DISPLAY');
  });

  it('leaves a physical run alone apart from the marker the stop command uses', () => {
    const o = launchOptions({ args: [], env: { DISPLAY: ':0' } }, run({ mode: 'physical' }));
    expect(o).toEqual({ args: ['--vermilian-display-run=abc'], env: { DISPLAY: ':0' } });
  });
});

describe('launching fails closed', () => {
  const recorded = (r: RunRecord) => { const dir = temp(); writeRecord({ ...r, dir }); return { [RUN_FILE_ENV]: path.join(dir, 'run.json') }; };

  it('without global setup, without a record, or after the run or its display ended', () => {
    expect(() => currentRun({})).toThrow(/REFUSED.*global setup/);
    expect(() => currentRun({ [RUN_FILE_ENV]: '/nonexistent/run.json' })).toThrow(/REFUSED.*gone/);
    expect(() => currentRun(recorded(run({ runnerStart: 'other' })))).toThrow(/REFUSED.*ended/);
    expect(() => currentRun(recorded(run({ xvfbStart: 'other' })))).toThrow(/REFUSED.*no longer running/);
    expect(currentRun(recorded(run())).id).toBe('abc');
  });

  it('on a platform with no isolated display', async () => {
    await expect(setupDisplay('/nonexistent', 'darwin')).rejects.toThrow(/REFUSED.*darwin/);
    await expect(setupDisplay('/nonexistent', 'win32')).rejects.toThrow(/REFUSED.*win32/);
  });
});

describe('physical mode', () => {
  it('needs a session name and the same name typed back', () => {
    expect(() => confirmPhysical('1', () => '1')).toThrow(/REFUSED.*must name/);
    expect(() => confirmPhysical('release-1', () => 'yes')).toThrow(/REFUSED.*not confirmed/);
    expect(() => confirmPhysical('release-1', () => '')).toThrow(/REFUSED/);
    let prompt = '';
    confirmPhysical('release-1', (p) => { prompt = p; return 'release-1\n'; });
    expect(prompt).toContain('pnpm test:e2e:stop');
  });
});

describe('display numbers', () => {
  it('skips every used number', () => {
    const seq = [0, 0, 0.5];
    expect(pickDisplay(new Set([1000]), () => seq.shift()!)).toBe(5000);
  });
});

describe('every launch goes through one helper', () => {
  const ALLOWED = 'e2e/helpers/electronLaunch.ts';
  const files = ['e2e', 'e2e-live', 'e2e-older-builds'].flatMap((d) =>
    (fs.readdirSync(path.join(APP, d), { recursive: true }) as string[]).map((f) => path.posix.join(d, f)).filter((f) => /\.(ts|tsx|mjs|js)$/.test(f)));
  /** A use of Playwright's Electron launcher, in code rather than a comment. */
  const direct = (src: string) => /\b_electron\b|electron\s*\.\s*launch\s*\(/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, ''));

  it('the rule detects a direct launch', () => {
    expect(direct("import { _electron as e } from '@playwright/test';")).toBe(true);
    expect(direct('await electron.launch({})')).toBe(true);
    expect(direct('// electron.launch() is not used')).toBe(false);
  });

  it('no other file launches Electron', () => {
    expect(files).toContain(ALLOWED);
    expect(files.filter((f) => f !== ALLOWED && direct(fs.readFileSync(path.join(APP, f), 'utf-8')))).toEqual([]);
  });

  it('every Playwright config scrubs the runner and prepares the display', () => {
    for (const [config, setup] of [['playwright.config.ts', 'e2e/global-setup.ts'], ['playwright.live.config.ts', 'e2e-live/global-setup.ts'], ['playwright.older-builds.config.ts', 'e2e/global-setup.ts']]) {
      const src = fs.readFileSync(path.join(APP, config), 'utf-8');
      expect(src).toMatch(/^scrubRunner\(\);$/m);
      expect(src).toContain(`globalSetup: './${setup}'`);
      expect(fs.readFileSync(path.join(APP, setup), 'utf-8')).toContain('setupDisplay(');
    }
  });
});
