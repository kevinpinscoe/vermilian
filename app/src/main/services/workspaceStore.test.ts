// Harness (AI-151) for the machine-local workspace store (VERM-245, ADR-0015 D2–D4):
// schema and migration, transactions, validation and revision increments.
// Each case records an expected and an observed verdict; with
// VERMILIAN_WS_EVIDENCE_DIR set, the run writes them to <dir>/summary.json.
//
// Fictional values only. Secret-shaped values are built at runtime from
// fragments so that no token-shaped literal exists in this public repository.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { defaultBoardConfig, dismissalKey } from '../../shared/boardConfig';
import { WORKSPACE_SCHEMA_VERSION, generateWorkspaceId, parseWorkspaceDocument, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { listPublishedBackups } from './stateBackup';
import { STATE_SCHEMA_VERSION, statePaths } from './stateDb';
import { inImmediateTransaction, pragmaInt } from './sqliteStore';
import { StateStore } from './stateStore';
import { tamperOperation, tempDataDir } from './stateTestFixtures';
import {
  WorkspaceStore,
  WorkspaceStoreError,
  createWorkspaceIn,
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
  it('a new database is created at v3 with the workspace tables', () => {
    const { s } = open();
    const db = s.requireJournal('t');
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('workspace', 'workspace_dismissal', 'quarantined_workspace') ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    verdict('new database v3', { version: 3, tables: ['quarantined_workspace', 'workspace', 'workspace_dismissal'] }, { version: pragmaInt(db, 'user_version'), tables });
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
