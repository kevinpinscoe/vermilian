// The workspace layout cache (VERM-166): missing is not damaged, and the last
// valid layout survives a write that fails.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs, chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { VermilianConfig } from '../../shared/workspace';

const state = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.userData } }));

import { LayoutUnreadableError, layoutCacheDamaged, readWorkspaceConfig, writeWorkspaceConfig } from './workspaceConfig';

beforeEach(() => { state.userData = mkdtempSync(path.join(tmpdir(), 'verm166-ws-')); });
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(state.userData, { recursive: true, force: true });
});
const file = () => path.join(state.userData, 'workspace-config.json');
const layout = (id: string): VermilianConfig => ({
  version: 1,
  workspaces: [{ id, name: id, order: 0, folders: [{ id: 'f', name: 'F', order: 0, parentId: null, projectIds: ['0-1'] }] }],
  activeWorkspaceId: id,
});
const unix = it.skipIf(process.platform === 'win32' || process.getuid?.() === 0);

describe('reading', () => {
  it('missing is null: a first launch', async () => {
    expect(await readWorkspaceConfig()).toBeNull();
    expect(await layoutCacheDamaged()).toBe(false);
  });

  it('a valid cache is read offline', async () => {
    await writeWorkspaceConfig(layout('a'));
    expect(await readWorkspaceConfig()).toEqual(layout('a'));
  });

  it.each([
    '{"version":1,"workspaces":[{"id":"a"', '', 'null', '{}', '{"workspaces":[null]}',
    '{"workspaces":[{"id":"a"}]}', '{"workspaces":[{"id":"a","folders":[{}]}]}',
  ])('%j is damaged and left alone', async (text) => {
    writeFileSync(file(), text);
    await expect(readWorkspaceConfig()).rejects.toBeInstanceOf(LayoutUnreadableError);
    expect(await layoutCacheDamaged()).toBe(true);
    expect(readFileSync(file(), 'utf8')).toBe(text);
  });

  unix('without read permission it is damaged, not missing', async () => {
    await writeWorkspaceConfig(layout('a'));
    chmodSync(file(), 0o000);
    await expect(readWorkspaceConfig()).rejects.toThrow('permission denied');
  });
});

describe('writing', () => {
  it.each(['open', 'rename'] as const)('a failed %s keeps the last valid layout and does not block the next', async (op) => {
    await writeWorkspaceConfig(layout('a'));
    vi.spyOn(fs, op).mockRejectedValueOnce(new Error('disk full'));
    const [x, y] = await Promise.allSettled([writeWorkspaceConfig(layout('b')), readWorkspaceConfig()]);
    expect(x.status).toBe('rejected');
    expect(y).toMatchObject({ status: 'fulfilled', value: layout('a') });
    await writeWorkspaceConfig(layout('c'));
    expect(await readWorkspaceConfig()).toEqual(layout('c'));
    expect(readdirSync(state.userData)).toEqual(['workspace-config.json']);
  });

  it('a write stopped before its rename leaves the last valid layout', async () => {
    await writeWorkspaceConfig(layout('a'));
    let reached!: () => void;
    const held = new Promise<void>((r) => { reached = r; });
    let go!: () => void;
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (a, b) => { reached(); await new Promise<void>((r) => { go = r; }); await rename(a, b); });
    const w = writeWorkspaceConfig(layout('b'));
    await held;
    expect(await readWorkspaceConfig()).toEqual(layout('a'));
    go();
    await w;
  });

  it('overlapping saves finish in call order', async () => {
    await Promise.all(['a', 'b', 'c'].map((id) => writeWorkspaceConfig(layout(id))));
    expect(await readWorkspaceConfig()).toEqual(layout('c'));
  });

  it('a damaged cache is kept before a valid layout replaces it', async () => {
    writeFileSync(file(), 'damaged');
    await writeWorkspaceConfig(layout('a'));
    const kept = readdirSync(state.userData).filter((n) => n.includes('.damaged-'));
    expect(kept.map((n) => readFileSync(path.join(state.userData, n), 'utf8'))).toEqual(['damaged']);
    expect(await readWorkspaceConfig()).toEqual(layout('a'));
  });

  it('a damaged cache that cannot be kept is not replaced', async () => {
    writeFileSync(file(), 'damaged');
    vi.spyOn(fs, 'link').mockRejectedValueOnce(new Error('no'));
    vi.spyOn(fs, 'stat').mockRejectedValueOnce(new Error('no'));
    await expect(writeWorkspaceConfig(layout('a'))).rejects.toThrow('no');
    expect(readFileSync(file(), 'utf8')).toBe('damaged');
  });
});
