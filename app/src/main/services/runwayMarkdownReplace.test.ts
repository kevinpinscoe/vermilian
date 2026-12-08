// Replace existing Runway through Markdown import (VERM-225): the store's
// replace transaction, Apply in Replace mode (validation before any write, the
// recovery copy, failure handling, workspace isolation) and Restore after a
// replace, against a real Runway database, the real pre-import backup and
// Clear Runway's recovery records. Synthetic keys and names only.

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunwayImportApplyGroup, RunwayImportApplyRow, RunwayImportMatchArgs, RunwayImportMatchResult } from '../../shared/runwayImport';
import { destinationRows, type RunwaySavedIdentity } from '../../shared/runwayImportAppend';
import { planRunwayReplace } from '../../shared/runwayImportReplace';
import { createRunwayClearRecoveryStore, type RunwayClearRecoveryStore } from './runwayClear';
import { openRunwayDb } from './runwayDb';
import { pruneRunwayBackups, RunwayWriteGate, writeRunwayBackup } from './runwayImport';
import { createRunwayItemHandlers, type RunwayItemHandlers } from './runwayItemIpc';
import { createRunwayItemStore, RunwayItemStoreError, type RunwayItemStore } from './runwayItemStore';
import { createRunwayMarkdownApply, validateApplyArgs, type RunwayMarkdownApplyDeps } from './runwayMarkdownApply';

const A = 'ws-a';
const B = 'ws-b';
const CONN = 'youtrack https://yt.example.test youtrack-1';

let dir: string;
let backupDir: string;
let db: DatabaseSync;
let store: RunwayItemStore;
let recovery: RunwayClearRecoveryStore;
let handlers: RunwayItemHandlers;
let tick: number;
let events: string[];
let unreadable: Set<string>;

beforeEach(() => {
  tick = 0;
  events = [];
  unreadable = new Set();
  dir = mkdtempSync(join(tmpdir(), 'vermilian-runway-replace-'));
  backupDir = join(dir, 'runway-backups');
  db = openRunwayDb(join(dir, 'runway-metadata.sqlite'));
  store = createRunwayItemStore(db, () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000));
  recovery = createRunwayClearRecoveryStore(dir, backupDir);
  handlers = createRunwayItemHandlers({
    store: () => store,
    gate: new RunwayWriteGate(),
    workspaces: async () => ({ activeId: A, workspaces: [{ id: A }, { id: B }] }),
    generation: () => 0,
    clear: { recovery, backup: async () => writeRunwayBackup(db, backupDir) },
  });
  // A: This week / A-1 / note / A-2 / A-3 / Later / A-4
  store.addSection(A, 'This week');
  store.addIssue(A, 'yt:A-1');
  store.addNote(A, 'Ship the reader first.', { depth: 1 });
  store.addIssue(A, 'yt:A-2');
  store.addIssue(A, 'yt:A-3');
  store.addSection(A, 'Later');
  store.addIssue(A, 'yt:A-4');
  store.addIssue(B, 'yt:B-1');
  store.addNote(B, 'B note');
  db.prepare(`INSERT INTO runway_entry (workspace_id, issue_id, focus, focus_rank, why_now, deferred, updated_at) VALUES (?, ?, 1, 1, 'because', 0, '2026-01-01T00:00:00Z')`).run(A, 'jira:ABC-1');
  db.prepare(`INSERT INTO dismissal (workspace_id, issue_id, dismissed_week_of) VALUES (?, ?, '2026-12-07')`).run(A, 'yt:A-9');
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const full = (ws: string) => store.list(ws).map(({ itemId, kind, position, depth, text, addedAt, updatedAt }) => ({ itemId, kind, position, depth, text, addedAt, updatedAt }));
const shape = (ws: string) => store.list(ws).map((r) => (r.kind === 'issue' ? r.itemId : `${r.kind}:${r.text}@${r.depth}`));
const others = () => ({
  entries: db.prepare('SELECT * FROM runway_entry ORDER BY workspace_id, issue_id').all(),
  dismissals: db.prepare('SELECT * FROM dismissal ORDER BY workspace_id, issue_id').all(),
});

const t = (key: string, line = 1): RunwayImportApplyRow => ({ kind: 'ticket', issueId: `yt:${key}`, text: key, line });
const sec = (text: string, depth = 0): RunwayImportApplyRow => ({ kind: 'section', text, depth, line: 1 });
const nt = (text: string, depth = 0): RunwayImportApplyRow => ({ kind: 'note', text, depth, line: 1 });

/** The file: This week / A-3 / A-1 / new A-5 / note / Done — A-2, A-4, Later and the old note go. */
const FILE = [sec('This week'), t('A-3'), t('A-1'), t('A-5'), nt('Reader before sync.', 1), sec('Done')];

function identities(ws: string): Record<string, RunwaySavedIdentity> {
  return Object.fromEntries(
    store
      .list(ws)
      .filter((r) => r.kind === 'issue')
      .map((r) => [
        r.itemId,
        unreadable.has(r.itemId)
          ? { itemId: r.itemId, state: 'unverified' as const, key: r.itemId.slice(3), reason: 'not readable' }
          : { itemId: r.itemId, state: 'resolved' as const, key: r.itemId.slice(3), aliases: [r.itemId] },
      ]),
  );
}

/** The group as the preview sends it: the plan worked out against the Runway now. */
function group(ws: string, rows: RunwayImportApplyRow[] = FILE): RunwayImportApplyGroup {
  const dest = destinationRows(store.list(ws));
  const plan = planRunwayReplace(rows, [], dest, identities(ws));
  return { groupKey: 'g0', target: { kind: 'existing', workspaceId: ws }, connectionKey: CONN, rows, mode: 'replace', destination: { rows: dest, append: [], keep: plan.keep } };
}

function apply(over: Partial<RunwayMarkdownApplyDeps> = {}) {
  return createRunwayMarkdownApply({
    workspaces: {
      list: async () => [
        { id: A, name: 'Reader' },
        { id: B, name: 'Platform' },
      ],
      create: async () => ({ ok: false, error: 'not in this test' }),
      remove: async () => ({ ok: true }),
    },
    match: async (args: RunwayImportMatchArgs): Promise<RunwayImportMatchResult> => ({
      ok: true,
      groups: args.groups.map((g) => ({
        groupKey: g.groupKey,
        workspaceId: g.workspaceId,
        ok: true as const,
        connectionKey: CONN,
        candidates: g.candidates.map((c) => ({ ...c, status: 'matched' as const, ticket: { issueId: `yt:${c.text}`, key: c.text, summary: c.text } })),
      })),
    }),
    identify: async ({ workspaceId }) => ({ ok: true, connectionKey: CONN, items: Object.values(identities(workspaceId)) }),
    connectionKey: async () => CONN,
    gate: new RunwayWriteGate(),
    store: () => store,
    backup: async () => {
      events.push('backup');
      return writeRunwayBackup(db, backupDir);
    },
    recovery,
    now: () => new Date(Date.UTC(2026, 11, 8, 10)),
    ...over,
  });
}

describe('store: replace in appendImport', () => {
  it('makes the Runway exactly the rows given, keeping retained rows’ IDs and added dates', () => {
    const before = full(A);
    const byId = new Map(before.map((r) => [r.itemId, r]));
    const sectionId = before[0].itemId;
    store.appendImport([
      {
        workspaceId: A,
        expected: destinationRows(store.list(A)),
        replace: true,
        rows: [
          { kind: 'keep', itemId: sectionId, depth: 0 },
          { kind: 'keep', itemId: 'yt:A-3', depth: 0 },
          { kind: 'issue', issueId: 'yt:A-5' },
          { kind: 'keep', itemId: 'yt:A-1', depth: 0 },
          { kind: 'note', text: 'new', depth: 2 },
        ],
      },
    ]);
    const after = full(A);
    expect(after.map((r) => r.itemId).slice(0, 2)).toEqual([sectionId, 'yt:A-3']);
    expect(after.map((r) => r.position)).toEqual([1, 2, 3, 4, 5]);
    expect(shape(A)).toEqual(['section:This week@0', 'yt:A-3', 'yt:A-5', 'yt:A-1', 'note:new@2']);
    // Retained rows keep the date they were added; an unmoved one keeps its updated date too.
    expect(after[0]).toEqual(byId.get(sectionId));
    expect(after[1].addedAt).toBe(byId.get('yt:A-3')?.addedAt);
    expect(after[1].updatedAt).not.toBe(byId.get('yt:A-3')?.updatedAt);
    expect(shape(B)).toEqual(['yt:B-1', 'note:B note@0']);
  });

  it('a kept section or note takes the depth given; a kept ticket keeps its own', () => {
    const noteId = store.list(A).find((r) => r.kind === 'note')?.itemId as string;
    store.appendImport([
      {
        workspaceId: A,
        expected: destinationRows(store.list(A)),
        replace: true,
        rows: [
          { kind: 'keep', itemId: noteId, depth: 3 },
          { kind: 'keep', itemId: 'yt:A-1', depth: 2 },
        ],
      },
    ]);
    expect(store.list(A).map((r) => [r.itemId, r.depth])).toEqual([
      [noteId, 3],
      ['yt:A-1', 0],
    ]);
  });

  it('refuses, writing nothing, when the Runway changed or a kept row is not on it', () => {
    const before = full(A);
    const expected = destinationRows(store.list(A)).slice(1);
    expect(() => store.appendImport([{ workspaceId: A, expected, replace: true, rows: [{ kind: 'issue', issueId: 'yt:A-5' }] }])).toThrow(RunwayItemStoreError);
    expect(() =>
      store.appendImport([{ workspaceId: A, expected: destinationRows(store.list(A)), replace: true, rows: [{ kind: 'keep', itemId: 'yt:A-404', depth: 0 }] }]),
    ).toThrow(/no longer on/);
    expect(() =>
      store.appendImport([
        { workspaceId: A, expected: destinationRows(store.list(A)), replace: true, rows: [{ kind: 'keep', itemId: 'yt:A-1', depth: 0 }, { kind: 'issue', issueId: 'yt:A-1' }] },
      ]),
    ).toThrow(/both kept and added/);
    expect(full(A)).toEqual(before);
  });

  it('a failure inside the transaction rolls every workspace back', () => {
    const beforeA = full(A);
    const beforeB = full(B);
    // B's append is refused inside the same transaction (its expected rows are wrong).
    expect(() =>
      store.appendImport([
        { workspaceId: A, expected: destinationRows(store.list(A)), replace: true, rows: [{ kind: 'issue', issueId: 'yt:A-5' }] },
        { workspaceId: B, expected: [], rows: [{ kind: 'issue', issueId: 'yt:B-2' }] },
      ]),
    ).toThrow(RunwayItemStoreError);
    expect(full(A)).toEqual(beforeA);
    expect(full(B)).toEqual(beforeB);
  });
});

describe('Apply in Replace mode', () => {
  it('validates the replace plan field by field', () => {
    const g = group(A);
    expect(typeof validateApplyArgs({ groups: [g] })).toBe('object');
    expect(validateApplyArgs({ groups: [{ ...g, mode: 'swap' }] })).toMatch(/added to or replaces/);
    expect(validateApplyArgs({ groups: [{ ...g, destination: { ...g.destination, keep: undefined } }] })).toMatch(/needs, per row/);
    expect(validateApplyArgs({ groups: [{ ...g, destination: { ...g.destination, keep: g.destination?.keep?.slice(1) } }] })).toMatch(/needs, per row/);
    expect(validateApplyArgs({ groups: [{ ...g, destination: { ...g.destination, append: [0] } }] })).toMatch(/appends nothing/);
    expect(validateApplyArgs({ groups: [{ ...g, mode: undefined }] })).toMatch(/Only a replaced Runway keeps rows/);
    const created = { groupKey: 'g1', target: { kind: 'new', name: 'N', connectionWorkspaceId: A }, connectionKey: CONN, rows: FILE, mode: 'replace' };
    expect(validateApplyArgs({ groups: [created] })).toMatch(/Only an existing workspace/);
  });

  it('replaces exactly, writes the recovery copy first, and leaves everything else as it was', async () => {
    const beforeA = full(A);
    const beforeB = full(B);
    const rest = others();
    const r = await apply()({ groups: [group(A)] });
    expect(r).toMatchObject({ ok: true, workspaces: [{ workspaceId: A, replaced: true, rows: FILE.length, created: false }] });
    expect(shape(A)).toEqual(['section:This week@0', 'yt:A-3', 'yt:A-1', 'yt:A-5', 'note:Reader before sync.@1', 'section:Done@0']);
    // Retained rows are the same stored rows.
    const was = new Map(beforeA.map((x) => [x.itemId, x]));
    for (const row of full(A).filter((x) => was.has(x.itemId))) expect(row.addedAt).toBe(was.get(row.itemId)?.addedAt);
    expect(full(B)).toEqual(beforeB);
    expect(others()).toEqual(rest);
    const rec = recovery.read(A);
    expect(rec).toMatchObject({ cause: 'replace', clearedAt: '2026-12-08T10:00:00.000Z', tickets: 4, sections: 2, notes: 1 });
    expect(existsSync(join(backupDir, rec?.backup ?? 'missing'))).toBe(true);
    expect(recovery.read(B)).toBeNull();
  });

  it('refuses before any backup or write when a saved ticket cannot be read, or the plan differs from the preview', async () => {
    const before = full(A);
    unreadable.add('yt:A-4');
    const g = group(A);
    expect(await apply()({ groups: [g] })).toMatchObject({ ok: false, code: 'review', problems: [{ reason: 'unable-to-verify' }] });
    unreadable.clear();
    const stale = { ...g, destination: { ...g.destination!, keep: g.destination!.keep!.map(() => null) } };
    expect(await apply()({ groups: [stale] })).toMatchObject({ ok: false, code: 'review', problems: [{ reason: 'replace-changed' }] });
    // A row edited since the preview: nothing is written.
    const preview = group(A);
    store.addNote(A, 'added after the preview');
    const changed = full(A);
    expect(await apply()({ groups: [preview] })).toMatchObject({ ok: false, code: 'review', problems: [{ reason: 'runway-changed' }] });
    expect(full(A)).toEqual(changed);
    expect(before.length + 1).toBe(changed.length);
    expect(events).toEqual([]);
    expect(recovery.read(A)).toBeNull();
  });

  it('says there is nothing to change when the Runway already is the file', async () => {
    const same = store.list(A).map((r): RunwayImportApplyRow => (r.kind === 'issue' ? t(r.itemId.slice(3)) : { kind: r.kind, text: r.text as string, depth: r.depth, line: 1 }));
    expect(await apply()({ groups: [group(A, same)] })).toMatchObject({ ok: false, code: 'nothing-new', error: expect.stringMatching(/Nothing to change/) });
    expect(events).toEqual([]);
  });

  it('a failed backup or a failed write leaves the Runway and the previous record as they were', async () => {
    const before = full(A);
    expect(await apply({ backup: async () => Promise.reject(new Error('disk full')) })({ groups: [group(A)] })).toMatchObject({ ok: false, code: 'backup-failed' });
    expect(full(A)).toEqual(before);
    expect(recovery.read(A)).toBeNull();
    const failing = { list: (id: string) => store.list(id), appendImport: () => { throw new Error('database is locked'); } };
    const r = await apply({ store: () => failing })({ groups: [group(A)] });
    expect(r).toMatchObject({ ok: false, code: 'write-failed', error: expect.stringMatching(/database is locked/) });
    expect(full(A)).toEqual(before);
    expect(recovery.read(A)).toBeNull();
  });

  it('a failed write puts back the record a previous Clear Runway left', async () => {
    const prior = { backup: 'runway-before-import-earlier.sqlite', clearedAt: '2026-12-01T00:00:00.000Z', tickets: 1, sections: 0, notes: 0 };
    recovery.write(A, prior);
    const failing = { list: (id: string) => store.list(id), appendImport: () => { throw new Error('database is locked'); } };
    await apply({ store: () => failing })({ groups: [group(A)] });
    expect(recovery.read(A)).toEqual(prior);
  });

  it('a group added and a group replaced apply together, each to its own Runway', async () => {
    const add: RunwayImportApplyGroup = {
      groupKey: 'g1',
      target: { kind: 'existing', workspaceId: B },
      connectionKey: CONN,
      rows: [t('B-1'), t('B-2')],
      destination: { rows: destinationRows(store.list(B)), append: [1] },
    };
    const r = await apply()({ groups: [group(A), add] });
    expect(r.ok).toBe(true);
    expect(shape(B)).toEqual(['yt:B-1', 'note:B note@0', 'yt:B-2']);
    expect(shape(A)).toContain('yt:A-5');
    expect(recovery.read(B)).toBeNull();
  });
});

describe('Restore after a replace', () => {
  it('puts the earlier Runway back exactly over the rows shown, then offers nothing more', async () => {
    const before = full(A);
    await apply()({ groups: [group(A)] });
    expect(await handlers.clearRecovery({ workspaceId: A })).toMatchObject({ ok: true, recovery: { cause: 'replace', tickets: 4 } });
    const shown = store.list(A).map((r) => r.itemId);
    const backups = readdirSync(backupDir).length;
    const r = await handlers.clearRestore({ workspaceId: A, expectedItemIds: shown });
    expect(r.ok).toBe(true);
    expect(full(A)).toEqual(before);
    // The imported rows Restore removed were backed up first.
    expect(readdirSync(backupDir).length).toBe(backups + 1);
    expect(await handlers.clearRecovery({ workspaceId: A })).toEqual({ ok: true, recovery: null });
  });

  it('refuses when the Runway changed since Restore was chosen, or without the rows shown', async () => {
    await apply()({ groups: [group(A)] });
    const shown = store.list(A).map((r) => r.itemId);
    store.addIssue(A, 'yt:A-8');
    const now = full(A);
    expect(await handlers.clearRestore({ workspaceId: A, expectedItemIds: shown })).toMatchObject({ ok: false, code: 'runway-changed' });
    expect(await handlers.clearRestore({ workspaceId: A })).toMatchObject({ ok: false, code: 'runway-not-empty' });
    expect(full(A)).toEqual(now);
    expect(recovery.read(A)).toMatchObject({ cause: 'replace' });
  });

  it('a cleared Runway is never restored over rows, and its record cannot be dismissed', async () => {
    const ids = store.list(A).map((r) => r.itemId);
    await handlers.clear({ workspaceId: A, expectedItemIds: ids });
    store.addIssue(A, 'yt:A-8');
    const now = full(A);
    expect(await handlers.clearRestore({ workspaceId: A, expectedItemIds: ['yt:A-8'] })).toMatchObject({ ok: false, code: 'runway-not-empty' });
    expect(await handlers.clearDismiss({ workspaceId: A })).toMatchObject({ ok: false, code: 'invalid-args' });
    expect(full(A)).toEqual(now);
    expect(recovery.read(A)).toMatchObject({ tickets: 4 });
  });

  it('Keep this Runway removes the replace record and nothing else', async () => {
    await apply()({ groups: [group(A)] });
    const now = full(A);
    expect((await handlers.clearDismiss({ workspaceId: A })).ok).toBe(true);
    expect(recovery.read(A)).toBeNull();
    expect(full(A)).toEqual(now);
    expect(await handlers.clearDismiss({ workspaceId: A })).toMatchObject({ ok: false, code: 'no-recovery' });
  });

  it('Keep this Runway leaves the backup in place; it then follows the normal retention, like any other backup', async () => {
    await apply()({ groups: [group(A)] });
    const kept = recovery.read(A)?.backup as string;
    expect(recovery.protectedBackups()).toEqual([join(backupDir, kept)]);
    await handlers.clearDismiss({ workspaceId: A });
    // Not deleted, and no longer protected beyond the normal retention.
    expect(existsSync(join(backupDir, kept))).toBe(true);
    expect(recovery.protectedBackups()).toEqual([]);
    // The normal retention (the newest RUNWAY_BACKUP_KEEP) keeps it while it is among the newest...
    for (let i = 0; i < 3; i++) {
      const written = await writeRunwayBackup(db, backupDir, new Date(Date.UTC(2027, 0, 1, 0, 0, i)));
      pruneRunwayBackups(backupDir, 10, [written, ...recovery.protectedBackups()]);
    }
    expect(existsSync(join(backupDir, kept))).toBe(true);
    // ...and removes it only once ten newer backups exist.
    for (let i = 3; i < 10; i++) {
      const written = await writeRunwayBackup(db, backupDir, new Date(Date.UTC(2027, 0, 1, 0, 0, i)));
      pruneRunwayBackups(backupDir, 10, [written, ...recovery.protectedBackups()]);
    }
    expect(existsSync(join(backupDir, kept))).toBe(false);
  });
});
