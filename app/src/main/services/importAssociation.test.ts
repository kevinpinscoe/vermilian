// Harness (AI-151) for an import's project association: the coordinated
// operation and its recovery (VERM-146, VERM-133). Runs over a real state
// database and a real Runway database; a crash is simulated at every step
// boundary, then the next start's settlement and Kevin's recovery choices are
// checked. Fictional values only.

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WORKSPACE_SCHEMA_VERSION, workspaceProjectIds, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { canonicalJson, runwayParticipant } from './coordinatedOperation';
import {
  IMPORT_ASSOCIATION_KILL_POINTS,
  IMPORT_ASSOCIATION_KIND,
  ImportAssociation,
  MEMBER_VALUE,
  membershipItemKey,
  membershipParticipant,
  planImportAssociation,
  type ImportAssociationInput,
  type ImportAssociationKillPoint,
} from './importAssociation';
import { OperationJournal } from './operationJournal';
import { RUNWAY_BACKUP_DIRNAME, RUNWAY_DB_FILENAME, openRunwayDb } from './runwayDb';
import { StateStore } from './stateStore';
import { tempDataDir } from './stateTestFixtures';
import { WorkspaceStore } from './workspaceStore';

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

describe('plan (add-only, no duplicates)', () => {
  it('adds only projects the workspace does not hold, once each, in the order selected', () => {
    const p = planImportAssociation(doc('ws-a', [folder('f', 0, ['0-1'])]), INPUT);
    expect(p.added).toEqual(['0-2', '0-3']);
    expect(p.alreadyMember).toEqual(['0-1']);
    expect(p.steps.map((s) => s.store)).toEqual(['runway', 'state']);
    expect(p.steps[1].writes).toEqual([
      { workspaceId: 'ws-a', key: membershipItemKey('0-2'), value: MEMBER_VALUE },
      { workspaceId: 'ws-a', key: membershipItemKey('0-3'), value: MEMBER_VALUE },
    ]);
  });

  it('nothing to add and no Runway rows: no step at all', () => {
    expect(planImportAssociation(doc('ws-a', [folder('f', 0, ['0-1'])]), { workspaceId: 'ws-a', projectIds: ['0-1'] }).steps).toEqual([]);
  });

  it('refuses an empty project ID', () => {
    expect(() => planImportAssociation(doc('ws-a', []), { workspaceId: 'ws-a', projectIds: [''] })).toThrow(/no ID/);
  });
});

describe('the membership participant', () => {
  it('reads held as {"member":true} and not held as absent; adds to the first folder by order; removes from every folder', async () => {
    const h = await setup();
    const p = membershipParticipant(() => new Date(AT));
    const db = h.store.requireJournal('t');
    expect(p.read(db, [{ workspaceId: 'ws-a', key: 'membership:0-1' }, { workspaceId: 'ws-a', key: 'membership:0-2' }, { workspaceId: 'ws-x', key: 'membership:0-1' }])).toEqual([MEMBER_VALUE, null, null]);
    p.write(db, [{ workspaceId: 'ws-a', key: 'membership:0-2', value: MEMBER_VALUE }]);
    const r = await h.ws.get('ws-a');
    expect(r?.ok && r.workspace.document.folders.find((f) => f.id === 'f0')?.projectIds).toEqual(['0-2']);
    p.write(db, [{ workspaceId: 'ws-a', key: 'membership:0-2', value: null }]);
    expect(await projects(h)).toEqual(['0-1']);
  });

  it('a workspace with no folders gets a Projects folder', async () => {
    const h = await setup();
    await h.ws.create(doc('ws-c', []));
    membershipParticipant().write(h.store.requireJournal('t'), [{ workspaceId: 'ws-c', key: 'membership:0-5', value: MEMBER_VALUE }]);
    const r = await h.ws.get('ws-c');
    expect(r?.ok && r.workspace.document.folders).toEqual([{ id: 'folder-projects', name: 'Projects', order: 0, parentId: null, projectIds: ['0-5'] }]);
  });

  it('refuses a key that is not a membership and a value that is not the member value', async () => {
    const h = await setup();
    const db = h.store.requireJournal('t');
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: 'workspace', value: MEMBER_VALUE }])).toThrow(/Not a membership/);
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-a', key: 'membership:0-2', value: '{"member":false}' }])).toThrow(/member/);
    expect(() => membershipParticipant().write(db, [{ workspaceId: 'ws-x', key: 'membership:0-2', value: MEMBER_VALUE }])).toThrow(/no workspace ws-x/);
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
