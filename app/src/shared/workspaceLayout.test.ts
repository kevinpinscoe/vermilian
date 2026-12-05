import { describe, expect, it } from 'vitest';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from './workspaceSchema';
import type { WorkspaceArticleEntry } from './workspaceArticle';
import { mergeWorkspaceEdit } from './workspaceMerge';
import { planLayoutWrites, planWorkspaceDelete } from './workspaceLayout';

// Fictional values only.
const docA: WorkspaceDocument = {
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: 'workspace-1700000000001',
  name: 'Workspace A',
  order: 0,
  backend: { kind: 'youtrack', serverUrl: 'https://youtrack.example.com', credentialRef: 'youtrack-1' },
  ai: { credentialRef: 'anthropic-1' },
  folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['0-12'] }],
  boards: {},
  dismissals: {},
};
const docB: WorkspaceDocument = { ...docA, workspaceId: 'workspace-1700000000002', name: 'Workspace B', order: 1, folders: [] };
const entry = (d: WorkspaceDocument): WorkspaceArticleEntry => ({ workspaceId: d.workspaceId, status: 'ok', articleId: `art-${d.order}`, updated: 1, document: d });
const existing = new Map([docA, docB].map((d) => [d.workspaceId, entry(d)]));
const layout = (ws: Array<Pick<WorkspaceDocument, 'workspaceId' | 'name' | 'order' | 'folders'>>) => ({
  version: 1 as const,
  activeWorkspaceId: '',
  workspaces: ws.map((w) => ({ id: w.workspaceId, name: w.name, order: w.order, folders: w.folders })),
});

describe('planLayoutWrites', () => {
  it('writes only the workspaces that changed, keeping their backend, credentials and boards', () => {
    const plan = planLayoutWrites(layout([{ ...docA, name: 'Renamed' }, docB]), layout([docA, docB]), existing);
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.writes).toHaveLength(1);
    expect(plan.writes[0].base).toEqual(docA);
    expect(plan.writes[0].edited).toEqual({ ...docA, name: 'Renamed' });
  });

  it('an unchanged layout writes nothing', () => {
    expect(planLayoutWrites(layout([docA, docB]), layout([docA, docB]), existing)).toEqual({ ok: true, writes: [] });
  });

  it('refuses to remove a workspace, and a workspace with no article', () => {
    expect(planLayoutWrites(layout([docA]), layout([docA, docB]), existing)).toMatchObject({ ok: false });
    expect(planLayoutWrites(layout([docA, docB, { ...docB, workspaceId: 'workspace-1700000000003' }]), layout([docA, docB]), existing)).toMatchObject({ ok: false });
  });

  it('refuses when an article is ambiguous', () => {
    const amb = new Map(existing);
    amb.set(docB.workspaceId, { workspaceId: docB.workspaceId, status: 'ambiguous', articleIds: ['x', 'y'], message: 'two articles' });
    expect(planLayoutWrites(layout([docA, docB]), layout([docA, docB]), amb)).toEqual({ ok: false, error: 'two articles' });
  });
});

describe('planLayoutWrites from a stale layout (VERM-151)', () => {
  const folder = (...projectIds: string[]) => [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds }];
  const two = { ...docB, folders: folder('0-90') };
  const base = layout([docA, two]);
  const now = (...docs: WorkspaceDocument[]) => new Map(docs.map((d) => [d.workspaceId, entry(d)]));

  it('a change to one workspace writes nothing to another that moved on', () => {
    const plan = planLayoutWrites(layout([docA, { ...two, name: 'Renamed' }]), base, now({ ...docA, folders: folder('0-12', '0-13') }, two));
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.writes.map((w) => w.edited.workspaceId)).toEqual([two.workspaceId]);
  });

  it('keeps a project added elsewhere to the same folder', () => {
    const remote = { ...docA, folders: folder('0-12', '0-13') };
    const plan = planLayoutWrites(layout([{ ...docA, folders: folder('0-12', '0-14') }, two]), base, now(remote, two));
    if (!plan.ok) throw new Error(plan.error);
    const merged = mergeWorkspaceEdit(plan.writes[0].base, plan.writes[0].edited, remote);
    if (!merged.ok) throw new Error('conflict');
    expect([...merged.document.folders[0].projectIds].sort()).toEqual(['0-12', '0-13', '0-14']);
  });

  it('a name changed on both sides is refused, and nothing is planned', () => {
    const plan = planLayoutWrites(layout([{ ...docA, name: 'Mine' }, { ...two, name: 'Also mine' }]), base, now({ ...docA, name: 'Theirs' }, two));
    expect(plan).toMatchObject({ ok: false });
    expect((plan as { error: string }).error).toContain('another computer');
  });

  it('ignores a workspace created elsewhere, and reports an edited one deleted elsewhere', () => {
    const created = { ...docB, workspaceId: 'workspace-1700000000009', name: 'New', order: 2 };
    expect(planLayoutWrites(layout([{ ...docA, name: 'Mine' }, two]), base, now(docA, two, created))).toMatchObject({ ok: true });
    expect(planLayoutWrites(layout([docA, { ...two, name: 'Mine' }]), base, now(docA))).toMatchObject({ ok: false });
    expect(planLayoutWrites(layout([{ ...docA, name: 'Mine' }, two]), base, now(docA))).toMatchObject({ ok: true });
  });

  it('a move adds before it removes, and is refused when the project was moved elsewhere first', () => {
    const moved = layout([{ ...docA, folders: folder() }, { ...two, folders: folder('0-90', '0-12') }]);
    const plan = planLayoutWrites(moved, base, now(docA, two));
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.writes.map((w) => w.edited.workspaceId)).toEqual([two.workspaceId, docA.workspaceId]);
    const third = { ...docB, workspaceId: 'workspace-1700000000008', name: 'Third', folders: folder('0-12') };
    expect(planLayoutWrites(moved, layout([docA, two]), now({ ...docA, folders: folder() }, two, third))).toMatchObject({ ok: false });
  });
});

describe('planWorkspaceDelete', () => {
  const board = (id: string) => ({ marker: id }) as unknown as WorkspaceDocument['boards'][string];

  it('with no destination writes nothing and names the article version to delete', () => {
    const plan = planWorkspaceDelete(docA.workspaceId, null, existing, 'folder-new');
    expect(plan).toEqual({ ok: true, destinationWrite: null, expectedUpdated: 1 });
  });

  it('moves the projects and their board settings to the destination', () => {
    const source = { ...docA, boards: { '0-12': board('from-a') } };
    const dest = { ...docB, boards: { '0-99': board('b-own') } };
    const plan = planWorkspaceDelete(source.workspaceId, dest.workspaceId, new Map([source, dest].map((d) => [d.workspaceId, entry(d)])), 'folder-new');
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.destinationWrite?.base).toBe(dest);
    expect(plan.destinationWrite?.edited.folders.flatMap((f) => f.projectIds)).toEqual(['0-12']);
    expect(plan.destinationWrite?.edited.boards).toEqual({ '0-12': board('from-a'), '0-99': board('b-own') });
  });

  it('keeps the destination\'s own board when both hold the same project', () => {
    const source = { ...docA, boards: { '0-12': board('from-a') } };
    const dest = { ...docB, boards: { '0-12': board('b-own') } };
    const plan = planWorkspaceDelete(source.workspaceId, dest.workspaceId, new Map([source, dest].map((d) => [d.workspaceId, entry(d)])), 'folder-new');
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.destinationWrite?.edited.boards['0-12']).toEqual(board('b-own'));
  });

  it('refuses to delete the last workspace', () => {
    const only = new Map([[docA.workspaceId, entry(docA)]]);
    expect(planWorkspaceDelete(docA.workspaceId, null, only, 'folder-new')).toMatchObject({ ok: false });
  });

  it('refuses a workspace with no article, or one that is ambiguous', () => {
    expect(planWorkspaceDelete('workspace-1700000000009', null, existing, 'folder-new')).toMatchObject({ ok: false });
    const amb = new Map(existing);
    amb.set(docA.workspaceId, { workspaceId: docA.workspaceId, status: 'ambiguous', articleIds: ['x', 'y'], message: 'two articles' });
    expect(planWorkspaceDelete(docA.workspaceId, null, amb, 'folder-new')).toEqual({ ok: false, error: 'two articles' });
  });

  it('refuses a destination that is missing, is the workspace itself, or uses another backend', () => {
    expect(planWorkspaceDelete(docA.workspaceId, 'workspace-1700000000009', existing, 'folder-new')).toMatchObject({ ok: false });
    expect(planWorkspaceDelete(docA.workspaceId, docA.workspaceId, existing, 'folder-new')).toMatchObject({ ok: false });
    const other: WorkspaceDocument = { ...docB, backend: { kind: 'youtrack', serverUrl: 'https://other.example.com', credentialRef: 'youtrack-2' } };
    const mixed = new Map([docA, other].map((d) => [d.workspaceId, entry(d)]));
    expect(planWorkspaceDelete(docA.workspaceId, other.workspaceId, mixed, 'folder-new')).toMatchObject({ ok: false });
  });
});

describe('planLayoutWrites with shared project membership (VERM-134)', () => {
  // Workspace B gains 0-12, which Workspace A keeps.
  const shared = layout([docA, { ...docB, folders: [{ id: 'folder-b', name: 'Projects', order: 0, parentId: null, projectIds: ['0-12'] }] }]);

  it('writes only the workspace that gained the project; A keeps it', () => {
    const plan = planLayoutWrites(shared, layout([docA, docB]), existing, { sharedMembership: true });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.writes.map((w) => w.edited.workspaceId)).toEqual([docB.workspaceId]);
    expect(plan.writes[0].edited.folders[0].projectIds).toEqual(['0-12']);
  });

  it('with shared membership off, a project ending up in two workspaces is refused as before', () => {
    const plan = planLayoutWrites(shared, layout([docA, docB]), existing);
    expect(plan.ok).toBe(false);
  });
});
