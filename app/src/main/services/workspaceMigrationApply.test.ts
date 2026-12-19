// Harness (AI-151) for moving workspaces to this computer: apply,
// verification, commit point and crash recovery (VERM-252, ADR-0015 D8
// step 5, D13). The move runs from a real, verified migration source
// (VERM-251) over a real state database; a crash is simulated at every step
// boundary, then the next start's recovery is checked. Fictional values only.

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MigrationSelection, SourceArticle } from '../../shared/machineLocalMigration';
import { DATA_BUILD, parseLocalStorageState } from '../../shared/storageActivation';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { captureMigrationSource, discoverSourceWorkspaces, readArticles, verifyMigrationSource } from './migrationSource';
import { JournalRefusedError, OperationJournal } from './operationJournal';
import { readMinimumBuild } from './stateDb';
import { StateStore } from './stateStore';
import { tempDataDir } from './stateTestFixtures';
import {
  MIGRATION_KILL_POINTS,
  WorkspaceMigration,
  readPrecommitFacts,
  migrationSourceDir,
  storageFileParticipant,
  STORAGE_ITEM,
  type MigrationKillPoint,
  type MigrationSourceView,
} from './workspaceMigrationApply';
import { WorkspaceStore } from './workspaceStore';

const dirs: string[] = [];
const closers: (() => void)[] = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function doc(id: string, over: Partial<WorkspaceDocument> & Record<string, unknown> = {}): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION, workspaceId: id, name: `Name ${id}`, order: 0,
    backend: { kind: 'youtrack', serverUrl: 'https://yt.example', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null }, folders: [], boards: {}, dismissals: {}, ...over,
  } as WorkspaceDocument;
}

const wsArticle = (id: string, content: string): SourceArticle => ({
  role: 'workspace', articleId: `A-${id}`, idReadable: null, summary: `_vermilian-ws-${id}`, updated: 100, content,
});

// ws-a: active, with a dismissal and a field this version does not know; ws-b: valid; ws-bad: invalid.
const ARTICLES: SourceArticle[] = [
  wsArticle('ws-a', '```json\n' + JSON.stringify(doc('ws-a', {
    order: 0,
    dismissals: { 'ws-a:2-7': { workspace: 'ws-a', issueId: '2-7', dismissedWeekOf: '2026-12-14' } },
    futureField: { kept: [1, 2] },
  })) + '\n```'),
  wsArticle('ws-b', JSON.stringify(doc('ws-b', { order: 1 }))),
  wsArticle('ws-bad', '{"schema": 1, "workspaceId": "ws-bad", "name": "Broken"'),
];
const STORAGE_BEFORE = { schema: 1, mode: 'per-workspace', generation: 'gen-12345678', changedAt: null, backupFile: null };

async function loadSource(dir: string): Promise<{ ok: true; view: MigrationSourceView } | { ok: false; message: string }> {
  const v = verifyMigrationSource(dir);
  if (!v.ok) return { ok: false, message: v.problems.join('; ') };
  const articles = readArticles(dir) ?? [];
  const found = await discoverSourceWorkspaces(v.manifest.storageMode, articles, v.manifest.serverUrl);
  if (!found.ok) return { ok: false, message: found.message };
  return { ok: true, view: { dir, manifest: v.manifest, articles, workspaces: found.workspaces } };
}

async function setup(opts: { kill?: (p: MigrationKillPoint) => void; dataBuild?: number } = {}) {
  let windowTimer = false;
  const dataDir = tempDataDir();
  dirs.push(dataDir);
  const storageFile = join(dataDir, 'workspace-storage.json');
  writeFileSync(storageFile, JSON.stringify(STORAGE_BEFORE), { mode: 0o600 });
  writeFileSync(join(dataDir, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: 'ws-a' }));
  let store = new StateStore({ dataDir });
  store.open();
  closers.push(() => store.close());
  const captured = captureMigrationSource({
    dataDir, installationId: store.installationId ?? 'inst', storageMode: 'per-workspace', serverUrl: 'https://yt.example',
    activeWorkspaceId: 'ws-a', articles: ARTICLES, now: new Date('2026-12-18T20:00:00.000Z'),
  });
  if (!captured.ok) throw new Error(captured.message);
  const loaded = await loadSource(captured.dir);
  if (!loaded.ok) throw new Error(loaded.message);
  let killAt: MigrationKillPoint | null = null;
  const make = (j: OperationJournal) =>
    new WorkspaceMigration({
      store, journal: j, dataDir, storageFile, loadSource, dataBuild: opts.dataBuild,
      precommitFacts: async (view) => readPrecommitFacts(dataDir, store, view, windowTimer),
      kill: (p) => {
        opts.kill?.(p);
        if (p === killAt) throw new Error(`killed at ${p}`);
      },
    });
  let journal = new OperationJournal(store);
  let migration = make(journal);
  return {
    dataDir, storageFile, view: loaded.view,
    get store() {
      return store;
    },
    get journal() {
      return journal;
    },
    get migration() {
      return migration;
    },
    killAt(p: MigrationKillPoint | null) {
      killAt = p;
    },
    /** The window's own knowledge of a running timer. */
    windowTimer(on: boolean) {
      windowTimer = on;
    },
    /** The next start: the process is gone, the database reopened, interrupted operations settled. */
    async restart() {
      killAt = null;
      store.close();
      store = new StateStore({ dataDir });
      store.open();
      journal = new OperationJournal(store);
      migration = make(journal);
      await journal.settleInterrupted();
    },
  };
}

const SELECTION: MigrationSelection = { selected: ['ws-a'], preserved: ['ws-b'], quarantined: ['ws-bad'] };

function storage(file: string) {
  return existsSync(file) ? parseLocalStorageState(readFileSync(file, 'utf8')).state : null;
}

function rows(store: StateStore) {
  return store.requireJournal('t').prepare('SELECT id, state, revision, origin_operation_id, rowid FROM workspace ORDER BY id').all() as {
    id: string; state: string; revision: number; origin_operation_id: string | null; rowid: number;
  }[];
}

function locks(store: StateStore) {
  return store.requireJournal('t').prepare('SELECT workspace_id, operation_id FROM workspace_lock').all();
}

async function opStatus(journal: OperationJournal, id: string) {
  return (await journal.get(id))?.status;
}

describe('apply (D8 step 5)', () => {
  it('writes the selected workspaces, commits, and finishes ready and completed in one transaction', async () => {
    const h = await setup();
    const op = randomUUID();
    const r = await h.migration.apply(h.view, SELECTION, 'ws-a', op);
    expect(r).toEqual({ ok: true, counts: { selected: 1, preserved: 1, quarantined: 1 } });
    // Commit point: schema 2, machine-local, the operation's ID and the minimum build.
    expect(JSON.parse(readFileSync(h.storageFile, 'utf8'))).toMatchObject({ schema: 2, mode: 'machine-local', operationId: op, minimum_build: DATA_BUILD });
    expect(statSync(h.storageFile).mode & 0o777).toBe(0o600);
    // Ready, origin recorded; the unselected workspace is not written; locks released.
    expect(rows(h.store).map((x) => [x.id, x.state, x.origin_operation_id])).toEqual([['ws-a', 'ready', op]]);
    expect(locks(h.store)).toEqual([]);
    expect(await opStatus(h.journal, op)).toBe('completed');
    // The document is the source's exactly: ID, dismissals and unknown fields kept.
    const read = await new WorkspaceStore(h.store).get('ws-a');
    if (!read?.ok) throw new Error('not ok');
    expect(read.workspace.document.dismissals).toEqual({ 'ws-a:2-7': { workspace: 'ws-a', issueId: '2-7', dismissedWeekOf: '2026-12-14' } });
    expect(JSON.parse(h.store.requireJournal('t').prepare("SELECT document FROM workspace WHERE id = 'ws-a'").get()!.document as string).futureField).toEqual({ kept: [1, 2] });
    // The invalid document is quarantined with its errors, once.
    const q = h.store.requireJournal('t').prepare('SELECT workspace_id, source, origin_operation_id FROM quarantined_workspace').all();
    expect(q).toEqual([{ workspace_id: null, source: 'migration', origin_operation_id: op }]);
    expect(readMinimumBuild(h.store.requireJournal('t'))).toBe(DATA_BUILD);
  });

  it('records the minimum build in the storage file and raises it in the state database (R1)', async () => {
    // A later build (DATA_BUILD 2) moving: both records must say 2.
    const h = await setup({ dataBuild: 2 });
    expect(readMinimumBuild(h.store.requireJournal('t'))).toBe(1);
    expect((await h.migration.apply(h.view, SELECTION, 'ws-a', randomUUID())).ok).toBe(true);
    expect(JSON.parse(readFileSync(h.storageFile, 'utf8')).minimum_build).toBe(2);
    expect(readMinimumBuild(h.store.requireJournal('t'))).toBe(2);
  });

  it('takes the before-image as "absent": a selected workspace already on this computer is refused, nothing written', async () => {
    const h = await setup();
    await new WorkspaceStore(h.store).insertDocument(doc('ws-a'));
    const r = await h.migration.apply(h.view, SELECTION, 'ws-a', randomUUID());
    expect(r).toMatchObject({ ok: false });
    expect(r.ok ? '' : r.message).toMatch(/ws-a already is on this computer/);
    expect(storage(h.storageFile)?.mode).toBe('per-workspace');
    expect(await h.journal.list()).toEqual([]);
  });

  it('refuses a preset operation ID that is not a UUID; nothing is recorded', async () => {
    const h = await setup();
    const r = await h.migration.apply(h.view, SELECTION, 'ws-a', 'not-a-uuid');
    expect(r.ok).toBe(false);
    expect(await h.journal.list()).toEqual([]);
    await expect(h.journal.begin({ kind: 'local.workspace-migration', operationId: 'x', workspaceIds: ['ws-a'], trackerContext: null, baseState: null, change: null, steps: ['s'] })).rejects.toBeInstanceOf(
      JournalRefusedError,
    );
  });

  it('a row that does not verify against the source stops before the commit point, locks kept', async () => {
    const h = await setup({
      kill: (p) => {
        // Something other than the move changes the row between its write and the commit point.
        if (p === 'after-rows') h.store.requireJournal('t').prepare(`UPDATE workspace SET document = json_set(document, '$.name', 'Changed') WHERE id = 'ws-a'`).run();
      },
    });
    const op = randomUUID();
    const r = await h.migration.apply(h.view, SELECTION, 'ws-a', op);
    expect(r).toMatchObject({ ok: false, operationId: op });
    expect(r.ok ? '' : r.message).toMatch(/did not verify against the migration source/);
    expect(storage(h.storageFile)?.mode).toBe('per-workspace');
    expect(rows(h.store).map((x) => x.state)).toEqual(['migrating']);
    expect(locks(h.store)).toHaveLength(1);
    expect(await opStatus(h.journal, op)).toBe('applied-unverified');
    // The changed row is a conflict: only Leave unresolved is offered.
    const s = await h.migration.status();
    expect(s).toMatchObject({ state: 'needs-decision', committed: false, options: { complete: { offered: false }, discard: { offered: false }, leave: { offered: true } } });
  });
});

describe('a crash at each step boundary, then the next start (D13)', () => {
  const BEFORE_COMMIT: MigrationKillPoint[] = ['before-rows', 'after-rows', 'before-commit'];
  const AFTER_COMMIT: MigrationKillPoint[] = ['after-commit', 'before-final'];
  it('covers every kill point', () => {
    expect([...BEFORE_COMMIT, ...AFTER_COMMIT].sort()).toEqual([...MIGRATION_KILL_POINTS].sort());
  });

  for (const point of BEFORE_COMMIT) {
    it(`${point}: the computer stays in its old mode; Kevin is offered Complete, Discard and Leave unresolved`, async () => {
      const h = await setup();
      h.killAt(point);
      const op = randomUUID();
      expect((await h.migration.apply(h.view, SELECTION, 'ws-a', op)).ok).toBe(false);
      await h.restart();
      expect(storage(h.storageFile)).toMatchObject(STORAGE_BEFORE);
      // Rows written so far stay hidden (migrating) and locked.
      for (const r of rows(h.store)) expect(r.state).toBe('migrating');
      expect(locks(h.store)).toHaveLength(1);
      const s = await h.migration.startup();
      expect(s).toMatchObject({ state: 'needs-decision', operationId: op, committed: false, options: { complete: { offered: true }, discard: { offered: true }, leave: { offered: true } } });
      expect(storage(h.storageFile)).toMatchObject(STORAGE_BEFORE);
    });

    it(`${point}: Complete applies the rest, verified, and commits`, async () => {
      const h = await setup();
      h.killAt(point);
      const op = randomUUID();
      await h.migration.apply(h.view, SELECTION, 'ws-a', op);
      await h.restart();
      await h.migration.startup();
      const r = await h.migration.decide(op, 'complete');
      expect(r).toMatchObject({ ok: true, status: { state: 'none' } });
      expect(storage(h.storageFile)).toMatchObject({ mode: 'machine-local', operationId: op });
      expect(rows(h.store).map((x) => [x.id, x.state])).toEqual([['ws-a', 'ready']]);
      expect(locks(h.store)).toEqual([]);
      expect(await opStatus(h.journal, op)).toBe('completed');
    });

    it(`${point}: Discard removes what was written and leaves the storage file as it was`, async () => {
      const h = await setup();
      h.killAt(point);
      const op = randomUUID();
      await h.migration.apply(h.view, SELECTION, 'ws-a', op);
      await h.restart();
      await h.migration.startup();
      const before = readFileSync(h.storageFile, 'utf8');
      const r = await h.migration.decide(op, 'discard');
      expect(r).toMatchObject({ ok: true, status: { state: 'none' } });
      expect(readFileSync(h.storageFile, 'utf8')).toBe(before);
      expect(rows(h.store)).toEqual([]);
      expect(locks(h.store)).toEqual([]);
      expect(await opStatus(h.journal, op)).toBe('failed');
    });
  }

  for (const point of AFTER_COMMIT) {
    it(`${point}: startup verifies the rows and finishes the bookkeeping, writing nothing again`, async () => {
      const h = await setup();
      h.killAt(point);
      const op = randomUUID();
      expect((await h.migration.apply(h.view, SELECTION, 'ws-a', op)).ok).toBe(false);
      await h.restart();
      expect(await opStatus(h.journal, op)).toBe('applied-unverified');
      const fileIno = statSync(h.storageFile).ino;
      const fileText = readFileSync(h.storageFile, 'utf8');
      const rowBefore = rows(h.store)[0];
      const s = await h.migration.startup();
      expect(s).toMatchObject({ state: 'finished', operationId: op });
      // Verified, not replayed: the same row (same rowid) and the same file (same inode, same text).
      const after = rows(h.store);
      expect(after.map((x) => [x.id, x.state, x.rowid])).toEqual([['ws-a', 'ready', rowBefore.rowid]]);
      expect(statSync(h.storageFile).ino).toBe(fileIno);
      expect(readFileSync(h.storageFile, 'utf8')).toBe(fileText);
      expect(locks(h.store)).toEqual([]);
      expect(await opStatus(h.journal, op)).toBe('completed');
      expect(h.store.requireJournal('t').prepare('SELECT COUNT(*) AS n FROM quarantined_workspace').get()).toEqual({ n: 1 });
      expect(await h.migration.status()).toEqual({ state: 'none' });
    });
  }

  it('after the commit point, rows that do not verify: only Leave unresolved; configuration stays locked', async () => {
    const h = await setup();
    h.killAt('after-commit');
    const op = randomUUID();
    await h.migration.apply(h.view, SELECTION, 'ws-a', op);
    await h.restart();
    h.store.requireJournal('t').prepare(`UPDATE workspace SET document = json_set(document, '$.name', 'Changed') WHERE id = 'ws-a'`).run();
    const s = await h.migration.startup();
    expect(s).toMatchObject({ state: 'needs-decision', committed: true, options: { complete: { offered: false }, discard: { offered: false }, leave: { offered: true } } });
    if (s.state !== 'needs-decision') throw new Error('no decision');
    expect(s.problems.join(' ')).toMatch(/differs from the migration source|changed since the operation/);
    // Discard is refused after the commit point.
    expect(await h.migration.decide(op, 'discard')).toMatchObject({ ok: false });
    expect(storage(h.storageFile)).toMatchObject({ mode: 'machine-local', operationId: op });
    const left = await h.migration.decide(op, 'leave');
    expect(left.ok).toBe(true);
    expect(await opStatus(h.journal, op)).toBe('unresolved');
    expect(locks(h.store)).toHaveLength(1);
    expect(rows(h.store).map((x) => x.state)).toEqual(['migrating']);
    const finding = h.store.requireJournal('t').prepare("SELECT check_id FROM finding WHERE subject = ?").get(op);
    expect(finding).toEqual({ check_id: 'coordinated-operation' });
  });

  it('after the commit point, a step without its evidence is not finished by writing it again', async () => {
    const h = await setup();
    h.killAt('after-commit');
    const op = randomUUID();
    await h.migration.apply(h.view, SELECTION, 'ws-a', op);
    await h.restart();
    // The row the step wrote is gone: finishing would mean writing it again.
    h.store.requireJournal('t').exec("DELETE FROM workspace_dismissal; DELETE FROM workspace;");
    const s = await h.migration.startup();
    expect(s).toMatchObject({ state: 'needs-decision', committed: true, options: { complete: { offered: false } } });
    expect(rows(h.store)).toEqual([]);
  });

  it('a migration source changed after the crash: Complete is not offered; Discard still is', async () => {
    const h = await setup();
    h.killAt('after-rows');
    const op = randomUUID();
    await h.migration.apply(h.view, SELECTION, 'ws-a', op);
    await h.restart();
    writeFileSync(join(h.view.dir, 'articles.json'), '[]');
    const s = await h.migration.startup();
    expect(s).toMatchObject({ state: 'needs-decision', committed: false, options: { complete: { offered: false }, discard: { offered: true } } });
    expect((await h.migration.decide(op, 'complete')).ok).toBe(false);
    expect(storage(h.storageFile)).toMatchObject(STORAGE_BEFORE);
  });

  it('a different migration source under the same name: Complete is not offered (its seal differs)', async () => {
    const h = await setup();
    h.killAt('after-rows');
    const op = randomUUID();
    await h.migration.apply(h.view, SELECTION, 'ws-a', op);
    await h.restart();
    // Replaced by another source that verifies on its own, with a changed workspace.
    rmSync(h.view.dir, { recursive: true, force: true });
    const changed = [wsArticle('ws-a', JSON.stringify(doc('ws-a', { name: 'Renamed' }))), ...ARTICLES.slice(1)];
    const again = captureMigrationSource({
      dataDir: h.dataDir, installationId: h.store.installationId ?? 'inst', storageMode: 'per-workspace', serverUrl: 'https://yt.example',
      activeWorkspaceId: 'ws-a', articles: changed, now: new Date('2026-12-18T20:00:00.000Z'),
    });
    if (!again.ok) throw new Error(again.message);
    expect(again.dir).toBe(h.view.dir);
    expect(verifyMigrationSource(again.dir).ok).toBe(true);
    const s = await h.migration.startup();
    expect(s).toMatchObject({ state: 'needs-decision', options: { complete: { offered: false }, discard: { offered: true } } });
    if (s.state !== 'needs-decision') throw new Error('no decision');
    expect(s.options.complete.reasons.join(' ')).toMatch(/staged input no longer matches/);
  });

  it('an interrupted Complete is found again and can be continued', async () => {
    const h = await setup();
    h.killAt('after-rows');
    const op = randomUUID();
    await h.migration.apply(h.view, SELECTION, 'ws-a', op);
    await h.restart();
    // Complete is interrupted at its commit point.
    h.killAt('before-final');
    expect((await h.migration.decide(op, 'complete')).ok).toBe(false);
    await h.restart();
    // The storage file names the move, every step has its evidence: startup finishes it.
    expect(storage(h.storageFile)).toMatchObject({ mode: 'machine-local', operationId: op });
    expect(await h.migration.startup()).toMatchObject({ state: 'finished' });
    expect(rows(h.store).map((x) => x.state)).toEqual(['ready']);
  });
});

describe("Complete before the commit point: the move's preflight, checked again", () => {
  /** A move interrupted before its commit point, at the next start. */
  async function interrupted() {
    const h = await setup();
    h.killAt('after-rows');
    const op = randomUUID();
    await h.migration.apply(h.view, SELECTION, 'ws-a', op);
    await h.restart();
    return { h, op };
  }

  /** Complete refused for `reason`; nothing crossed the commit point; Discard and Leave unresolved kept. */
  async function expectCompleteRefused(h: Awaited<ReturnType<typeof setup>>, op: string, reason: RegExp) {
    const storageBefore = readFileSync(h.storageFile, 'utf8');
    const s = await h.migration.status();
    expect(s).toMatchObject({ state: 'needs-decision', operationId: op, committed: false, options: { complete: { offered: false }, discard: { offered: true }, leave: { offered: true } } });
    if (s.state !== 'needs-decision') throw new Error('no decision');
    expect(s.options.complete.reasons.join(' ')).toMatch(reason);
    const r = await h.migration.decide(op, 'complete');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(reason);
    // The journal, locks, rows, source and storage file are as the crash left them.
    expect(readFileSync(h.storageFile, 'utf8')).toBe(storageBefore);
    expect(storage(h.storageFile)).toMatchObject(STORAGE_BEFORE);
    expect(rows(h.store).map((x) => [x.id, x.state])).toEqual([['ws-a', 'migrating']]);
    const own = () => locks(h.store).filter((l) => (l as { operation_id: string }).operation_id === op);
    expect(own()).toEqual([{ workspace_id: 'ws-a', operation_id: op }]);
    expect(await opStatus(h.journal, op)).not.toBe('completed');
    expect(verifyMigrationSource(h.view.dir).ok).toBe(true);
    // Leave unresolved and Discard still work on their own evidence.
    expect((await h.migration.decide(op, 'leave')).ok).toBe(true);
    expect(own()).toHaveLength(1);
    expect((await h.migration.decide(op, 'discard')).ok).toBe(true);
    expect(await opStatus(h.journal, op)).toBe('failed');
    expect(storage(h.storageFile)).toMatchObject(STORAGE_BEFORE);
    expect(own()).toEqual([]);
  }

  it('a timer started after the interruption (its checkpoint on disk) refuses Complete', async () => {
    const { h, op } = await interrupted();
    writeFileSync(join(h.dataDir, 'timer-state.json'), JSON.stringify({ issueId: '2-7', startedAt: 1 }));
    await expectCompleteRefused(h, op, /a timer is running/);
  });

  it('a timer the window reports running refuses Complete', async () => {
    const { h, op } = await interrupted();
    h.windowTimer(true);
    await expectCompleteRefused(h, op, /a timer is running/);
  });

  it('a held or uncertain worklog refuses Complete', async () => {
    const { h, op } = await interrupted();
    writeFileSync(join(h.dataDir, 'timer-recovery-run1.json'), JSON.stringify({ issueId: '2-7', phase: 'held' }));
    await expectCompleteRefused(h, op, /held or uncertain; resolve them before completing the move/);
  });

  it('an active workspace this move does not bring refuses Complete', async () => {
    const { h, op } = await interrupted();
    writeFileSync(join(h.dataDir, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: 'ws-b' }));
    await expectCompleteRefused(h, op, /active workspace is now ws-b, which this move does not bring to this computer: switch to ws-a first/);
  });

  it('another unfinished operation refuses Complete', async () => {
    const { h, op } = await interrupted();
    await h.journal.begin({ kind: 'tracker.field-set', trackerContext: 'youtrack:https://yt.example', workspaceIds: ['ws-b'], baseState: {}, change: {}, steps: ['one'] });
    await expectCompleteRefused(h, op, /1 operation\(s\) are unfinished \(tracker\.field-set\)/);
  });

  it('workspace-storage.json changed since the source was saved refuses Complete', async () => {
    const { h, op } = await interrupted();
    writeFileSync(h.storageFile, JSON.stringify({ ...STORAGE_BEFORE, generation: 'gen-87654321' }), { mode: 0o600 });
    const s = await h.migration.status();
    // The file is the commit point's own item, so its recorded before-image no
    // longer holds either: Discard is refused by its existing evidence rule.
    expect(s).toMatchObject({ state: 'needs-decision', committed: false, options: { complete: { offered: false }, discard: { offered: false }, leave: { offered: true } } });
    if (s.state !== 'needs-decision') throw new Error('no decision');
    expect(s.options.complete.reasons.join(' ')).toMatch(/workspace-storage\.json changed since the migration source was saved/);
    expect((await h.migration.decide(op, 'complete')).ok).toBe(false);
    expect(JSON.parse(readFileSync(h.storageFile, 'utf8')).generation).toBe('gen-87654321');
    expect(locks(h.store)).toHaveLength(1);
  });

  it("the move's own unfinished operation does not block it; Complete then commits", async () => {
    const { h, op } = await interrupted();
    const unfinished = h.store.unfinishedState();
    expect(unfinished.state === 'known' && unfinished.operations.map((o) => o.operationId)).toEqual([op]);
    // The active workspace stored again as the same, moved workspace is compatible.
    writeFileSync(join(h.dataDir, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: 'ws-a' }));
    expect(await h.migration.status()).toMatchObject({ options: { complete: { offered: true, reasons: [] } } });
    expect(await h.migration.decide(op, 'complete')).toMatchObject({ ok: true, status: { state: 'none' } });
    expect(storage(h.storageFile)).toMatchObject({ mode: 'machine-local', operationId: op });
    expect(locks(h.store)).toEqual([]);
  });

  it('a refusal lifts once the cause is resolved: the timer stopped, Complete commits', async () => {
    const { h, op } = await interrupted();
    const timer = join(h.dataDir, 'timer-state.json');
    writeFileSync(timer, '{}');
    expect((await h.migration.decide(op, 'complete')).ok).toBe(false);
    rmSync(timer);
    expect(await h.migration.decide(op, 'complete')).toMatchObject({ ok: true, status: { state: 'none' } });
  });

  it('after the commit point none of these apply: startup still verifies and finishes the move', async () => {
    const h = await setup();
    h.killAt('after-commit');
    const op = randomUUID();
    await h.migration.apply(h.view, SELECTION, 'ws-a', op);
    await h.restart();
    writeFileSync(join(h.dataDir, 'timer-state.json'), '{}');
    writeFileSync(join(h.dataDir, 'timer-recovery-run1.json'), '{}');
    writeFileSync(join(h.dataDir, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: 'ws-b' }));
    h.windowTimer(true);
    await h.journal.begin({ kind: 'tracker.field-set', trackerContext: 'youtrack:https://yt.example', workspaceIds: ['ws-b'], baseState: {}, change: {}, steps: ['one'] });
    const fileText = readFileSync(h.storageFile, 'utf8');
    expect(await h.migration.startup()).toMatchObject({ state: 'finished', operationId: op });
    expect(readFileSync(h.storageFile, 'utf8')).toBe(fileText);
    expect(rows(h.store).map((x) => [x.id, x.state])).toEqual([['ws-a', 'ready']]);
    expect(locks(h.store).filter((l) => (l as { operation_id: string }).operation_id === op)).toEqual([]);
    expect(await opStatus(h.journal, op)).toBe('completed');
  });
});

describe('participants', () => {
  it('the storage file item: absent is null; written atomically 0600; null removes it', async () => {
    const dir = tempDataDir();
    dirs.push(dir);
    const file = join(dir, 'workspace-storage.json');
    let writes = 0;
    const p = storageFileParticipant(file, () => writes++);
    const ref = [{ workspaceId: 'ws-a', key: STORAGE_ITEM }];
    expect(p.read(ref)).toEqual([null]);
    await p.apply([{ workspaceId: 'ws-a', key: STORAGE_ITEM, value: '{"mode":"machine-local","schema":2}' }]);
    expect(p.read(ref)).toEqual(['{"mode":"machine-local","schema":2}']);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await p.apply([{ workspaceId: 'ws-a', key: STORAGE_ITEM, value: null }]);
    expect(existsSync(file)).toBe(false);
    expect(writes).toBe(2);
    expect(() => p.read([{ workspaceId: 'ws-a', key: 'other' }])).toThrow();
  });

  it('a source ID is never a path', () => {
    expect(migrationSourceDir('/d', '../../etc')).toBeNull();
    expect(migrationSourceDir('/d', 'migration-source-x/../y-20261218T200000Z')).toBeNull();
    expect(migrationSourceDir('/d', 'migration-source-inst-1-20261218T200000Z')).toBe('/d/migration-sources/migration-source-inst-1-20261218T200000Z');
  });
});
