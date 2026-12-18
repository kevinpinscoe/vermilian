// The move preview and selection rules (ADR-0015 D8 steps 3–4, VERM-251).
// Fictional values only.

import { describe, expect, it } from 'vitest';
import {
  buildMigrationPreview,
  credentialLabel,
  localDataLabel,
  projectCountLabel,
  defaultSelection,
  JIRA_1_ACTION,
  migrationSourceId,
  NO_LOCAL_DATA,
  parseMigrationManifest,
  resolveMigrationSelection,
  selectionSummary,
  STOP_RECOVERY,
  type DiscoveredWorkspace,
  type PreviewInput,
  type WorkspaceLocalData,
} from './machineLocalMigration';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceBackend, type WorkspaceDocument } from './workspaceSchema';

const YT: WorkspaceBackend = { kind: 'youtrack', serverUrl: 'https://yt.example', credentialRef: 'youtrack-1' };
const JIRA: WorkspaceBackend = { kind: 'jira', siteUrl: 'https://site.example', email: 'a@example.com', cloudId: '', credentialRef: 'jira-1' };

function doc(id: string, backend: WorkspaceBackend = YT, projects: string[] = []): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION, workspaceId: id, name: `Name ${id}`, order: 0, backend,
    ai: { credentialRef: null },
    folders: projects.length ? [{ id: 'f', name: 'F', order: 0, parentId: null, projectIds: projects }] : [],
    boards: {}, dismissals: {},
  };
}
const valid = (d: WorkspaceDocument): DiscoveredWorkspace => ({ workspaceId: d.workspaceId, name: d.name, source: `A-${d.workspaceId}`, document: d, errors: [], message: null });
const invalid = (id: string): DiscoveredWorkspace => ({
  workspaceId: id, name: `Bad ${id}`, source: `A-${id}`, document: null,
  errors: [{ path: 'backend', code: 'invalid', message: 'backend is missing' }], message: 'cannot be used',
});
const local = (over: Partial<WorkspaceLocalData>): WorkspaceLocalData => ({ ...NO_LOCAL_DATA, preferences: [], ...over });

function input(over: Partial<PreviewInput> = {}): PreviewInput {
  return {
    sourceId: 'migration-source-i-20261218T000000Z', createdAt: '2026-12-18T00:00:00.000Z', storageMode: 'per-workspace',
    activeWorkspaceId: 'ws-a',
    workspaces: [valid(doc('ws-a', YT, ['P1', 'P2'])), valid(doc('ws-b')), valid(doc('ws-c')), valid(doc('ws-d', JIRA)), invalid('ws-x')],
    local: { 'ws-b': local({ runwayTickets: 18, runwaySections: 1, runwayNotes: 1 }), 'ws-d': local({ preferences: ['kanbanSorts'] }), 'ws-x': local({ deskEntries: 3 }) },
    credentials: {
      'ws-a': { state: 'resolved', credentialRef: 'youtrack-1' },
      'ws-b': { state: 'unresolved', credentialRef: 'youtrack-1', message: 'no source' },
    },
    ...over,
  };
}

describe('the move preview (D8 step 3)', () => {
  it('lists every workspace, valid and invalid, with its reason for pre-selection', () => {
    const p = buildMigrationPreview(input());
    expect(p.rows.map((r) => [r.workspaceId, r.status, r.preselected, r.reason])).toEqual([
      ['ws-a', 'valid', true, 'active on this computer'],
      ['ws-b', 'valid', true, 'has 20 Runway rows here'],
      ['ws-c', 'valid', false, 'no local use found on this computer'],
      ['ws-d', 'valid', true, 'has preferences here'],
      ['ws-x', 'invalid', false, 'invalid: it cannot be selected and will be quarantined'],
    ]);
    expect(p.stop).toBeNull();
  });

  it('shows backend, connection, credential status apart from the project count, and local data', () => {
    const [a, b, , d, x] = buildMigrationPreview(input()).rows;
    expect([a.backend, a.connection, a.projectCount, a.credential.state]).toEqual(['youtrack', 'https://yt.example', 2, 'resolved']);
    // An unresolved credential is not a project count: the document's projects are still counted.
    expect([b.projectCount, b.credential]).toEqual([0, { state: 'unresolved', credentialRef: 'youtrack-1', message: 'no source' }]);
    expect([d.backend, d.connection]).toEqual(['jira', 'https://site.example']);
    expect(b.local.runwayTickets).toBe(18);
    expect(x.local.deskEntries).toBe(3);
    expect(x.errors).toEqual(['backend: backend is missing']);
    expect(x.projectCount).toBeNull();
  });

  it('marks workspaces using jira-1 with the manual action, and says so in the notes', () => {
    const p = buildMigrationPreview(input());
    expect(p.rows.find((r) => r.workspaceId === 'ws-d')?.action).toBe(JIRA_1_ACTION);
    expect(p.rows.filter((r) => r.action).map((r) => r.workspaceId)).toEqual(['ws-d']);
    expect(JIRA_1_ACTION).toMatch(/never substitutes another credential and never copies a credential between computers/);
    expect(p.notes.some((n) => n.includes('jira-1'))).toBe(true);
  });

  it('explains that unselected workspaces stay importable and invalid ones are quarantined', () => {
    const p = buildMigrationPreview(input());
    expect(p.notes.join(' ')).toMatch(/stay importable later/);
    expect(p.notes.join(' ')).toMatch(/quarantined/);
  });

  it('stops before anything is written when the active workspace is invalid, with both recovery paths', () => {
    const p = buildMigrationPreview(input({ activeWorkspaceId: 'ws-x' }));
    expect(p.stop?.message).toMatch(/Bad ws-x.*\(ws-x\) is invalid, so migration stops before writing anything: backend: backend is missing/);
    expect(p.stop?.recovery).toEqual(STOP_RECOVERY);
    const x = p.rows.find((r) => r.workspaceId === 'ws-x')!;
    expect([x.active, x.preselected, x.reason]).toEqual([true, false, 'active on this computer, but invalid']);
    expect(resolveMigrationSelection(p, ['ws-a']).ok).toBe(false);
  });

  it('stops when the active workspace is not in the configuration, or none is active', () => {
    expect(buildMigrationPreview(input({ activeWorkspaceId: 'ws-gone' })).stop?.message).toMatch(/\(ws-gone\) was not found/);
    expect(buildMigrationPreview(input({ activeWorkspaceId: null })).stop?.message).toMatch(/No workspace is active/);
  });
});

describe('selection rules (D8 step 4)', () => {
  const p = buildMigrationPreview(input());

  it('pre-selects the active workspace and those used here, and counts every row', () => {
    expect(defaultSelection(p)).toEqual(['ws-a', 'ws-b', 'ws-d']);
    const r = resolveMigrationSelection(p, defaultSelection(p));
    expect(r).toEqual({ ok: true, selection: { selected: ['ws-a', 'ws-b', 'ws-d'], preserved: ['ws-c'], quarantined: ['ws-x'] } });
    if (r.ok) expect(selectionSummary(r.selection)).toBe('3 selected, 1 not selected (preserved), 1 invalid (quarantined)');
  });

  it('never lets the active workspace be unselected', () => {
    expect(resolveMigrationSelection(p, ['ws-b'])).toEqual({ ok: false, message: 'The active workspace "Name ws-a" is always moved and cannot be unselected.' });
  });

  it('never lets an invalid workspace be selected, or an unknown one', () => {
    expect(resolveMigrationSelection(p, ['ws-a', 'ws-x']).ok).toBe(false);
    expect(resolveMigrationSelection(p, ['ws-a', 'ws-nope']).ok).toBe(false);
  });

  it('drops nothing: selected, preserved and quarantined cover every row', () => {
    const r = resolveMigrationSelection(p, ['ws-a']);
    if (!r.ok) throw new Error(r.message);
    const all = [...r.selection.selected, ...r.selection.preserved, ...r.selection.quarantined].sort();
    expect(all).toEqual(p.rows.map((x) => x.workspaceId).sort());
  });
});

describe('the migration source manifest', () => {
  it('names the source by installation and UTC time', () => {
    expect(migrationSourceId('inst-1', new Date('2026-12-18T17:02:03.456Z'))).toBe('migration-source-inst-1-20261218T170203Z');
  });

  it('accepts only a well-formed manifest', () => {
    const m = {
      kind: 'vermilian-migration-source', schema: 1, sourceId: 's', installationId: 'i', createdAt: 't', storageMode: 'legacy',
      serverUrl: 'u', activeWorkspaceId: null,
      files: [{ name: 'workspace-config.json', present: false }, { name: 'articles.json', present: true, sha256: 'a'.repeat(64), size: 1, mode: 384, mtime: 't' }],
    };
    expect(parseMigrationManifest(JSON.stringify(m))).not.toBeNull();
    expect(parseMigrationManifest(JSON.stringify({ ...m, schema: 2 }))).toBeNull();
    expect(parseMigrationManifest(JSON.stringify({ ...m, storageMode: 'machine-local' }))).toBeNull();
    expect(parseMigrationManifest(JSON.stringify({ ...m, files: [{ name: 'x', present: true, sha256: 'short', size: 1, mode: 1, mtime: 't' }] }))).toBeNull();
    expect(parseMigrationManifest('not json')).toBeNull();
  });
});

describe('preview labels', () => {
  it('names the credential state and reference only', () => {
    expect(credentialLabel({ state: 'resolved', credentialRef: 'youtrack-1' })).toBe('Resolved (youtrack-1)');
    expect(credentialLabel({ state: 'unresolved', credentialRef: null, message: 'm' })).toBe('Unresolved');
    expect(credentialLabel({ state: 'permission-denied', credentialRef: 'r', message: 'm' })).toBe('Permission denied (r)');
  });

  it('keeps "0 projects" about the document, and spells out local data', () => {
    expect(projectCountLabel(0)).toBe('0 projects in the stored document');
    expect(projectCountLabel(null)).toBe('unknown (invalid document)');
    expect(localDataLabel(local({ runwayTickets: 2, runwaySections: 1, deskEntries: 3, jiraDismissals: 1, preferences: ['kanbanSorts'] }), 2))
      .toBe('Runway: 2 tickets, 1 sections, 0 notes; Desk: 3 entries; 3 dismissals; preferences: kanbanSorts');
    expect(localDataLabel(NO_LOCAL_DATA, 0)).toBe('none on this computer');
  });
});
