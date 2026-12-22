// Harness (AI-151) for the coordinated Apply with projects (VERM-147,
// VERM-133): runwayMarkdownApply with the import's project association wired
// in, over a real state database (machine-local workspaces) and a real
// Runway database, through the real ImportAssociation (VERM-146). Covers:
// Runway order and duplicate prevention unchanged; projects-only repeat
// imports; no association removed; no extra ticket added; revalidation of the
// projects immediately before Apply; partial failures reported; legacy and
// per-workspace storage refuse safely; and recovery of an interrupted Apply.
// Fictional values only.

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunwayImportApplyGroup, RunwayImportMatchArgs, RunwayImportMatchResult } from '../../shared/runwayImport';
import { WORKSPACE_SCHEMA_VERSION, workspaceProjectIds, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { runwayParticipant } from './coordinatedOperation';
import { ImportAssociation, type ImportAssociationKillPoint } from './importAssociation';
import { OperationJournal } from './operationJournal';
import { RUNWAY_BACKUP_DIRNAME, RUNWAY_DB_FILENAME, openRunwayDb } from './runwayDb';
import { createRunwayItemStore, type RunwayItemStore } from './runwayItemStore';
import { createRunwayMarkdownApply, validateApplyArgs, type ApplyProjectAssociation, type RunwayMarkdownApplyDeps } from './runwayMarkdownApply';
import { StateStore } from './stateStore';
import { tempDataDir } from './stateTestFixtures';
import { WorkspaceStore } from './workspaceStore';

const CONN = 'youtrack https://yt.example.test youtrack-1';
const AT = '2026-12-22T10:00:00.000Z';

/** Which project each fictional key is in now (YouTrack ID and short name). */
const PROJECT_OF: Record<string, { id: string; key: string; name: string }> = {
  'READ-1': { id: '0-1', key: 'READ', name: 'Reader' },
  'READ-2': { id: '0-1', key: 'READ', name: 'Reader' },
  'SYNC-1': { id: '0-2', key: 'SYNC', name: 'Sync' },
  'MAIL-1': { id: '0-3', key: 'MAIL', name: 'Mail' },
};

let dataDir: string;
let state: StateStore;
let runway: DatabaseSync;
let items: RunwayItemStore;
let journal: OperationJournal;
let kill: ImportAssociationKillPoint | null;
/** Keys whose project the tracker now reports differently (moved since the preview). */
let movedProject: Record<string, { id: string; key: string; name: string }>;

function doc(id: string, projectIds: string[]): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION, workspaceId: id, name: `Name ${id}`, order: 0,
    backend: { kind: 'youtrack', serverUrl: 'https://yt.example.test', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null }, folders: [{ id: 'f0', name: 'Projects', order: 0, parentId: null, projectIds }], boards: {}, dismissals: {},
  };
}

beforeEach(async () => {
  dataDir = tempDataDir();
  state = new StateStore({ dataDir });
  state.open();
  runway = openRunwayDb(join(dataDir, RUNWAY_DB_FILENAME));
  items = createRunwayItemStore(runway, () => new Date(AT));
  journal = new OperationJournal(state);
  kill = null;
  movedProject = {};
  const ws = new WorkspaceStore(state);
  // ws-a holds READ; ws-b (another workspace) holds READ and SYNC.
  await ws.insertDocument(doc('ws-a', ['0-1']));
  await ws.insertDocument(doc('ws-b', ['0-1', '0-2']));
  items.addIssue('ws-a', 'yt:READ-1');
  items.addSection('ws-a', 'Later');
});
afterEach(() => {
  state.close();
  runway.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/** The next start: the process is gone, the state database reopened, interrupted operations settled. */
async function restart() {
  kill = null;
  state.close();
  state = new StateStore({ dataDir });
  state.open();
  journal = new OperationJournal(state);
  await journal.settleInterrupted();
}

const keyOf = (text: string) => /([A-Z][A-Z0-9_]*-\d+)$/.exec(text)?.[1] ?? text;

async function match(args: RunwayImportMatchArgs): Promise<RunwayImportMatchResult> {
  return {
    ok: true,
    groups: args.groups.map((g) => ({
      groupKey: g.groupKey, workspaceId: g.workspaceId, ok: true as const, connectionKey: CONN,
      candidates: g.candidates.map((c) => {
        const key = keyOf(c.text);
        const project = movedProject[key] ?? PROJECT_OF[key];
        return { ...c, status: 'matched' as const, ticket: { issueId: `yt:${key}`, key, summary: key, ...(project ? { project } : {}) } };
      }),
    })),
  };
}

function association(over: Partial<ApplyProjectAssociation> = {}): ApplyProjectAssociation & { calls: unknown[] } {
  const svc = () =>
    new ImportAssociation({
      store: state, journal,
      runway: runwayParticipant(() => runway, join(dataDir, RUNWAY_BACKUP_DIRNAME)),
      now: () => new Date(AT),
      kill: (p) => {
        if (p === kill) throw new Error(`killed at ${p}`);
      },
    });
  const calls: unknown[] = [];
  return {
    calls,
    unavailable: () => null,
    members: (id) => svc().members(id),
    apply: (input) => {
      calls.push(input);
      return svc().apply(input);
    },
    ...over,
  };
}

function deps(projects: ApplyProjectAssociation | undefined, events: string[] = []): RunwayMarkdownApplyDeps {
  return {
    workspaces: {
      list: async () => [{ id: 'ws-a', name: 'Inbox' }, { id: 'ws-b', name: 'Reader App' }],
      create: async () => ({ ok: false, error: 'not here' }),
      remove: async () => ({ ok: true }),
    },
    match,
    identify: async ({ itemIds }) => ({ ok: true, connectionKey: CONN, items: itemIds.map((itemId) => ({ itemId, state: 'resolved' as const, key: itemId.replace(/^yt:/, ''), aliases: [itemId] })) }),
    connectionKey: async () => CONN,
    gate: { run: async (op) => op() },
    store: () => items,
    backup: async () => {
      events.push('backup');
      return join(dataDir, 'runway-before-import-1.sqlite');
    },
    now: () => new Date(AT),
    ...(projects ? { projects } : {}),
  };
}

const ticket = (key: string, line: number) => ({ kind: 'ticket' as const, issueId: `yt:${key}`, text: key, line });

/** The destination rows as the preview compared them. */
function compared(ws: string) {
  return items.list(ws).map((r) => ({ itemId: r.itemId, kind: r.kind, text: r.text, depth: r.depth }));
}

/** ws-a gets READ-1 (already there), SYNC-1 and MAIL-1 (new), with the projects selected. */
function group(projects: string[] | undefined, over: Partial<RunwayImportApplyGroup> = {}): RunwayImportApplyGroup {
  const rows = [ticket('READ-1', 1), ticket('SYNC-1', 2), ticket('MAIL-1', 3)];
  return {
    groupKey: 'g1', target: { kind: 'existing', workspaceId: 'ws-a' }, connectionKey: CONN, rows,
    destination: { rows: compared('ws-a'), append: [1, 2] },
    ...(projects ? { projects } : {}),
    ...over,
  };
}

async function projectsOf(id: string) {
  const r = await new WorkspaceStore(state).get(id);
  if (!r?.ok) throw new Error(`no ${id}`);
  return workspaceProjectIds(r.workspace.document);
}
const shape = (ws: string) => items.list(ws).map((r) => `${r.kind}${r.runwayNumber ? ` #${r.runwayNumber}` : ''} ${r.text ?? r.itemId}`);

describe('Apply with projects (VERM-147)', () => {
  it('adds the rows and the selected projects as one coordinated operation; Runway order as an Add without projects', async () => {
    const a = association();
    const r = await createRunwayMarkdownApply(deps(a))({ groups: [group(['0-2', '0-3', '0-1'])] });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, workspaces: [{ workspaceId: 'ws-a', rows: 2, projectsAdded: ['0-2', '0-3'] }] });
    if (!r.ok) return;
    expect(r.workspaces[0].operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(shape('ws-a')).toEqual(['issue #1 yt:READ-1', 'section Later', 'issue #2 yt:SYNC-1', 'issue #3 yt:MAIL-1']);
    // READ was already there: kept once, never duplicated; the other workspace untouched.
    expect(await projectsOf('ws-a')).toEqual(['0-1', '0-2', '0-3']);
    expect(await projectsOf('ws-b')).toEqual(['0-1', '0-2']);
    // No extra ticket: associating a project puts none of its other tickets on the Runway.
    expect(items.list('ws-b')).toEqual([]);
    expect(await new ImportAssociation({ store: state, journal }).awaiting()).toEqual([]);
  });

  it('the same import without projects is the unchanged Add: appendImport, the same rows, no operation', async () => {
    const a = association();
    const r = await createRunwayMarkdownApply(deps(a))({ groups: [group(undefined)] });
    expect(r).toMatchObject({ ok: true, workspaces: [{ rows: 2 }] });
    expect(a.calls).toEqual([]);
    expect(shape('ws-a')).toEqual(['issue #1 yt:READ-1', 'section Later', 'issue #2 yt:SYNC-1', 'issue #3 yt:MAIL-1']);
    expect(await projectsOf('ws-a')).toEqual(['0-1']);
  });

  it('a projects-only repeat import: nothing new for the Runway, the projects are still added, no row changes', async () => {
    // SYNC-1 is already on the Runway; the workspace lacks its project.
    items.addIssue('ws-a', 'yt:SYNC-1');
    const events: string[] = [];
    const before = shape('ws-a');
    const r = await createRunwayMarkdownApply(deps(association(), events))({
      groups: [group(['0-2'], { rows: [ticket('READ-1', 1), ticket('SYNC-1', 2)], destination: { rows: compared('ws-a'), append: [] } })],
    });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, workspaces: [{ rows: 0, projectsAdded: ['0-2'] }] });
    expect(shape('ws-a')).toEqual(before);
    expect(await projectsOf('ws-a')).toEqual(['0-1', '0-2']);
    expect(events).toEqual(['backup']);
  });

  it('a repeat with nothing new and every selected project already there is Nothing new to add', async () => {
    const events: string[] = [];
    const r = await createRunwayMarkdownApply(deps(association(), events))({
      groups: [group(['0-1'], { rows: [ticket('READ-1', 1)], destination: { rows: compared('ws-a'), append: [] } })],
    });
    expect(r).toMatchObject({ ok: false, code: 'nothing-new' });
    expect(events).toEqual([]);
  });

  it('a selected project that is no longer a verified ticket’s project is refused before anything is written (revalidation)', async () => {
    movedProject = { 'MAIL-1': { id: '0-9', key: 'POST', name: 'Post' } };
    const events: string[] = [];
    const a = association();
    const r = await createRunwayMarkdownApply(deps(a, events))({ groups: [group(['0-2', '0-3'])] });
    expect(r).toMatchObject({ ok: false, code: 'review', problems: [{ groupKey: 'g1', reason: 'projects-changed' }] });
    if (r.ok) return;
    expect(r.problems[0].message).toContain('0-3');
    expect(events).toEqual([]);
    expect(a.calls).toEqual([]);
    expect(shape('ws-a')).toEqual(['issue #1 yt:READ-1', 'section Later']);
    expect(await projectsOf('ws-a')).toEqual(['0-1']);
  });

  it('where project association is unavailable (legacy or per-workspace storage) a selection is refused safely; the import without one still works', async () => {
    const off = association({ unavailable: () => 'Adding projects needs workspaces stored on this computer.' });
    const events: string[] = [];
    const r = await createRunwayMarkdownApply(deps(off, events))({ groups: [group(['0-2'])] });
    expect(r).toMatchObject({ ok: false, code: 'projects-unavailable', error: expect.stringContaining('stored on this computer') });
    expect(events).toEqual([]);
    expect(shape('ws-a')).toEqual(['issue #1 yt:READ-1', 'section Later']);
    // No association wired at all (an older adapter): the same refusal.
    expect(await createRunwayMarkdownApply(deps(undefined))({ groups: [group(['0-2'])] })).toMatchObject({ ok: false, code: 'projects-unavailable' });
    // Without a selection the existing import is unchanged.
    expect(await createRunwayMarkdownApply(deps(off))({ groups: [group(undefined)] })).toMatchObject({ ok: true });
  });

  it('projects for a new workspace are refused as invalid: no workspace is created with them', () => {
    expect(validateApplyArgs({ groups: [{ groupKey: 'g0', target: { kind: 'new', name: 'N', connectionWorkspaceId: 'ws-a' }, connectionKey: CONN, rows: [], projects: ['0-1'] }] })).toMatch(/existing workspace/);
    expect(validateApplyArgs({ groups: [{ ...group(['']) }] })).toMatch(/project/);
    expect(validateApplyArgs({ groups: [{ ...group(['0-1', '0-1']) }] })).toMatch(/once/);
    expect(validateApplyArgs({ groups: [{ ...group(undefined), projects: 'x' }] })).toMatch(/project/);
  });

  it('a partial failure is reported: the group without projects is applied, the failed association is named with its operation and status, never as complete', async () => {
    const assoc = association();
    await new WorkspaceStore(state).insertDocument(doc('ws-c', []));
    const deps0 = deps(assoc);
    deps0.workspaces.list = async () => [{ id: 'ws-a', name: 'Inbox' }, { id: 'ws-b', name: 'Reader App' }, { id: 'ws-c', name: 'Mail' }];
    kill = 'before-membership';
    const plain: RunwayImportApplyGroup = { groupKey: 'g2', target: { kind: 'existing', workspaceId: 'ws-c' }, connectionKey: CONN, rows: [ticket('MAIL-1', 1)], destination: { rows: [], append: [0] } };
    const r = await createRunwayMarkdownApply(deps0)({ groups: [plain, group(['0-2'])] });
    expect(r, JSON.stringify(r)).toMatchObject({
      ok: false,
      code: 'association-incomplete',
      applied: [{ groupKey: 'g2', workspaceId: 'ws-c', rows: 1 }],
      association: { groupKey: 'g1', workspaceId: 'ws-a' },
    });
    if (r.ok) return;
    expect(r.error).toMatch(/not complete/);
    expect(r.association?.operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(shape('ws-c')).toEqual(['issue #1 yt:MAIL-1']);
    // The next start settles it from its records; it then awaits Kevin's choice, and Discard puts ws-a back exactly as it was.
    await restart();
    const svc = new ImportAssociation({ store: state, journal, runway: runwayParticipant(() => runway, join(dataDir, RUNWAY_BACKUP_DIRNAME)) });
    const waiting = await svc.awaiting();
    expect(waiting.map((w) => w.operationId)).toEqual([r.association?.operationId]);
    const d = await svc.decide(r.association?.operationId as string, 'discard');
    expect(d, JSON.stringify(d)).toMatchObject({ ok: true });
    expect(shape('ws-a')).toEqual(['issue #1 yt:READ-1', 'section Later']);
    expect(await projectsOf('ws-a')).toEqual(['0-1']);
    // Discarding twice changes nothing more.
    expect(await svc.awaiting()).toEqual([]);
    expect((await svc.decide(r.association?.operationId as string, 'discard')).ok).toBe(false);
    expect(shape('ws-a')).toEqual(['issue #1 yt:READ-1', 'section Later']);
    expect(await projectsOf('ws-a')).toEqual(['0-1']);
  });

  it('while an import association awaits recovery, another Apply with projects onto that workspace is refused and writes nothing', async () => {
    kill = 'after-runway';
    const first = await createRunwayMarkdownApply(deps(association()))({ groups: [group(['0-2'])] });
    expect(first).toMatchObject({ ok: false, code: 'association-incomplete' });
    kill = null;
    const rows = shape('ws-a');
    const again = await createRunwayMarkdownApply(deps(association()))({
      groups: [group(['0-3'], { rows: [ticket('READ-1', 1), ticket('SYNC-1', 2), ticket('MAIL-1', 3)], destination: { rows: compared('ws-a'), append: [2] } })],
    });
    expect(again.ok).toBe(false);
    expect(shape('ws-a')).toEqual(rows);
    expect(await projectsOf('ws-a')).toEqual(['0-1']);
  });

  it('Replace with projects: the Runway becomes exactly the file, the projects are added, none removed', async () => {
    items.addIssue('ws-a', 'yt:READ-2');
    const recovery = new Map<string, unknown>();
    const d = deps(association());
    d.recovery = { read: (id) => (recovery.get(id) as never) ?? null, write: (id, rec) => void recovery.set(id, rec) };
    const rows = [ticket('SYNC-1', 1), ticket('READ-1', 2)];
    const r = await createRunwayMarkdownApply(d)({
      groups: [group(['0-2'], { rows, mode: 'replace', destination: { rows: compared('ws-a'), append: [], keep: [null, 'yt:READ-1'] } })],
    });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, workspaces: [{ replaced: true, rows: 2, projectsAdded: ['0-2'] }] });
    expect(shape('ws-a')).toEqual(['issue #1 yt:SYNC-1', 'issue #2 yt:READ-1']);
    // READ-2 left the Runway, but its project stays: an import never removes an association.
    expect(await projectsOf('ws-a')).toEqual(['0-1', '0-2']);
    expect(recovery.get('ws-a')).toMatchObject({ cause: 'replace' });
  });
});
