// Import from old shared configuration (VERM-254, ADR-0015 D9) over a real
// state database and an in-memory article client. Fictional values only.

import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveLegacyImportSelection } from '../../shared/legacyImport';
import { NO_LOCAL_DATA } from '../../shared/machineLocalMigration';
import { serialiseStorageMarker, STORAGE_MARKER_TITLE } from '../../shared/storageActivation';
import type { LegacyTrackerIdentities } from '../../shared/trackerIdentity';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { applyLegacyImport, previewLegacyImport, stageLegacyImport } from './legacyImport';
import type { SourceArticleClient } from './migrationSource';
import { StateStore } from './stateStore';
import { seedOperation, tempDataDir } from './stateTestFixtures';
import type { WorkspaceArticleRecord } from './workspaceArticles';
import { WorkspaceStore } from './workspaceStore';

const dirs: string[] = [];
const stores: StateStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const YT = 'https://yt.example';
const LEGACY: LegacyTrackerIdentities = { youtrack: YT, jira: null, jiraUnknownBecause: 'Not recorded here.' };

function doc(id: string, over: Record<string, unknown> = {}): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION, workspaceId: id, name: `Name ${id}`, order: 0,
    backend: { kind: 'youtrack', serverUrl: YT, credentialRef: 'youtrack-1' },
    ai: { credentialRef: null },
    folders: [{ id: 'f', name: 'Projects', order: 0, parentId: null, projectIds: ['0-1', '0-2'] }],
    boards: {}, dismissals: {}, ...over,
  } as WorkspaceDocument;
}
const yt = (credentialRef: string, serverUrl = YT) => ({ backend: { kind: 'youtrack', serverUrl, credentialRef } });
const article = (id: string, content: string, updated = 1_766_000_000_000): WorkspaceArticleRecord => ({ id: `A-${id}`, summary: `_vermilian-ws-${id}`, content, updated });
const marker = (state: 'active' | 'retired'): WorkspaceArticleRecord => ({
  id: 'A-marker', summary: STORAGE_MARKER_TITLE, updated: 1,
  content: serialiseStorageMarker({
    schema: 1, kind: 'vermilian-storage-activation', state, generation: 'generation-0001', sequence: 1, activatedAt: '2026-11-15T00:00:00.000Z',
    retiredAt: state === 'retired' ? '2026-11-16T00:00:00.000Z' : null, sources: { config: { articleId: 'A-config', updated: 0 }, jiraProfile: null }, workspaces: {},
  }),
});

function client(workspaces: WorkspaceArticleRecord[], over: { sources?: WorkspaceArticleRecord[]; markers?: WorkspaceArticleRecord[] } = {}): SourceArticleClient & { reads: number } {
  const c = {
    reads: 0,
    list: async () => { c.reads++; return { ok: true as const, articles: workspaces }; },
    listSources: async () => ({ ok: true as const, articles: over.sources ?? [] }),
    listMarkers: async () => ({ ok: true as const, articles: over.markers ?? [marker('active')] }),
  };
  return c;
}

async function setup(here: WorkspaceDocument[], c: SourceArticleClient) {
  const dataDir = tempDataDir();
  dirs.push(dataDir);
  const store = new StateStore({ dataDir });
  store.open();
  stores.push(store);
  const ws = new WorkspaceStore(store);
  for (const d of here) await ws.create(d);
  const read = await stageLegacyImport(c, YT, 'preview-1', new Date('2026-12-21T12:00:00Z'));
  if (!read.ok) throw new Error(read.message);
  const preview = await previewLegacyImport(read.staged, {
    here: await ws.list(),
    local: { 'ws-b': { ...NO_LOCAL_DATA, runwayTickets: 2, preferences: ['kanbanSorts'] } },
    legacy: LEGACY,
    credential: async (d) => ({ state: 'not-checked', credentialRef: d.backend.credentialRef, message: '' }),
  });
  const row = (id: string) => preview.rows.find((r) => r.workspaceId === id)!;
  const apply = (...ids: string[]) => applyLegacyImport(store, read.staged, preview, ids, LEGACY);
  const ids = async () => (await ws.list()).map((r) => (r.ok ? r.workspace.id : r.invalid.id));
  const stored = async (id: string) => {
    const r = await ws.get(id);
    if (!r?.ok) throw new Error(`${id} is not stored`);
    return r.workspace;
  };
  return { store, ws, preview, row, apply, ids, stored };
}

describe('preview', () => {
  it('lists every workspace with its article, last-change stamp and what this computer keeps for it', async () => {
    const t = await setup([doc('ws-a')], client([
      article('ws-a', JSON.stringify(doc('ws-a')), 1_766_000_000_000),
      article('ws-b', JSON.stringify(doc('ws-b')), 1_766_100_000_000),
      article('ws-bad', '{"schema": 1, "workspaceId": "ws-bad"'),
    ]));
    expect(t.preview.rows.map((r) => [r.workspaceId, r.status])).toEqual([['ws-a', 'on-this-computer'], ['ws-b', 'importable'], ['ws-bad', 'invalid']]);
    expect(t.row('ws-b')).toMatchObject({
      articles: [{ articleId: 'A-ws-b', title: '_vermilian-ws-ws-b', updated: 1_766_100_000_000 }],
      projectCount: 2, local: { runwayTickets: 2, preferences: ['kanbanSorts'] },
    });
    expect(t.row('ws-a').reason).toContain('with the same configuration');
    expect(t.row('ws-bad').errors).not.toEqual([]);
    expect(await t.ids()).toEqual(['ws-a']); // nothing written by the preview
  });

  it('says when the shared copy of a workspace already here differs, and never offers to replace it', async () => {
    const t = await setup([doc('ws-a')], client([article('ws-a', JSON.stringify(doc('ws-a', { name: 'Edited elsewhere' })))]));
    expect(t.row('ws-a')).toMatchObject({ status: 'on-this-computer', reason: expect.stringContaining('differs') });
    expect(resolveLegacyImportSelection(t.preview.rows, ['ws-a'])).toMatchObject({ ok: false });
    expect(await t.apply('ws-a')).toMatchObject({ ok: false, message: expect.stringContaining('already on this computer') });
    expect((await t.stored('ws-a')).document.name).toBe('Name ws-a');
  });

  it('reads the old layout when the marker is absent or retired, stamping the Jira workspace with its own article', async () => {
    const config: WorkspaceArticleRecord = {
      id: 'A-config', summary: '_vermilian-config', updated: 111,
      content: JSON.stringify({ version: 1, activeWorkspaceId: 'ws-one', workspaces: [{ id: 'ws-one', name: 'One', order: 0, folders: [] }], boards: {}, dismissals: {} }),
    };
    const jira: WorkspaceArticleRecord = {
      id: 'A-jira', summary: '_vermilian-jira-overlay', updated: 222,
      content: JSON.stringify({ version: 1, profile: { siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '' } }),
    };
    for (const markers of [[], [marker('retired')]]) {
      const t = await setup([], client([article('ws-stale', JSON.stringify(doc('ws-stale')))], { sources: [config, jira], markers }));
      expect(t.preview.layout).toBe('legacy');
      expect(t.preview.rows.map((r) => [r.backend, r.articles[0].updated])).toEqual([['youtrack', 111], ['jira', 222]]);
    }
  });

  it('refuses when the marker or a listing cannot be read, rather than guess', async () => {
    const broken = { ...marker('active'), content: '{"schema": 3, "state": "retired"}' };
    expect(await stageLegacyImport(client([], { markers: [broken] }), YT, 'p', new Date())).toMatchObject({ ok: false, message: expect.stringContaining('cannot be established') });
    const failing: SourceArticleClient = { ...client([]), list: async () => ({ ok: false, reason: 'fetch-error' }) };
    expect(await stageLegacyImport(failing, YT, 'p', new Date())).toMatchObject({ ok: false });
  });
});

describe('import', () => {
  it('adds the selected workspace ready, with its ID, memberships, dismissals and unknown fields, and leaves the others alone', async () => {
    const b = doc('ws-b', { futureField: { kept: [1, 2] }, dismissals: { 'ws-b:2-7': { workspace: 'ws-b', issueId: '2-7', dismissedWeekOf: '2026-12-14' } } });
    const c = client([article('ws-b', '```json\n' + JSON.stringify(b) + '\n```'), article('ws-c', JSON.stringify(doc('ws-c')))]);
    const t = await setup([doc('ws-a')], c);
    const before = await t.stored('ws-a');
    expect(await t.apply('ws-b')).toEqual({ ok: true });
    expect(c.reads).toBe(1); // from the preview's read, never a second one
    const { futureField, ...known } = b as WorkspaceDocument & { futureField: unknown };
    const got = await t.stored('ws-b');
    expect(got).toMatchObject({ state: 'ready', revision: 1 });
    expect(got.document).toEqual(known);
    const text = t.store.requireJournal('test').prepare("SELECT document FROM workspace WHERE id = 'ws-b'").get() as { document: string };
    expect(JSON.parse(text.document).futureField).toEqual(futureField);
    expect(await t.stored('ws-a')).toEqual(before);
    expect(await t.ids()).toEqual(['ws-a', 'ws-b']);
  });

  it('is all or nothing: one workspace that appeared since the preview refuses every one', async () => {
    const t = await setup([], client([article('ws-b', JSON.stringify(doc('ws-b'))), article('ws-c', JSON.stringify(doc('ws-c')))]));
    await t.ws.create(doc('ws-c', { name: 'Made here meanwhile' }));
    expect(await t.apply('ws-b', 'ws-c')).toMatchObject({ ok: false, message: expect.stringContaining('Nothing was imported') });
    expect(await t.ids()).toEqual(['ws-c']);
    expect((await t.stored('ws-c')).document.name).toBe('Made here meanwhile');
  });

  it('refuses a workspace held by an unfinished operation', async () => {
    const t = await setup([], client([article('ws-b', JSON.stringify(doc('ws-b')))]));
    seedOperation(t.store.requireJournal('test'), { id: 'op-1', installationId: t.store.installationId!, workspaceId: 'ws-b', lock: true });
    expect(await t.apply('ws-b')).toMatchObject({ ok: false, message: expect.stringContaining('op-1') });
    expect(await t.ids()).toEqual([]);
  });

  it('leaves out a credential reference that belongs to another tracker or service here, and says so first', async () => {
    const t = await setup([doc('ws-a', yt('team-ref'))], client([
      article('ws-b', JSON.stringify(doc('ws-b', yt('team-ref', 'https://other.example')))),
      article('ws-c', JSON.stringify(doc('ws-c', { ai: { credentialRef: 'team-ref' } }))),
      article('ws-d', JSON.stringify(doc('ws-d', yt('team-ref')))),
    ]));
    expect(t.row('ws-b').cleared).toMatchObject([{ which: 'tracker', ref: 'team-ref' }]);
    expect(t.row('ws-c').cleared).toMatchObject([{ which: 'ai', ref: 'team-ref' }]);
    expect(t.row('ws-d').cleared).toEqual([]); // the same tracker: shared deliberately
    expect(await t.apply('ws-b', 'ws-c', 'ws-d')).toEqual({ ok: true });
    expect((await t.stored('ws-b')).document.backend).toEqual({ kind: 'youtrack', serverUrl: 'https://other.example', credentialRef: null });
    expect((await t.stored('ws-c')).document.ai.credentialRef).toBeNull();
    expect((await t.stored('ws-d')).document.backend.credentialRef).toBe('team-ref');
  });

  it('refuses two selected workspaces that use one new reference for different trackers; one at a time works', async () => {
    const t = await setup([], client([
      article('ws-b', JSON.stringify(doc('ws-b', yt('new-ref')))),
      article('ws-c', JSON.stringify(doc('ws-c', yt('new-ref', 'https://other.example')))),
    ]));
    expect(await t.apply('ws-b', 'ws-c')).toMatchObject({ ok: false, message: expect.stringContaining('one at a time') });
    expect(await t.ids()).toEqual([]);
    expect(await t.apply('ws-b')).toEqual({ ok: true });
  });
});

describe('selection', () => {
  it('needs at least one workspace, each shown and importable', async () => {
    const t = await setup([], client([article('ws-b', JSON.stringify(doc('ws-b'))), article('ws-bad', '{')]));
    expect(resolveLegacyImportSelection(t.preview.rows, [])).toMatchObject({ ok: false });
    expect(resolveLegacyImportSelection(t.preview.rows, ['ws-zzz'])).toMatchObject({ ok: false });
    expect(resolveLegacyImportSelection(t.preview.rows, ['ws-b', 'ws-bad'])).toMatchObject({ ok: false });
    expect(resolveLegacyImportSelection(t.preview.rows, ['ws-b'])).toEqual({ ok: true, selected: ['ws-b'] });
  });
});
