import { describe, expect, it } from 'vitest';
import { defaultBoardConfig } from './boardConfig';
import { planBoardSave } from './boardSave';
import { mergeWorkspaceEdit } from './workspaceMerge';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from './workspaceSchema';

// Fictional values only.
const doc = (boards: WorkspaceDocument['boards']): WorkspaceDocument => ({
  schema: WORKSPACE_SCHEMA_VERSION, workspaceId: 'workspace-1700000000001', name: 'A', order: 0,
  backend: { kind: 'youtrack', serverUrl: 'https://youtrack.example.com', credentialRef: 'youtrack-1' },
  ai: { credentialRef: null }, folders: [{ id: 'f', name: 'P', order: 0, parentId: null, projectIds: ['0-1'] }], boards, dismissals: {},
});
const D = defaultBoardConfig('0-1');
const colored = { ...D, colors: { status: { Open: '#00aa00' } } };

describe('planBoardSave (VERM-151)', () => {
  it('keeps what another computer changed since the edit was made', () => {
    const remote = doc({ '0-1': colored });
    const plan = planBoardSave(remote, D, { ...D, activeViewId: 'kanban' });
    if (!plan.ok) throw new Error(plan.error);
    const m = mergeWorkspaceEdit(plan.base, plan.edited, remote);
    if (!m.ok) throw new Error('conflict');
    expect(m.document.boards['0-1']).toEqual({ ...colored, activeViewId: 'kanban' });
  });

  it('a view changed on both sides is a conflict', () => {
    const view = (groupBy: string) => ({ ...D, views: [{ ...D.views[0], groupBy }, ...D.views.slice(1)] });
    const remote = doc({ '0-1': view('Priority') });
    const plan = planBoardSave(remote, D, view('Category'));
    if (!plan.ok) throw new Error(plan.error);
    expect(mergeWorkspaceEdit(plan.base, plan.edited, remote).ok).toBe(false);
  });

  it('stores a first change from the defaults, and refuses one whose board was reset elsewhere', () => {
    expect(planBoardSave(doc({}), D, colored)).toMatchObject({ ok: true });
    expect(planBoardSave(doc({}), colored, { ...colored, activeViewId: 'kanban' })).toMatchObject({ ok: false });
  });

  it('refuses a base from another board', () => {
    expect(planBoardSave(doc({}), defaultBoardConfig('0-2'), D)).toMatchObject({ ok: false });
  });
});
