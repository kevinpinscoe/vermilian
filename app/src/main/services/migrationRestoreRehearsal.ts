// The restore rehearsal (VERM-253, AI-151): moves a profile to machine-local
// storage, changes its data as later use and an older build would, restores it
// and compares every file. Used by migrationRestore.test.ts on synthetic
// profiles, and by scripts/rehearse-migration-restore.sh on a copy Kevin made.
// Never imported by the application.
//
// Nothing is contacted. YouTrack's configuration articles are replaced by
// generated ones, one per workspace ID found in the profile, because the
// restore puts back local files only: what the articles say does not matter to
// it. The summary holds file names, SHA-256 sums, row counts and modes; the
// script leaves the sums out of its evidence.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MigrationSelection, SourceArticle } from '../../shared/machineLocalMigration';
import { RESTORE_ORDER } from '../../shared/migrationRestore';
import { parseLocalStorageState } from '../../shared/storageActivation';
import { isValidWorkspaceId, WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { previewMigrationRestore, requestMigrationRestore, runMigrationRestore, SimulatedCrash, type MigrationRestoreDeps, type RestoreKillPoint } from './migrationRestore';
import { captureMigrationSource, discoverSourceWorkspaces, migrationPreflight, readArticles, verifyMigrationSource } from './migrationSource';
import { OperationJournal } from './operationJournal';
import { openRunwayDb } from './runwayDb';
import { StateStore, timerWorklogBlockers } from './stateStore';
import { readPrecommitFacts, WorkspaceMigration, type MigrationSourceView } from './workspaceMigrationApply';

/** Reserved: resolves nowhere. */
const SERVER = 'https://rehearsal.invalid';
const RUNWAY = 'runway-metadata.sqlite';
const STATE = 'vermilian-state.sqlite';

export const sha256File = (file: string): string | null => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null);

/** SHA-256 of each file the restore covers (null: absent). */
export function restoredFiles(dir: string): Record<string, string | null> {
  return Object.fromEntries(RESTORE_ORDER.map((n) => [n, sha256File(join(dir, n))]));
}

/** Row counts, and one digest of every row of every table. */
export function logicalContent(file: string): { rows: number; digest: string } | null {
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const h = createHash('sha256');
    let rows = 0;
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
    for (const { name } of tables) {
      const lines = (db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[]).map((r) => JSON.stringify(r)).sort();
      rows += lines.length;
      h.update(`${name}\n${lines.join('\n')}\n`);
    }
    return { rows, digest: h.digest('hex') };
  } finally {
    db.close();
  }
}

async function loadSource(dir: string): Promise<{ ok: true; view: MigrationSourceView } | { ok: false; message: string }> {
  const v = verifyMigrationSource(dir);
  if (!v.ok) return { ok: false, message: v.problems.join('; ') };
  const articles = readArticles(dir) ?? [];
  const found = await discoverSourceWorkspaces(v.manifest.storageMode, articles, v.manifest.serverUrl);
  if (!found.ok) return { ok: false, message: found.message };
  return { ok: true, view: { dir, manifest: v.manifest, articles, workspaces: found.workspaces } };
}

export interface OpenComputer {
  store: StateStore;
  journal: OperationJournal;
  restore: MigrationRestoreDeps;
  close(): void;
}

/** The stores as a start opens them. */
export async function openComputer(dataDir: string): Promise<OpenComputer> {
  const store = new StateStore({ dataDir });
  const status = store.open();
  if (status.state !== 'ready') throw new Error(`The state database is ${status.state}: ${status.detail}`);
  const journal = new OperationJournal(store);
  await journal.settleInterrupted();
  return { store, journal, restore: { dataDir, store, journal, timerRunning: false }, close: () => store.close() };
}

function document(id: string, order: number): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION, workspaceId: id, name: `Rehearsal ${order + 1}`, order,
    backend: { kind: 'youtrack', serverUrl: SERVER, credentialRef: 'youtrack-1' },
    ai: { credentialRef: null }, folders: [], boards: {}, dismissals: {},
  } as WorkspaceDocument;
}

function articlesFor(mode: 'legacy' | 'per-workspace', ids: string[]): SourceArticle[] {
  if (mode === 'per-workspace') {
    return ids.map((id, i) => ({ role: 'workspace', articleId: `R-${i}`, idReadable: null, summary: `_vermilian-ws-${id}`, updated: 1, content: JSON.stringify(document(id, i)) }));
  }
  const config = { version: 1, activeWorkspaceId: ids[0], workspaces: ids.map((id, i) => ({ id, name: `Rehearsal ${i + 1}`, order: i, folders: [] })), boards: {}, dismissals: {} };
  return [{ role: 'config', articleId: 'R-0', idReadable: null, summary: '_vermilian-config', updated: 1, content: JSON.stringify(config) }];
}

/** The workspace IDs this profile holds local data for, the active one first. */
function workspaceIds(dataDir: string): { active: string; ids: string[] } {
  let active = '';
  try {
    active = String((JSON.parse(readFileSync(join(dataDir, 'active-workspace.json'), 'utf8')) as { activeWorkspaceId?: unknown }).activeWorkspaceId ?? '');
  } catch {
    // None stored: a generated one stands in.
  }
  const ids = new Set<string>();
  if (existsSync(join(dataDir, RUNWAY))) {
    const db = new DatabaseSync(join(dataDir, RUNWAY), { readOnly: true });
    try {
      for (const r of db.prepare('SELECT DISTINCT workspace_id AS w FROM runway_item ORDER BY 1').all() as { w: string }[]) ids.add(r.w);
    } finally {
      db.close();
    }
  }
  if (!isValidWorkspaceId(active)) active = 'rehearsal-active';
  ids.delete(active);
  return { active, ids: [active, ...[...ids].filter(isValidWorkspaceId)] };
}

export interface Moved {
  sourceDir: string;
  storageMode: 'legacy' | 'per-workspace';
  workspaces: number;
  operationId: string;
}

/** The real move (VERM-251, VERM-252) on this profile, from generated articles. */
export async function moveProfile(dataDir: string, operationId: string, now = new Date()): Promise<Moved> {
  if (existsSync(join(dataDir, RUNWAY))) openRunwayDb(join(dataDir, RUNWAY)).close(); // as the app opens it, an older schema included
  const c = await openComputer(dataDir);
  try {
    const raw = existsSync(join(dataDir, 'workspace-storage.json')) ? readFileSync(join(dataDir, 'workspace-storage.json'), 'utf8') : null;
    const local = parseLocalStorageState(raw);
    const refusals = migrationPreflight({
      local: { mode: local.state.mode, corrupt: local.corrupt },
      timerBlockers: timerWorklogBlockers(dataDir, 'moving workspaces'),
      journal: { state: 'ready' },
      unfinished: c.store.unfinishedState(),
      youtrackConfigured: true,
    });
    const mode = local.state.mode;
    if (refusals.length > 0 || mode === 'machine-local') throw new Error(`The profile cannot be moved: ${refusals.map((r) => r.message).join(' ')}`);
    const { active, ids } = workspaceIds(dataDir);
    const captured = captureMigrationSource({
      dataDir, installationId: c.store.installationId as string, storageMode: mode, serverUrl: SERVER, activeWorkspaceId: active, articles: articlesFor(mode, ids), now,
    });
    if (!captured.ok) throw new Error(captured.message);
    const loaded = await loadSource(captured.dir);
    if (!loaded.ok) throw new Error(loaded.message);
    const selection: MigrationSelection = { selected: ids, preserved: [], quarantined: [] };
    const wm = new WorkspaceMigration({
      store: c.store, journal: c.journal, dataDir, storageFile: join(dataDir, 'workspace-storage.json'), loadSource,
      precommitFacts: async (view) => readPrecommitFacts(dataDir, c.store, view, false),
    });
    const r = await wm.apply(loaded.view, selection, active, operationId);
    if (!r.ok) throw new Error(r.message);
    return { sourceDir: captured.dir, storageMode: mode, workspaces: ids.length, operationId };
  } finally {
    c.close();
  }
}

/** What use after the move leaves behind: a cache an incompatible older build rewrote, changed settings, another active workspace, new Runway rows. */
export function changeAfterMove(dataDir: string): void {
  writeFileSync(join(dataDir, 'workspace-config.json'), JSON.stringify({ workspaces: [{ id: 'written-by-an-older-build', name: 'Not from before the move', order: 0, folders: [] }] }));
  writeFileSync(join(dataDir, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: 'changed-after-the-move' }));
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(readFileSync(join(dataDir, 'app-config.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    // None before the move: created now.
  }
  writeFileSync(join(dataDir, 'app-config.json'), JSON.stringify({ ...config, changedAfterTheMove: true }));
  const db = openRunwayDb(join(dataDir, RUNWAY));
  try {
    const at = '2026-12-21T12:00:00.000Z';
    db.prepare("INSERT INTO runway_item (workspace_id, item_id, kind, position, depth, text, added_at, updated_at) VALUES ('added-after-the-move', 'note:rehearsal', 'note', 1, 0, 'added after the move', ?, ?)").run(at, at);
  } finally {
    db.close();
  }
}

/** Previews and confirms the restore, as the window does. */
export async function confirmRestore(dataDir: string, now = new Date()): Promise<void> {
  const c = await openComputer(dataDir);
  try {
    const p = await previewMigrationRestore(c.restore);
    if (!p.ok) throw new Error(p.refusals.join(' '));
    const r = await requestMigrationRestore(c.restore, p.preview, now);
    if (!r.ok) throw new Error(r.message);
  } finally {
    c.close();
  }
}

export interface RehearsalSummary {
  pass: boolean;
  storageMode: string;
  workspaces: number;
  interruptedAt: RestoreKillPoint | null;
  outcome: string;
  files: { name: string; source: string | null; beforeRestore: string | null; restored: string | null; identical: boolean; displacedKept: boolean }[];
  databases: { name: string; rowsBeforeMove: number | null; rowsRestored: number | null; sameContent: boolean }[];
  opensAfterwards: boolean;
}

/** The whole rehearsal on `dataDir`, which it changes: only ever a throwaway copy. */
export async function rehearseRestore(dataDir: string, operationId: string, interruptAt: RestoreKillPoint | null = null): Promise<RehearsalSummary> {
  // Opened once first, so a schema upgrade this version would make anyway is not taken for a difference.
  (await openComputer(dataDir)).close();
  if (existsSync(join(dataDir, RUNWAY))) openRunwayDb(join(dataDir, RUNWAY)).close();
  const contentBefore: Record<string, ReturnType<typeof logicalContent>> = { [RUNWAY]: logicalContent(join(dataDir, RUNWAY)), [STATE]: logicalContent(join(dataDir, STATE)) };

  const moved = await moveProfile(dataDir, operationId);
  changeAfterMove(dataDir);
  await confirmRestore(dataDir);
  const before = restoredFiles(dataDir);
  if (interruptAt) {
    try {
      runMigrationRestore(dataDir, { at: (p) => { if (p === interruptAt) throw new SimulatedCrash(p); } });
      throw new Error(`The restore was not interrupted at ${interruptAt}`);
    } catch (err) {
      if (!(err instanceof SimulatedCrash)) throw err;
    }
  }
  const run = runMigrationRestore(dataDir);
  const displaced = run.state === 'done' ? run.result.displacedDir : null;
  const source = restoredFiles(moved.sourceDir);
  const after = restoredFiles(dataDir);
  const files = RESTORE_ORDER.map((name) => ({
    name, source: source[name], beforeRestore: before[name], restored: after[name],
    identical: after[name] === source[name],
    displacedKept: displaced !== null && sha256File(join(displaced, name)) === before[name],
  }));
  const databases = [RUNWAY, STATE].map((name) => {
    const was = contentBefore[name];
    const is = logicalContent(join(dataDir, name));
    return { name, rowsBeforeMove: was?.rows ?? null, rowsRestored: is?.rows ?? null, sameContent: (was?.digest ?? null) === (is?.digest ?? null) };
  });
  const sideFiles = readdirSync(dataDir).filter((n) => /\.sqlite-(wal|journal|shm)$/.test(n));
  // The next start opens it all, still in the storage mode from before the move.
  let opensAfterwards = false;
  if (sideFiles.length === 0) {
    const c = await openComputer(dataDir);
    c.close();
    if (existsSync(join(dataDir, RUNWAY))) openRunwayDb(join(dataDir, RUNWAY)).close();
    const raw = existsSync(join(dataDir, 'workspace-storage.json')) ? readFileSync(join(dataDir, 'workspace-storage.json'), 'utf8') : null;
    opensAfterwards = parseLocalStorageState(raw).state.mode === moved.storageMode;
  }
  const outcome = run.state === 'done' ? run.result.outcome : run.state;
  return {
    pass: outcome === 'restored' && opensAfterwards && files.every((f) => f.identical && f.displacedKept) && databases.every((d) => d.sameContent),
    storageMode: moved.storageMode, workspaces: moved.workspaces, interruptedAt: interruptAt, outcome, files, databases, opensAfterwards,
  };
}
