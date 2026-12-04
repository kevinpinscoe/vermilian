// Atomic replacement and its failures (VERM-166), with every file operation
// made to fail in turn on a real temporary directory.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { keepCopy, readFailureReason, writeFileAtomic } from './atomicFile';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'verm166-'));
  file = path.join(dir, 'f.json');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});
const mode = (f: string) => statSync(f).mode & 0o777;
const posix = it.skipIf(process.platform === 'win32');
const fail = (code: string) => Object.assign(new Error(code), { code });

/** The next file opened for writing has `method` replaced. */
function onHandle(method: 'writeFile' | 'sync' | 'chmod' | 'close', impl: () => Promise<never>) {
  const open = fs.open.bind(fs);
  vi.spyOn(fs, 'open').mockImplementationOnce((async (...a: Parameters<typeof fs.open>) => {
    const h = await open(...a);
    const real = h.close.bind(h);
    (h as unknown as Record<string, unknown>)[method] = method === 'close' ? async () => { await real(); return impl(); } : impl;
    return h;
  }) as never);
}

describe('writeFileAtomic', () => {
  it.each(['writeFile', 'sync', 'chmod', 'close'] as const)('a failed %s leaves the old file and no temporary one', async (m) => {
    writeFileSync(file, 'old');
    onHandle(m, async () => { throw fail('ENOSPC'); });
    await expect(writeFileAtomic(file, 'new')).rejects.toThrow('ENOSPC');
    expect(readFileSync(file, 'utf8')).toBe('old');
    expect(readdirSync(dir)).toEqual(['f.json']);
  });

  it.each(['open', 'rename'] as const)('a failed %s leaves the old file and no temporary one', async (m) => {
    writeFileSync(file, 'old');
    vi.spyOn(fs, m).mockRejectedValueOnce(fail('EIO'));
    await expect(writeFileAtomic(file, 'new')).rejects.toThrow('EIO');
    expect(readFileSync(file, 'utf8')).toBe('old');
    expect(readdirSync(dir)).toEqual(['f.json']);
  });

  it('a failed unlink does not hide the first error, and the next write works', async () => {
    writeFileSync(file, 'old');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(fail('EIO'));
    vi.spyOn(fs, 'unlink').mockRejectedValueOnce(fail('EPERM'));
    await expect(writeFileAtomic(file, 'new')).rejects.toThrow('EIO');
    expect(readFileSync(file, 'utf8')).toBe('old');
    await writeFileAtomic(file, 'newer');
    expect(readFileSync(file, 'utf8')).toBe('newer');
  });

  it('flushes the contents, renames, then syncs the directory', async () => {
    const steps: string[] = [];
    const open = fs.open.bind(fs);
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation((async (...a: Parameters<typeof fs.open>) => {
      const h = await open(...a);
      const sync = h.sync.bind(h);
      h.sync = async () => { steps.push(a[0] === dir ? 'sync dir' : 'sync file'); await sync(); };
      return h;
    }) as never);
    vi.spyOn(fs, 'rename').mockImplementation(async (a, b) => {
      expect(path.dirname(String(a))).toBe(dir);
      steps.push('rename');
      await rename(a, b);
    });
    await writeFileAtomic(file, 'x');
    expect(steps).toEqual(['sync file', 'rename', 'sync dir']);
  });

  it('a directory that cannot be synced is not a failure', async () => {
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation((async (...a: Parameters<typeof fs.open>) => {
      if (a[0] === dir) throw fail('EISDIR');
      return open(...a);
    }) as never);
    await writeFileAtomic(file, 'x');
    expect(readFileSync(file, 'utf8')).toBe('x');
  });

  it('overlapping writes use different temporary names and finish in call order', async () => {
    const rename = vi.spyOn(fs, 'rename');
    await Promise.all(['1', '2', '3'].map((d) => writeFileAtomic(file, d)));
    expect(readFileSync(file, 'utf8')).toBe('3');
    expect(new Set(rename.mock.calls.map((c) => c[0])).size).toBe(3);
  });

  it('a failed write does not block the next', async () => {
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(fail('EIO'));
    const [a, b] = await Promise.allSettled([writeFileAtomic(file, '1'), writeFileAtomic(file, '2')]);
    expect([a.status, b.status]).toEqual(['rejected', 'fulfilled']);
    expect(readFileSync(file, 'utf8')).toBe('2');
  });

  posix.each([[null, 0o600], [0o644, 0o600], [0o600, 0o600], [0o400, 0o400], [0o000, 0o400]] as const)(
    'from mode %s the file ends as %s', async (before, after) => {
      if (before !== null) {
        writeFileSync(file, 'old');
        chmodSync(file, before);
      }
      await writeFileAtomic(file, 'new');
      expect(mode(file)).toBe(after);
    });

  posix('the temporary file is private before anything is written', async () => {
    let seen = -1;
    onHandle('writeFile', async () => { seen = mode(path.join(dir, readdirSync(dir).find((f) => f.endsWith('.tmp'))!)); throw fail('X'); });
    await expect(writeFileAtomic(file, 'x')).rejects.toThrow();
    expect(seen).toBe(0o600);
  });
});

describe('keepCopy', () => {
  it('keeps the bytes and permissions, leaves the original, and survives its replacement', async () => {
    writeFileSync(file, 'damaged');
    chmodSync(file, 0o640);
    const kept = await keepCopy(file, 'damaged');
    expect(path.basename(kept)).toMatch(/^f\.json\.damaged-\d{8}T\d{6}Z-[0-9a-f]{8}$/);
    await writeFileAtomic(file, 'new');
    expect(readFileSync(kept, 'utf8')).toBe('damaged');
    if (process.platform !== 'win32') expect(mode(kept)).toBe(0o640);
    expect(readFileSync(file, 'utf8')).toBe('new');
  });

  it('two copies never share a name', async () => {
    writeFileSync(file, 'x');
    const kept = await Promise.all([keepCopy(file, 'damaged'), keepCopy(file, 'damaged')]);
    expect(new Set(kept).size).toBe(2);
  });

  it('falls back to a private copy where hard links do not work', async () => {
    writeFileSync(file, 'x');
    chmodSync(file, 0o644);
    vi.spyOn(fs, 'link').mockRejectedValueOnce(fail('EPERM'));
    const kept = await keepCopy(file, 'damaged');
    expect(readFileSync(kept, 'utf8')).toBe('x');
    if (process.platform !== 'win32') expect(mode(kept)).toBe(0o600);
  });

  it('a failed copy leaves no partial one', async () => {
    writeFileSync(file, 'x');
    vi.spyOn(fs, 'link').mockRejectedValueOnce(fail('EPERM'));
    onHandle('sync', async () => { throw fail('EIO'); });
    await expect(keepCopy(file, 'damaged')).rejects.toThrow('EIO');
    expect(readdirSync(dir)).toEqual(['f.json']);
  });
});

it('reasons are words, never content', () => {
  expect(readFailureReason(fail('EACCES'))).toBe('permission denied');
  expect(readFailureReason(new Error('secret'))).toBe('it could not be read');
});
