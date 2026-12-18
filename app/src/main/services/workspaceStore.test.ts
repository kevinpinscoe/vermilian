// Harness (AI-151) for the machine-local workspace store (VERM-245, ADR-0015 D2–D4):
// schema and migration, transactions, validation and revision increments.
// Each case records an expected and an observed verdict; with
// VERMILIAN_WS_EVIDENCE_DIR set, the run writes them to <dir>/summary.json.
//
// Fictional values only. Secret-shaped values are built at runtime from
// fragments so that no token-shaped literal exists in this public repository.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { defaultBoardConfig, dismissalKey } from '../../shared/boardConfig';
import { WORKSPACE_SCHEMA_VERSION, generateWorkspaceId, parseWorkspaceDocument, serialiseUpdatedWorkspaceDocument, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { trackerBindingWriteRefusal, type LegacyTrackerIdentities } from '../../shared/trackerIdentity';
import { ApplicationWriteGate } from './applicationWriteGate';
import { withFreshBindingCheck } from './localBindingWrite';
import { listPublishedBackups } from './stateBackup';
import { STATE_SCHEMA_VERSION, statePaths } from './stateDb';
import { inImmediateTransaction, pragmaInt } from './sqliteStore';
import { StateStore } from './stateStore';
import { damagePage, seedOperation, tableLeafPages, tamperLock, tamperOperation, tempDataDir } from './stateTestFixtures';
import {
  QUARANTINE_PAYLOAD_OMITTED,
  WorkspaceCheckRefusedError,
  WorkspaceStore,
  WorkspaceStoreError,
  createWorkspaceIn,
  type WorkspaceWriteCheck,
  getWorkspaceIn,
  membershipIdentities,
  trackerServerIdentity,
} from './workspaceStore';

const fakeToken = () => 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';

const dirs: string[] = [];
const stores: StateStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const verdicts: { name: string; pass: boolean; expected: unknown; observed: unknown }[] = [];
function verdict(name: string, expected: unknown, observed: unknown): void {
  const pass = JSON.stringify(expected) === JSON.stringify(observed);
  verdicts.push({ name, pass, expected, observed });
  expect(observed).toEqual(expected);
}
afterAll(() => {
  const dir = process.env.VERMILIAN_WS_EVIDENCE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const failed = verdicts.filter((v) => !v.pass).length;
  writeFileSync(join(dir, 'summary.json'), JSON.stringify({ harness: 'workspaceStore (VERM-245)', cases: verdicts.length, failed, verdicts }, null, 2));
});

function open(dataDir = newDir(), opts: Partial<ConstructorParameters<typeof StateStore>[0]> = {}): { s: StateStore; ws: WorkspaceStore; dataDir: string } {
  const s = new StateStore({ dataDir, now: () => new Date('2026-12-14T10:00:00Z'), ...opts });
  stores.push(s);
  s.open();
  return { s, ws: new WorkspaceStore(s), dataDir };
}

function newDir(): string {
  const d = tempDataDir();
  dirs.push(d);
  return d;
}

const A = 'ws-0a1b2c3d4e5f';
const B = 'ws-111111aaaaaa';

function ytDoc(id = A, overrides: Partial<WorkspaceDocument> = {}): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION,
    workspaceId: id,
    name: 'Workspace A',
    order: 0,
    backend: { kind: 'youtrack', serverUrl: 'https://youtrack.example.com/', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null },
    folders: [{ id: 'folder-1', name: 'Projects', order: 0, parentId: null, projectIds: ['0-12', '0-13'] }],
    boards: { '0-12': defaultBoardConfig('0-12') },
    dismissals: { [dismissalKey(id, '2-45')]: { workspace: id, issueId: '2-45', dismissedWeekOf: '2026-11-09' } },
    ...overrides,
  };
}

const rowOf = (s: StateStore, id: string) =>
  s.requireJournal('t').prepare('SELECT * FROM workspace WHERE id = ?').get(id) as { document: string; revision: number; state: string } | undefined;
const dismissalRows = (s: StateStore) =>
  (s.requireJournal('t').prepare('SELECT workspace_id, issue_id, dismissed_week_of FROM workspace_dismissal ORDER BY workspace_id, issue_id').all() as Record<string, string>[]).map(
    (r) => `${r.workspace_id}/${r.issue_id}/${r.dismissed_week_of}`,
  );

async function okRead(ws: WorkspaceStore, id: string) {
  const r = await ws.get(id);
  if (!r?.ok) throw new Error(`workspace ${id} did not read back`);
  return r.workspace;
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'none';
  } catch (err) {
    return err instanceof WorkspaceStoreError ? err.code : `other: ${(err as Error).message}`;
  }
}

describe('schema and migration', () => {
  it('a new database is created at the current schema (v4) with the workspace tables', () => {
    const { s } = open();
    const db = s.requireJournal('t');
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('workspace', 'workspace_dismissal', 'quarantined_workspace') ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    verdict('new database v4', { version: 4, tables: ['quarantined_workspace', 'workspace', 'workspace_dismissal'] }, { version: pragmaInt(db, 'user_version'), tables });
  });

  it('a v2 database migrates to v3 after a verified pre-migration backup, keeping its journal', async () => {
    const dataDir = newDir();
    const v2 = open(dataDir, { currentVersion: 2 });
    const installationId = v2.s.installationId;
    v2.s.close();
    const v3 = open(dataDir);
    const backups = listPublishedBackups(statePaths(dataDir).backups);
    const copy = new DatabaseSync(backups[0].path, { readOnly: true });
    const copyVersion = pragmaInt(copy, 'user_version');
    copy.close();
    await v3.ws.create(ytDoc());
    verdict(
      'migration v2 to v3',
      { status: 'ready', from: 2, version: STATE_SCHEMA_VERSION, backup: 'pre-migration', backupVersion: 2, installationKept: true, writable: true },
      {
        status: v3.s.status().state,
        from: (v3.s.status() as { migratedFrom?: { version: number } }).migratedFrom?.version,
        version: pragmaInt(v3.s.requireJournal('t'), 'user_version'),
        backup: backups.map((b) => b.kind).join(),
        backupVersion: copyVersion,
        installationKept: v3.s.installationId === installationId,
        writable: (await v3.ws.get(A))?.ok === true,
      },
    );
  });

  it('an older build refuses the v3 database rather than writing to it', () => {
    const dataDir = newDir();
    open(dataDir).s.close();
    const old = open(dataDir, { currentVersion: 2 });
    verdict('older build refuses v3', { state: 'unavailable' }, { state: old.s.status().state });
  });

  it('the table refuses invalid IDs and states even when written directly', () => {
    const { s } = open();
    const db = s.requireJournal('t');
    const insert = (id: string, state: string) => {
      try {
        db.prepare("INSERT INTO workspace (id, document, revision, state, updated_at) VALUES (?, '{}', 1, ?, 'x')").run(id, state);
        return 'accepted';
      } catch {
        return 'refused';
      }
    };
    verdict(
      'table constraints',
      { newId: 'accepted', legacyDefault: 'accepted', legacyMs: 'accepted', upper: 'refused', space: 'refused', empty: 'refused', badState: 'refused' },
      {
        newId: insert(generateWorkspaceId(), 'ready'),
        legacyDefault: insert('workspace-default', 'importing'),
        legacyMs: insert('workspace-1780000000000', 'migrating'),
        upper: insert('WS-ABC', 'ready'),
        space: insert('ws a', 'ready'),
        empty: insert('', 'ready'),
        badState: insert('ws-222222bbbbbb', 'deleted'),
      },
    );
  });
});

describe('identity', () => {
  it('workspace IDs are kept exactly, new and older forms alike', async () => {
    const { ws } = open();
    const fresh = generateWorkspaceId();
    for (const id of [fresh, 'workspace-default', 'workspace-1780000000000']) await ws.create(ytDoc(id));
    const ids = (await ws.list()).map((r) => (r.ok ? r.workspace.id : 'invalid'));
    verdict('IDs preserved', { freshShape: true, ids: [fresh, 'workspace-1780000000000', 'workspace-default'].sort() }, { freshShape: /^ws-[0-9a-f]{12}$/.test(fresh), ids: [...ids].sort() });
  });

  it('the installation ID is available from the state database and stable across restarts', () => {
    const { s, ws, dataDir } = open();
    const first = ws.installationId;
    const stored = (s.requireJournal('t').prepare('SELECT installation_id FROM installation').get() as { installation_id: string }).installation_id;
    s.close();
    const again = open(dataDir);
    verdict('installation ID', { uuid: true, fromDb: true, stable: true }, { uuid: /^[0-9a-f-]{36}$/.test(first ?? ''), fromDb: stored === first, stable: again.ws.installationId === first });
  });
});

describe('documents: validation, dismissals and revisions', () => {
  it('create stores revision 1 with the dismissals as rows; the document reads back whole', async () => {
    const { s, ws } = open();
    const revision = await ws.create(ytDoc());
    const stored = JSON.parse(rowOf(s, A)!.document) as { dismissals: object };
    const back = await okRead(ws, A);
    verdict(
      'create',
      { revision: 1, state: 'ready', storedDismissals: {}, rows: [`${A}/2-45/2026-11-09`], roundTrip: true },
      { revision, state: back.state, storedDismissals: stored.dismissals, rows: dismissalRows(s), roundTrip: JSON.stringify(back.document) === JSON.stringify(parseWorkspaceDocument(ytDoc()).ok && (parseWorkspaceDocument(ytDoc()) as { document: WorkspaceDocument }).document) },
    );
  });

  it('an update keeps unknown fields and raises the revision by one', async () => {
    const { s, ws } = open();
    await ws.insertDocument({ ...ytDoc(), futureField: { kept: true } });
    const w = await okRead(ws, A);
    const revision = await ws.update(w.source, { ...w.document, name: 'Renamed' }, { expectedRevision: w.revision });
    const stored = JSON.parse(rowOf(s, A)!.document) as Record<string, unknown>;
    verdict('update', { revision: 2, name: 'Renamed', futureField: { kept: true } }, { revision, name: stored.name, futureField: stored.futureField });
  });

  it('a stale revision is a conflict and writes nothing', async () => {
    const { s, ws } = open();
    await ws.create(ytDoc());
    const w = await okRead(ws, A);
    await ws.update(w.source, { ...w.document, name: 'First' }, { expectedRevision: 1 });
    const before = JSON.stringify(rowOf(s, A));
    const c = await code(ws.update(w.source, { ...w.document, name: 'Second' }, { expectedRevision: 1 }));
    verdict('stale revision', { code: 'revision-conflict', unchanged: true }, { code: c, unchanged: JSON.stringify(rowOf(s, A)) === before });
  });

  it('dismissal and state changes raise the revision; removing nothing does not', async () => {
    const { s, ws } = open();
    await ws.create(ytDoc());
    const r2 = await ws.setDismissal(A, '2-46', '2026-12-14');
    const r3 = await ws.setDismissal(A, '2-46', '2026-12-21');
    const r4 = await ws.removeDismissal(A, '2-45');
    const r4b = await ws.removeDismissal(A, 'no-such');
    const r5 = await ws.setState(A, 'quarantined', { expectedRevision: 4 });
    verdict(
      'revision increments',
      { revisions: [2, 3, 4, 4, 5], rows: [`${A}/2-46/2026-12-21`], state: 'quarantined' },
      { revisions: [r2, r3, r4, r4b, r5], rows: dismissalRows(s), state: rowOf(s, A)!.state },
    );
  });

  it('every state is accepted; an unknown one is refused', async () => {
    const { ws } = open();
    await ws.create(ytDoc(A), { state: 'importing', originOperationId: 'op-1' });
    await ws.create(ytDoc(B), { state: 'migrating' });
    const a = await okRead(ws, A);
    const toReady = await ws.setState(A, 'ready', { expectedRevision: 1 });
    const bad = await code(ws.setState(B, 'deleted' as never, { expectedRevision: 1 }));
    verdict('states', { a: ['importing', 'op-1'], toReady: 2, bad: 'invalid' }, { a: [a.state, a.originOperationId], toReady, bad });
  });

  it('a secret-shaped value anywhere refuses the write', async () => {
    const { s, ws } = open();
    const known = await code(ws.create(ytDoc(A, { name: fakeToken() })));
    const unknown = await code(ws.insertDocument({ ...ytDoc(), extra: { token: fakeToken() } }));
    const count = (s.requireJournal('t').prepare('SELECT count(*) AS n FROM workspace').get() as { n: number }).n;
    verdict('secret refused', { known: 'invalid', unknown: 'invalid', rows: 0 }, { known, unknown, rows: count });
  });

  it('a stored row that no longer validates is reported, never used', async () => {
    const { s, ws } = open();
    await ws.create(ytDoc(A));
    await ws.create(ytDoc(B, { dismissals: {} }));
    const db = s.requireJournal('t');
    db.prepare("UPDATE workspace SET document = json_set(document, '$.name', '') WHERE id = ?").run(A);
    db.prepare("UPDATE workspace SET document = json_set(document, '$.workspaceId', ?) WHERE id = ?").run(A, B);
    const reads = await ws.list();
    verdict(
      'invalid stored rows',
      { a: false, b: false, aPath: 'name', bPath: 'workspaceId', inProjectLookup: [] },
      {
        a: reads[0].ok,
        b: reads[1].ok,
        aPath: reads[0].ok ? null : reads[0].invalid.errors[0].path,
        bPath: reads[1].ok ? null : reads[1].invalid.errors[0]?.path,
        inProjectLookup: await ws.workspacesWithProject({ trackerKind: 'youtrack', server: 'https://youtrack.example.com', projectId: '0-12' }),
      },
    );
  });

  it('an existing ID is refused; deleting removes only that workspace and its own dismissals', async () => {
    const { s, ws } = open();
    await ws.create(ytDoc(A));
    await ws.create(ytDoc(B));
    const dup = await code(ws.create(ytDoc(A)));
    const stale = await code(ws.delete(A, { expectedRevision: 9 }));
    await ws.delete(A, { expectedRevision: 1 });
    verdict('delete', { dup: 'exists', stale: 'revision-conflict', left: [B], rows: [`${B}/2-45/2026-11-09`] }, { dup, stale, left: (await ws.list()).map((r) => (r.ok ? r.workspace.id : '?')), rows: dismissalRows(s) });
  });
});

describe('quarantine', () => {
  it('keeps an invalid document with its errors, secret-shaped values redacted', async () => {
    const { dataDir, ws, s } = open();
    const token = fakeToken();
    const raw = JSON.stringify({ ...ytDoc(), name: '', backend: { kind: 'youtrack', serverUrl: 'https://youtrack.example.com', credentialRef: token } });
    const errors = (parseWorkspaceDocument(raw) as { errors: { path: string; code: 'invalid'; message: string }[] }).errors;
    await ws.quarantine({ raw, source: 'migration', errors, originOperationId: 'op-9' });
    await ws.quarantine({ raw: `not json ${token}`, source: 'import', errors: [{ path: '', code: 'malformed', message: 'not JSON' }] });
    const q = await ws.listQuarantined();
    s.close();
    const bytes = readFileSync(statePaths(dataDir).db).toString('latin1') + readFileSync(`${statePaths(dataDir).db}-wal`, { flag: 'a+' }).toString('latin1');
    verdict(
      'quarantine',
      { count: 2, firstId: A, source: 'migration', hasErrors: true, redacted: true, textRedacted: 'not json [redacted]', secretInFile: false },
      {
        count: q.length,
        firstId: q[0].workspaceId,
        source: q[0].source,
        hasErrors: q[0].errors.length > 0 && q[0].errors.every((e) => !e.message.includes(token)),
        redacted: q[0].document.includes('[redacted]') && !q[0].document.includes(token),
        textRedacted: q[1].document,
        secretInFile: bytes.includes(token),
      },
    );
  });
});

describe('transactions', () => {
  it('a failure inside a caller’s transaction leaves neither the workspace nor its dismissals', () => {
    const { s } = open();
    const db = s.requireJournal('t');
    let thrown = false;
    try {
      inImmediateTransaction(db, () => {
        createWorkspaceIn(db, ytDoc(), '2026-12-14T10:00:00Z');
        throw new Error('a later step failed');
      });
    } catch {
      thrown = true;
    }
    verdict('rollback', { thrown: true, workspace: null, rows: [] }, { thrown, workspace: getWorkspaceIn(db, A), rows: dismissalRows(s) });
  });

  it('a refused write changes nothing (dismissal for an unknown workspace, bad week)', async () => {
    const { s, ws } = open();
    await ws.create(ytDoc());
    const before = JSON.stringify([rowOf(s, A), dismissalRows(s)]);
    const results = [await code(ws.setDismissal('ws-ffffffffffff', '1-1', '2026-12-14')), await code(ws.setDismissal(A, '1-1', 'next week'))];
    verdict('refused writes', { results: ['not-found', 'invalid'], unchanged: true }, { results, unchanged: JSON.stringify([rowOf(s, A), dismissalRows(s)]) === before });
  });
});

describe('membership (non-exclusive)', () => {
  it('a project belongs to every compatible workspace that names it; other servers and kinds never match', async () => {
    const { ws } = open();
    await ws.create(ytDoc(A));
    await ws.create(ytDoc(B, { name: 'Workspace B' }));
    await ws.create(ytDoc('ws-333333cccccc', { backend: { kind: 'youtrack', serverUrl: 'https://other.example.com', credentialRef: 'youtrack-2' } }));
    const id = { trackerKind: 'youtrack' as const, server: 'https://youtrack.example.com', projectId: '0-12' };
    verdict(
      'membership',
      { holders: [A, B], identities: 2, otherServer: [], keyNotName: [] },
      {
        holders: await ws.workspacesWithProject(id),
        identities: membershipIdentities(ytDoc()).length,
        otherServer: await ws.workspacesWithProject({ ...id, server: 'https://elsewhere.example.com' }),
        keyNotName: await ws.workspacesWithProject({ ...id, projectId: 'Projects' }),
      },
    );
  });

  it('server identity is normalised (trailing slash) and a Jira site is matched by its site URL', () => {
    verdict(
      'server identity',
      { yt: 'https://youtrack.example.com', jira: 'https://example.atlassian.net' },
      {
        yt: trackerServerIdentity({ kind: 'youtrack', serverUrl: 'https://youtrack.example.com/', credentialRef: null }),
        jira: trackerServerIdentity({ kind: 'jira', siteUrl: 'https://example.atlassian.net/', email: 'user@example.com', cloudId: '', credentialRef: null }),
      },
    );
  });
});

describe('salvage keeps the workspace configuration', () => {
  it('readable workspace rows and their dismissals survive a salvage of a damaged database', async () => {
    const { s, ws, dataDir } = open();
    await ws.create(ytDoc(A));
    await ws.create(ytDoc(B));
    const db = s.requireJournal('t');
    db.prepare(
      "INSERT INTO operation (operation_id, installation_id, kind, owner, workspace_id, tracker_context, intent, base_state, status, unresolved_reason, created_at, updated_at, compacted_at, checksum) VALUES ('op-x', ?, 'membership-add', 'membership', 'ws-a', NULL, NULL, NULL, 'completed', NULL, 'x', 'x', NULL, 'x')",
    ).run(s.installationId);
    s.close();
    tamperOperation(statePaths(dataDir).db, 'op-x');
    s.open();
    const r = await s.recovery.salvage({ confirmed: true });
    const after = new WorkspaceStore(s);
    verdict(
      'salvage',
      { workspaces: 2, dismissals: 2, rejected: 0, readBack: [A, B] },
      {
        workspaces: r.workspaceRows.salvaged.workspace,
        dismissals: r.workspaceRows.salvaged.workspace_dismissal,
        rejected: r.workspaceRows.rejected.workspace,
        readBack: (await after.list()).map((x) => (x.ok ? x.workspace.id : '?')),
      },
    );
  });
});

// ─── Salvage corrections (PR 325 review): validation, secrets, table accounting ─

const fakeAtlassian = () => 'ATA' + 'TT' + 'xQ7vR2mK9pL4sT8wZ3nB6cY1dF5gH0jE';
const synthetic = () => [fakeToken(), fakeAtlassian(), 'hunter2-' + 'synthetic-pw'];

/** Writes rows the store would refuse, straight into the live database. */
function rawRows(s: StateStore, sql: string, ...params: (string | number | null)[]): void {
  s.requireJournal('t').prepare(sql).run(...params);
}

/** Damage that loses no journal or workspace record: a diagnostic table goes missing. */
function damageDiagnostics(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys = OFF; DROP TABLE finding;');
  } finally {
    db.close();
  }
}

function dropTables(path: string, ...tables: string[]): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA foreign_keys = OFF; ${tables.map((t) => `DROP TABLE ${t};`).join(' ')}`);
  } finally {
    db.close();
  }
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

/** Every byte the salvage newly wrote (live database, side files, backups), never the preserved evidence. */
function newlyWrittenBytes(dataDir: string, preservedDir: string): string {
  return filesUnder(dataDir)
    .filter((p) => !p.startsWith(preservedDir))
    .map((p) => readFileSync(p).toString('latin1'))
    .join('\n');
}

async function salvageOf(s: StateStore, dataDir: string, damage: (path: string) => void) {
  s.close();
  damage(statePaths(dataDir).db);
  const before = Object.fromEntries(
    [statePaths(dataDir).db, `${statePaths(dataDir).db}-wal`].filter((p) => existsSync(p)).map((p) => [basename(p), sha(p)]),
  );
  s.open();
  const status = s.status().state;
  const r = await s.recovery.salvage({ confirmed: true });
  return { r, status, before };
}

describe('salvage validates and sanitises workspace records', () => {
  it('a valid document survives unchanged (ID, revision, state, unknown fields, dismissals); legacy IDs too', async () => {
    const { s, ws, dataDir } = open();
    await ws.insertDocument({ ...ytDoc(A), futureField: { kept: [1, 2] } });
    await ws.create(ytDoc('workspace-default', { name: 'Default' }));
    await ws.create(ytDoc('workspace-1700000000000', { name: 'Older' }));
    rawRows(s, "UPDATE workspace SET revision = 7, state = 'migrating', origin_operation_id = 'op-legacy' WHERE id = 'workspace-default'");
    const db = s.requireJournal('t');
    const rowsBefore = JSON.stringify(db.prepare('SELECT * FROM workspace ORDER BY id').all());
    const dismissalsBefore = dismissalRows(s);
    const { r, status } = await salvageOf(s, dataDir, damageDiagnostics);
    const after = s.requireJournal('t');
    const doc = await okRead(new WorkspaceStore(s), A);
    verdict(
      'salvage keeps valid workspaces as they were',
      { status: 'damaged', rows: true, dismissals: dismissalsBefore, future: { kept: [1, 2] }, recovered: 3, quarantined: 0, complete: true, reasons: [] },
      {
        status,
        rows: JSON.stringify(after.prepare('SELECT * FROM workspace ORDER BY id').all()) === rowsBefore,
        dismissals: dismissalRows(s),
        future: (JSON.parse(serialiseUpdatedWorkspaceDocument(doc.source, doc.document)) as { futureField: unknown }).futureField,
        recovered: r.tables.workspace.recovered,
        quarantined: r.tables.workspace.quarantined,
        complete: r.complete,
        reasons: r.incompleteReasons,
      },
    );
  });

  it('valid JSON that is not a valid workspace is quarantined with its errors and dismissals, never activated', async () => {
    const { s, ws, dataDir } = open();
    await ws.create(ytDoc(A));
    await ws.create(ytDoc(B));
    // Valid JSON, invalid workspace: an empty name. Its dismissal goes with it.
    rawRows(s, 'UPDATE workspace SET document = json_set(document, \'$.name\', \'\') WHERE id = ?', B);
    const { r } = await salvageOf(s, dataDir, damageDiagnostics);
    const after = new WorkspaceStore(s);
    const q = await after.listQuarantined();
    verdict(
      'invalid document quarantined',
      { active: [A], quarantinedIds: [B], source: 'salvage', errorPath: 'name', dismissalInside: true, counts: [1, 1, 1, 1], complete: false },
      {
        active: (await after.list()).map((x) => (x.ok ? x.workspace.id : '?')),
        quarantinedIds: q.map((x) => x.workspaceId),
        source: q[0]?.source,
        errorPath: q[0]?.errors[0]?.path,
        dismissalInside: q[0]?.document.includes('2-45') ?? false,
        counts: [r.tables.workspace.recovered, r.tables.workspace.quarantined, r.tables.workspace_dismissal.recovered, r.tables.workspace_dismissal.quarantined],
        complete: r.complete,
      },
    );
  });

  it('secret-bearing workspace documents and existing quarantine records are redacted or left out, everywhere new', async () => {
    const { s, ws, dataDir } = open();
    const [gh, atl, pw] = synthetic();
    await ws.create(ytDoc(A));
    // A workspace row whose document carries secrets (fails validation).
    rawRows(
      s,
      "INSERT INTO workspace (id, document, revision, state, origin_operation_id, updated_at) VALUES (?, ?, 3, 'ready', NULL, 'x')",
      B,
      JSON.stringify({ ...ytDoc(B), dismissals: {}, backend: { kind: 'youtrack', serverUrl: 'https://youtrack.example.com', credentialRef: gh }, extra: { apiToken: pw } }),
    );
    // Existing quarantine records written by something that did not sanitise:
    // JSON with secrets, errors naming one, and text that names a credential.
    rawRows(
      s,
      'INSERT INTO quarantined_workspace (quarantine_id, workspace_id, source, document, errors, origin_operation_id, quarantined_at) VALUES (40, NULL, ?, ?, ?, NULL, ?)',
      'import',
      JSON.stringify({ workspaceId: 'ws-aaaaaaaaaaaa', password: pw, nested: [atl] }),
      JSON.stringify([{ path: 'backend.credentialRef', code: 'secret', message: `found ${gh}` }]),
      '2026-12-01T00:00:00Z',
    );
    rawRows(
      s,
      "INSERT INTO quarantined_workspace (quarantine_id, workspace_id, source, document, errors, origin_operation_id, quarantined_at) VALUES (41, NULL, 'import', ?, '[]', NULL, '2026-12-02T00:00:00Z')",
      `{ broken json "password": "${pw}", key ${atl}`,
    );
    const { r } = await salvageOf(s, dataDir, damageDiagnostics);
    const q = await new WorkspaceStore(s).listQuarantined();
    s.close();
    const written = newlyWrittenBytes(dataDir, r.preservedDir);
    const report = JSON.stringify(r);
    const leaked = (text: string) => synthetic().filter((v) => text.includes(v)).length;
    const byId = Object.fromEntries(q.map((x) => [x.quarantineId, x]));
    verdict(
      'secrets never reach the new database, backups or the report',
      {
        ids: [40, 41, 42],
        kept40: { redacted: true, time: '2026-12-01T00:00:00Z' },
        omitted41: { document: '', reasonRecorded: true },
        b: { id: B, redacted: true },
        omitted: 1,
        leakedInFiles: 0,
        leakedInReport: 0,
        leakedInQuarantine: 0,
        evidenceStillHasThem: true,
      },
      {
        ids: q.map((x) => x.quarantineId),
        kept40: { redacted: byId[40]?.document.includes('[redacted]'), time: byId[40]?.quarantinedAt },
        omitted41: { document: byId[41]?.document, reasonRecorded: byId[41]?.errors.some((e) => e.message === QUARANTINE_PAYLOAD_OMITTED) },
        b: { id: byId[42]?.workspaceId, redacted: byId[42]?.document.includes('[redacted]') },
        omitted: r.workspaceRows.payloadsOmitted,
        leakedInFiles: leaked(written),
        leakedInReport: leaked(report),
        leakedInQuarantine: leaked(JSON.stringify(q)),
        // The preserved original is evidence and is kept as it was.
        evidenceStillHasThem: readFileSync(join(r.preservedDir, basename(statePaths(dataDir).db))).toString('latin1').includes(gh),
      },
    );
  });
});

describe('salvage accounts for every expected workspace table', () => {
  it('missing schema-v3 workspace tables make the salvage explicitly incomplete', async () => {
    const { s, ws, dataDir } = open();
    await ws.create(ytDoc(A));
    const { r, status } = await salvageOf(s, dataDir, (p) => dropTables(p, 'workspace_dismissal', 'quarantined_workspace'));
    verdict(
      'missing tables',
      {
        status: 'damaged',
        version: 4,
        missing: ['workspace_dismissal', 'quarantined_workspace'],
        statuses: ['read', 'missing', 'missing'],
        unknown: ['unknown', 'unknown'],
        complete: false,
        named: true,
      },
      {
        status,
        version: r.sourceSchemaVersion,
        missing: r.missingTables,
        statuses: WORKSPACE_TABLES_LIST.map((t) => r.tables[t].status),
        unknown: [r.tables.workspace_dismissal.unreadable, r.tables.quarantined_workspace.unreadable],
        complete: r.complete,
        named: r.incompleteReasons.some((x) => x.includes('workspace_dismissal') && x.includes('missing')),
      },
    );
  });

  it('a genuinely empty table is reported as empty, not missing, and a full salvage is complete', async () => {
    const { s, ws, dataDir } = open();
    await ws.create(ytDoc(A, { dismissals: {} }));
    const { r } = await salvageOf(s, dataDir, damageDiagnostics);
    verdict(
      'empty vs missing',
      { statuses: ['read', 'empty', 'empty'], missing: [], complete: true },
      { statuses: WORKSPACE_TABLES_LIST.map((t) => r.tables[t].status), missing: r.missingTables, complete: r.complete },
    );
  });

  it('an unreadable workspace table is reported with an unknown loss; its dismissals are reported as orphaned', async () => {
    const { s, ws, dataDir } = open();
    await ws.create(ytDoc(A));
    const root = (s.requireJournal('t').prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'workspace'").get() as { rootpage: number }).rootpage;
    const { r } = await salvageOf(s, dataDir, (p) => damagePage(p, root));
    verdict(
      'unreadable table',
      { status: 'unreadable', unreadable: 'unknown', listed: ['workspace'], orphaned: [{ workspaceId: A, count: 1 }], dismissalsKept: 0, complete: false },
      {
        status: r.tables.workspace.status,
        unreadable: r.tables.workspace.unreadable,
        listed: r.workspaceRows.unreadableTables,
        orphaned: r.workspaceRows.orphanedDismissals,
        dismissalsKept: r.tables.workspace_dismissal.recovered,
        complete: r.complete,
      },
    );
  });

  it('a partly readable workspace table keeps the readable rows and counts the unreadable ones', async () => {
    const { s, ws, dataDir } = open();
    const ids = Array.from({ length: 12 }, (_, i) => `ws-${(0xa00000000000 + i).toString(16)}`);
    for (const id of ids) await ws.create(ytDoc(id, { name: `Marker ${id} ${'p'.repeat(900)}`, dismissals: {} }));
    s.close();
    // A middle leaf of the workspace table (the rightmost one also answers max(rowid)).
    const leaves = tableLeafPages(statePaths(dataDir).db, 'workspace');
    const leaf = leaves[Math.floor(leaves.length / 2) - 1];
    s.open();
    const { r } = await salvageOf(s, dataDir, (p) => damagePage(p, leaf));
    const lost = r.tables.workspace.unreadable;
    verdict(
      'partial table',
      { leaves: true, status: 'partial', countKnown: true, accounted: 12, complete: false, reason: true },
      {
        leaves: leaves.length >= 2,
        status: r.tables.workspace.status,
        countKnown: typeof lost === 'number' && lost > 0,
        accounted: r.tables.workspace.recovered + (typeof lost === 'number' ? lost : 0),
        complete: r.complete,
        reason: r.incompleteReasons.some((x) => x.includes('workspace was only partly readable')),
      },
    );
  });

  it('a damaged v2 database does not report the v3 workspace tables as missing', async () => {
    const dataDir = newDir();
    const v2 = open(dataDir, { currentVersion: 2 });
    v2.s.close();
    const { s } = open(dataDir, { currentVersion: 2 });
    stores.pop();
    s.close();
    damageDiagnostics(statePaths(dataDir).db);
    const v3 = open(dataDir);
    const r = await v3.s.recovery.salvage({ confirmed: true });
    verdict(
      'older schema',
      { version: 2, statuses: ['not-in-schema', 'not-in-schema', 'not-in-schema'], missing: [], complete: true },
      { version: r.sourceSchemaVersion, statuses: WORKSPACE_TABLES_LIST.map((t) => r.tables[t].status), missing: r.missingTables, complete: r.complete },
    );
  });

  it('the damaged database and its side files are preserved byte for byte, and the original evidence is not touched', async () => {
    const { s, ws, dataDir } = open();
    await ws.create(ytDoc(A));
    const { r, before } = await salvageOf(s, dataDir, (p) => dropTables(p, 'workspace_dismissal'));
    const preserved = Object.fromEntries(
      Object.keys(before).map((name) => [name, existsSync(join(r.preservedDir, name)) ? sha(join(r.preservedDir, name)) : null]),
    );
    const again = Object.fromEntries(Object.keys(before).map((name) => [name, sha(join(r.preservedDir, name))]));
    verdict('evidence preserved', { preserved: before, unchanged: true }, { preserved, unchanged: JSON.stringify(again) === JSON.stringify(preserved) });
  });
});

const WORKSPACE_TABLES_LIST = ['workspace', 'workspace_dismissal', 'quarantined_workspace'] as const;

// ─── Write paths and lock checks (VERM-247) ──────────────────────────────────

describe('workspace writes: atomic, revisioned, lock-checked (VERM-247)', () => {
  const W = (id: string, name: string, projectIds: string[] = ['0-1']): WorkspaceDocument => ({
    schema: WORKSPACE_SCHEMA_VERSION,
    workspaceId: id,
    name,
    order: 0,
    backend: { kind: 'youtrack', serverUrl: 'https://youtrack.example.com', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null },
    folders: [{ id: 'f1', name: 'Projects', order: 0, parentId: null, projectIds }],
    boards: {},
    dismissals: {},
  });
  const lockedBy = (s: StateStore, workspaceId: string, opId: string) => {
    const db = s.requireJournal('test');
    seedOperation(db, { id: opId, installationId: s.installationId!, status: 'applying', workspaceId, lock: true, steps: 1 });
  };
  const rev = async (ws: WorkspaceStore, id: string) => {
    const r = await ws.get(id);
    return r?.ok ? r.workspace.revision : null;
  };

  it('a single-workspace edit is one transaction that increments the revision', async () => {
    const { ws } = open();
    const a = W('ws-aaaaaaaaaaaa', 'A');
    await ws.create(a);
    const r = await ws.editWorkspaces([a.workspaceId], (cur) => [{ base: cur.get(a.workspaceId)!, edited: { ...cur.get(a.workspaceId)!, name: 'A2' } }]);
    expect(r).toEqual({ ok: true, revisions: { [a.workspaceId]: 2 }, unchanged: false });
    const got = await ws.get(a.workspaceId);
    expect(got?.ok && got.workspace.document.name).toBe('A2');
  });

  it('an edit that changes nothing writes nothing and keeps the revision', async () => {
    const { ws } = open();
    const a = W('ws-aaaaaaaaaaaa', 'A');
    await ws.create(a);
    expect(await ws.editWorkspaces([a.workspaceId], (cur) => [{ base: cur.get(a.workspaceId)!, edited: cur.get(a.workspaceId)! }])).toEqual({ ok: true, revisions: { [a.workspaceId]: 1 }, unchanged: true });
  });

  it('a dismissal set or removed increments the revision', async () => {
    const { ws } = open();
    const a = W('ws-aaaaaaaaaaaa', 'A');
    await ws.create(a);
    expect(await ws.setDismissal(a.workspaceId, '2-7', '2026-12-14')).toBe(2);
    expect(await ws.removeDismissal(a.workspaceId, '2-7')).toBe(3);
  });

  it('a write to a locked workspace is refused inside its transaction, naming the operation; nothing changes', async () => {
    const { s, ws } = open();
    const a = W('ws-aaaaaaaaaaaa', 'A');
    await ws.create(a);
    lockedBy(s, a.workspaceId, 'op-import-1');
    const r = await ws.editWorkspaces([a.workspaceId], (cur) => [{ base: cur.get(a.workspaceId)!, edited: { ...cur.get(a.workspaceId)!, name: 'A2' } }]);
    expect(r).toMatchObject({ ok: false, code: 'refused', error: expect.stringMatching(/op-import-1/) });
    await expect(ws.setDismissal(a.workspaceId, '2-7', '2026-12-14')).rejects.toMatchObject({ code: 'workspace-locked', operationId: 'op-import-1' });
    await expect(ws.delete(a.workspaceId, { expectedRevision: 1 })).rejects.toMatchObject({ code: 'workspace-locked' });
    expect(await rev(ws, a.workspaceId)).toBe(1);
  });

  it('a tracker credential reference edit, as the editor sends it (VERM-233 review): merged, revisioned, only its workspace, lock-checked', async () => {
    const { s, ws } = open();
    const a = W('ws-aaaaaaaaaaaa', 'A', ['0-1', '0-2']);
    const b = W('ws-bbbbbbbbbbbb', 'B');
    await ws.create(a);
    await ws.create(b);
    // The editor's base, read before a concurrent rename elsewhere.
    const base = a;
    await ws.editWorkspaces([a.workspaceId], (cur) => [{ base: cur.get(a.workspaceId)!, edited: { ...cur.get(a.workspaceId)!, name: 'A renamed' } }]);
    const edited: WorkspaceDocument = { ...base, backend: { ...base.backend, credentialRef: 'youtrack-2' } };
    // The IPC handler's own plan: the renderer's base and edit, merged into what is stored now.
    expect(await ws.editWorkspaces([a.workspaceId], () => [{ base, edited }])).toEqual({ ok: true, revisions: { [a.workspaceId]: 3 }, unchanged: false });
    const got = await ws.get(a.workspaceId);
    expect(got?.ok && got.workspace.document).toEqual({ ...a, name: 'A renamed', backend: { ...a.backend, credentialRef: 'youtrack-2' } });
    expect(await rev(ws, b.workspaceId)).toBe(1);
    const other = await ws.get(b.workspaceId);
    expect(other?.ok && other.workspace.document).toEqual(b);

    // A concurrent change of the same reference conflicts; nothing is written.
    const stale: WorkspaceDocument = { ...base, backend: { ...base.backend, credentialRef: 'youtrack-1' } };
    const r = await ws.editWorkspaces([a.workspaceId], () => [{ base: stale, edited: { ...stale, backend: { ...stale.backend, credentialRef: 'youtrack-3' } } }]);
    expect(r).toMatchObject({ ok: false, code: 'conflict' });
    expect(await rev(ws, a.workspaceId)).toBe(3);

    // A locked workspace refuses it inside the transaction.
    lockedBy(s, a.workspaceId, 'op-import-2');
    const current = (await ws.get(a.workspaceId))!;
    if (!current.ok) throw new Error('missing');
    const locked = await ws.editWorkspaces([a.workspaceId], () => [{ base: current.workspace.document, edited: { ...current.workspace.document, backend: { ...current.workspace.document.backend, credentialRef: 'youtrack-4' } } }]);
    expect(locked).toMatchObject({ ok: false, code: 'refused', error: expect.stringMatching(/op-import-2/) });
    expect(await rev(ws, a.workspaceId)).toBe(3);
  });

  describe('tracker credential binding at the write boundary (VERM-233 review, A1)', () => {
    const legacy = { youtrack: 'https://youtrack.example.com', jira: null };
    const check: WorkspaceWriteCheck = (edit, all) => trackerBindingWriteRefusal(edit, all, legacy);
    const at = (id: string, name: string, serverUrl: string, credentialRef: string | null): WorkspaceDocument =>
      ({ ...W(id, name), backend: { kind: 'youtrack', serverUrl, credentialRef } });
    const bind = (ws: WorkspaceStore, d: WorkspaceDocument, ref: string) =>
      ws.editWorkspaces([d.workspaceId], (cur) => [{ base: cur.get(d.workspaceId)!, edited: { ...cur.get(d.workspaceId)!, backend: { ...cur.get(d.workspaceId)!.backend, credentialRef: ref } } }], check);
    const docOf = async (ws: WorkspaceStore, id: string) => { const r = await ws.get(id); return r?.ok ? r.workspace.document : null; };

    it('two concurrent bindings of one unbound reference to different trackers: exactly one succeeds; the refused one changes nothing', async () => {
      const { ws } = open();
      const x = at('ws-aaaaaaaaaaaa', 'X', 'https://a.example', null);
      const y = at('ws-bbbbbbbbbbbb', 'Y', 'https://b.example', null);
      await ws.create(x);
      await ws.create(y);
      const [rx, ry] = await Promise.all([bind(ws, x, 'youtrack-new'), bind(ws, y, 'youtrack-new')]);
      expect([rx.ok, ry.ok].filter(Boolean)).toHaveLength(1);
      const refused = rx.ok ? ry : rx;
      expect(refused).toMatchObject({ ok: false, code: 'check', error: expect.stringContaining('youtrack-new') });
      const loser = rx.ok ? y : x;
      expect(await docOf(ws, loser.workspaceId)).toEqual(loser);
      expect(await rev(ws, loser.workspaceId)).toBe(1);
    });

    it('two concurrent bindings of one reference to the same tracker both succeed', async () => {
      const { ws } = open();
      const x = at('ws-aaaaaaaaaaaa', 'X', 'https://a.example', null);
      const y = at('ws-bbbbbbbbbbbb', 'Y', 'https://a.example/', null);
      await ws.create(x);
      await ws.create(y);
      const [rx, ry] = await Promise.all([bind(ws, x, 'youtrack-shared'), bind(ws, y, 'youtrack-shared')]);
      expect(rx).toMatchObject({ ok: true, revisions: { [x.workspaceId]: 2 } });
      expect(ry).toMatchObject({ ok: true, revisions: { [y.workspaceId]: 2 } });
    });

    it('a stale edit cannot bind through the merge: the tracker it was made against has moved; nothing changes', async () => {
      const { ws } = open();
      const owner = at('ws-cccccccccccc', 'Owner', 'https://a.example', 'youtrack-a');
      const x = at('ws-aaaaaaaaaaaa', 'X', 'https://a.example', null);
      await ws.create(owner);
      await ws.create(x);
      const staleBase = (await docOf(ws, x.workspaceId))!;
      // Meanwhile X moves to another server.
      await ws.editWorkspaces([x.workspaceId], (cur) => [{ base: cur.get(x.workspaceId)!, edited: { ...cur.get(x.workspaceId)!, backend: { kind: 'youtrack', serverUrl: 'https://b.example', credentialRef: null } } }], check);
      const before = await docOf(ws, x.workspaceId);
      // The stale editor, made on A, picks A's reference: alone it would be fine; merged, it is on B.
      const r = await ws.editWorkspaces([x.workspaceId], () => [{ base: staleBase, edited: { ...staleBase, backend: { ...staleBase.backend, credentialRef: 'youtrack-a' } } }], check);
      expect(r).toMatchObject({ ok: false, code: 'check', error: expect.stringContaining('https://b.example') });
      expect(await docOf(ws, x.workspaceId)).toEqual(before);
      expect(await rev(ws, x.workspaceId)).toBe(2);
    });

    it('a create that binds a reference to another tracker is refused in its transaction, and nothing is created', async () => {
      const { ws } = open();
      await ws.create(at('ws-cccccccccccc', 'Owner', 'https://a.example', 'youtrack-a'));
      await expect(ws.create(at('ws-dddddddddddd', 'New', 'https://b.example', 'youtrack-a'), { check })).rejects.toBeInstanceOf(WorkspaceCheckRefusedError);
      expect(await ws.get('ws-dddddddddddd')).toBeNull();
      await expect(ws.create(at('ws-eeeeeeeeeeee', 'Shared', 'https://a.example', 'youtrack-a'), { check })).resolves.toBe(1);
    });

    it('legacy youtrack-1 at the boundary: the Settings server only; unknown is refused', async () => {
      const { ws } = open();
      const x = at('ws-aaaaaaaaaaaa', 'X', 'https://other.example', null);
      await ws.create(x);
      expect(await bind(ws, x, 'youtrack-1')).toMatchObject({ ok: false, code: 'check' });
      const unknown: WorkspaceWriteCheck = (edit, all) => trackerBindingWriteRefusal(edit, all, { youtrack: null, jira: null });
      const y = at('ws-bbbbbbbbbbbb', 'Y', 'https://youtrack.example.com', null);
      await ws.create(y);
      const ry = await ws.editWorkspaces([y.workspaceId], (cur) => [{ base: cur.get(y.workspaceId)!, edited: { ...cur.get(y.workspaceId)!, backend: { ...cur.get(y.workspaceId)!.backend, credentialRef: 'youtrack-1' } } }], unknown);
      expect(ry).toMatchObject({ ok: false, code: 'check', error: expect.stringContaining('cannot be established') });
      expect(await bind(ws, y, 'youtrack-1')).toMatchObject({ ok: true });
    });

    // Final A1 correction: a stale editor's reference, bound to nothing yet, never lands on another tracker.
    const moveTo = (ws: WorkspaceStore, id: string, serverUrl: string, credentialRef: string | null = null) =>
      ws.editWorkspaces([id], (cur) => [{ base: cur.get(id)!, edited: { ...cur.get(id)!, backend: { kind: 'youtrack', serverUrl, credentialRef } } }], check);

    it('a stale editor selecting a reference bound to nothing, after a concurrent move, is refused; document and revision unchanged', async () => {
      const { ws } = open();
      const x = at('ws-aaaaaaaaaaaa', 'X', 'https://a.example', null);
      await ws.create(x);
      const staleBase = (await docOf(ws, x.workspaceId))!;
      // Deterministic order: the concurrent move commits first, then the stale editor saves.
      expect(await moveTo(ws, x.workspaceId, 'https://b.example')).toMatchObject({ ok: true });
      const before = await docOf(ws, x.workspaceId);
      // "youtrack-fresh" is bound to nothing on this computer: only the editor's intent says A.
      const r = await ws.editWorkspaces([x.workspaceId], () => [{ base: staleBase, edited: { ...staleBase, backend: { ...staleBase.backend, credentialRef: 'youtrack-fresh' } } }], check);
      expect(r).toMatchObject({ ok: false, code: 'check', error: expect.stringMatching(/youtrack-fresh[\s\S]*[Rr]eopen/) });
      expect(await docOf(ws, x.workspaceId)).toEqual(before);
      expect(await rev(ws, x.workspaceId)).toBe(2);
    });

    it('an unrelated stale rename still merges onto the concurrent move; a deliberate move with its reference is allowed', async () => {
      const { ws } = open();
      const x = at('ws-aaaaaaaaaaaa', 'X', 'https://a.example', null);
      await ws.create(x);
      const staleBase = (await docOf(ws, x.workspaceId))!;
      expect(await moveTo(ws, x.workspaceId, 'https://b.example')).toMatchObject({ ok: true });
      const renamed = await ws.editWorkspaces([x.workspaceId], () => [{ base: staleBase, edited: { ...staleBase, name: 'Renamed' } }], check);
      expect(renamed).toMatchObject({ ok: true, revisions: { [x.workspaceId]: 3 } });
      expect(await docOf(ws, x.workspaceId)).toMatchObject({ name: 'Renamed', backend: { serverUrl: 'https://b.example', credentialRef: null } });
      // Reopened on the current tracker, the reference is deliberately chosen for B.
      expect(await bind(ws, x, 'youtrack-fresh')).toMatchObject({ ok: true, revisions: { [x.workspaceId]: 4 } });
      // A deliberate change of tracker and reference together.
      expect(await moveTo(ws, x.workspaceId, 'https://c.example', 'youtrack-c')).toMatchObject({ ok: true, revisions: { [x.workspaceId]: 5 } });
    });

    it('Settings identity freshness: the identity is read inside the write gate turn, after a Settings change queued ahead of it', async () => {
      const { ws } = open();
      const onA = at('ws-aaaaaaaaaaaa', 'On A', 'https://a.example', null);
      await ws.create(onA);
      const gate = new ApplicationWriteGate(() => ({ lockState: () => ({ state: 'unlocked' as const }) }));
      let settingsServer = 'https://a.example';
      const identities = async (): Promise<LegacyTrackerIdentities> => ({ youtrack: settingsServer, jira: null });
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      // Another write holds the gate; a Settings save (moving the Settings server to B) queues behind it,
      // and then the youtrack-1 binding for A queues behind that: no sleeps, only queue order.
      const holder = gate.run(() => held, 'none');
      const settingsSave = gate.run(() => { settingsServer = 'https://b.example'; }, 'none');
      const write = withFreshBindingCheck(gate, { workspaces: [onA.workspaceId] }, identities, (c) =>
        ws.editWorkspaces([onA.workspaceId], (cur) => [{ base: cur.get(onA.workspaceId)!, edited: { ...cur.get(onA.workspaceId)!, backend: { ...cur.get(onA.workspaceId)!.backend, credentialRef: 'youtrack-1' } } }], c));
      release();
      await holder;
      await settingsSave;
      // When the write runs, youtrack-1 belongs to B: binding it on A is refused, and nothing changes.
      expect(await write).toMatchObject({ ok: false, code: 'check', error: expect.stringContaining('youtrack-1') });
      expect(await rev(ws, onA.workspaceId)).toBe(1);
      // Positive control: the same binding for the current Settings server is allowed.
      const onB = at('ws-bbbbbbbbbbbb', 'On B', 'https://b.example', null);
      await ws.create(onB);
      expect(await withFreshBindingCheck(gate, { workspaces: [onB.workspaceId] }, identities, (c) => bind2(ws, onB, 'youtrack-1', c))).toMatchObject({ ok: true });
    });
    const bind2 = (ws: WorkspaceStore, d: WorkspaceDocument, ref: string, c: WorkspaceWriteCheck) =>
      ws.editWorkspaces([d.workspaceId], (cur) => [{ base: cur.get(d.workspaceId)!, edited: { ...cur.get(d.workspaceId)!, backend: { ...cur.get(d.workspaceId)!.backend, credentialRef: ref } } }], c);
  });

  it("the lock's own operation may write its workspace", async () => {
    const { s, ws } = open();
    const a = W('ws-aaaaaaaaaaaa', 'A');
    await ws.create(a);
    lockedBy(s, a.workspaceId, 'op-own');
    const got = await ws.get(a.workspaceId);
    if (!got?.ok) throw new Error('missing');
    await expect(ws.update(got.workspace.source, { ...a, name: 'A2' }, { expectedRevision: 1, originOperationId: 'op-own' })).resolves.toBe(2);
    await expect(ws.update(got.workspace.source, { ...a, name: 'A3' }, { expectedRevision: 2, originOperationId: 'op-other' })).rejects.toMatchObject({ code: 'workspace-locked' });
  });

  it('a damaged lock record: every workspace counts as locked', async () => {
    const dataDir = newDir();
    const { s, ws } = open(dataDir);
    const a = W('ws-aaaaaaaaaaaa', 'A');
    const b = W('ws-bbbbbbbbbbbb', 'B');
    await ws.create(a);
    await ws.create(b);
    lockedBy(s, a.workspaceId, 'op-x');
    s.close();
    tamperLock(statePaths(dataDir).db, a.workspaceId);
    const again = open(dataDir);
    const r = await again.ws.editWorkspaces([b.workspaceId], (cur) => [{ base: cur.get(b.workspaceId)!, edited: { ...cur.get(b.workspaceId)!, name: 'B2' } }]);
    expect(r.ok).toBe(false);
  });

  it('a multi-workspace edit is all or nothing: a conflict on one writes none', async () => {
    const { ws } = open();
    const a = W('ws-aaaaaaaaaaaa', 'A');
    const b = W('ws-bbbbbbbbbbbb', 'B');
    await ws.create(a);
    await ws.create(b);
    const staleB = b;
    // B changed meanwhile.
    await ws.editWorkspaces([b.workspaceId], (cur) => [{ base: cur.get(b.workspaceId)!, edited: { ...cur.get(b.workspaceId)!, name: 'B-elsewhere' } }]);
    const r = await ws.editWorkspaces([a.workspaceId, b.workspaceId], (cur) => [
      { base: cur.get(a.workspaceId)!, edited: { ...cur.get(a.workspaceId)!, name: 'A2' } },
      { base: staleB, edited: { ...staleB, name: 'B-here' } },
    ]);
    expect(r).toMatchObject({ ok: false, code: 'conflict' });
    expect(await rev(ws, a.workspaceId)).toBe(1);
    expect(await rev(ws, b.workspaceId)).toBe(2);
  });

  it('an edit naming a workspace it did not lock-check is refused; hidden workspaces are not found', async () => {
    const { ws } = open();
    const a = W('ws-aaaaaaaaaaaa', 'A');
    const b = W('ws-bbbbbbbbbbbb', 'B');
    await ws.create(a);
    await ws.create(b, { state: 'importing' });
    expect(await ws.editWorkspaces([a.workspaceId], () => [{ base: b, edited: { ...b, name: 'x' } }])).toMatchObject({ ok: false, code: 'invalid' });
    expect(await ws.editWorkspaces([b.workspaceId], (cur) => [{ base: cur.get(b.workspaceId)!, edited: b }])).toMatchObject({ ok: false, code: 'not-found' });
    expect(await rev(ws, b.workspaceId)).toBe(1);
  });
});

