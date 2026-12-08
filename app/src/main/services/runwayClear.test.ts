// Clear Runway and its recovery (VERM-224): the store operations, the
// recovery records and the handlers, against a real Runway database and the
// real pre-import backup mechanism.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeIssueId } from '../../shared/tracker';
import { createRunwayClearRecoveryStore, RUNWAY_CLEAR_RECOVERY_FILENAME, type RunwayClearRecoveryStore } from './runwayClear';
import { openRunwayDb } from './runwayDb';
import { pruneRunwayBackups, RunwayWriteGate, writeRunwayBackup } from './runwayImport';
import { createRunwayItemHandlers, type RunwayItemHandlers, type RunwayWorkspaces } from './runwayItemIpc';
import { createRunwayItemStore, RunwayItemStoreError, type RunwayItemStore } from './runwayItemStore';

// Synthetic IDs only: this is a public repository.
const yt = (id: string) => encodeIssueId('youtrack', id);
const A = 'ws-a';
const B = 'ws-b';

let dir: string;
let backupDir: string;
let db: DatabaseSync;
let store: RunwayItemStore;
let recovery: RunwayClearRecoveryStore;
let handlers: RunwayItemHandlers;
let config: RunwayWorkspaces;
let generation: number;
let tick: number;
let backupFails: boolean;
let storeOverride: RunwayItemStore | null;

function seed(ws: string, prefix: string) {
  store.addSection(ws, `${prefix} section`);
  store.addIssue(ws, yt(`${prefix}-1`));
  store.addNote(ws, `${prefix} note`, { depth: 1 });
  store.addIssue(ws, yt(`${prefix}-2`));
}

function snapshot(ws: string) {
  return store.list(ws).map(({ itemId, kind, position, depth, text, addedAt, updatedAt }) => ({ itemId, kind, position, depth, text, addedAt, updatedAt }));
}

function otherTables() {
  return {
    entries: db.prepare('SELECT * FROM runway_entry ORDER BY workspace_id, issue_id').all(),
    dismissals: db.prepare('SELECT * FROM dismissal ORDER BY workspace_id, issue_id').all(),
  };
}

beforeEach(() => {
  tick = 0;
  generation = 0;
  backupFails = false;
  storeOverride = null;
  dir = mkdtempSync(join(tmpdir(), 'vermilian-runway-clear-'));
  backupDir = join(dir, 'runway-backups');
  db = openRunwayDb(join(dir, 'runway-metadata.sqlite'));
  store = createRunwayItemStore(db, () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000));
  recovery = createRunwayClearRecoveryStore(dir, backupDir);
  config = { activeId: A, workspaces: [{ id: A }, { id: B }] };
  handlers = createRunwayItemHandlers({
    store: () => storeOverride ?? store,
    gate: new RunwayWriteGate(),
    workspaces: async () => config,
    generation: () => generation,
    clear: {
      recovery,
      backup: async () => {
        if (backupFails) throw new Error('disk full');
        return writeRunwayBackup(db, backupDir);
      },
      now: () => new Date(Date.UTC(2026, 11, 7, 12)),
    },
  });
  seed(A, 'A');
  seed(B, 'B');
  db.prepare(`INSERT INTO runway_entry (workspace_id, issue_id, focus, focus_rank, why_now, deferred, updated_at) VALUES (?, ?, 1, 1, 'because', 0, '2026-01-01T00:00:00Z')`).run(A, 'jira:ABC-1');
  db.prepare(`INSERT INTO dismissal (workspace_id, issue_id, dismissed_week_of) VALUES (?, ?, '2026-12-07')`).run(A, 'yt:A-9');
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('store.clear and store.restore', () => {
  it('clear removes every row of one workspace and returns them; restore puts them back exactly', () => {
    const before = snapshot(A);
    const removed = store.clear(A, before.map((r) => r.itemId));
    expect(removed.map((r) => r.itemId)).toEqual(before.map((r) => r.itemId));
    expect(store.list(A)).toEqual([]);
    expect(store.list(B)).toHaveLength(4);
    store.restore(A, before);
    expect(snapshot(A)).toEqual(before);
  });

  it('clear refuses, removing nothing, when the rows are not the ones confirmed', () => {
    const before = snapshot(A);
    expect(() => store.clear(A, before.slice(1).map((r) => r.itemId))).toThrow(RunwayItemStoreError);
    expect(snapshot(A)).toEqual(before);
    expect(() => store.clear(A, [...before.map((r) => r.itemId)].reverse())).toThrow(/changed after the confirmation/);
    expect(snapshot(A)).toEqual(before);
  });

  it('restore refuses a non-empty Runway and an invalid order, writing nothing', () => {
    const before = snapshot(A);
    expect(() => store.restore(A, before)).toThrow(/not empty/);
    store.clear(A);
    const gap = before.map((r, i) => ({ ...r, position: i === 3 ? 9 : r.position }));
    expect(() => store.restore(A, gap)).toThrow(/not a valid Runway/);
    const dup = [...before.slice(0, 3), { ...before[0], position: 4 }];
    expect(() => store.restore(A, dup)).toThrow(/appears twice/);
    expect(store.list(A)).toEqual([]);
  });

  it('a failure part-way through restore rolls back to an empty Runway', () => {
    const before = snapshot(A);
    store.clear(A);
    // A row ID another workspace cannot affect, but the CHECK on depth rejects inside SQLite.
    const bad = before.map((r, i) => (i === 2 ? { ...r, kind: 'note' as const, depth: 3, text: '' } : r));
    expect(() => store.restore(A, bad)).toThrow();
    expect(store.list(A)).toEqual([]);
  });
});

describe('Clear Runway handlers', () => {
  it('clears the active workspace only, writes a recovery copy, and leaves everything else unchanged', async () => {
    const beforeA = snapshot(A);
    const beforeB = snapshot(B);
    const others = otherTables();
    const r = await handlers.clear({ workspaceId: A, expectedItemIds: beforeA.map((x) => x.itemId) });
    expect(r).toEqual({ ok: true, items: [] });
    expect(snapshot(B)).toEqual(beforeB);
    expect(otherTables()).toEqual(others);
    const rec = await handlers.clearRecovery({ workspaceId: A });
    expect(rec).toEqual({ ok: true, recovery: { clearedAt: '2026-12-07T12:00:00.000Z', tickets: 2, sections: 1, notes: 1, cause: 'clear' } });
    expect(await handlers.clearRecovery({ workspaceId: B })).toEqual({ ok: true, recovery: null });
  });

  it('restore returns the previous rows, order, sections and notes exactly, and only that workspace', async () => {
    const beforeA = snapshot(A);
    await handlers.clear({ workspaceId: A, expectedItemIds: beforeA.map((x) => x.itemId) });
    // B changes after A was cleared: restoring A must not take B back to the backup.
    store.addIssue(B, yt('B-3'));
    const changedB = snapshot(B);
    const r = await handlers.clearRestore({ workspaceId: A });
    expect(r.ok).toBe(true);
    expect(snapshot(A)).toEqual(beforeA);
    expect(snapshot(B)).toEqual(changedB);
    expect(await handlers.clearRecovery({ workspaceId: A })).toEqual({ ok: true, recovery: null });
    expect((await handlers.clearRestore({ workspaceId: A })).ok).toBe(false);
  });

  it('refuses another workspace, an empty Runway, and rows changed since confirming', async () => {
    const idsB = snapshot(B).map((x) => x.itemId);
    expect(await handlers.clear({ workspaceId: B, expectedItemIds: idsB })).toMatchObject({ ok: false, code: 'not-active-workspace' });
    expect(snapshot(B)).toHaveLength(4);
    const idsA = snapshot(A).map((x) => x.itemId);
    expect(await handlers.clear({ workspaceId: A, expectedItemIds: idsA.slice(1) })).toMatchObject({ ok: false, code: 'runway-changed' });
    expect(snapshot(A)).toHaveLength(4);
    expect(await handlers.clearRecovery({ workspaceId: A })).toEqual({ ok: true, recovery: null });
    await handlers.clear({ workspaceId: A, expectedItemIds: idsA });
    const first = await handlers.clearRecovery({ workspaceId: A });
    expect(await handlers.clear({ workspaceId: A, expectedItemIds: [] })).toMatchObject({ ok: false, code: 'nothing-to-clear' });
    expect(await handlers.clearRecovery({ workspaceId: A })).toEqual(first);
  });

  it('a failed backup or a failed write leaves the Runway and the previous record unchanged, and says so', async () => {
    const ids = snapshot(A).map((x) => x.itemId);
    backupFails = true;
    expect(await handlers.clear({ workspaceId: A, expectedItemIds: ids })).toMatchObject({ ok: false, error: 'disk full' });
    expect(snapshot(A)).toHaveLength(4);
    expect(existsSync(join(dir, RUNWAY_CLEAR_RECOVERY_FILENAME))).toBe(false);
    backupFails = false;
    storeOverride = { ...store, clear: () => { throw new Error('database is locked'); } };
    expect(await handlers.clear({ workspaceId: A, expectedItemIds: ids })).toMatchObject({ ok: false, error: 'database is locked' });
    storeOverride = null;
    expect(snapshot(A)).toHaveLength(4);
    expect(await handlers.clearRecovery({ workspaceId: A })).toEqual({ ok: true, recovery: null });
  });

  it('a workspace switch while Clear Runway waits cancels it', async () => {
    const ids = snapshot(A).map((x) => x.itemId);
    const pending = handlers.clear({ workspaceId: A, expectedItemIds: ids });
    generation++;
    expect(await pending).toMatchObject({ ok: false, code: 'cancelled' });
    expect(snapshot(A)).toHaveLength(4);
  });

  it('restore refuses a missing or damaged recovery copy and a non-empty Runway', async () => {
    const ids = snapshot(A).map((x) => x.itemId);
    await handlers.clear({ workspaceId: A, expectedItemIds: ids });
    store.addIssue(A, yt('A-7'));
    expect(await handlers.clearRestore({ workspaceId: A })).toMatchObject({ ok: false, code: 'runway-not-empty' });
    store.clear(A);
    const rec = recovery.read(A)!;
    writeFileSync(join(backupDir, rec.backup), 'not a database');
    expect(await handlers.clearRestore({ workspaceId: A })).toMatchObject({ ok: false, code: 'recovery-unreadable' });
    rmSync(join(backupDir, rec.backup));
    expect(await handlers.clearRecovery({ workspaceId: A })).toEqual({ ok: true, recovery: null });
    expect(await handlers.clearRestore({ workspaceId: A })).toMatchObject({ ok: false, code: 'recovery-unreadable' });
    expect(store.list(A)).toEqual([]);
  });
});

describe('recovery records', () => {
  it('a damaged record file is an error, never an empty set', async () => {
    writeFileSync(join(dir, RUNWAY_CLEAR_RECOVERY_FILENAME), '{not json');
    const ids = snapshot(A).map((x) => x.itemId);
    expect((await handlers.clear({ workspaceId: A, expectedItemIds: ids })).ok).toBe(false);
    expect(snapshot(A)).toHaveLength(4);
    expect(readFileSync(join(dir, RUNWAY_CLEAR_RECOVERY_FILENAME), 'utf8')).toBe('{not json');
  });

  it('backups a record names are protected from automatic retention', async () => {
    const ids = snapshot(A).map((x) => x.itemId);
    await handlers.clear({ workspaceId: A, expectedItemIds: ids });
    const kept = recovery.read(A)!.backup;
    for (let i = 0; i < 12; i++) {
      const written = await writeRunwayBackup(db, backupDir, new Date(Date.UTC(2027, 0, 1, 0, 0, i)));
      pruneRunwayBackups(backupDir, 3, [written, ...recovery.protectedBackups()]);
    }
    expect(existsSync(join(backupDir, kept))).toBe(true);
  });
});
