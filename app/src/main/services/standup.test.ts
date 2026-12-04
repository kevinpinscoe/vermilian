// Saving a stand-up never loses notes already in the file (VERM-167).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs, { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const st = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => path.join(st.dir, 'ud') } }));
import { saveToFile } from './standup';

const NOTES = 'PRECIOUS\n';
const entry = (md: string, t = '10:00') => `\n\n---\n\n## Stand-up (${t})\n\n${md}`;
const folder = () => path.join(st.dir, 'notes');
const file = () => path.join(folder(), 'standup-2026-12-03.md');
const save = (md: string, t = '10:00') => saveToFile(md, folder(), '2026-12-03', t);
const read = () => fs.readFileSync(file(), 'utf8');
const err = (code: string) => Object.assign(new Error(code), { code });
const unix = it.skipIf(process.platform === 'win32' || process.getuid?.() === 0);

beforeEach(() => {
  st.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm167-su-'));
  fs.mkdirSync(folder());
  fs.mkdirSync(path.join(st.dir, 'ud'));
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(st.dir, { recursive: true, force: true }); });

/** Fault on the handle that writes the notes file: write part, then fail. */
function failAppend(bytes: number, opts: { alsoTruncate?: boolean; on?: 'write' | 'sync' } = {}) {
  const open = fsp.open.bind(fsp);
  let done = false;
  vi.spyOn(fsp, 'open').mockImplementation((async (...a: Parameters<typeof fsp.open>) => {
    const h = await open(...a);
    if (done || String(a[0]) !== file() || a[1] === 'r') return h;
    done = true;
    const write = h.writeFile.bind(h);
    if (opts.on === 'sync') h.sync = async () => { throw err('EIO'); };
    else h.writeFile = (async (d: Buffer) => { await write(Buffer.from(d).subarray(0, bytes)); throw err('ENOSPC'); }) as never;
    if (opts.alsoTruncate) h.truncate = async () => { throw err('EIO'); };
    return h;
  }) as never);
}

describe('normal saves', () => {
  it('creates the file, then appends with a heading', async () => {
    await save('one');
    expect(read()).toBe('one');
    await save('two', '11:00');
    expect(read()).toBe(`one${entry('two', '11:00')}`);
    expect(fs.readdirSync(folder())).toEqual(['standup-2026-12-03.md']);
    expect(fs.readdirSync(path.join(st.dir, 'ud'))).toEqual([]);
  });

  it('saves at the same moment are all kept, in order', async () => {
    await Promise.all(['one', 'two', 'three'].map((m) => save(m)));
    expect(read()).toBe(`one${entry('two')}${entry('three')}`);
  });

  it('the same report saved twice on purpose is there twice', async () => {
    await save('one');
    await save('one');
    expect(read()).toBe(`one${entry('one')}`);
  });

  it('works where hard links do not', async () => {
    vi.spyOn(fsp, 'link').mockRejectedValue(err('EPERM'));
    await save('one');
    await save('two');
    expect(read()).toBe(`one${entry('two')}`);
    expect(fs.readdirSync(folder())).toEqual(['standup-2026-12-03.md']);
  });

  unix('follows a symbolic link and keeps the permissions', async () => {
    const target = path.join(st.dir, 'real.md');
    fs.writeFileSync(target, NOTES, { mode: 0o644 });
    fs.chmodSync(target, 0o664);
    fs.symlinkSync(target, file());
    await save('x');
    expect(fs.readFileSync(target, 'utf8')).toBe(NOTES + entry('x'));
    expect(fs.statSync(target).mode & 0o777).toBe(0o664);
  });
});

describe('failures are reported and the notes stay as they were', () => {
  it.each([0, 1, 12])('disk full after %i bytes: nothing of the entry is left, and a retry adds it once', async (n) => {
    fs.writeFileSync(file(), NOTES);
    failAppend(n);
    await expect(save('x')).rejects.toThrow(/full/);
    expect(read()).toBe(NOTES);
    await save('x');
    expect(read()).toBe(NOTES + entry('x'));
  });

  it('a failed flush is a failed save, and a retry adds it once', async () => {
    fs.writeFileSync(file(), NOTES);
    failAppend(0, { on: 'sync' });
    await expect(save('x')).rejects.toThrow();
    expect(read()).toBe(NOTES);
    await save('x');
    expect(read()).toBe(NOTES + entry('x'));
  });

  it('a part that cannot be removed is said, then removed by the next save', async () => {
    fs.writeFileSync(file(), NOTES);
    failAppend(12, { alsoTruncate: true });
    await expect(save('x')).rejects.toThrow(/part of/);
    expect(read()).toBe(NOTES + entry('x').slice(0, 12));
    await save('x');
    expect(read()).toBe(NOTES + entry('x'));
  });

  it('interrupted part-way: the next save removes the part first', async () => {
    fs.writeFileSync(file(), NOTES);
    failAppend(12, { alsoTruncate: true });
    await save('lost').catch(() => undefined);
    vi.resetModules();
    const fresh = await import('./standup');
    await fresh.saveToFile('next', folder(), '2026-12-03', '12:00');
    expect(read()).toBe(NOTES + entry('next', '12:00'));
  });

  it('interrupted after the whole entry was written: the same report is not added again', async () => {
    fs.writeFileSync(file(), NOTES);
    failAppend(9999, { alsoTruncate: true });
    await save('x').catch(() => undefined);
    await save('x', '12:00');
    expect(read()).toBe(NOTES + entry('x'));
    await save('y', '13:00');
    expect(read()).toBe(NOTES + entry('x') + entry('y', '13:00'));
  });

  it('something the user typed after a partial entry is never removed', async () => {
    fs.writeFileSync(file(), NOTES);
    failAppend(12, { alsoTruncate: true });
    await save('x').catch(() => undefined);
    fs.appendFileSync(file(), 'typed by hand');
    await save('y', '12:00');
    expect(read()).toBe(`${NOTES}${entry('x').slice(0, 12)}typed by hand${entry('y', '12:00')}`);
  });

  it('something the user deleted meanwhile is not cut further', async () => {
    fs.writeFileSync(file(), NOTES);
    failAppend(12, { alsoTruncate: true });
    await save('x').catch(() => undefined);
    fs.writeFileSync(file(), 'short');
    await save('y');
    expect(read()).toBe(`short${entry('y')}`);
  });

  it('a failed save does not block the next', async () => {
    fs.writeFileSync(file(), NOTES);
    failAppend(3);
    const [a, b] = await Promise.allSettled([save('x'), save('y')]);
    expect([a.status, b.status]).toEqual(['rejected', 'fulfilled']);
    expect(read()).toBe(NOTES + entry('y'));
  });

  it.each(['EACCES', 'EIO', 'EROFS'])('%s opening an existing file is not taken for a missing one', async (code) => {
    fs.writeFileSync(file(), NOTES);
    const open = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation((async (...a: Parameters<typeof fsp.open>) => {
      if (String(a[0]) === file()) throw err(code);
      return open(...a);
    }) as never);
    await expect(save('x')).rejects.toThrow();
    vi.restoreAllMocks();
    expect(read()).toBe(NOTES);
  });

  unix('a read-only file', async () => {
    fs.writeFileSync(file(), NOTES, { mode: 0o400 });
    await expect(save('x')).rejects.toThrow(/permission/);
    expect(read()).toBe(NOTES);
  });

  it('a folder that does not exist is said, and not created', async () => {
    fs.rmSync(folder(), { recursive: true });
    await expect(save('x')).rejects.toThrow(/folder/);
    expect(fs.existsSync(folder())).toBe(false);
  });

  it('a file that appears while one is being created is added to', async () => {
    const link = fsp.link.bind(fsp);
    vi.spyOn(fsp, 'link').mockImplementationOnce(async (a, b) => { fs.writeFileSync(file(), NOTES); await link(a, b); });
    await save('x');
    expect(read()).toBe(NOTES + entry('x'));
  });

  it('a new file that cannot be written leaves nothing, with or without hard links', async () => {
    for (const noLinks of [false, true]) {
      if (noLinks) vi.spyOn(fsp, 'link').mockRejectedValue(err('EPERM'));
      const open = fsp.open.bind(fsp);
      vi.spyOn(fsp, 'open').mockImplementation((async (...a: Parameters<typeof fsp.open>) => {
        const h = await open(...a);
        if (String(a[0]).startsWith(folder()) && (noLinks ? String(a[0]) === file() : true)) {
          const w = h.writeFile.bind(h);
          h.writeFile = (async (d: Buffer) => { await w(Buffer.from(d).subarray(0, 2)); throw err('ENOSPC'); }) as never;
        }
        return h;
      }) as never);
      await expect(save('abcdef')).rejects.toThrow();
      vi.restoreAllMocks();
      expect(fs.readdirSync(folder())).toEqual([]);
    }
  });

  it('notes are not touched when the recovery record cannot be written', async () => {
    fs.writeFileSync(file(), NOTES);
    fs.rmSync(path.join(st.dir, 'ud'), { recursive: true });
    await expect(save('x')).rejects.toThrow();
    expect(read()).toBe(NOTES);
  });

  it('a damaged recovery record is ignored', async () => {
    fs.writeFileSync(file(), NOTES);
    fs.writeFileSync(path.join(st.dir, 'ud', 'standup-pending.json'), '{');
    await save('x');
    expect(read()).toBe(NOTES + entry('x'));
  });
});
