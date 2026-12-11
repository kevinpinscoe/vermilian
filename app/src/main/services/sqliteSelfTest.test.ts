import * as fs from 'node:fs';
import * as os from 'node:os';
import * as p from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireSelfTestOutput,
  nodeSelfTestOutputFs,
  runSqliteSelfTest,
  runSqliteSelfTestTo,
  SELFTEST_EXIT,
  SelfTestOutputRefused,
  type SelfTestOutputFs,
  type SqliteSelfTestResult,
} from './sqliteSelfTest';

describe('runSqliteSelfTest', () => {
  it('passes every check under the Node runtime used for tests', async () => {
    const result = await runSqliteSelfTest();
    expect(result.error).toBeUndefined();
    expect(result.checks).toEqual({
      write: true,
      uniqueRankEnforced: true,
      backup: true,
      integrity: true,
      applicationId: true,
      userVersion: true,
      rowCount: true,
    });
    expect(result.ok).toBe(true);
    expect(result.sqlite).toMatch(/^3\./);
  });

  it('works only in a temporary directory of its own and leaves nothing behind (VERM-174)', async () => {
    const tmp = fs.realpathSync.native(fs.mkdtempSync(p.join(os.tmpdir(), 'vermilian-selftest-tmp-')));
    const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
    try {
      process.env.TMPDIR = tmp;
      process.env.TMP = tmp;
      process.env.TEMP = tmp;
      expect(os.tmpdir()).toBe(tmp);
      expect((await runSqliteSelfTest()).ok).toBe(true);
      expect(fs.readdirSync(tmp)).toEqual([]);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// VERM-174: the self-test is exempt from the single-instance lock, so its
// result file must never overwrite anything or land in the data directory.
describe('the self-test result file', () => {
  let root: string;
  let data: string;
  let outDir: string;
  let protectedFile: string;
  const PROTECTED = '{"protected":true}\n';
  const okResult = async (): Promise<SqliteSelfTestResult> => ({
    ok: true, node: 'n', sqlite: '3', platform: 'p', arch: 'a', checks: { write: true },
  });

  // The real filesystem, counting descriptors opened and closed.
  function tracked(overrides: Partial<SelfTestOutputFs> = {}) {
    const open = new Set<number>();
    const f: SelfTestOutputFs = {
      ...nodeSelfTestOutputFs,
      openSync: (pth, flags, mode) => {
        const fd = (overrides.openSync ?? nodeSelfTestOutputFs.openSync)(pth, flags, mode);
        open.add(fd);
        return fd;
      },
      closeSync: (fd) => {
        nodeSelfTestOutputFs.closeSync(fd);
        open.delete(fd);
      },
    };
    for (const [k, v] of Object.entries(overrides)) if (k !== 'openSync') (f as unknown as Record<string, unknown>)[k] = v;
    return { f, open };
  }

  async function runTo(out: string, dataDir = data, overrides: Partial<SelfTestOutputFs> = {}, run = okResult) {
    const { f, open } = tracked(overrides);
    let ran = false;
    const code = await runSqliteSelfTestTo(out, dataDir, f, () => {
      ran = true;
      return run();
    });
    expect(open.size, 'every descriptor is closed').toBe(0);
    return { code, ran };
  }

  function listing(dir: string): string[] {
    return fs.readdirSync(dir).sort();
  }

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(p.join(os.tmpdir(), 'vermilian-selftest-out-')));
    data = p.join(root, 'Vermilian');
    outDir = p.join(root, 'out');
    fs.mkdirSync(data);
    fs.mkdirSync(outDir);
    protectedFile = p.join(data, 'app-config.json');
    fs.writeFileSync(protectedFile, PROTECTED);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('creates a fresh file outside the data directory and writes the result through it', async () => {
    const out = p.join(outDir, 'result.json');
    const { code, ran } = await runTo(out);
    expect(code).toBe(SELFTEST_EXIT.ok);
    expect(ran).toBe(true);
    expect(JSON.parse(fs.readFileSync(out, 'utf-8')).ok).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(out).mode & 0o777).toBe(0o600);
    expect(listing(data)).toEqual(['app-config.json']);
  });

  it('writes a failed and a thrown result through the acquired file too', async () => {
    const failed = p.join(outDir, 'failed.json');
    const r1 = await runTo(failed, data, {}, async () => ({ ...(await okResult()), ok: false }));
    expect(r1.code).toBe(SELFTEST_EXIT.failed);
    expect(JSON.parse(fs.readFileSync(failed, 'utf-8')).ok).toBe(false);

    const thrown = p.join(outDir, 'thrown.json');
    const r2 = await runTo(thrown, data, {}, async () => {
      throw new Error('boom');
    });
    expect(r2.code).toBe(SELFTEST_EXIT.error);
    expect(JSON.parse(fs.readFileSync(thrown, 'utf-8'))).toEqual({ ok: false, error: 'Error: boom' });
  });

  it('refuses an existing ordinary file and leaves it unchanged, without running the test', async () => {
    const out = p.join(outDir, 'result.json');
    fs.writeFileSync(out, 'previous');
    const { code, ran } = await runTo(out);
    expect(code).toBe(SELFTEST_EXIT.refused);
    expect(ran).toBe(false);
    expect(fs.readFileSync(out, 'utf-8')).toBe('previous');
  });

  it('refuses an existing hard link to a protected application file and leaves the file unchanged', async () => {
    const out = p.join(outDir, 'result.json');
    fs.linkSync(protectedFile, out);
    const { code, ran } = await runTo(out);
    expect(code).toBe(SELFTEST_EXIT.refused);
    expect(ran).toBe(false);
    expect(fs.readFileSync(protectedFile, 'utf-8')).toBe(PROTECTED);
    expect(fs.statSync(protectedFile).nlink).toBe(2);
  });

  it.skipIf(process.platform === 'win32')('refuses a dangling symbolic link into the data directory without creating its target', async () => {
    const out = p.join(outDir, 'result.json');
    const target = p.join(data, 'new-state.json');
    fs.symlinkSync(target, out);
    const { code } = await runTo(out);
    expect(code).toBe(SELFTEST_EXIT.refused);
    expect(fs.existsSync(target)).toBe(false);
    expect(listing(data)).toEqual(['app-config.json']);
  });

  it.skipIf(process.platform === 'win32')('refuses a symbolic link to a protected file and leaves the file unchanged', async () => {
    const out = p.join(outDir, 'result.json');
    fs.symlinkSync(protectedFile, out);
    expect((await runTo(out)).code).toBe(SELFTEST_EXIT.refused);
    expect(fs.readFileSync(protectedFile, 'utf-8')).toBe(PROTECTED);
  });

  it('refuses an existing directory, a trailing slash and a relative path', async () => {
    expect((await runTo(outDir)).code).toBe(SELFTEST_EXIT.refused);
    expect((await runTo(`${p.join(outDir, 'result.json')}${p.sep}`)).code).toBe(SELFTEST_EXIT.refused);
    expect((await runTo('result.json')).code).toBe(SELFTEST_EXIT.refused);
    expect(fs.existsSync(p.join(outDir, 'result.json'))).toBe(false);
  });

  it('refuses the data directory by its direct path, a symbolic link to it or ".."', async () => {
    const link = p.join(root, 'alias');
    fs.symlinkSync(data, link, 'dir');
    for (const out of [
      p.join(data, 'selftest.json'),
      p.join(link, 'selftest.json'),
      p.join(outDir, '..', 'Vermilian', 'selftest.json'),
    ]) {
      expect((await runTo(out)).code, out).toBe(SELFTEST_EXIT.refused);
    }
    // And with the data directory itself named through the link.
    expect((await runTo(p.join(data, 'selftest.json'), link)).code).toBe(SELFTEST_EXIT.refused);
    // A subdirectory of the data directory.
    fs.mkdirSync(p.join(data, 'sub'));
    expect((await runTo(p.join(data, 'sub', 'selftest.json'))).code).toBe(SELFTEST_EXIT.refused);
    expect(listing(data)).toEqual(['app-config.json', 'sub']);
    expect(listing(p.join(data, 'sub'))).toEqual([]);
  });

  it('refuses a result directory that does not exist rather than guessing where it is', async () => {
    expect((await runTo(p.join(root, 'missing', 'result.json'))).code).toBe(SELFTEST_EXIT.refused);
  });

  it('allows a data directory that does not exist yet, with the result outside it', async () => {
    const out = p.join(outDir, 'result.json');
    expect((await runTo(out, p.join(root, 'not-yet', 'Vermilian'))).code).toBe(SELFTEST_EXIT.ok);
  });

  it('fails closed on an unexpected resolution error for the result directory', async () => {
    let opened = false;
    const { code } = await runTo(p.join(outDir, 'result.json'), data, {
      realpathSync: (pth) => {
        if (pth === outDir) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        return nodeSelfTestOutputFs.realpathSync(pth);
      },
      openSync: (pth, flags, mode) => {
        opened = true;
        return nodeSelfTestOutputFs.openSync(pth, flags, mode);
      },
    });
    expect(code).toBe(SELFTEST_EXIT.refused);
    expect(opened).toBe(false);
  });

  it('fails closed on an unexpected resolution error for the data directory', async () => {
    const { code } = await runTo(p.join(outDir, 'result.json'), data, {
      realpathSync: (pth) => {
        if (pth === data) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        return nodeSelfTestOutputFs.realpathSync(pth);
      },
    });
    expect(code).toBe(SELFTEST_EXIT.refused);
    expect(fs.existsSync(p.join(outDir, 'result.json'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('fails closed on a symbolic-link loop and on a dangling data-directory link', async () => {
    const loop = p.join(root, 'loop');
    fs.symlinkSync(loop, loop);
    expect((await runTo(p.join(loop, 'result.json'))).code).toBe(SELFTEST_EXIT.refused);
    const dangling = p.join(root, 'dangling-data');
    fs.symlinkSync(p.join(root, 'nowhere'), dangling);
    expect((await runTo(p.join(outDir, 'result.json'), dangling)).code).toBe(SELFTEST_EXIT.refused);
    expect(fs.existsSync(p.join(outDir, 'result.json'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('detects the result directory swapped for a link into the data directory during creation', async () => {
    const out = p.join(outDir, 'result.json');
    const { code, ran } = await runTo(out, data, {
      openSync: (pth, flags, mode) => {
        // Between the check and the creation: the checked directory becomes a link into the data directory.
        fs.renameSync(outDir, `${outDir}-moved`);
        fs.symlinkSync(data, outDir, 'dir');
        return nodeSelfTestOutputFs.openSync(pth, flags, mode);
      },
    });
    expect(code).toBe(SELFTEST_EXIT.refused);
    expect(ran).toBe(false);
    // Nothing was left or written in the data directory.
    expect(listing(data)).toEqual(['app-config.json']);
    expect(fs.readFileSync(protectedFile, 'utf-8')).toBe(PROTECTED);
  });

  it.skipIf(process.platform === 'win32')('a path swapped after acquisition cannot redirect the result', async () => {
    const out = p.join(outDir, 'result.json');
    const moved = p.join(outDir, 'moved.json');
    const { code } = await runTo(out, data, {}, async () => {
      // While the test runs: the acquired file is moved and the name now points at a protected file.
      fs.renameSync(out, moved);
      fs.symlinkSync(protectedFile, out);
      return okResult();
    });
    expect(code).toBe(SELFTEST_EXIT.ok);
    expect(fs.readFileSync(protectedFile, 'utf-8')).toBe(PROTECTED);
    expect(JSON.parse(fs.readFileSync(moved, 'utf-8')).ok).toBe(true);
  });

  it('reports a failed write and still closes the file', async () => {
    const out = p.join(outDir, 'result.json');
    const { code } = await runTo(out, data, {
      writeSync: () => {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      },
    });
    expect(code).toBe(SELFTEST_EXIT.writeFailed);
  });

  it('acquireSelfTestOutput refuses with a reason and opens nothing it does not keep', () => {
    expect(() => acquireSelfTestOutput(p.join(data, 'x.json'), data)).toThrow(SelfTestOutputRefused);
    const fresh = acquireSelfTestOutput(p.join(outDir, 'fresh.json'), data);
    try {
      expect(fresh.path).toBe(p.join(outDir, 'fresh.json'));
    } finally {
      fs.closeSync(fresh.fd);
    }
    expect(() => acquireSelfTestOutput(p.join(outDir, 'fresh.json'), data)).toThrow(/already exists/);
  });
});
