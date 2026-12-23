// Harness (AI-151) for an import's project association: the coordinated
// operation and its recovery (VERM-146, VERM-133). Runs over a real state
// database and a real Runway database; a crash is simulated at every step
// boundary, then the next start's settlement and Kevin's recovery choices are
// checked. Fictional values only.

import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync as DatabaseSyncCtor, type DatabaseSync } from 'node:sqlite';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WORKSPACE_SCHEMA_VERSION, workspaceProjectIds, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { CoordinatedOperations, canonicalJson, runwayParticipant, type CoordinatedFaults } from './coordinatedOperation';
import {
  IMPORT_ASSOCIATION_KILL_POINTS,
  IMPORT_ASSOCIATION_KIND,
  HELD_PROVENANCE_INVALID_VALUE,
  HELD_UNPROVEN_VALUE,
  ImportAssociation,
  OTHER_TRACKER_VALUE,
  membershipUndeterminedValue,
  describeMembershipValue,
  memberValueOf,
  membershipItemKey,
  membershipParticipant,
  planImportAssociation,
  type ImportAssociationInput,
  type ImportAssociationKillPoint,
} from './importAssociation';
import { insertProvenance, provenanceRowFor, pruneUnprovenProvenance, workspaceTracker } from './membershipProvenance';
import { OperationJournal } from './operationJournal';
import { RUNWAY_BACKUP_DIRNAME, RUNWAY_DB_FILENAME, openRunwayDb } from './runwayDb';
import { listPublishedBackups } from './stateBackup';
import { STATE_SCHEMA_VERSION, provenanceTriggerProblems, statePaths, verifyJournalChecksums } from './stateDb';
import { verifyStateBackup } from './stateRecovery';
import { StateStore } from './stateStore';
import { tempDataDir } from './stateTestFixtures';
import { WorkspaceStore, getWorkspaceIn, updateWorkspaceIn } from './workspaceStore';

const dirs: string[] = [];
const closers: (() => void)[] = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const AT = '2026-12-19T10:00:00.000Z';

function doc(id: string, folders: WorkspaceDocument['folders'], over: Record<string, unknown> = {}): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION, workspaceId: id, name: `Name ${id}`, order: 0,
    backend: { kind: 'youtrack', serverUrl: 'https://yt.example', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null }, folders, boards: {}, dismissals: {}, ...over,
  } as WorkspaceDocument;
}
const folder = (id: string, order: number, projectIds: string[]) => ({ id, name: id, order, parentId: null, projectIds });
/** The tracker every fixture workspace points at, as the participant normalises it. */
const TRACKER = workspaceTracker(doc('ws-x', []))!;
/** The item key of project `projectId` on the fixture tracker. */
const mk = (projectId: string) => membershipItemKey({ ...TRACKER, projectId });

const runwayRow = (position: number) => canonicalJson({ kind: 'issue', position, depth: 0, text: null, added_at: AT, updated_at: AT });

async function setup(opts: { kill?: ImportAssociationKillPoint } = {}) {
  const dataDir = tempDataDir();
  dirs.push(dataDir);
  let store = new StateStore({ dataDir });
  store.open();
  const runway = openRunwayDb(join(dataDir, RUNWAY_DB_FILENAME));
  closers.push(() => {
    store.close();
    runway.close();
  });
  const ws = new WorkspaceStore(store);
  // ws-a holds one project; ws-b (another workspace) holds the same project and one more.
  await ws.insertDocument(doc('ws-a', [folder('f1', 1, ['0-1']), folder('f0', 0, [])], { futureField: { kept: true } }));
  await ws.create(doc('ws-b', [folder('f1', 0, ['0-1', '0-9'])]));
  let killAt: ImportAssociationKillPoint | null = opts.kill ?? null;
  const make = (j: OperationJournal) =>
    new ImportAssociation({
      store, journal: j,
      runway: runwayParticipant(() => runway, join(dataDir, RUNWAY_BACKUP_DIRNAME)),
      now: () => new Date(AT),
      kill: (p) => {
        if (p === killAt) throw new Error(`killed at ${p}`);
      },
    });
  let journal = new OperationJournal(store);
  let assoc = make(journal);
  return {
    dataDir, runway,
    get store() {
      return store;
    },
    get journal() {
      return journal;
    },
    get assoc() {
      return assoc;
    },
    get ws() {
      return new WorkspaceStore(store);
    },
    /** The next start: the process is gone, the database reopened, interrupted operations settled. */
    async restart() {
      killAt = null;
      store.close();
      store = new StateStore({ dataDir });
      store.open();
      journal = new OperationJournal(store);
      assoc = make(journal);
      await journal.settleInterrupted();
    },
  };
}

type H = Awaited<ReturnType<typeof setup>>;

const INPUT: ImportAssociationInput = {
  workspaceId: 'ws-a',
  projectIds: ['0-2', '0-1', '0-3', '0-2'],
  runway: { description: 'import 2 Runway rows', writes: [
    { workspaceId: 'ws-a', key: 'item:yt:A-1', value: runwayRow(1) },
    { workspaceId: 'ws-a', key: 'item:yt:A-2', value: runwayRow(2) },
  ] },
  change: { file: 'runway.md', mode: 'add' },
  stagedInputSha256: 'a'.repeat(64),
};
const PROJECTS_ONLY: ImportAssociationInput = { workspaceId: 'ws-a', projectIds: ['0-2', '0-3'], change: { file: 'runway.md', mode: 'add', projectsOnly: true } };

async function projects(h: H, id = 'ws-a') {
  const r = await h.ws.get(id);
  if (!r?.ok) throw new Error(`no ${id}`);
  return workspaceProjectIds(r.workspace.document);
}
async function revision(h: H, id = 'ws-a') {
  const r = await h.ws.get(id);
  if (!r?.ok) throw new Error(`no ${id}`);
  return r.workspace.revision;
}
function runwayItems(h: H) {
  return (h.runway.prepare("SELECT item_id FROM runway_item WHERE workspace_id = 'ws-a' ORDER BY item_id").all() as { item_id: string }[]).map((r) => r.item_id);
}
function locks(h: H) {
  return h.store.requireJournal('t').prepare('SELECT workspace_id, operation_id FROM workspace_lock').all();
}
async function only(h: H) {
  const ops = (await h.journal.list()).filter((o) => o.kind === IMPORT_ASSOCIATION_KIND);
  expect(ops).toHaveLength(1);
  return ops[0];
}

const OP = '11111111-1111-4111-8111-111111111111';

/** A completed operation in the journal (an import into ws-b), so a provenance row has an operation to name. */
async function seedOperation(h: H): Promise<string> {
  const r = await h.assoc.apply({ workspaceId: 'ws-b', projectIds: ['0-7'] });
  if (!r.ok || !r.operationId) throw new Error('seed');
  return r.operationId;
}

/** A writer that ignores the workspace lock (and the write gate): straight into the stored row. */
function rawEdit(h: H, id: string, edit: (d: WorkspaceDocument) => WorkspaceDocument) {
  const db = h.store.requireJournal('t');
  const r = getWorkspaceIn(db, id);
  if (!r?.ok) throw new Error(`no ${id}`);
  updateWorkspaceIn(db, r.workspace.source, edit(r.workspace.document), AT, { expectedRevision: r.workspace.revision });
}
const removeProject = (pid: string) => (d: WorkspaceDocument) => ({ ...d, folders: d.folders.map((f) => ({ ...f, projectIds: f.projectIds.filter((x) => x !== pid) })) });
const addProject = (pid: string, folderId: string) => (d: WorkspaceDocument) => ({ ...d, folders: d.folders.map((f) => (f.id === folderId ? { ...f, projectIds: [...f.projectIds, pid] } : f)) });

function provenance(h: H, id = 'ws-a') {
  return h.store.requireJournal('t').prepare('SELECT project_id, folder_id, operation_id FROM membership_provenance WHERE workspace_id = ? ORDER BY project_id').all(id);
}

describe('plan (add-only, no duplicates)', () => {
  it('adds only projects the workspace does not hold, once each, in the order selected', () => {
    const p = planImportAssociation(doc('ws-a', [folder('f', 0, ['0-1'])]), INPUT, OP);
    expect(p.added).toEqual(['0-2', '0-3']);
    expect(p.alreadyMember).toEqual(['0-1']);
    expect(p.steps.map((s) => s.store)).toEqual(['runway', 'state']);
    expect(p.steps[1].writes).toEqual([
      { workspaceId: 'ws-a', key: mk('0-2'), value: memberValueOf(OP) },
      { workspaceId: 'ws-a', key: mk('0-3'), value: memberValueOf(OP) },
    ]);
    // The after-image names the operation: {"addedBy":<ID>,"member":true}.
    expect(JSON.parse(memberValueOf(OP))).toEqual({ addedBy: OP, member: true });
  });

  it('nothing to add and no Runway rows: no step at all', () => {
    expect(planImportAssociation(doc('ws-a', [folder('f', 0, ['0-1'])]), { workspaceId: 'ws-a', projectIds: ['0-1'] }, OP).steps).toEqual([]);
  });

  it('refuses an empty project ID', () => {
    expect(() => planImportAssociation(doc('ws-a', []), { workspaceId: 'ws-a', projectIds: [''] }, OP)).toThrow(/no ID/);
  });
});

describe('the membership participant', () => {
  it('reads absent, held-unproven, proven and cannot-be-determined; adds to the first folder by order with its provenance; removes only a proven membership', async () => {
    const h = await setup();
    const op = await seedOperation(h);
    const p = membershipParticipant(() => new Date(AT));
    const db = h.store.requireJournal('t');
    // 0-1 was held before: held, never proven to be any operation's. ws-x does not exist: cannot be determined, never absent.
    expect(p.read(db, [{ workspaceId: 'ws-a', key: mk('0-1') }, { workspaceId: 'ws-a', key: mk('0-2') }, { workspaceId: 'ws-x', key: mk('0-1') }])).toEqual([HELD_UNPROVEN_VALUE, null, membershipUndeterminedValue('workspace-missing')]);
    p.write(db, [{ workspaceId: 'ws-a', key: mk('0-2'), value: memberValueOf(op) }]);
    const r = await h.ws.get('ws-a');
    expect(r?.ok && r.workspace.document.folders.find((f) => f.id === 'f0')?.projectIds).toEqual(['0-2']);
    expect(provenance(h)).toEqual([{ project_id: '0-2', folder_id: 'f0', operation_id: op }]);
    // The row alone is no proof: that operation's journal never recorded adding 0-2 to ws-a.
    expect(p.read(db, [{ workspaceId: 'ws-a', key: mk('0-2') }])).toEqual([HELD_PROVENANCE_INVALID_VALUE]);
    expect(() => p.write(db, [{ workspaceId: 'ws-a', key: mk('0-2'), value: null }])).toThrow(/not removed/);
    // The seed operation's own membership (0-7 in ws-b) is proven, and only that one is removed.
    expect(p.read(db, [{ workspaceId: 'ws-b', key: mk('0-7') }])).toEqual([memberValueOf(op)]);
    p.write(db, [{ workspaceId: 'ws-b', key: mk('0-7'), value: null }]);
    expect((await projects(h, 'ws-b')).sort()).toEqual(['0-1', '0-9']);
    expect(provenance(h, 'ws-b')).toEqual([]);
  });

  it('a workspace with no folders gets a Projects folder', async () => {
    const h = await setup();
    const op = await seedOperation(h);
    await h.ws.create(doc('ws-c', []));
    membershipParticipant().write(h.store.requireJournal('t'), [{ workspaceId: 'ws-c', key: mk('0-5'), value: memberValueOf(op) }]);
    const r = await h.ws.get('ws-c');
    expect(r?.ok && r.workspace.document.folders).toEqual([{ id: 'folder-projects', name: 'Projects', order: 0, parentId: null, projectIds: ['0-5'] }]);
    expect(provenance(h, 'ws-c')).toEqual([{ project_id: '0-5', folder_id: 'folder-projects', operation_id: op }]);
  });

  it('refuses a key that is not a membership, a value that names no operation, and a missing workspace', async () => {
    const h = await setup();
    const db = h.store.requireJournal('t');
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: 'workspace', value: memberValueOf(OP) }])).toThrow(/Not a membership/);
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: mk('0-2'), value: '{"member":false}' }])).toThrow(/member/);
    // The pre-provenance value is refused too: a membership is never written without its operation.
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: mk('0-2'), value: HELD_UNPROVEN_VALUE }])).toThrow(/added by an operation/);
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-x', key: mk('0-2'), value: memberValueOf(OP) }])).toThrow(/no workspace ws-x/);
  });

  it('never claims a membership that already exists, and never removes one it cannot prove', async () => {
    const h = await setup();
    const op = await seedOperation(h);
    const db = h.store.requireJournal('t');
    const rev = await revision(h);
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: mk('0-1'), value: memberValueOf(op) }])).toThrow(/not recorded as added.*not proven/);
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: mk('0-1'), value: null }])).toThrow(/not removed.*not proven/);
    expect(await projects(h)).toEqual(['0-1']);
    expect(await revision(h)).toBe(rev);
    expect(provenance(h)).toEqual([]);
  });

  it('a membership and its provenance are written in one transaction: a failed provenance write leaves neither', async () => {
    const h = await setup();
    const rev = await revision(h);
    // An operation that is not in the journal: the provenance row's reference fails after the document update.
    await expect(
      h.journal._write('test', (db: DatabaseSync) => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: mk('0-2'), value: memberValueOf(OP) }])),
    ).rejects.toThrow();
    expect(await projects(h)).toEqual(['0-1']);
    expect(await revision(h)).toBe(rev);
    expect(provenance(h)).toEqual([]);
  });

  it('an invalid workspace record cannot be determined, never absent', async () => {
    const h = await setup();
    h.store.requireJournal('t').prepare("UPDATE workspace SET document = '{\"schema\":999}' WHERE id = 'ws-a'").run();
    expect(membershipParticipant().read(h.store.requireJournal('t'), [{ workspaceId: 'ws-a', key: mk('0-1') }, { workspaceId: 'ws-a', key: mk('0-2') }])).toEqual([membershipUndeterminedValue('workspace-invalid'), membershipUndeterminedValue('workspace-invalid')]);
  });
});

describe('provenance follows every change to its membership (schema triggers)', () => {
  it('records only the memberships an import added; existing ones and other workspaces get none', async () => {
    const h = await setup();
    const r = await h.assoc.apply(PROJECTS_ONLY);
    if (!r.ok || !r.operationId) throw new Error('apply');
    expect(provenance(h)).toEqual([
      { project_id: '0-2', folder_id: 'f0', operation_id: r.operationId },
      { project_id: '0-3', folder_id: 'f0', operation_id: r.operationId },
    ]);
    expect(provenance(h, 'ws-b')).toEqual([]);
    expect(verifyJournalChecksums(h.store.requireJournal('t'))).toEqual([]);
  });

  it('an unrelated edit keeps it; a move, a removal and re-addition, or a duplicate placement deletes it; so does deleting the workspace', async () => {
    const h = await setup();
    const r = await h.assoc.apply({ workspaceId: 'ws-a', projectIds: ['0-2', '0-3', '0-4', '0-5'] });
    if (!r.ok) throw new Error('apply');
    rawEdit(h, 'ws-a', (d) => ({ ...d, name: 'Renamed' }));
    rawEdit(h, 'ws-a', addProject('0-8', 'f1'));
    expect(provenance(h).map((x) => (x as { project_id: string }).project_id)).toEqual(['0-2', '0-3', '0-4', '0-5']);
    rawEdit(h, 'ws-a', (d) => addProject('0-2', 'f1')(removeProject('0-2')(d))); // moved
    rawEdit(h, 'ws-a', removeProject('0-3'));
    rawEdit(h, 'ws-a', addProject('0-3', 'f0')); // removed, then re-added where it was
    // Held twice: the validator refuses that, so only a raw write can do it.
    const db = h.store.requireJournal('t');
    const stored = JSON.parse((db.prepare("SELECT document FROM workspace WHERE id = 'ws-a'").get() as { document: string }).document) as WorkspaceDocument;
    db.prepare("UPDATE workspace SET document = ? WHERE id = 'ws-a'").run(JSON.stringify(addProject('0-4', 'f1')(stored)));
    expect(provenance(h).map((x) => (x as { project_id: string }).project_id)).toEqual(['0-5']);
    h.store.requireJournal('t').prepare("DELETE FROM workspace WHERE id = 'ws-a'").run();
    expect(provenance(h)).toEqual([]);
  });

  it('a workspace row replaced wholesale (INSERT OR REPLACE) keeps no provenance, even where it still matches', async () => {
    const h = await setup();
    const r = await h.assoc.apply({ workspaceId: 'ws-a', projectIds: ['0-2', '0-3'] });
    if (!r.ok) throw new Error('apply');
    const db = h.store.requireJournal('t');
    const row = db.prepare("SELECT * FROM workspace WHERE id = 'ws-a'").get() as Record<string, string | number>;
    const d = JSON.parse(String(row.document)) as WorkspaceDocument;
    const replaced = { ...d, folders: d.folders.map((f) => (f.id === 'f0' ? { ...f, projectIds: ['0-2'] } : f)) };
    db.prepare('INSERT OR REPLACE INTO workspace (id, document, revision, state, origin_operation_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'ws-a', JSON.stringify(replaced), Number(row.revision) + 1, String(row.state), null, AT,
    );
    expect(provenance(h)).toEqual([]);
  });
});

describe('apply', () => {
  it('adds the Runway rows and the new projects, completes, and releases the lock; other workspaces untouched', async () => {
    const h = await setup();
    const beforeB = await h.ws.get('ws-b');
    const r = await h.assoc.apply(INPUT);
    expect(r).toMatchObject({ ok: true, added: ['0-2', '0-3'], alreadyMember: ['0-1'] });
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
    expect(runwayItems(h)).toEqual(['yt:A-1', 'yt:A-2']);
    expect(locks(h)).toEqual([]);
    expect((await only(h)).status).toBe('completed');
    expect(await h.ws.get('ws-b')).toEqual(beforeB);
    // Unknown fields of the stored document are kept.
    const stored = h.store.requireJournal('t').prepare("SELECT document FROM workspace WHERE id = 'ws-a'").get() as { document: string };
    expect(JSON.parse(stored.document).futureField).toEqual({ kept: true });
  });

  it('a projects-only import is one state step; a repeat changes nothing and records no operation', async () => {
    const h = await setup();
    const first = await h.assoc.apply(PROJECTS_ONLY);
    expect(first.ok).toBe(true);
    const rev = await revision(h);
    const again = await h.assoc.apply(PROJECTS_ONLY);
    expect(again).toEqual({ ok: true, operationId: null, added: [], alreadyMember: ['0-2', '0-3'] });
    expect(await revision(h)).toBe(rev);
    expect((await h.journal.list()).filter((o) => o.kind === IMPORT_ASSOCIATION_KIND)).toHaveLength(1);
  });

  it('gives every operation its own ID', async () => {
    const h = await setup();
    const a = await h.assoc.apply({ workspaceId: 'ws-a', projectIds: ['0-2'] });
    const b = await h.assoc.apply({ workspaceId: 'ws-a', projectIds: ['0-3'] });
    expect(a.ok && b.ok && a.operationId && b.operationId && a.operationId !== b.operationId).toBe(true);
  });

  it('a workspace that is not on this computer: refused, nothing recorded', async () => {
    const h = await setup();
    expect(await h.assoc.apply({ workspaceId: 'ws-x', projectIds: ['0-2'] })).toMatchObject({ ok: false, message: expect.stringMatching(/no workspace ws-x/) });
    expect(await h.journal.list()).toEqual([]);
  });

  it('a workspace locked by another operation: refused before anything is written', async () => {
    const h = await setup({ kill: 'after-runway' });
    const first = await h.assoc.apply(INPUT);
    expect(first.ok).toBe(false);
    const rev = await revision(h);
    const second = await h.assoc.apply({ workspaceId: 'ws-a', projectIds: ['0-7'] });
    expect(second.ok).toBe(false);
    expect(await revision(h)).toBe(rev);
    expect(await projects(h)).not.toContain('0-7');
  });
});

describe('a crash at every step boundary, then the next start', () => {
  it('covers every kill point', () => {
    expect([...IMPORT_ASSOCIATION_KILL_POINTS].sort()).toEqual(['after-membership', 'after-runway', 'before-membership', 'before-runway']);
  });

  for (const point of IMPORT_ASSOCIATION_KILL_POINTS) {
    it(`${point}: intent and lock were durable before the step; the result is old, new or a recoverable state, never reported complete`, async () => {
      const h = await setup({ kill: point });
      const r = await h.assoc.apply(INPUT);
      expect(r.ok).toBe(false);
      await h.restart();
      const op = await only(h);
      const intent = (typeof op.intent === 'string' ? JSON.parse(op.intent) : op.intent) as { workspaces: string[]; change: { change: { added: string[] } } };
      expect(intent.workspaces).toEqual(['ws-a']);
      expect(intent.change.change.added).toEqual(['0-2', '0-3']);
      const ps = (await projects(h)).sort();
      const rows = runwayItems(h);
      if (point === 'before-runway') {
        // Nothing applied, but the step had started: the journal cannot call
        // that "did not run" from its records, so it is a recoverable state
        // with the old values and the lock kept, never a guessed failure.
        expect(op.status).toBe('applied-unverified');
        expect(ps).toEqual(['0-1']);
        expect(rows).toEqual([]);
        expect(locks(h)).toHaveLength(1);
        const [ins] = await h.assoc.awaiting();
        expect(ins).toMatchObject({ operationId: op.operationId, conflicts: [], options: { discard: { offered: true } } });
        expect(ins.steps.map((x: { applied: boolean | null }) => x.applied)).toEqual([false, false]);
      } else if (point === 'after-membership') {
        // Every write confirmed by its own evidence: the new state, completed, the lock released.
        expect(op.status).toBe('completed');
        expect(ps).toEqual(['0-1', '0-2', '0-3']);
        expect(rows).toEqual(['yt:A-1', 'yt:A-2']);
        expect(locks(h)).toEqual([]);
        expect(await h.assoc.awaiting()).toEqual([]);
      } else {
        // Part applied: kept for Kevin's decision, the workspace locked.
        // (Complete is offered only when the staged import file is presented again, see below.)
        expect(op.status).toBe('applied-unverified');
        expect(locks(h)).toHaveLength(1);
        expect(rows).toEqual(['yt:A-1', 'yt:A-2']);
        expect(ps).toEqual(['0-1']);
        const [ins] = await h.assoc.awaiting();
        expect(ins).toMatchObject({ operationId: op.operationId, conflicts: [], options: { complete: { offered: false }, discard: { offered: true }, leaveUnresolved: { offered: true } } });
      }
    });
  }

  for (const point of ['before-runway', 'after-runway', 'before-membership'] as const) {
    it(`${point}: Complete applies only what is missing and releases the lock`, async () => {
      const h = await setup({ kill: point });
      await h.assoc.apply(INPUT);
      await h.restart();
      const op = await only(h);
      const rev = await revision(h);
      expect(await h.assoc.decide(op.operationId, 'complete', { stagedInputSha256: INPUT.stagedInputSha256 })).toEqual({ ok: true, status: 'completed' });
      expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
      expect(runwayItems(h)).toEqual(['yt:A-1', 'yt:A-2']);
      expect(locks(h)).toEqual([]);
      // Idempotent: memberships already in place are not written again.
      expect(await revision(h)).toBe(rev + 1);
      // A second decision finds nothing to recover and changes nothing.
      expect((await h.assoc.decide(op.operationId, 'complete', { stagedInputSha256: INPUT.stagedInputSha256 })).ok).toBe(false);
      expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
    });

    it(`${point}: Discard removes only this operation's memberships and Runway rows`, async () => {
      const h = await setup({ kill: point });
      const beforeB = await h.ws.get('ws-b');
      await h.assoc.apply(INPUT);
      await h.restart();
      const op = await only(h);
      expect(await h.assoc.decide(op.operationId, 'discard')).toEqual({ ok: true, status: 'failed' });
      // 0-1 was already held: it is not this operation's, so it stays.
      expect(await projects(h)).toEqual(['0-1']);
      expect(runwayItems(h)).toEqual([]);
      expect(locks(h)).toEqual([]);
      expect(await h.ws.get('ws-b')).toEqual(beforeB);
    });
  }

  it('Complete is not offered once the staged import file has changed; Discard still is', async () => {
    const h = await setup({ kill: 'after-runway' });
    await h.assoc.apply(INPUT);
    await h.restart();
    const op = await only(h);
    const r = await h.assoc.decide(op.operationId, 'complete', { stagedInputSha256: 'b'.repeat(64) });
    expect(r).toMatchObject({ ok: false });
    expect(await projects(h)).toEqual(['0-1']);
    expect((await h.assoc.decide(op.operationId, 'discard')).ok).toBe(true);
  });

  it('an item changed by something else is reported as a conflict; Discard and Complete move nothing', async () => {
    const h = await setup({ kill: 'after-runway' });
    await h.assoc.apply(INPUT);
    await h.restart();
    const op = await only(h);
    // A writer that ignored the lock moved an imported Runway row.
    h.runway.prepare("UPDATE runway_item SET position = 9 WHERE workspace_id = 'ws-a' AND item_id = 'yt:A-1'").run();
    const [ins] = await h.assoc.awaiting();
    expect(ins.conflicts).toEqual([expect.objectContaining({ store: 'runway', workspaceId: 'ws-a', key: 'item:yt:A-1' })]);
    expect(ins.options.discard.offered).toBe(false);
    const rev = await revision(h);
    expect(await h.assoc.decide(op.operationId, 'discard')).toMatchObject({ ok: false });
    expect(await h.assoc.decide(op.operationId, 'complete', { stagedInputSha256: INPUT.stagedInputSha256 })).toMatchObject({ ok: false });
    expect(await revision(h)).toBe(rev);
    expect(await projects(h)).toEqual(['0-1']);
    expect(runwayItems(h)).toEqual(['yt:A-1', 'yt:A-2']);
    expect(locks(h)).toHaveLength(1);
  });

  it('Leave unresolved keeps the lock and what applied, and records a finding; Discard still works later', async () => {
    const h = await setup({ kill: 'after-runway' });
    await h.assoc.apply(INPUT);
    await h.restart();
    const op = await only(h);
    expect(await h.assoc.decide(op.operationId, 'leave')).toEqual({ ok: true, status: 'unresolved' });
    expect(locks(h)).toHaveLength(1);
    expect(runwayItems(h)).toEqual(['yt:A-1', 'yt:A-2']);
    const finding = h.store.requireJournal('t').prepare('SELECT check_id FROM finding WHERE subject = ?').get(op.operationId);
    expect(finding).toEqual({ check_id: 'coordinated-operation' });
    expect(await h.assoc.decide(op.operationId, 'discard')).toEqual({ ok: true, status: 'failed' });
    expect(runwayItems(h)).toEqual([]);
    expect(locks(h)).toEqual([]);
  });

  it('while an import association awaits a decision, another write to its workspace is refused', async () => {
    const h = await setup({ kill: 'after-runway' });
    await h.assoc.apply(INPUT);
    await h.restart();
    const r = await h.ws.get('ws-a');
    if (!r?.ok) throw new Error('ws-a');
    await expect(h.ws.update(r.workspace.source, { ...r.workspace.document, name: 'Renamed' }, { expectedRevision: r.workspace.revision })).rejects.toThrow();
    expect(await h.assoc.apply({ workspaceId: 'ws-a', projectIds: ['0-7'] })).toMatchObject({ ok: false });
    expect(await projects(h)).toEqual(['0-1']);
  });

  it('decide refuses an operation of another kind', async () => {
    const h = await setup();
    expect(await h.assoc.decide('00000000-0000-4000-8000-000000000000', 'discard')).toMatchObject({ ok: false });
  });
});

// ─── Recovery of applied memberships (VERM-146 provenance correction) ──────

/** A coordinator over ws-a's stores, with optional fault injection (a throw is a crash). */
function coordinatorOf(h: H, faults?: CoordinatedFaults) {
  return new CoordinatedOperations(
    h.journal,
    h.store,
    { state: membershipParticipant(() => new Date(AT)), runway: runwayParticipant(() => h.runway, join(h.dataDir, RUNWAY_BACKUP_DIRNAME)) },
    { writeGateEnforced: true, faults },
  );
}

/**
 * An import association whose membership step applied and whose Runway step
 * did not, after the next start. In the import itself the membership step is
 * last, so this state arises from an interrupted Complete (covered below);
 * here the membership step goes first so the state is built directly.
 */
async function interruptedAfterMemberships(h: H, projectIds = ['0-2', '0-3']): Promise<string> {
  const operationId = randomUUID();
  const coord = coordinatorOf(h, {
    'before-apply': ({ stepNo }) => {
      if (stepNo === 2) throw new Error('killed before the Runway step');
    },
  });
  const handle = await coord.begin({
    operationId,
    kind: IMPORT_ASSOCIATION_KIND,
    workspaceIds: ['ws-a'],
    change: { import: { file: 'runway.md' }, added: projectIds, alreadyMember: [] },
    steps: [
      { store: 'state', description: `add ${projectIds.length} project(s)`, writes: projectIds.map((id) => ({ workspaceId: 'ws-a', key: mk(id), value: memberValueOf(operationId) })) },
      { store: 'runway', description: 'import 2 Runway rows', writes: INPUT.runway!.writes },
    ],
  });
  await handle.run().catch(() => undefined);
  await h.restart();
  return operationId;
}

describe('Discard of applied memberships removes only what provenance proves', () => {
  it('removes exactly the operation\'s unchanged memberships; pre-existing and independently added ones stay; a repeat changes nothing', async () => {
    const h = await setup();
    const op = await interruptedAfterMemberships(h);
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
    expect(provenance(h)).toEqual([
      { project_id: '0-2', folder_id: 'f0', operation_id: op },
      { project_id: '0-3', folder_id: 'f0', operation_id: op },
    ]);
    const beforeB = await h.ws.get('ws-b');
    // Something that ignores the lock adds another project meanwhile: it is not an item of the operation.
    rawEdit(h, 'ws-a', addProject('0-8', 'f1'));
    expect(await h.assoc.decide(op, 'discard')).toEqual({ ok: true, status: 'failed' });
    expect((await projects(h)).sort()).toEqual(['0-1', '0-8']);
    expect(provenance(h)).toEqual([]);
    expect(locks(h)).toEqual([]);
    expect(await h.ws.get('ws-b')).toEqual(beforeB);
    const rev = await revision(h);
    expect((await h.assoc.decide(op, 'discard')).ok).toBe(false);
    expect(await revision(h)).toBe(rev);
    expect((await projects(h)).sort()).toEqual(['0-1', '0-8']);
  });

  it('a membership removed and re-added during the unresolved operation is not the operation\'s: Discard refuses, reports it, and changes nothing', async () => {
    const h = await setup();
    const op = await interruptedAfterMemberships(h);
    rawEdit(h, 'ws-a', removeProject('0-2'));
    rawEdit(h, 'ws-a', addProject('0-2', 'f0'));
    const rev = await revision(h);
    const [ins] = await h.assoc.awaiting();
    expect(ins.conflicts).toEqual([expect.objectContaining({ store: 'state', workspaceId: 'ws-a', key: mk('0-2') })]);
    expect(ins.options.discard.offered).toBe(false);
    const r = await h.assoc.decide(op, 'discard');
    expect(r).toMatchObject({ ok: false, conflicts: [{ workspaceId: 'ws-a', key: mk('0-2'), projectId: '0-2', detail: expect.stringMatching(/not proven to be this operation's/) }] });
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
    expect(await revision(h)).toBe(rev);
    expect(locks(h)).toHaveLength(1);
    // Still recoverable: it can be left unresolved, and it is still awaiting a decision.
    expect(await h.assoc.decide(op, 'leave')).toEqual({ ok: true, status: 'unresolved' });
    expect((await h.assoc.awaiting()).map((i) => i.operationId)).toEqual([op]);
  });

  it('a membership moved to another folder during the unresolved operation is kept, and reported', async () => {
    const h = await setup();
    const op = await interruptedAfterMemberships(h);
    rawEdit(h, 'ws-a', (d) => addProject('0-3', 'f1')(removeProject('0-3')(d)));
    const r = await h.assoc.decide(op, 'discard');
    expect(r).toMatchObject({ ok: false, conflicts: [expect.objectContaining({ projectId: '0-3' })] });
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
  });

  it('missing provenance is not proof: the membership is kept and reported', async () => {
    const h = await setup();
    const op = await interruptedAfterMemberships(h);
    h.store.requireJournal('t').prepare("DELETE FROM membership_provenance WHERE project_id = '0-2'").run();
    const r = await h.assoc.decide(op, 'discard');
    expect(r).toMatchObject({ ok: false, conflicts: [expect.objectContaining({ projectId: '0-2', detail: expect.stringMatching(/not proven/) })] });
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
  });

  it('provenance that fails its checksum, or names another operation, is not proof: kept and reported', async () => {
    const h = await setup();
    const op = await interruptedAfterMemberships(h);
    const db = h.store.requireJournal('t');
    db.prepare("UPDATE membership_provenance SET recorded_at = '2000-01-01T00:00:00.000Z' WHERE project_id = '0-2'").run();
    expect(membershipParticipant().read(db, [{ workspaceId: 'ws-a', key: mk('0-2') }])).toEqual([HELD_PROVENANCE_INVALID_VALUE]);
    expect(verifyJournalChecksums(db)).toEqual([{ table: 'membership_provenance', key: 'ws-a/0-2' }]);
    const r = await h.assoc.decide(op, 'discard');
    expect(r).toMatchObject({ ok: false, conflicts: [expect.objectContaining({ projectId: '0-2', detail: expect.stringMatching(/checksum/) })] });
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
    // A valid row for another operation proves that operation's membership, not this one's.
    const other = await seedOperation(h);
    db.prepare("DELETE FROM membership_provenance WHERE project_id = '0-2'").run();
    insertProvenance(db, provenanceRowFor('ws-a', { ...TRACKER, projectId: '0-2' }, 'f0', other, AT));
    expect((await h.assoc.decide(op, 'discard')).ok).toBe(false);
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
  });

  it('a missing or invalid workspace record is not proof of absence: nothing is removed, and once it is valid again its memberships are still unproven', async () => {
    const h = await setup();
    const op = await interruptedAfterMemberships(h);
    const db = h.store.requireJournal('t');
    const good = (db.prepare("SELECT document FROM workspace WHERE id = 'ws-a'").get() as { document: string }).document;
    db.prepare("UPDATE workspace SET document = '{\"schema\":999}' WHERE id = 'ws-a'").run();
    const invalid = await h.assoc.decide(op, 'discard');
    expect(invalid).toMatchObject({ ok: false, conflicts: expect.arrayContaining([expect.objectContaining({ detail: expect.stringMatching(/cannot be determined: the workspace is not valid/) })]) });
    db.prepare("UPDATE workspace SET document = ? WHERE id = 'ws-a'").run(good);
    // The invalid document took the provenance with it: the restored memberships are kept.
    expect(provenance(h)).toEqual([]);
    expect((await h.assoc.decide(op, 'discard')).ok).toBe(false);
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
    expect(locks(h)).toHaveLength(1);
  });

  it('an interrupted Discard is continued at the next start, and a repeat changes nothing', async () => {
    const h = await setup();
    const op = await interruptedAfterMemberships(h);
    const crashing = coordinatorOf(h, {
      'recovery-after-apply': ({ stepNo }) => {
        if (stepNo === 1) throw new Error('killed after the membership step of Discard');
      },
    });
    await expect(crashing.recover(op, 'discard')).rejects.toThrow(/killed/);
    expect(await projects(h)).toEqual(['0-1']);
    await h.restart();
    expect(await h.assoc.decide(op, 'discard')).toEqual({ ok: true, status: 'failed' });
    expect(await projects(h)).toEqual(['0-1']);
    expect(provenance(h)).toEqual([]);
    expect(locks(h)).toEqual([]);
    const rev = await revision(h);
    expect((await h.assoc.decide(op, 'discard')).ok).toBe(false);
    expect(await revision(h)).toBe(rev);
  });

  it('an interrupted Complete records the provenance with the membership; a Discard chosen afterwards removes exactly those', async () => {
    const h = await setup({ kill: 'before-membership' });
    await h.assoc.apply(INPUT);
    await h.restart();
    const op = (await only(h)).operationId;
    const crashing = coordinatorOf(h, {
      'recovery-after-apply': ({ stepNo }) => {
        if (stepNo === 2) throw new Error('killed after the membership step of Complete');
      },
    });
    await expect(crashing.recover(op, 'complete', { stagedInputSha256: INPUT.stagedInputSha256 })).rejects.toThrow(/killed/);
    await h.restart();
    expect(provenance(h)).toEqual([
      { project_id: '0-2', folder_id: 'f0', operation_id: op },
      { project_id: '0-3', folder_id: 'f0', operation_id: op },
    ]);
    expect(await h.assoc.decide(op, 'discard')).toEqual({ ok: true, status: 'failed' });
    expect(await projects(h)).toEqual(['0-1']);
    expect(runwayItems(h)).toEqual([]);
    expect(locks(h)).toEqual([]);
  });
});

describe('state schema v4 to v5 (VERM-146)', () => {
  const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

  it('migrates after a verified pre-migration backup, attributing no existing membership to any operation; the new build then records provenance', async () => {
    const dataDir = tempDataDir();
    dirs.push(dataDir);
    const v4 = new StateStore({ dataDir, currentVersion: 4 });
    v4.open();
    await new WorkspaceStore(v4).create(doc('ws-a', [folder('f0', 0, ['0-1', '0-2'])]));
    const docBefore = (v4.requireJournal('t').prepare("SELECT document FROM workspace WHERE id = 'ws-a'").get() as { document: string }).document;
    v4.close();
    const v5 = new StateStore({ dataDir });
    closers.push(() => v5.close());
    v5.open();
    const db = v5.requireJournal('t');
    expect(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(5);
    expect(STATE_SCHEMA_VERSION).toBe(5);
    expect((v5.status() as { migratedFrom?: { version: number } }).migratedFrom?.version).toBe(4);
    expect(listPublishedBackups(statePaths(dataDir).backups).map((b) => b.kind)).toEqual(['pre-migration']);
    expect(db.prepare('SELECT count(*) AS n FROM membership_provenance').get()).toEqual({ n: 0 });
    expect((db.prepare("SELECT document FROM workspace WHERE id = 'ws-a'").get() as { document: string }).document).toBe(docBefore);
    expect(membershipParticipant().read(db, [{ workspaceId: 'ws-a', key: mk('0-1') }, { workspaceId: 'ws-a', key: mk('0-2') }])).toEqual([HELD_UNPROVEN_VALUE, HELD_UNPROVEN_VALUE]);
    const triggers = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    expect(triggers).toEqual(['membership_provenance_on_workspace_delete', 'membership_provenance_on_workspace_insert', 'membership_provenance_on_workspace_update']);
  });

  it('an older (v4) build refuses the v5 database and leaves it untouched', async () => {
    const dataDir = tempDataDir();
    dirs.push(dataDir);
    const v5 = new StateStore({ dataDir });
    v5.open();
    await new WorkspaceStore(v5).create(doc('ws-a', [folder('f0', 0, ['0-1'])]));
    v5.close();
    const path = statePaths(dataDir).db;
    const before = sha(path);
    const older = new StateStore({ dataDir, currentVersion: 4 });
    closers.push(() => older.close());
    expect(older.open()).toMatchObject({ state: 'unavailable', cause: 'newer-schema' });
    expect(sha(path)).toBe(before);
  });
});

// ─── VERM-146 review corrections: tracker identity ──────────────────────────

const OTHER_SERVER = 'https://other-yt.example';
const onServer = (serverUrl: string) => (d: WorkspaceDocument) => ({ ...d, backend: { ...d.backend, serverUrl } }) as WorkspaceDocument;
const onJira = (d: WorkspaceDocument) => ({ ...d, backend: { kind: 'jira', siteUrl: 'https://yt.example', credentialRef: 'jira-1' } }) as unknown as WorkspaceDocument;

describe('membership provenance is bound to the tracker (VERM-146 review)', () => {
  it('the item key names the tracker: the same project ID on two servers is two memberships', () => {
    const a = membershipItemKey({ ...TRACKER, projectId: '0-2' });
    const b = membershipItemKey({ trackerKind: 'youtrack', server: OTHER_SERVER, projectId: '0-2' });
    const c = membershipItemKey({ trackerKind: 'jira', server: TRACKER.server, projectId: '0-2' });
    expect(new Set([a, b, c]).size).toBe(3);
    const p = planImportAssociation(doc('ws-a', [folder('f', 0, [])], { backend: { kind: 'youtrack', serverUrl: OTHER_SERVER, credentialRef: 'youtrack-1' } }), PROJECTS_ONLY, OP);
    expect(p.steps[0].writes.map((w) => w.key)).toEqual([
      membershipItemKey({ trackerKind: 'youtrack', server: OTHER_SERVER, projectId: '0-2' }),
      membershipItemKey({ trackerKind: 'youtrack', server: OTHER_SERVER, projectId: '0-3' }),
    ]);
  });

  it('a server change with identical project and folder IDs deletes the provenance; Discard and Complete both refuse, nothing changes', async () => {
    const h = await setup();
    const op = await interruptedAfterMemberships(h);
    rawEdit(h, 'ws-a', onServer(OTHER_SERVER));
    // Same folder, same project IDs, another tracker: not the operation's memberships.
    expect(provenance(h)).toEqual([]);
    const db = h.store.requireJournal('t');
    expect(membershipParticipant().read(db, [{ workspaceId: 'ws-a', key: mk('0-2') }])).toEqual([OTHER_TRACKER_VALUE]);
    const rev = await revision(h);
    for (const action of ['discard', 'complete'] as const) {
      const r = await h.assoc.decide(op, action, { stagedInputSha256: INPUT.stagedInputSha256 });
      expect(r).toMatchObject({ ok: false, conflicts: expect.arrayContaining([expect.objectContaining({ projectId: '0-2', tracker: { kind: 'youtrack', server: TRACKER.server }, detail: expect.stringMatching(/another tracker/) })]) });
    }
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
    expect(await revision(h)).toBe(rev);
    expect(locks(h)).toHaveLength(1);
    // Pointing back at the original server does not bring the proof back: the memberships stay, unproven.
    rawEdit(h, 'ws-a', onServer('https://yt.example'));
    expect(membershipParticipant().read(db, [{ workspaceId: 'ws-a', key: mk('0-2') }])).toEqual([HELD_UNPROVEN_VALUE]);
    expect((await h.assoc.decide(op, 'discard')).ok).toBe(false);
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
  });

  it('a tracker kind change (YouTrack to Jira at the same URL) deletes the provenance too', async () => {
    const h = await setup();
    await interruptedAfterMemberships(h);
    // The validator would refuse YouTrack project IDs on Jira, so only a raw write can do it.
    const db = h.store.requireJournal('t');
    const stored = JSON.parse((db.prepare("SELECT document FROM workspace WHERE id = 'ws-a'").get() as { document: string }).document) as WorkspaceDocument;
    db.prepare("UPDATE workspace SET document = ? WHERE id = 'ws-a'").run(JSON.stringify(onJira(stored)));
    expect(provenance(h)).toEqual([]);
  });

  it('Complete never adds the original project to a workspace now on another tracker', async () => {
    const h = await setup({ kill: 'before-membership' });
    await h.assoc.apply(INPUT);
    await h.restart();
    const op = (await only(h)).operationId;
    rawEdit(h, 'ws-a', onServer(OTHER_SERVER));
    const rev = await revision(h);
    const r = await h.assoc.decide(op, 'complete', { stagedInputSha256: INPUT.stagedInputSha256 });
    expect(r).toMatchObject({ ok: false, conflicts: expect.arrayContaining([expect.objectContaining({ projectId: '0-2', detail: expect.stringMatching(/another tracker/) })]) });
    expect(await projects(h)).toEqual(['0-1']);
    expect(await revision(h)).toBe(rev);
    expect(provenance(h)).toEqual([]);
  });

  it('a provenance row naming another tracker is not proof, even with a valid checksum', async () => {
    const h = await setup();
    const op = await interruptedAfterMemberships(h);
    const db = h.store.requireJournal('t');
    db.prepare("DELETE FROM membership_provenance WHERE project_id = '0-2'").run();
    insertProvenance(db, provenanceRowFor('ws-a', { trackerKind: 'youtrack', server: OTHER_SERVER, projectId: '0-2' }, 'f0', op, AT));
    expect(verifyJournalChecksums(db)).toEqual([]);
    expect(membershipParticipant().read(db, [{ workspaceId: 'ws-a', key: mk('0-2') }])).toEqual([HELD_PROVENANCE_INVALID_VALUE]);
    expect((await h.assoc.decide(op, 'discard')).ok).toBe(false);
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
  });

  it('a workspace on another server holding the same project and folder IDs is never touched by Discard', async () => {
    const h = await setup();
    await h.ws.create(doc('ws-c', [folder('f0', 0, ['0-2', '0-3'])], { backend: { kind: 'youtrack', serverUrl: OTHER_SERVER, credentialRef: 'youtrack-1' } }));
    const beforeC = await h.ws.get('ws-c');
    const op = await interruptedAfterMemberships(h);
    expect(await h.assoc.decide(op, 'discard')).toEqual({ ok: true, status: 'failed' });
    expect(await projects(h)).toEqual(['0-1']);
    expect(await h.ws.get('ws-c')).toEqual(beforeC);
  });

  it('an unrelated edit (a rename, another project, a credential reference) keeps the proof: Discard then removes exactly the operation\'s memberships', async () => {
    const h = await setup();
    const op = await interruptedAfterMemberships(h);
    rawEdit(h, 'ws-a', (d) => ({ ...d, name: 'Renamed' }));
    rawEdit(h, 'ws-a', addProject('0-8', 'f1'));
    rawEdit(h, 'ws-a', (d) => ({ ...d, backend: { ...d.backend, credentialRef: 'youtrack-2' } }) as WorkspaceDocument);
    expect(provenance(h)).toHaveLength(2);
    expect(await h.assoc.decide(op, 'discard')).toEqual({ ok: true, status: 'failed' });
    expect((await projects(h)).sort()).toEqual(['0-1', '0-8']);
  });

  it('INSERT OR REPLACE of the workspace row leaves no provenance, so Discard keeps every membership', async () => {
    const h = await setup();
    const op = await interruptedAfterMemberships(h);
    const db = h.store.requireJournal('t');
    const row = db.prepare("SELECT * FROM workspace WHERE id = 'ws-a'").get() as Record<string, string | number>;
    db.prepare('INSERT OR REPLACE INTO workspace (id, document, revision, state, origin_operation_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'ws-a', String(row.document), Number(row.revision) + 1, String(row.state), null, AT,
    );
    expect(provenance(h)).toEqual([]);
    expect((await h.assoc.decide(op, 'discard')).ok).toBe(false);
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
  });

  it('a membership whose tracker cannot be determined is never taken as absent', () => {
    expect(describeMembershipValue(membershipUndeterminedValue('tracker-unusable'))).toMatch(/cannot be determined: .*server URL is not usable/);
    expect(describeMembershipValue(membershipUndeterminedValue('workspace-missing'))).toMatch(/cannot be determined: the workspace is not present/);
    expect(() => planImportAssociation(doc('ws-a', [], { backend: { kind: 'youtrack', serverUrl: 'not a url', credentialRef: 'youtrack-1' } }), PROJECTS_ONLY, OP)).toThrow(/cannot be determined/);
  });

  it('memberValueOf is the canonical JSON the coordinator compares', () => {
    expect(memberValueOf(OP)).toBe(canonicalJson({ member: true, addedBy: OP }));
  });
});

// ─── VERM-146 review corrections: provenance through validation, restore and salvage ─

/** Writes to the closed database file directly, bypassing the store. */
function rawFile(h: H, sql: string, ...params: (string | number | null)[]) {
  const db = new DatabaseSyncCtor(statePaths(h.dataDir).db);
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}
/** Rewrites one workspace's stored document in the closed database file, bypassing the store and its lock. */
function rawDocument(h: H, id: string, change: (d: WorkspaceDocument) => void) {
  const db = new DatabaseSyncCtor(statePaths(h.dataDir).db);
  try {
    const d = JSON.parse((db.prepare('SELECT document FROM workspace WHERE id = ?').get(id) as { document: string }).document) as WorkspaceDocument;
    change(d);
    db.prepare('UPDATE workspace SET document = ? WHERE id = ?').run(JSON.stringify(d), id);
  } finally {
    db.close();
  }
}
const setServerSql = (server: string) => `UPDATE workspace SET document = json_set(document, '$.backend.serverUrl', '${server}') WHERE id = ?`;

describe('provenance integrity through validation, restore and salvage (VERM-146 review)', () => {
  it('a v5 database whose provenance trigger is missing or altered is not opened; a backup without it is not restorable', async () => {
    for (const change of [
      'DROP TRIGGER membership_provenance_on_workspace_update',
      "DROP TRIGGER membership_provenance_on_workspace_insert; CREATE TRIGGER membership_provenance_on_workspace_insert AFTER INSERT ON workspace BEGIN SELECT 1; END",
    ]) {
      const h = await setup();
      const backup = await h.store.backupNow('daily');
      h.store.close();
      const db = new DatabaseSyncCtor(statePaths(h.dataDir).db);
      db.exec(change);
      db.close();
      h.store.open();
      expect(h.store.status()).toMatchObject({ state: 'damaged', cause: 'incomplete-schema', detail: expect.stringMatching(/membership provenance cannot be trusted: trigger membership_provenance_on_workspace_(update is missing|insert is not the one)/) });
      expect(verifyStateBackup(backup.path)).toMatchObject({ ok: true });
      const copy = `${backup.path}.altered`;
      copyFileSync(backup.path, copy);
      const b = new DatabaseSyncCtor(copy);
      b.exec(change);
      b.close();
      expect(verifyStateBackup(copy)).toMatchObject({ ok: false, problem: expect.stringMatching(/membership provenance cannot be trusted/) });
    }
  });

  it('salvage from a source with verifiable triggers keeps only provenance it can verify, and reports what it rejected and what it could not verify', async () => {
    const h = await setup();
    const op = await interruptedAfterMemberships(h); // ws-a: 0-2 and 0-3, proven
    const seed = await seedOperation(h); // ws-b: 0-7, proven
    await h.ws.create(doc('ws-c', [folder('f0', 0, [])]));
    await h.ws.create(doc('ws-d', [folder('f0', 0, [])]));
    for (const [ws, pid] of [['ws-c', '0-5'], ['ws-d', '0-6']]) {
      const r = await h.assoc.apply({ workspaceId: ws, projectIds: [pid] });
      if (!r.ok) throw new Error('apply');
    }
    expect(provenance(h, 'ws-c')).toHaveLength(1);
    h.store.close();
    // Stale provenance in the file: the update trigger was dropped for ws-c's server change, then put back
    // exactly as created, so the source's triggers verify and salvage judges each record on its own.
    const trigger = (() => {
      const db = new DatabaseSyncCtor(statePaths(h.dataDir).db);
      try {
        return (db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'membership_provenance_on_workspace_update'").get() as { sql: string }).sql;
      } finally {
        db.close();
      }
    })();
    rawFile(h, 'DROP TRIGGER membership_provenance_on_workspace_update');
    rawFile(h, setServerSql(OTHER_SERVER), 'ws-c');
    rawFile(h, trigger);
    // ws-d's document no longer validates: salvage quarantines it.
    rawFile(h, "UPDATE workspace SET document = json_set(document, '$.schema', 999) WHERE id = ?", 'ws-d');
    // The seed operation's record fails its checksum: it is not salvaged.
    rawFile(h, `UPDATE operation SET intent = '{"tampered":true}' WHERE operation_id = ?`, seed);
    // One of ws-a's rows fails its checksum.
    rawFile(h, "UPDATE membership_provenance SET recorded_at = '2000-01-01T00:00:00.000Z' WHERE workspace_id = 'ws-a' AND project_id = '0-3'");
    h.store.open();
    expect(h.store.status().state).toBe('damaged');
    const r = await h.store.recovery.salvage({ confirmed: true });
    expect(r.provenance.recovered).toBe(1);
    expect(r.provenance.withdrawnBecause).toBeNull();
    const byKey = (xs: { workspaceId: string; projectId: string; reason: string }[]) => Object.fromEntries(xs.map((x) => [`${x.workspaceId}/${x.projectId}`, x.reason]));
    expect(byKey(r.provenance.rejected)).toEqual({
      'ws-a/0-3': expect.stringMatching(/checksum/),
      'ws-c/0-5': expect.stringMatching(/another tracker/),
    });
    expect(byKey(r.provenance.cannotBeVerified)).toEqual({
      'ws-b/0-7': expect.stringMatching(/was not salvaged/),
      'ws-d/0-6': expect.stringMatching(/not present/),
    });
    expect(r.tables.membership_provenance).toMatchObject({ recovered: 1, rejected: 4 });
    expect(r.complete).toBe(false);
    expect(r.incompleteReasons.join(' ')).toMatch(/2 membership provenance records were contradicted.*2 membership provenance records could not be verified/);
    // The salvaged database is whole: its triggers are this build's, and only the verified row is active.
    expect(h.store.status().state).toBe('ready');
    const db = h.store.requireJournal('t');
    expect(provenanceTriggerProblems(db)).toEqual([]);
    expect(db.prepare('SELECT workspace_id, project_id FROM membership_provenance').all()).toEqual([{ workspace_id: 'ws-a', project_id: '0-2' }]);
    // Ownership is not reconstructed from presence: 0-3 is held but unproven, so Discard keeps it and reports it.
    const d = await h.assoc.decide(op, 'discard');
    expect(d).toMatchObject({ ok: false, conflicts: [expect.objectContaining({ projectId: '0-3' })] });
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
  });

  for (const [damage, sql, reason] of [
    ['missing', 'DROP TRIGGER membership_provenance_on_workspace_update', /trigger membership_provenance_on_workspace_update is missing/],
    [
      'altered',
      'DROP TRIGGER membership_provenance_on_workspace_update; CREATE TRIGGER membership_provenance_on_workspace_update AFTER UPDATE ON workspace BEGIN SELECT 1; END',
      /trigger membership_provenance_on_workspace_update is not the one/,
    ],
  ] as const) {
    it(`salvage takes no provenance from a source whose trigger is ${damage}: a membership removed and re-added meanwhile is not removed by Discard`, async () => {
      const h = await setup();
      const op = await interruptedAfterMemberships(h); // ws-a: 0-1 before; 0-2 and 0-3 added by op, proven
      expect(provenance(h).map((p) => (p as { project_id: string }).project_id)).toEqual(['0-2', '0-3']);
      h.store.close();
      const file = new DatabaseSyncCtor(statePaths(h.dataDir).db);
      file.exec(sql);
      file.close();
      // While the trigger cannot withdraw it, 0-3 is removed and then independently added back to the same folder.
      // The file's provenance for 0-3 still names op, although op no longer added the membership that is there.
      let folderId = '';
      rawDocument(h, 'ws-a', (d) => {
        const f = d.folders.find((x) => x.projectIds.includes('0-3'))!;
        folderId = f.id;
        f.projectIds = f.projectIds.filter((id) => id !== '0-3');
      });
      rawDocument(h, 'ws-a', (d) => {
        d.folders.find((x) => x.id === folderId)!.projectIds.push('0-3');
      });
      const damaged = readFileSync(statePaths(h.dataDir).db);
      h.store.open();
      expect(h.store.status()).toMatchObject({ state: 'damaged', cause: 'incomplete-schema' });
      const r = await h.store.recovery.salvage({ confirmed: true });
      // Withdrawn, reported as unverifiable with the reason; nothing reactivated.
      expect(r.provenance.recovered).toBe(0);
      expect(r.provenance.rejected).toEqual([]);
      expect(r.provenance.withdrawnBecause).toMatch(reason);
      expect(r.provenance.cannotBeVerified.map((x) => [x.workspaceId, x.projectId, x.outcome]).sort()).toEqual([
        ['ws-a', '0-2', 'cannot-be-verified'],
        ['ws-a', '0-3', 'cannot-be-verified'],
      ]);
      for (const x of r.provenance.cannotBeVerified) expect(x.reason).toMatch(reason);
      expect(r.complete).toBe(false);
      expect(r.incompleteReasons.join(' ')).toMatch(/No membership provenance was taken from the damaged database, because its provenance triggers cannot be trusted/);
      // The damaged database is preserved as it was; everything else recoverable was salvaged.
      expect(readFileSync(join(r.preservedDir, basename(statePaths(h.dataDir).db))).equals(damaged)).toBe(true);
      expect(r.salvaged.operation).toBeGreaterThan(0);
      expect(r.tables.workspace).toMatchObject({ quarantined: 0, rejected: 0 });
      expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
      expect(h.store.status().state).toBe('ready');
      const db = h.store.requireJournal('t');
      expect(provenanceTriggerProblems(db)).toEqual([]);
      expect(db.prepare('SELECT count(*) AS n FROM membership_provenance').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT count(*) AS n FROM operation WHERE operation_id = ?').get(op)).toEqual({ n: 1 });
      // Discard cannot use withdrawn provenance: 0-3 (and 0-2) stay, reported as not proven; a repeat changes nothing.
      for (let i = 0; i < 2; i++) {
        const d = await h.assoc.decide(op, 'discard');
        expect(d.ok).toBe(false);
        expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
      }
    });
  }

  it('a restored backup never reactivates stale or orphaned provenance; the removals are reported and no membership changes', async () => {
    const h = await setup();
    await interruptedAfterMemberships(h);
    await h.ws.create(doc('ws-c', [folder('f0', 0, [])]));
    const r1 = await h.assoc.apply({ workspaceId: 'ws-c', projectIds: ['0-5'] });
    if (!r1.ok) throw new Error('apply');
    const db = h.store.requireJournal('t');
    // Stale provenance in the live data (the trigger dropped for the change, then put back as it was).
    const trigger = (db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'membership_provenance_on_workspace_update'").get() as { sql: string }).sql;
    db.exec('DROP TRIGGER membership_provenance_on_workspace_update');
    db.prepare(setServerSql(OTHER_SERVER)).run('ws-c');
    db.exec(trigger);
    const backup = await h.store.backupNow('daily');
    const wsBefore = await h.ws.get('ws-c');
    const p = await h.store.recovery.preview(backup.path);
    const r = await h.store.recovery.apply(p.token, { sha256: p.backup.sha256, workspaceIds: p.workspaces.map((w) => w.id) });
    expect(r.provenance).toEqual({ kept: 2, removed: [{ workspaceId: 'ws-c', projectId: '0-5', outcome: 'rejected', reason: expect.stringMatching(/another tracker/) }] });
    const after = h.store.requireJournal('t');
    expect(after.prepare('SELECT workspace_id, project_id FROM membership_provenance ORDER BY 1, 2').all()).toEqual([
      { workspace_id: 'ws-a', project_id: '0-2' },
      { workspace_id: 'ws-a', project_id: '0-3' },
    ]);
    expect((await h.ws.get('ws-c'))?.ok && (await h.ws.get('ws-c'))).toMatchObject(wsBefore?.ok ? { workspace: { document: wsBefore.workspace.document } } : {});
  });

  it('pruning withdraws proof only for rows that fail a check, and is a no-op before v5', () => {
    const dataDir = tempDataDir();
    dirs.push(dataDir);
    const v4 = new StateStore({ dataDir, currentVersion: 4 });
    v4.open();
    expect(pruneUnprovenProvenance(v4.requireJournal('t'))).toEqual({ kept: 0, removed: [] });
    v4.close();
  });
});
