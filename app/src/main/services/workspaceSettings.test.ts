// One workspace's default assignee or sort is saved as a change to the current
// list (VERM-167). The first test shows the risk with whole-list saves.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyWorkspaceSettings } from '../../shared/workspaceSettings';

const st = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => st.dir } }));
import { readConfig, writeConfig } from './config';
import { setWriteGateLockSource } from './applicationWriteGate';

// No workspace is locked here; the gate's refusals are tested in applicationWriteGate.test.ts.
setWriteGateLockSource(() => ({ lockState: () => ({ state: 'unlocked' }) }));

beforeEach(() => { st.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm167-ws-')); });
afterEach(() => fs.rmSync(st.dir, { recursive: true, force: true }));
const change = (...c: unknown[]) => writeConfig((current) => applyWorkspaceSettings(current, c));
const up = { key: 'priority', direction: 'asc' };
const hostA = { hosts: [{ name: 'host-a', ids: ['92-host-a'] }], noHost: false };
const SETTINGS = [
  ['defaultAssignees', 'me', 'you'], ['allTasksSorts', up, { ...up, direction: 'desc' }], ['kanbanSorts', up, { ...up, direction: 'desc' }],
  // The Runway's Affected host filter (VERM-228), per workspace like the sorts.
  ['runwayHostFilters', hostA, { hosts: [], noHost: true }],
] as const;

describe.each(SETTINGS)('%s', (setting, one, two) => {
  it('a whole list from a stale copy undoes another workspace (the risk)', async () => {
    const stale = (await readConfig())[setting];
    await writeConfig({ [setting]: { ...stale, a: one } });
    await writeConfig({ [setting]: { ...stale, b: two } });
    expect((await readConfig())[setting]).toEqual({ b: two });
  });

  it('a change to one workspace keeps the others, whatever the screen showed', async () => {
    await change({ setting, workspaceId: 'a', value: one });
    await Promise.all([change({ setting, workspaceId: 'b', value: two }), change({ setting, workspaceId: 'c', value: one })]);
    expect((await readConfig())[setting]).toEqual({ a: one, b: two, c: one });
    await change({ setting, workspaceId: 'b', value: setting === 'defaultAssignees' ? ' ' : null });
    expect((await readConfig())[setting]).toEqual({ a: one, c: one });
  });

  it.each([
    { setting, workspaceId: '', value: one }, { setting, workspaceId: '__proto__', value: one }, { setting, value: one },
    { setting, workspaceId: 'a', value: 5 }, { setting, workspaceId: 'a' }, { setting: 'theme', workspaceId: 'a', value: 'dark' }, null,
  ])('refuses %j and saves nothing', async (bad) => {
    await change({ setting, workspaceId: 'a', value: one });
    await expect(change({ setting, workspaceId: 'b', value: one }, bad)).rejects.toThrow('not valid');
    expect((await readConfig())[setting]).toEqual({ a: one });
  });
});

it('Reset removes every default assignee and keeps the sorts', async () => {
  await change({ setting: 'defaultAssignees', workspaceId: 'a', value: 'me' }, { setting: 'kanbanSorts', workspaceId: 'a', value: up });
  await change({ setting: 'defaultAssignees', reset: true });
  expect(await readConfig()).toMatchObject({ defaultAssignees: {}, kanbanSorts: { a: up } });
});

it('a malformed saved host filter is dropped when the settings are read; the others are kept (VERM-228)', async () => {
  fs.writeFileSync(path.join(st.dir, 'app-config.json'), JSON.stringify({
    runwayHostFilters: { a: hostA, b: { hosts: 'host-a', noHost: false }, c: { hosts: [{ name: 'x' }], noHost: true } },
  }));
  expect((await readConfig()).runwayHostFilters).toEqual({ a: hostA });
});

// ─── Workspace settings and the write gate (VERM-247) ────────────────────────

import { workspacePreferenceChanges } from './config';
import { DEFAULT_CONFIG, type AppConfig } from '../../shared/config';

describe('workspace settings pass the application write gate (VERM-247)', () => {
  afterEach(() => setWriteGateLockSource(() => ({ lockState: () => ({ state: 'unlocked' }) })));

  it('names exactly the workspaces whose own entries change; the Settings OpenBao scope is not a workspace', () => {
    const before: AppConfig = { ...DEFAULT_CONFIG, defaultAssignees: { a: 'me', b: 'you' }, kanbanSorts: {} };
    const after = {
      ...before,
      defaultAssignees: { a: 'me', c: 'them' },
      kanbanSorts: { d: up } as AppConfig['kanbanSorts'],
      openbaoScopes: { _settings: { address: 'https://vault.example' } } as unknown as AppConfig['openbaoScopes'],
    };
    expect(workspacePreferenceChanges(before, after)).toEqual(['b', 'c', 'd']);
  });

  it("a change to a locked workspace's setting is refused, naming the operation, and nothing is saved", async () => {
    await change({ setting: 'defaultAssignees', workspaceId: 'a', value: 'me' });
    setWriteGateLockSource(() => ({
      lockState: (id?: string) => (id === 'b' ? { state: 'locked', operationId: 'op-import-3', reason: 'locked' } : { state: 'unlocked' }),
    }));
    await expect(change({ setting: 'defaultAssignees', workspaceId: 'b', value: 'you' })).rejects.toThrow(/op-import-3/);
    expect((await readConfig()).defaultAssignees).toEqual({ a: 'me' });
    // Another workspace, and settings that belong to no workspace, still save.
    await change({ setting: 'defaultAssignees', workspaceId: 'c', value: 'them' });
    await writeConfig({ osNotifications: false });
    expect((await readConfig()).defaultAssignees).toEqual({ a: 'me', c: 'them' });
  });

  it('with no state database, a workspace setting is refused but an application setting saves', async () => {
    setWriteGateLockSource(() => null);
    await expect(change({ setting: 'defaultAssignees', workspaceId: 'a', value: 'me' })).rejects.toThrow(/state database is not open/);
    await expect(writeConfig({ osNotifications: false })).resolves.toMatchObject({ osNotifications: false });
  });
});
