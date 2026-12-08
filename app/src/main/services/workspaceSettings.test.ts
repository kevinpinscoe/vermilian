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
