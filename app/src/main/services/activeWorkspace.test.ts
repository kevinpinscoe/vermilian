// The active workspace and storage mode files (VERM-167).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs, { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const st = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => st.dir } }));

let m: typeof import('./activeWorkspace');
beforeEach(async () => {
  st.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm167-aw-'));
  vi.resetModules();
  m = await import('./activeWorkspace');
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(st.dir, { recursive: true, force: true }); });
const left = () => fs.readdirSync(st.dir).filter((n) => n.includes('.tmp'));
const state = (generation: string) => ({ schema: 1, mode: 'per-workspace', generation: `generation-${generation}`, changedAt: null, backupFile: null }) as never;

const cases = [
  ['active workspace', (v: string) => m.writeStoredActiveWorkspaceId(v), async () => { vi.resetModules(); return (await import('./activeWorkspace')).readStoredActiveWorkspaceId(); }],
  ['storage mode', (v: string) => m.writeLocalStorageState(state(v)), async () => { vi.resetModules(); return (await import('./activeWorkspace')).readLocalStorageState().state.generation?.replace('generation-', ''); }],
] as const;

describe.each(cases)('%s', (_n, write, read) => {
  it('overlapping writes all succeed and the last call wins', async () => {
    await Promise.all(['a-much-longer-first-value', 'bb', 'c'].map(write));
    expect(await read()).toBe('c');
    expect(left()).toEqual([]);
  });

  it.each(['open', 'rename'] as const)('a failed %s reaches its caller, keeps the last value and does not block the next', async (op) => {
    await write('kept');
    vi.spyOn(fsp, op).mockRejectedValueOnce(new Error('EIO'));
    const [a] = await Promise.allSettled([write('lost')]);
    expect(a.status).toBe('rejected');
    expect(await read()).toBe('kept');
    await write('next');
    expect(await read()).toBe('next');
    expect(left()).toEqual([]);
  });

  it('is private', async () => {
    await write('x');
    if (process.platform !== 'win32') for (const n of fs.readdirSync(st.dir)) expect(fs.statSync(path.join(st.dir, n)).mode & 0o777).toBe(0o600);
  });
});

it('a failed storage mode write does not change the mode in use', async () => {
  vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('EIO'));
  await m.writeLocalStorageState(state('g')).catch(() => undefined);
  expect(m.workspaceStorageMode()).toBe('legacy');
});

it('a switch counts at once, before it is written', async () => {
  const before = m.activeWorkspaceGeneration();
  const write = m.writeStoredActiveWorkspaceId('x');
  expect(m.activeWorkspaceGeneration()).toBe(before + 1);
  await write;
});
