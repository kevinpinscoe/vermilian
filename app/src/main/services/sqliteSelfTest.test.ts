import * as fs from 'node:fs';
import * as os from 'node:os';
import * as p from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSqliteSelfTest, selfTestOutputAllowed } from './sqliteSelfTest';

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

// VERM-174: the self-test is exempt from the single-instance lock, so it must
// never write its result into the application data directory.
describe('selfTestOutputAllowed', () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(p.join(os.tmpdir(), 'vermilian-selftest-out-')));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('allows a path outside the data directory', () => {
    const data = p.join(root, 'Vermilian');
    fs.mkdirSync(data);
    expect(selfTestOutputAllowed(p.join(root, 'out', 'selftest.json'), data)).toBe(true);
    expect(selfTestOutputAllowed(p.join(root, 'Vermilian-other', 'selftest.json'), data)).toBe(true);
  });

  it('refuses the data directory itself and anything inside it', () => {
    const data = p.join(root, 'Vermilian');
    fs.mkdirSync(data);
    expect(selfTestOutputAllowed(data, data)).toBe(false);
    expect(selfTestOutputAllowed(p.join(data, 'app-config.json'), data)).toBe(false);
    expect(selfTestOutputAllowed(p.join(data, 'runway-metadata.sqlite'), data)).toBe(false);
    expect(selfTestOutputAllowed(p.join(data, 'sub', 'new.json'), data)).toBe(false);
    expect(selfTestOutputAllowed(p.join(data, '..foo'), data)).toBe(false);
  });

  it('refuses a path into the data directory through a symbolic link or ".."', () => {
    const data = p.join(root, 'Vermilian');
    fs.mkdirSync(data);
    const link = p.join(root, 'alias');
    fs.symlinkSync(data, link, 'dir');
    expect(selfTestOutputAllowed(p.join(link, 'app-config.json'), data)).toBe(false);
    expect(selfTestOutputAllowed(p.join(root, 'x', '..', 'Vermilian', 'app-config.json'), data)).toBe(false);
    // And the data directory named through the link.
    expect(selfTestOutputAllowed(p.join(data, 'app-config.json'), link)).toBe(false);
  });

  it('refuses a relative path', () => {
    expect(selfTestOutputAllowed('selftest.json', p.join(root, 'Vermilian'))).toBe(false);
  });
});
