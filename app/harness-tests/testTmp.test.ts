import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KEEP_TMPDIR_ENV, keepTestTmpOutOfHome } from '../e2e/helpers/testTmp';

// FLDW-47: test temp files stay out of the home folder on Linux.
let base: string;
let home: string;
let target: string;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vermilian-test-tmp-'));
  home = path.join(base, 'home');
  target = path.join(base, 'var-tmp');
  fs.mkdirSync(path.join(home, 'tmp'), { recursive: true });
  fs.mkdirSync(target);
});
afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

function run(env: Record<string, string>, over: { platform?: NodeJS.Platform; target?: string } = {}) {
  const lines: string[] = [];
  const result = { ...env } as NodeJS.ProcessEnv;
  const changed = keepTestTmpOutOfHome({ env: result, platform: 'linux', home, target, log: (l) => lines.push(l), ...over });
  return { changed, env: result, lines };
}

describe('keepTestTmpOutOfHome', () => {
  it.each(['TMPDIR', 'TMP', 'TEMP'])('moves a %s in the home folder, and says so', (name) => {
    const r = run({ [name]: path.join(home, 'tmp') });
    expect(r.changed).toBe(true);
    expect(r.env).toMatchObject({ TMPDIR: target, TMP: target, TEMP: target });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain(target);
  });

  it('sees through a symlink into the home folder', () => {
    const link = path.join(base, 'link');
    fs.symlinkSync(path.join(home, 'tmp'), link);
    expect(run({ TMPDIR: link }).changed).toBe(true);
  });

  it('leaves the default and any place outside the home folder alone', () => {
    const beside = path.join(base, 'home-other');
    fs.mkdirSync(beside);
    for (const env of [{}, { TMPDIR: beside }]) {
      const r = run(env as Record<string, string>);
      expect(r).toEqual({ changed: false, env, lines: [] });
    }
  });

  it.each([
    ['the opt-out is set', { [KEEP_TMPDIR_ENV]: '1' }, {}],
    ['the platform is not Linux', {}, { platform: 'darwin' as const }],
    ['the target is missing', {}, { target: '/nonexistent/var-tmp' }],
  ])('changes nothing when %s', (_name, extra, over) => {
    const dir = path.join(home, 'tmp');
    const r = run({ TMPDIR: dir, ...extra }, over);
    expect(r.changed).toBe(false);
    expect(r.env.TMPDIR).toBe(dir);
  });
});

// The function above is only useful if this run's own config called it.
it.runIf(process.platform === 'linux' && process.env[KEEP_TMPDIR_ENV] !== '1')(
  'this test worker does not use a temp directory in the home folder',
  () => {
    const rel = path.relative(fs.realpathSync(os.homedir()), fs.realpathSync(os.tmpdir()));
    expect(rel.startsWith('..')).toBe(true);
  },
);
