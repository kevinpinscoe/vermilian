import { describe, expect, it } from 'vitest';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { listLocalWorkspaces, localWorkspaceEntries, readLocalWorkspace } from './machineLocalWorkspaces';
import type { WorkspaceRead, WorkspaceState } from './workspaceStore';
import type { WorkspaceSource } from '../../shared/workspaceSchema';

function doc(id: string): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION,
    workspaceId: id,
    name: `Workspace ${id}`,
    order: 0,
    backend: { kind: 'youtrack', serverUrl: 'https://youtrack.example.com', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null },
    folders: [],
    boards: {},
    dismissals: {},
  };
}
const ok = (id: string, state: WorkspaceState, revision = 1): WorkspaceRead => ({
  ok: true,
  workspace: { id, document: doc(id), source: {} as WorkspaceSource, revision, state, originOperationId: null, updatedAt: 'x' },
});
const bad = (id: string, state: WorkspaceState): WorkspaceRead => ({
  ok: false,
  invalid: { id, revision: 2, state, errors: [{ path: 'name', code: 'invalid', message: 'name must be a non-empty string.' }] },
});

describe('machine-local workspace reads (VERM-246)', () => {
  it('lists ready workspaces; importing, migrating and quarantined ones are hidden', () => {
    const entries = localWorkspaceEntries([
      ok('ws-aaaaaaaaaaaa', 'ready', 4),
      ok('ws-bbbbbbbbbbbb', 'importing'),
      ok('ws-cccccccccccc', 'migrating'),
      ok('ws-dddddddddddd', 'quarantined'),
      bad('ws-eeeeeeeeeeee', 'migrating'),
    ]);
    expect(entries.map((e) => [e.workspaceId, e.status])).toEqual([['ws-aaaaaaaaaaaa', 'ok']]);
    expect(entries[0]).toMatchObject({ articleId: '', updated: 4 });
  });

  it('a ready row that no longer validates is reported as invalid, never used', () => {
    const [e] = localWorkspaceEntries([bad('workspace-default', 'ready')]);
    expect(e).toMatchObject({ workspaceId: 'workspace-default', status: 'invalid', articleId: '' });
    expect(e.status === 'invalid' && e.errors[0].path).toBe('name');
  });

  it('a store that cannot be read is a failure, never an empty listing', async () => {
    expect(await listLocalWorkspaces(null)).toMatchObject({ ok: false, reason: 'discovery-error' });
    expect(await listLocalWorkspaces(async () => { throw new Error('damaged'); })).toMatchObject({ ok: false, reason: 'discovery-error' });
  });

  it('reads one workspace by ID; a hidden one is not found', async () => {
    const list = async () => [ok('ws-aaaaaaaaaaaa', 'ready'), ok('ws-bbbbbbbbbbbb', 'importing')];
    expect(await readLocalWorkspace(list, 'ws-aaaaaaaaaaaa')).toMatchObject({ ok: true, entry: { status: 'ok' } });
    expect(await readLocalWorkspace(list, 'ws-bbbbbbbbbbbb')).toMatchObject({ ok: false, reason: 'not-found' });
  });
});
