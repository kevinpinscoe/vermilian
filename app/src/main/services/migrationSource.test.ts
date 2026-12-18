// Harness (AI-151) for the move preflight and migration source (ADR-0015 D8
// steps 1–2, VERM-251): the source is complete, private, verified, sealed,
// records the legacy workspace-config.json (or its absence), copies no
// credential store, and refuses tampering. Fictional values only.

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultBoardConfig } from '../../shared/boardConfig';
import { MIGRATION_SOURCE_DIRNAME, type SourceArticle } from '../../shared/machineLocalMigration';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../../shared/workspaceSchema';
import {
  captureMigrationSource,
  discoverSourceWorkspaces,
  localDataByWorkspace,
  migrationPreflight,
  readArticles,
  readSourceArticles,
  verifyMigrationSource,
  type CaptureInput,
  type PreflightFacts,
} from './migrationSource';
import type { WorkspaceArticleRecord } from './workspaceArticles';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

function doc(id: string, over: Partial<WorkspaceDocument> = {}): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION, workspaceId: id, name: `Name ${id}`, order: 0,
    backend: { kind: 'youtrack', serverUrl: 'https://yt.example', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null }, folders: [], boards: {}, dismissals: {}, ...over,
  };
}

const wsArticle = (id: string, content: string, articleId = `A-${id}`): SourceArticle => ({
  role: 'workspace', articleId, idReadable: null, summary: `_vermilian-ws-${id}`, updated: 100, content,
});

const LEGACY_CONFIG = JSON.stringify({
  version: 1,
  activeWorkspaceId: 'workspace-1700000000002',
  workspaces: [
    { id: 'workspace-1700000000001', name: 'Workspace A', order: 0, folders: [{ id: 'f', name: 'P', order: 0, parentId: null, projectIds: ['0-e1'] }] },
    { id: 'workspace-1700000000002', name: 'Workspace B', order: 1, folders: [] },
  ],
  boards: { '0-e1': defaultBoardConfig('0-e1') },
  dismissals: {},
});

/** A data directory as a computer has it: settings, marker, active workspace, cache, both databases and a credential store. */
function dataDir(opts: { cache?: boolean } = {}): string {
  const d = mkdtempSync(join(tmpdir(), 'vermilian-migration-'));
  dirs.push(d);
  writeFileSync(join(d, 'app-config.json'), JSON.stringify({ youtrackUrl: 'https://yt.example', kanbanSorts: { 'ws-a': {} }, defaultAssignees: { 'ws-c': 'me' } }), { mode: 0o600 });
  writeFileSync(join(d, 'workspace-storage.json'), JSON.stringify({ schema: 1, mode: 'per-workspace' }), { mode: 0o600 });
  writeFileSync(join(d, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: 'ws-a' }), { mode: 0o644 });
  if (opts.cache !== false) writeFileSync(join(d, 'workspace-config.json'), '{"workspaces":[]}', { mode: 0o640 });
  // Credential material on this computer, which a migration source never holds.
  writeFileSync(join(d, 'credential-youtrack-1.bin'), 'encrypted-blob-fixture', { mode: 0o600 });
  const runway = new DatabaseSync(join(d, 'runway-metadata.sqlite'));
  runway.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE runway_item(workspace_id TEXT, item_id TEXT, kind TEXT);
    CREATE TABLE runway_entry(workspace_id TEXT, issue_id TEXT);
    CREATE TABLE dismissal(workspace_id TEXT, issue_id TEXT);
    INSERT INTO runway_item VALUES ('ws-a','1','issue'),('ws-a','2','issue'),('ws-a','3','section'),('ws-b','4','note');
    INSERT INTO runway_entry VALUES ('ws-j','J-1'),('ws-j','J-2');
    INSERT INTO dismissal VALUES ('ws-j','J-3');`);
  runway.close();
  const state = new DatabaseSync(join(d, 'vermilian-state.sqlite'));
  state.exec("CREATE TABLE installation(installation_id TEXT); INSERT INTO installation VALUES ('inst-1');");
  state.close();
  return d;
}

function capture(d: string, over: Partial<CaptureInput> = {}) {
  return captureMigrationSource({
    dataDir: d, installationId: 'inst-1', storageMode: 'per-workspace', serverUrl: 'https://yt.example', activeWorkspaceId: 'ws-a',
    articles: [wsArticle('ws-a', JSON.stringify(doc('ws-a')))], now: new Date('2026-12-18T17:00:00.000Z'), ...over,
  });
}

describe('the migration source (D8 step 2)', () => {
  it('holds the articles, every local file and verified database copies, in a private sealed directory', () => {
    const d = dataDir();
    const r = capture(d);
    if (!r.ok) throw new Error(r.message);
    expect(r.dir).toBe(join(d, MIGRATION_SOURCE_DIRNAME, 'migration-source-inst-1-20261218T170000Z'));
    expect(statSync(join(d, MIGRATION_SOURCE_DIRNAME)).mode & 0o777).toBe(0o700);
    expect(readdirSync(r.dir).sort()).toEqual([
      'active-workspace.json', 'app-config.json', 'articles.json', 'manifest.json', 'manifest.sha256',
      'runway-metadata.sqlite', 'vermilian-state.sqlite', 'workspace-config.json', 'workspace-storage.json',
    ]);
    for (const f of readdirSync(r.dir)) expect(statSync(join(r.dir, f)).mode & 0o777).toBe(0o600);
    expect(readArticles(r.dir)?.map((a) => a.summary)).toEqual(['_vermilian-ws-ws-a']);
    const runway = new DatabaseSync(join(r.dir, 'runway-metadata.sqlite'), { readOnly: true });
    expect((runway.prepare('SELECT COUNT(*) AS n FROM runway_item').get() as { n: number }).n).toBe(4);
    runway.close();
    expect(verifyMigrationSource(r.dir).ok).toBe(true);
  });

  it('never copies a credential store', () => {
    const d = dataDir();
    const r = capture(d);
    if (!r.ok) throw new Error(r.message);
    expect(readdirSync(r.dir).some((f) => f.includes('credential'))).toBe(false);
    for (const f of readdirSync(r.dir)) expect(readFileSync(join(r.dir, f)).includes('encrypted-blob-fixture')).toBe(false);
  });

  it('records the legacy workspace-config.json cache with its SHA-256, size, mode and modification time', () => {
    const d = dataDir();
    const r = capture(d);
    if (!r.ok) throw new Error(r.message);
    const entry = r.manifest.files.find((f) => f.name === 'workspace-config.json');
    const st = statSync(join(d, 'workspace-config.json'));
    expect(entry).toEqual({
      name: 'workspace-config.json', present: true, sha256: sha('{"workspaces":[]}'), size: 17, mode: 0o640, mtime: st.mtime.toISOString(),
    });
  });

  it('records explicitly that no cache existed, and verification holds the source to that', () => {
    const d = dataDir({ cache: false });
    const r = capture(d);
    if (!r.ok) throw new Error(r.message);
    expect(r.manifest.files.find((f) => f.name === 'workspace-config.json')).toEqual({ name: 'workspace-config.json', present: false });
    writeFileSync(join(r.dir, 'workspace-config.json'), '{}');
    const v = verifyMigrationSource(r.dir);
    expect(v.ok ? [] : v.problems).toContain('workspace-config.json is recorded as absent but is present');
  });

  it.each([
    ['a changed cache', (dir: string) => writeFileSync(join(dir, 'workspace-config.json'), '{"workspaces":[1]}'), 'workspace-config.json does not match its recorded SHA-256'],
    ['a removed cache', (dir: string) => rmSync(join(dir, 'workspace-config.json')), 'workspace-config.json is missing'],
    ['a changed article', (dir: string) => writeFileSync(join(dir, 'articles.json'), '[]'), 'articles.json does not match its recorded SHA-256'],
    ['a changed manifest', (dir: string) => writeFileSync(join(dir, 'manifest.json'), readFileSync(join(dir, 'manifest.json'), 'utf8').replace('"ws-a"', '"ws-b"')), 'the manifest does not match its seal'],
    ['an extra file', (dir: string) => writeFileSync(join(dir, 'extra.txt'), 'x'), 'unexpected file extra.txt'],
  ])('refuses %s', (_name, tamper, problem) => {
    const d = dataDir();
    const r = capture(d);
    if (!r.ok) throw new Error(r.message);
    tamper(r.dir);
    const v = verifyMigrationSource(r.dir);
    expect(v.ok).toBe(false);
    expect(v.ok ? [] : v.problems).toContain(problem);
  });

  it('refuses a damaged database copy even when its checksum is rewritten to match', () => {
    const d = dataDir();
    const r = capture(d);
    if (!r.ok) throw new Error(r.message);
    const p = join(r.dir, 'runway-metadata.sqlite');
    const bytes = readFileSync(p);
    bytes.fill(0x41, 4096, 8192); // overwrite a page
    writeFileSync(p, bytes);
    const manifest = JSON.parse(readFileSync(join(r.dir, 'manifest.json'), 'utf8'));
    for (const f of manifest.files) if (f.name === 'runway-metadata.sqlite') f.sha256 = sha(bytes);
    const json = JSON.stringify(manifest, null, 2);
    writeFileSync(join(r.dir, 'manifest.json'), json);
    writeFileSync(join(r.dir, 'manifest.sha256'), `${sha(json)}\n`);
    const v = verifyMigrationSource(r.dir);
    expect(v.ok).toBe(false);
  });

  it('leaves nothing behind when the source cannot be written, and changes no live file', () => {
    const d = dataDir();
    const before = Object.fromEntries(['app-config.json', 'workspace-storage.json', 'active-workspace.json', 'workspace-config.json'].map((f) => [f, sha(readFileSync(join(d, f)))]));
    const r = capture(d, { beforePublish: () => { throw new Error('disk full'); } });
    expect(r).toEqual({ ok: false, message: 'The migration source could not be written, so nothing was changed: disk full' });
    expect(readdirSync(join(d, MIGRATION_SOURCE_DIRNAME))).toEqual([]);
    for (const [f, h] of Object.entries(before)) expect(sha(readFileSync(join(d, f)))).toBe(h);
  });

  it('never replaces an existing source', () => {
    const d = dataDir();
    expect(capture(d).ok).toBe(true);
    const again = capture(d);
    expect(again.ok).toBe(false);
  });

  it('refuses an unreadable local file instead of recording it as absent', () => {
    if (process.getuid?.() === 0) return; // root reads anything
    const d = dataDir();
    chmodSync(join(d, 'workspace-config.json'), 0o000);
    const r = capture(d);
    expect(r.ok).toBe(false);
    expect(existsSync(join(d, MIGRATION_SOURCE_DIRNAME, 'migration-source-inst-1-20261218T170000Z'))).toBe(false);
  });
});

describe('reading the configuration articles', () => {
  const rec = (id: string, summary: string): WorkspaceArticleRecord => ({ id, summary, content: '{}', updated: 1 });
  const client = (fail?: 'list' | 'sources' | 'markers', reason: 'fetch-error' | 'incomplete' = 'fetch-error') => {
    const calls: string[] = [];
    const ok = (articles: WorkspaceArticleRecord[]) => ({ ok: true as const, articles });
    const bad = { ok: false as const, reason };
    return {
      calls,
      list: async () => (calls.push('list'), fail === 'list' ? bad : ok([rec('1', '_vermilian-ws-ws-a'), rec('9', 'unrelated')])),
      listSources: async () => (calls.push('sources'), fail === 'sources' ? bad : ok([rec('2', '_vermilian-config'), rec('3', '_vermilian-jira-overlay')])),
      listMarkers: async () => (calls.push('markers'), fail === 'markers' ? bad : ok([rec('4', '_vermilian-storage-activation')])),
    };
  };

  it('reads every configuration article once, with its role', async () => {
    const r = await readSourceArticles(client(), 'per-workspace');
    expect(r.ok ? r.articles.map((a) => [a.articleId, a.role]) : r).toEqual([
      ['2', 'config'], ['3', 'jira-profile'], ['4', 'marker'], ['1', 'workspace'],
    ]);
  });

  it('does not list workspace articles in the legacy layout', async () => {
    const c = client();
    await readSourceArticles(c, 'legacy');
    expect(c.calls).not.toContain('list');
  });

  it.each(['list', 'sources', 'markers'] as const)('refuses when the %s listing fails or is incomplete', async (which) => {
    expect((await readSourceArticles(client(which), 'per-workspace')).ok).toBe(false);
    const r = await readSourceArticles(client(which, 'incomplete'), 'per-workspace');
    expect(r.ok ? '' : r.message).toMatch(/too many articles/);
  });
});

describe('discovery from the source', () => {
  it('per-workspace: valid, invalid and ambiguous articles are all listed', async () => {
    const r = await discoverSourceWorkspaces('per-workspace', [
      wsArticle('ws-a', JSON.stringify(doc('ws-a'))),
      wsArticle('ws-b', JSON.stringify({ ...doc('ws-b'), backend: 7 })),
      wsArticle('ws-c', JSON.stringify(doc('ws-c')), 'A-1'),
      wsArticle('ws-c', JSON.stringify(doc('ws-c')), 'A-2'),
    ], 'https://yt.example');
    if (!r.ok) throw new Error(r.message);
    const by = Object.fromEntries(r.workspaces.map((w) => [w.workspaceId, w]));
    expect(by['ws-a'].document?.workspaceId).toBe('ws-a');
    expect([by['ws-b'].document, by['ws-b'].name, by['ws-b'].errors.length > 0]).toEqual([null, 'Name ws-b', true]);
    expect([by['ws-c'].document, by['ws-c'].source]).toEqual([null, 'A-1, A-2']);
  });

  it('legacy: the workspaces of _vermilian-config keep their IDs, and the Jira profile becomes a workspace', async () => {
    const r = await discoverSourceWorkspaces('legacy', [
      { role: 'config', articleId: 'C', idReadable: null, summary: '_vermilian-config', updated: 1, content: LEGACY_CONFIG },
      { role: 'jira-profile', articleId: 'J-1', idReadable: null, summary: '_vermilian-jira-overlay', updated: 1, content: JSON.stringify({ version: 1, profile: { siteUrl: 'https://site.example', email: 'a@example.com', cloudId: '' } }) },
    ], 'https://yt.example');
    if (!r.ok) throw new Error(r.message);
    expect(r.workspaces.map((w) => [w.workspaceId, w.document?.backend.kind, w.document?.backend.credentialRef])).toEqual([
      ['workspace-1700000000001', 'youtrack', 'youtrack-1'],
      ['workspace-1700000000002', 'youtrack', 'youtrack-1'],
      ['ws-jira-j-1', 'jira', 'jira-1'],
    ]);
  });

  it('legacy: refuses an unreadable or duplicated configuration', async () => {
    const cfg = (content: string, id = 'C'): SourceArticle => ({ role: 'config', articleId: id, idReadable: null, summary: '_vermilian-config', updated: 1, content });
    expect((await discoverSourceWorkspaces('legacy', [cfg('not json')], 'u')).ok).toBe(false);
    expect((await discoverSourceWorkspaces('legacy', [cfg(LEGACY_CONFIG), cfg(LEGACY_CONFIG, 'D')], 'u')).ok).toBe(false);
    expect((await discoverSourceWorkspaces('legacy', [], 'u')).ok).toBe(false);
  });
});

describe('local data per workspace', () => {
  it('counts Runway rows, Desk entries, dismissals and preferences from the source copies', () => {
    const d = dataDir();
    const r = capture(d);
    if (!r.ok) throw new Error(r.message);
    // A live change after the source was taken is not what the preview shows.
    const live = new DatabaseSync(join(d, 'runway-metadata.sqlite'));
    live.exec("INSERT INTO runway_item VALUES ('ws-a','99','issue')");
    live.close();
    const l = localDataByWorkspace(r.dir, r.manifest, ['kanbanSorts', 'defaultAssignees']);
    expect(l['ws-a']).toEqual({ runwayTickets: 2, runwaySections: 1, runwayNotes: 0, deskEntries: 0, jiraDismissals: 0, preferences: ['kanbanSorts'] });
    expect(l['ws-b'].runwayNotes).toBe(1);
    expect([l['ws-j'].deskEntries, l['ws-j'].jiraDismissals]).toEqual([2, 1]);
    expect(l['ws-c'].preferences).toEqual(['defaultAssignees']);
  });
});

describe('preflight (D8 step 1)', () => {
  const ok: PreflightFacts = {
    local: { mode: 'per-workspace', corrupt: false }, timerBlockers: [], journal: { state: 'ready' },
    unfinished: { state: 'known', operations: [] }, youtrackConfigured: true,
  };

  it('passes a healthy computer', () => {
    expect(migrationPreflight(ok)).toEqual([]);
  });

  it.each([
    ['timer recovery or held worklogs', { timerBlockers: ['1 recovered timer worklog(s) are held or uncertain'] }, 'timer-worklogs'],
    ['an unhealthy journal', { journal: { state: 'damaged' as const, detail: 'quick_check failed' } }, 'journal-unhealthy'],
    ['an unreadable operation list', { unfinished: { state: 'unknown' as const, reason: 'damaged' } }, 'journal-unhealthy'],
    ['an unfinished operation', { unfinished: { state: 'known' as const, operations: [{ operationId: 'o', kind: 'local.workspace-import' }] } }, 'unfinished-operations'],
    ['no configuration YouTrack', { youtrackConfigured: false }, 'youtrack-unreadable'],
    ['an already moved computer', { local: { mode: 'machine-local' as const, corrupt: false } }, 'already-machine-local'],
    ['an unreadable storage file', { local: { mode: 'legacy' as const, corrupt: true } }, 'local-state-unreadable'],
  ])('refuses %s', (_n, over, code) => {
    expect(migrationPreflight({ ...ok, ...over }).map((r) => r.code)).toEqual([code]);
  });
});
