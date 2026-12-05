// VERM-168 findings 2 and 3, against the module's write/clear/read functions.
// fs/promises is wrapped so a test can delay or fail a chosen operation.
import os from 'node:os';
import path from 'node:path';
import realFs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  dir: '',
  delays: new Map<string, number[]>(),
  failures: new Map<string, Array<NodeJS.ErrnoException>>(),
}));

vi.mock('electron', () => ({ app: { getPath: () => h.dir } }));

vi.mock('fs/promises', async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  const wrap = <A extends unknown[], R>(name: string, fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      const f = h.failures.get(name)?.shift();
      const d = h.delays.get(name)?.shift();
      if (d) await new Promise((r) => setTimeout(r, d));
      if (f) throw f;
      return fn(...a);
    };
  const wrapped = {
    ...actual,
    writeFile: wrap('writeFile', actual.writeFile),
    rename: wrap('rename', actual.rename),
    readFile: wrap('readFile', actual.readFile),
    unlink: wrap('unlink', actual.unlink),
  };
  return { ...wrapped, default: wrapped };
});

import { clearCheckpoint, readCheckpoint, writeCheckpoint } from './timerCheckpoint';

const entry = (workMs: number, startedAt = 1000) => ({
  issueId: '0-1', issueReadableId: 'TEST-1', summary: 'S', worklogType: 'Development',
  checkpointWorkMs: workMs, startedAt,
});
const errno = (code: string) => Object.assign(new Error(code), { code });
const file = () => path.join(h.dir, 'timer-state.json');

beforeEach(() => {
  h.dir = realFs.mkdtempSync(path.join(os.tmpdir(), 'verm168-'));
  h.delays.clear();
  h.failures.clear();
});
afterEach(() => realFs.rmSync(h.dir, { recursive: true, force: true }));

describe('finding 3: overlapping checkpoint write and clear', () => {
  it('a write still in progress when the clear runs leaves no file after the stop', async () => {
    h.delays.set('writeFile', [50]);
    const w = writeCheckpoint(entry(120_000));
    const c = clearCheckpoint();
    await Promise.allSettled([w, c]);
    expect(realFs.existsSync(file())).toBe(false);
  });

  it('a clear followed by a write finishes in call order (the write wins)', async () => {
    h.delays.set('unlink', [50]);
    const c = clearCheckpoint();
    const w = writeCheckpoint(entry(130_000));
    await Promise.allSettled([c, w]);
    expect((await readCheckpoint())?.checkpointWorkMs).toBe(130_000);
  });

  it('saves finish in call order: the last checkpoint written is the one kept', async () => {
    h.delays.set('writeFile', [50, 0]);
    const a = writeCheckpoint(entry(60_000));
    const b = writeCheckpoint(entry(65_000));
    const results = await Promise.allSettled([a, b]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await readCheckpoint())?.checkpointWorkMs).toBe(65_000);
  });

  it('every save uses its own temporary file', async () => {
    const tmps: string[] = [];
    const spy = vi.spyOn(await import('fs/promises'), 'writeFile');
    await Promise.all([writeCheckpoint(entry(60_000)), writeCheckpoint(entry(61_000))]);
    for (const call of spy.mock.calls) tmps.push(String(call[0]));
    spy.mockRestore();
    expect(new Set(tmps).size).toBe(tmps.length);
    expect(realFs.readdirSync(h.dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('a failed save does not block the next one, and leaves no temporary file', async () => {
    h.failures.set('rename', [errno('EIO')]);
    await expect(writeCheckpoint(entry(60_000))).rejects.toThrow();
    await writeCheckpoint(entry(70_000));
    expect((await readCheckpoint())?.checkpointWorkMs).toBe(70_000);
    expect(realFs.readdirSync(h.dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('finding 2: a clear that fails after the worklog was accepted', () => {
  it('is reported, not swallowed, so the caller can stop the checkpoint being recovered again', async () => {
    await writeCheckpoint(entry(120_000));
    h.failures.set('unlink', [errno('EACCES')]);
    await expect(clearCheckpoint()).rejects.toThrow();
  });
});
