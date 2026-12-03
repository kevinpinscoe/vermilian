import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The portal memory check against a fake systemctl and /proc (VERM-158).
const SCRIPT = path.join(__dirname, '../e2e/portal_memory_check.py');
const linux = process.platform === 'linux' && spawnSync('python3', ['--version']).status === 0;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm158-'));
  for (const d of ['bin', 'runtime/systemd', 'proc/42', 'out']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  unit('loaded', 'active', 42);
  portal(42, 86_000);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function unit(load: string, active: string, pid: number): void {
  fs.writeFileSync(path.join(dir, 'unit'), `LoadState=${load}\nActiveState=${active}\nMainPID=${pid}\n`);
  fs.writeFileSync(path.join(dir, 'bin/systemctl'), `#!/bin/sh\ncat ${dir}/unit\n`, { mode: 0o755 });
}
function status(data: number, swap: number): string {
  return `VmRSS:\t   19000 kB\nVmData:\t   ${data} kB\nVmSwap:\t       ${swap} kB\n`;
}
function portal(pid: number, data: number, swap = 0, start = '1000'): void {
  fs.mkdirSync(path.join(dir, `proc/${pid}`), { recursive: true });
  fs.writeFileSync(path.join(dir, `proc/${pid}/status`), status(data, swap));
  fs.writeFileSync(path.join(dir, `proc/${pid}/stat`), `${pid} (xdg-desktop-por) S ${'0 '.repeat(18)}${start} 0`);
}
function check(tests = 'true', env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync('python3', [
    '-I', SCRIPT, '--evidence', path.join(dir, 'out'), '--runtime-dir', path.join(dir, 'runtime'), '--proc', path.join(dir, 'proc'), '--', 'sh', '-c', tests,
  ], { encoding: 'utf-8', env: { ...process.env, VERMILIAN_PHYSICAL_SESSION: '', PATH: `${dir}/bin:${process.env.PATH}`, ...env } });
  return { code: r.status, text: r.stdout + r.stderr };
}
const set = (name: string, text: string) => `printf '%s' '${text}' > ${dir}/proc/42/${name}`;

describe.skipIf(!linux)('portal memory check', () => {
  it('passes when growth is within the limit, and records the control', () => {
    const r = check(set('status', status(100_000, 0)));
    expect(r.text).toContain('PASSED');
    expect(r.code).toBe(0);
    const report = JSON.parse(fs.readFileSync(path.join(dir, 'out/portal-memory.json'), 'utf-8'));
    expect(report.tests.growth_kb).toBe(14_000);
    expect(report.control.growth_kb).toBe(0);
    expect(report.tests.before).toMatchObject({ pid: 42, VmRSS: 19_000, VmSwap: 0, VmData: 86_000 });
  });

  it('fails on growth over the limit, data and swap together', () => {
    const r = check(set('status', status(97_000, 10_000)));
    expect(r.code).toBe(1);
    expect(r.text).toContain('Evidence: ');
    expect(r.text).toMatch(/check:\s+portal VmData \+ VmSwap growth[\s\S]*at most 20 MB[\s\S]*20\.5 MB/);
  });

  it('fails when the portal restarted, even with the same pid', () => {
    expect(check(set('stat', `42 (xdg-desktop-por) S ${'0 '.repeat(18)}2000 0`))).toMatchObject({ code: 1, text: expect.stringContaining('is unchanged') });
    portal(43, 1000);
    expect(check(`sed -i s/42/43/ ${dir}/unit`).code).toBe(1);
  });

  it('fails when a value is unreadable or the unit is not running', () => {
    expect(check(set('status', 'VmRSS: 1 kB')).text).toContain('no VmSwap');
    unit('loaded', 'inactive', 0);
    expect(check()).toMatchObject({ code: 1, text: expect.stringContaining('is inactive') });
    fs.writeFileSync(path.join(dir, 'bin/systemctl'), '#!/bin/sh\nexit 1\n');
    expect(check()).toMatchObject({ code: 1, text: expect.stringContaining('systemctl failed') });
  });

  it('fails when the tests fail', () => {
    expect(check('exit 3')).toMatchObject({ code: 1, text: expect.stringContaining('exit 3') });
  });

  it('skips where there is no portal unit or user session', () => {
    unit('not-found', 'inactive', 0);
    expect(check()).toMatchObject({ code: 0, text: expect.stringContaining('SKIPPED') });
    fs.rmSync(path.join(dir, 'runtime'), { recursive: true });
    expect(check()).toMatchObject({ code: 0, text: expect.stringContaining('SKIPPED') });
  });

  it('refuses a physical session', () => {
    expect(check('true', { VERMILIAN_PHYSICAL_SESSION: 'x' }).code).toBe(2);
  });
});
