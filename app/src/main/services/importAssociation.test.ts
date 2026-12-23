// Harness (AI-151) for an import's project association: the coordinated
// operation and its recovery (VERM-146, VERM-133). Runs over a real state
// database and a real Runway database; a crash is simulated at every step
// boundary, then the next start's settlement and Kevin's recovery choices are
// checked. Fictional values only.

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WORKSPACE_SCHEMA_VERSION, workspaceProjectIds, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { CoordinatedOperations, canonicalJson, runwayParticipant, type CoordinatedFaults } from './coordinatedOperation';
import {
  IMPORT_ASSOCIATION_KILL_POINTS,
  IMPORT_ASSOCIATION_KIND,
  HELD_PROVENANCE_INVALID_VALUE,
  HELD_UNPROVEN_VALUE,
  ImportAssociation,
  MEMBERSHIP_UNKNOWN_VALUE,
  memberValueOf,
  membershipItemKey,
  membershipParticipant,
  planImportAssociation,
  type ImportAssociationInput,
  type ImportAssociationKillPoint,
} from './importAssociation';
import { OperationJournal } from './operationJournal';
import { RUNWAY_BACKUP_DIRNAME, RUNWAY_DB_FILENAME, openRunwayDb } from './runwayDb';
import { listPublishedBackups } from './stateBackup';
import { STATE_SCHEMA_VERSION, rowChecksum, statePaths, verifyJournalChecksums } from './stateDb';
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
      { workspaceId: 'ws-a', key: membershipItemKey('0-2'), value: memberValueOf(OP) },
      { workspaceId: 'ws-a', key: membershipItemKey('0-3'), value: memberValueOf(OP) },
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
  it('reads absent, held-unproven, proven and unknown; adds to the first folder by order with its provenance; removes only a proven membership', async () => {
    const h = await setup();
    const op = await seedOperation(h);
    const p = membershipParticipant(() => new Date(AT));
    const db = h.store.requireJournal('t');
    // 0-1 was held before: held, never proven to be any operation's. ws-x does not exist: unknown, never absent.
    expect(p.read(db, [{ workspaceId: 'ws-a', key: 'membership:0-1' }, { workspaceId: 'ws-a', key: 'membership:0-2' }, { workspaceId: 'ws-x', key: 'membership:0-1' }])).toEqual([HELD_UNPROVEN_VALUE, null, MEMBERSHIP_UNKNOWN_VALUE]);
    p.write(db, [{ workspaceId: 'ws-a', key: 'membership:0-2', value: memberValueOf(op) }]);
    const r = await h.ws.get('ws-a');
    expect(r?.ok && r.workspace.document.folders.find((f) => f.id === 'f0')?.projectIds).toEqual(['0-2']);
    expect(provenance(h)).toEqual([{ project_id: '0-2', folder_id: 'f0', operation_id: op }]);
    expect(p.read(db, [{ workspaceId: 'ws-a', key: 'membership:0-2' }])).toEqual([memberValueOf(op)]);
    p.write(db, [{ workspaceId: 'ws-a', key: 'membership:0-2', value: null }]);
    expect(await projects(h)).toEqual(['0-1']);
    expect(provenance(h)).toEqual([]);
  });

  it('a workspace with no folders gets a Projects folder', async () => {
    const h = await setup();
    const op = await seedOperation(h);
    await h.ws.create(doc('ws-c', []));
    membershipParticipant().write(h.store.requireJournal('t'), [{ workspaceId: 'ws-c', key: 'membership:0-5', value: memberValueOf(op) }]);
    const r = await h.ws.get('ws-c');
    expect(r?.ok && r.workspace.document.folders).toEqual([{ id: 'folder-projects', name: 'Projects', order: 0, parentId: null, projectIds: ['0-5'] }]);
    expect(provenance(h, 'ws-c')).toEqual([{ project_id: '0-5', folder_id: 'folder-projects', operation_id: op }]);
  });

  it('refuses a key that is not a membership, a value that names no operation, and a missing workspace', async () => {
    const h = await setup();
    const db = h.store.requireJournal('t');
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: 'workspace', value: memberValueOf(OP) }])).toThrow(/Not a membership/);
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: 'membership:0-2', value: '{"member":false}' }])).toThrow(/member/);
    // The pre-provenance value is refused too: a membership is never written without its operation.
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: 'membership:0-2', value: HELD_UNPROVEN_VALUE }])).toThrow(/added by an operation/);
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-x', key: 'membership:0-2', value: memberValueOf(OP) }])).toThrow(/no workspace ws-x/);
  });

  it('never claims a membership that already exists, and never removes one it cannot prove', async () => {
    const h = await setup();
    const op = await seedOperation(h);
    const db = h.store.requireJournal('t');
    const rev = await revision(h);
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: 'membership:0-1', value: memberValueOf(op) }])).toThrow(/not recorded as added.*not proven/);
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: 'membership:0-1', value: null }])).toThrow(/not removed.*not proven/);
    expect(await projects(h)).toEqual(['0-1']);
    expect(await revision(h)).toBe(rev);
    expect(provenance(h)).toEqual([]);
  });

  it('a membership and its provenance are written in one transaction: a failed provenance write leaves neither', async () => {
    const h = await setup();
    const rev = await revision(h);
    // An operation that is not in the journal: the provenance row's reference fails after the document update.
    await expect(
      h.journal._write('test', (db: DatabaseSync) => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: 'membership:0-2', value: memberValueOf(OP) }])),
    ).rejects.toThrow();
    expect(await projects(h)).toEqual(['0-1']);
    expect(await revision(h)).toBe(rev);
    expect(provenance(h)).toEqual([]);
  });

  it('an invalid workspace record is unknown, never absent', async () => {
    const h = await setup();
    h.store.requireJournal('t').prepare("UPDATE workspace SET document = '{\"schema\":999}' WHERE id = 'ws-a'").run();
    expect(membershipParticipant().read(h.store.requireJournal('t'), [{ workspaceId: 'ws-a', key: 'membership:0-1' }, { workspaceId: 'ws-a', key: 'membership:0-2' }])).toEqual([MEMBERSHIP_UNKNOWN_VALUE, MEMBERSHIP_UNKNOWN_VALUE]);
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

  it('a document replaced wholesale keeps only provenance it still matches', async () => {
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
    expect(provenance(h).map((x) => (x as { project_id: string }).project_id)).toEqual(['0-2']);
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
      { store: 'state', description: `add ${projectIds.length} project(s)`, writes: projectIds.map((id) => ({ workspaceId: 'ws-a', key: membershipItemKey(id), value: memberValueOf(operationId) })) },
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
    expect(ins.conflicts).toEqual([expect.objectContaining({ store: 'state', workspaceId: 'ws-a', key: 'membership:0-2' })]);
    expect(ins.options.discard.offered).toBe(false);
    const r = await h.assoc.decide(op, 'discard');
    expect(r).toMatchObject({ ok: false, conflicts: [{ workspaceId: 'ws-a', key: 'membership:0-2', projectId: '0-2', detail: expect.stringMatching(/not proven to be this operation's/) }] });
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
    expect(membershipParticipant().read(db, [{ workspaceId: 'ws-a', key: 'membership:0-2' }])).toEqual([HELD_PROVENANCE_INVALID_VALUE]);
    expect(verifyJournalChecksums(db)).toEqual([{ table: 'membership_provenance', key: 'ws-a/0-2' }]);
    const r = await h.assoc.decide(op, 'discard');
    expect(r).toMatchObject({ ok: false, conflicts: [expect.objectContaining({ projectId: '0-2', detail: expect.stringMatching(/checksum/) })] });
    expect((await projects(h)).sort()).toEqual(['0-1', '0-2', '0-3']);
    // A valid row for another operation proves that operation's membership, not this one's.
    const other = await seedOperation(h);
    db.prepare("DELETE FROM membership_provenance WHERE project_id = '0-2'").run();
    const row = { workspace_id: 'ws-a', project_id: '0-2', folder_id: 'f0', operation_id: other, recorded_at: AT };
    db.prepare('INSERT INTO membership_provenance (workspace_id, project_id, folder_id, operation_id, recorded_at, checksum) VALUES (?, ?, ?, ?, ?, ?)').run(
      row.workspace_id, row.project_id, row.folder_id, row.operation_id, row.recorded_at, rowChecksum('membership_provenance', row),
    );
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
    expect(invalid).toMatchObject({ ok: false, conflicts: expect.arrayContaining([expect.objectContaining({ detail: expect.stringMatching(/missing or not valid/) })]) });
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
    expect(membershipParticipant().read(db, [{ workspaceId: 'ws-a', key: 'membership:0-1' }, { workspaceId: 'ws-a', key: 'membership:0-2' }])).toEqual([HELD_UNPROVEN_VALUE, HELD_UNPROVEN_VALUE]);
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
