import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkpointWorkMs, vermilianFiles } from '../e2e/helpers/profileFiles';

// The two orderings that ended e2e tests with ENOENT (VERM-268), made certain:
// a journal removed between the listing and the read, and a checkpoint asked
// for before the app has written it.
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vermilian-profile-files-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('vermilianFiles', () => {
  /** SQLite's journal is removed at the moment `call` first touches it. */
  function journalVanishesAt(call: 'statSync' | 'readFileSync') {
    fs.writeFileSync(path.join(dir, 'app-config.json'), '{}');
    fs.writeFileSync(path.join(dir, 'runway-metadata.sqlite-journal'), 'x');
    const real = fs[call] as (...a: unknown[]) => unknown;
    vi.spyOn(fs, call).mockImplementation(((...a: unknown[]) => {
      if (String(a[0]).endsWith('-journal')) fs.rmSync(String(a[0]), { force: true });
      return real(...a);
    }) as never);
  }

  it.each(['statSync', 'readFileSync'] as const)('records a journal removed before %s as vanished', (call) => {
    journalVanishesAt(call);
    const during = vermilianFiles(dir);
    expect(during['runway-metadata.sqlite-journal']).toBe('vanished');
    expect(during['app-config.json']).toMatch(/^2:/);
    // A caller waiting for the files to stop changing sees a difference.
    vi.restoreAllMocks();
    expect(vermilianFiles(dir)).not.toEqual(during);
  });

  it('still throws any other error', () => {
    fs.writeFileSync(path.join(dir, 'state.sqlite'), 'x');
    vi.spyOn(fs, 'statSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
    expect(() => vermilianFiles(dir)).toThrow('denied');
  });
});

describe('checkpointWorkMs', () => {
  it('is null until the checkpoint is written, then its work time', () => {
    expect(checkpointWorkMs(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, 'timer-state.json'), JSON.stringify({ checkpointWorkMs: 125_000 }));
    expect(checkpointWorkMs(dir)).toBe(125_000);
  });
  it('still throws on a checkpoint that is not JSON', () => {
    fs.writeFileSync(path.join(dir, 'timer-state.json'), '{');
    expect(() => checkpointWorkMs(dir)).toThrow(SyntaxError);
  });
});
