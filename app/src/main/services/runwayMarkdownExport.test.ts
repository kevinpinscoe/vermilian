// Runway Markdown export (VERM-278): the main-process read and the round-trip
// harness. Each fixture Runway is exported from workspace A of a real Runway
// database, the file is imported through the real import pipeline — the
// parser, the preview session, the Replace plan (VERM-225) and Apply — into
// an isolated workspace B, and B's rows must equal A's in kind, order,
// depth, text and ticket identity. Also: the database is byte-identical
// after an export, a locked workspace is refused, nothing of another
// workspace or of any credential configuration reaches the file, and no
// tracker is called. Synthetic keys, names and *.example.test hosts only.

import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveBackendContext } from '../../shared/activeWorkspace';
import type { RunwayImportCandidateMatch, RunwayImportMatchArgs, RunwayImportMatchResult } from '../../shared/runwayImport';
import type { RunwaySavedIdentity } from '../../shared/runwayImportAppend';
import { destinationRows } from '../../shared/runwayImportAppend';
import { parseRunwaySchedule } from '../../shared/runwaySchedule';
import { applyPlan, type DestinationView } from '../../renderer/features/runway/importApply';
import { createImportSession } from '../../renderer/features/runway/importCorrections';
import { ApplicationWriteGate } from './applicationWriteGate';
import { createRunwayClearRecoveryStore } from './runwayClear';
import { openRunwayDb } from './runwayDb';
import { RunwayWriteGate, writeRunwayBackup } from './runwayImport';
import { createRunwayItemStore, type RunwayItemStore } from './runwayItemStore';
import { createRunwayMarkdownApply } from './runwayMarkdownApply';
import { writeFileAtomic } from './atomicFile';
import { exportRunwayMarkdownToFile, readRunwayMarkdownExport, type RunwayExportWorkspace, type RunwayMarkdownSaveDeps } from './runwayMarkdownExport';
import { knownExportWorkspace, SessionWorkspaces } from './runwayExportWorkspace';
import { createRunwayImportMatch } from './runwayImportMatch';
import type { BoardIssue } from '../../shared/workspace';
import type { WorkspaceLockState } from './stateDb';

const A = 'ws-a';
const B = 'ws-b';
const C = 'ws-c';
const CONN = 'conn-test';
const YT: ActiveBackendContext = { kind: 'youtrack', serverUrl: 'https://yt.example.test/', credentialRef: 'cred-yt-1' };
const JIRA: ActiveBackendContext = { kind: 'jira', siteUrl: 'https://acme.example.test', credentialRef: 'cred-jira-1' };

let dir: string;
let dbPath: string;
let db: DatabaseSync;
let store: RunwayItemStore;
let lock: WorkspaceLockState;
let gate: ApplicationWriteGate;
let workspaces: RunwayExportWorkspace[];
let trackerCalls: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vermilian-runway-export-'));
  dbPath = join(dir, 'runway-metadata.sqlite');
  db = openRunwayDb(dbPath);
  let tick = 0;
  store = createRunwayItemStore(db, () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000));
  lock = { state: 'unlocked' };
  gate = new ApplicationWriteGate(() => ({ lockState: () => lock }));
  workspaces = [
    { id: A, name: 'Alpha', backend: YT },
    { id: B, name: 'Beta', backend: YT },
  ];
  trackerCalls = 0;
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const deps = () => ({ workspaces: async () => workspaces, store: () => store, gate });
const exportOf = async (ws: string, known?: Record<string, { summary?: string; resolved?: boolean }>) => {
  const r = await readRunwayMarkdownExport(deps(), { workspaceId: ws, known });
  if (!r.ok) throw new Error(`${r.code}: ${r.error}`);
  return r.document;
};

/** Every row's kind, depth, text and ticket identity, in Runway order. */
const semantic = (ws: string) =>
  store.list(ws).map((r) => (r.kind === 'issue' ? { kind: 'issue', id: r.itemId, depth: r.depth } : { kind: r.kind, text: r.text, depth: r.depth }));

/** The matcher, offline: a link or key is the ticket it names on this workspace's tracker. Counts as a tracker call. */
function fakeMatch(prefix: 'yt' | 'jira') {
  return async (args: RunwayImportMatchArgs): Promise<RunwayImportMatchResult> => {
    trackerCalls++;
    return {
      ok: true,
      groups: args.groups.map((g) => {
        const first = new Map<string, number>();
        const candidates = g.candidates.map((c): RunwayImportCandidateMatch => {
          const key = /([A-Za-z][A-Za-z0-9_]*-\d+)$/.exec(c.text)?.[1];
          if (!key) return { ...c, status: 'unmatched', code: 'not-a-reference', message: 'not a ticket' };
          const issueId = `${prefix}:${key}`;
          if (c.role === 'scheduled' && first.has(issueId)) return { ...c, status: 'duplicate', ticket: { issueId, key, summary: key }, duplicateOfLine: first.get(issueId) as number };
          if (c.role === 'scheduled') first.set(issueId, c.line);
          return { ...c, status: 'matched', ticket: { issueId, key, summary: key, aliases: [issueId] } };
        });
        return { groupKey: g.groupKey, workspaceId: g.workspaceId, ok: true as const, candidates, connectionKey: CONN };
      }),
    };
  };
}

function identities(ws: string): Record<string, RunwaySavedIdentity> {
  return Object.fromEntries(
    store
      .list(ws)
      .filter((r) => r.kind === 'issue')
      .map((r) => [r.itemId, { itemId: r.itemId, state: 'resolved' as const, key: r.itemId.replace(/^[a-z]+:/, ''), aliases: [r.itemId] }]),
  );
}

/** Imports `markdown` into `target` in Replace mode, through the preview session and Apply. */
async function importReplace(markdown: string, target: string, prefix: 'yt' | 'jira' = 'yt', match = fakeMatch(prefix)) {
  const session = createImportSession(parseRunwaySchedule(markdown), target, match, () => undefined);
  session.setWorkspaces({ state: 'ready', workspaces: workspaces.map((w) => ({ id: w.id, name: w.name })) });
  session.apply({ op: 'map', groupKey: 'g0', workspaceId: target });
  session.choose('g0', target);
  await new Promise((r) => setTimeout(r, 0));
  const { groups, checks } = session.state();
  const dest: Record<string, DestinationView> = {
    [target]: { state: 'ready', rows: destinationRows(store.list(target)), identity: { state: 'ready', connectionKey: CONN, items: identities(target) } },
  };
  const plan = applyPlan(groups ?? [], checks, dest, { g0: 'replace' });
  if (!plan) throw new Error('the preview offered no plan');
  const apply = createRunwayMarkdownApply({
    workspaces: {
      list: async () => workspaces.map((w) => ({ id: w.id, name: w.name })),
      create: async () => ({ ok: false, error: 'not in this test' }),
      remove: async () => ({ ok: true }),
    },
    match,
    identify: async ({ workspaceId }) => ({ ok: true, connectionKey: CONN, items: Object.values(identities(workspaceId)) }),
    connectionKey: async () => CONN,
    gate: new RunwayWriteGate(),
    store: () => store,
    backup: async () => writeRunwayBackup(db, join(dir, 'runway-backups')),
    recovery: createRunwayClearRecoveryStore(dir, join(dir, 'runway-backups')),
    now: () => new Date(Date.UTC(2026, 11, 19, 10)),
  });
  return apply(plan);
}

type Fixture = Array<['issue', string] | ['section' | 'note', string, number]>;

function fill(ws: string, rows: Fixture) {
  for (const r of rows) {
    if (r[0] === 'issue') store.addIssue(ws, r[1]);
    else if (r[0] === 'section') store.addSection(ws, r[1], { depth: r[2] });
    else store.addNote(ws, r[1], { depth: r[2] });
  }
}

/** The production matcher over a fake YouTrack at `baseUrl` that knows `issues` by internal ID and by key. */
const realMatch = (issues: Array<{ id: string; key: string }>, baseUrl = 'https://yt.example.test') => {
  const board = (i: { id: string; key: string }): BoardIssue => ({ id: i.id, idReadable: i.key, summary: i.key, resolved: null, fields: {} as BoardIssue['fields'], parentEpic: null, isEpic: false });
  return createRunwayImportMatch({
    workspaces: async () => ({ activeId: B, workspaces: workspaces.map((w) => ({ id: w.id, backend: { kind: 'youtrack' as const } })) }),
    connection: async () => ({
      key: CONN,
      baseUrl,
      open: async () => ({
        ok: true,
        reader: {
          batch: async (ids) => issues.filter((i) => ids.includes(i.key)).map(board),
          one: async (id) => {
            const hit = issues.find((i) => i.id === id || i.key === id);
            if (!hit) throw { status: 404, message: 'not found' };
            return board(hit);
          },
        },
      }),
    }),
  });
};

const FIXTURES: Record<string, Fixture> = {
  populated: [
    ['note', 'Readers lose their place on the train.', 0],
    ['section', 'This week', 0],
    ['issue', 'yt:READ-12'],
    ['note', 'Ship the reader first.', 1],
    ['issue', 'yt:SYNC-3'],
    ['section', 'Later', 0],
    ['section', 'Maybe', 1],
    ['issue', 'yt:READ-20'],
    ['note', '- Look at READ-9 again.', 0],
  ],
  'every depth 0–4': [
    ['section', 'D0', 0],
    ['section', 'D1', 1],
    ['section', 'D2', 2],
    ['section', 'D3', 3],
    ['section', 'D4', 4],
    ['note', 'n0', 0],
    ['note', 'n1', 1],
    ['note', 'n2', 2],
    ['note', 'n3', 3],
    ['note', 'n4', 4],
    ['issue', 'yt:DEEP-1'],
    ['note', '- nested under a ticket', 1],
    ['note', '- and deeper', 2],
    ['note', 'plain text three down', 3],
    ['section', 'D4 again', 4],
  ],
  escaping: [
    ['note', 'READ-12 starts this note', 0],
    ['note', 'https://yt.example.test/issue/READ-12 is a link', 0],
    ['note', '- [ ] READ-12 looks scheduled', 0],
    ['note', '- READ-13 a plain bullet', 0],
    ['note', '# looks like a title', 0],
    ['note', '## looks like a workspace', 0],
    ['note', '### looks like a section', 0],
    ['note', '####### looks like a deep section', 0],
    ['note', '* star item', 0],
    ['note', '1. numbered', 0],
    ['note', '---', 0],
    ['note', '```\nfenced READ-14\n```', 0],
    ['note', '~~~\ntilde\n~~~', 0],
    ['note', '```vermilian-note\nlooks like a note block\n```', 0],
    ['note', '    four spaces in', 0],
    ['note', '  two spaces in, trailing spaces   ', 0],
    ['note', '> a quote', 0],
    ['note', '| a | READ-15 |\n|---|---|\n| 1 | 2 |', 0],
    ['note', 'first line\nsecond line', 0],
    ['note', 'para one\n\npara two', 0],
    ['note', 'line\n\n\n\nafter blank lines', 2],
    ['note', 'Ünïcødé — 日本語 — emoji 🚀', 0],
    ['note', '<!-- an html comment -->', 0],
    ['note', 'ends with a hash #', 0],
    ['issue', 'yt:READ-12'],
    ['note', 'READ-16 nested and leading', 1],
    ['note', '```\ncode under a ticket\n```', 1],
    ['note', '- [ ] READ-17 nested checkbox', 1],
    ['section', 'C# and F#', 0],
    ['section', 'Ends with #', 1],
    ['section', '#', 2],
    ['section', 'READ-18 in a heading', 3],
    ['section', 'Ünïcødé 🚀', 4],
  ],
  'leading tabs and indentation': [
    ['note', '\tone tab', 0],
    ['note', '\t\ttwo tabs\n\tone tab\n  \t mixed\nnone', 0],
    ['note', '    \tspaces, then a tab', 1],
    ['note', 'func main() {\n\tgo()\n\n\t\tdeeper()\t\n}', 2],
    ['note', '\t```\n\tREAD-1\n\t```', 0],
    ['note', '\t- [ ] READ-2', 4],
    ['issue', 'yt:READ-12'],
    ['note', '\ttab under a ticket', 1],
    ['note', '\n\tstarts with a blank line\n', 0],
  ],
  'notes beside each other': [
    ['issue', 'yt:READ-1'],
    ['note', 'first under', 1],
    ['note', 'second under', 1],
    ['note', '- a bullet', 0],
    ['note', 'continues the bullet?', 1],
    ['note', 'a paragraph', 0],
    ['note', 'another paragraph', 0],
    ['note', '| t |\n|---|', 0],
    ['note', '| t2 |\n|---|', 0],
  ],
};

describe('round trip through the importer (Replace into an isolated workspace)', () => {
  for (const [name, rows] of Object.entries(FIXTURES)) {
    it(name, async () => {
      fill(A, rows);
      store.addIssue(B, 'yt:OTHER-1');
      store.addNote(B, 'B note');
      const doc = await exportOf(A);
      expect(doc.issues).toEqual([]);
      const result = await importReplace(doc.markdown, B);
      expect(result).toMatchObject({ ok: true });
      expect(semantic(B)).toEqual(semantic(A));
    });
  }

  it('an empty Runway: the workspace heading and no row; it re-imports as an empty Runway, with no note', async () => {
    store.addIssue(B, 'yt:OTHER-1');
    const doc = await exportOf(A);
    expect(doc.markdown).toBe('## Alpha\n');
    expect(doc.counts).toEqual({ tickets: 0, sections: 0, notes: 0 });
    const parsed = parseRunwaySchedule(doc.markdown);
    expect(parsed.groups).toHaveLength(1);
    expect(parsed.groups[0].rows).toEqual([]);
    const result = await importReplace(doc.markdown, B);
    expect(result).toMatchObject({ ok: true });
    expect(store.list(B)).toEqual([]);
  });

  it('a Jira workspace: /browse/ links, and the identity survives', async () => {
    workspaces = [
      { id: A, name: 'Jira A', backend: JIRA },
      { id: B, name: 'Jira B', backend: JIRA },
    ];
    fill(A, [
      ['section', 'Sprint', 0],
      ['issue', 'jira:ABC-1'],
      ['issue', 'jira:ABC_2-20'],
      ['note', 'ABC-3 mentioned', 1],
    ]);
    const doc = await exportOf(A);
    expect(doc.markdown).toContain('- [ ] https://acme.example.test/browse/ABC-1\n');
    expect(doc.markdown).toContain('- [ ] https://acme.example.test/browse/ABC_2-20\n');
    expect(await importReplace(doc.markdown, B, 'jira')).toMatchObject({ ok: true });
    expect(semantic(B)).toEqual(semantic(A));
  });

  it('summaries and resolved state, where known locally, never add a reference or change identity', async () => {
    fill(A, [['issue', 'yt:READ-1'], ['issue', 'yt:READ-2']]);
    const doc = await exportOf(A, {
      'yt:READ-1': { summary: 'Fix READ-2 — see https://yt.example.test/issue/READ-3 and [x](https://yt.example.test/issue/READ-4)', resolved: true },
      'yt:READ-2': { summary: '  multi\nline   summary  ' },
    });
    expect(doc.markdown).toContain('- [x] https://yt.example.test/issue/READ-1 — Fix READ\\-2');
    expect(doc.markdown).toContain('- [ ] https://yt.example.test/issue/READ-2 — multi line summary\n');
    const parsed = parseRunwaySchedule(doc.markdown);
    expect(parsed.groups[0].references).toEqual([]);
    expect(parsed.groups[0].rows.map((r) => (r.kind === 'ticket' ? r.ticket.key : r.kind))).toEqual(['READ-1', 'READ-2']);
    expect(await importReplace(doc.markdown, B)).toMatchObject({ ok: true });
    expect(semantic(B)).toEqual(semantic(A));
  });
});

describe('ticket identity', () => {
  it('a ticket stored by its YouTrack internal ID comes back as that ticket, under that ID (VERM-279)', async () => {
    fill(A, [['issue', 'yt:READ-1'], ['issue', 'yt:2-45'], ['note', 'READ-7 is the same ticket', 0], ['issue', 'yt:READ-2']]);
    const doc = await exportOf(A, { 'yt:2-45': { summary: 'Follows READ-1', resolved: true } });
    expect(doc.markdown).toContain('- [x] [2-45](https://yt.example.test/issue/2-45 "vermilian-id") — Follows READ\\-1\n');
    expect(doc.issues).toEqual([]);
    const match = realMatch([{ id: '2-1', key: 'READ-1' }, { id: '2-45', key: 'READ-7' }, { id: '2-2', key: 'READ-2' }]);
    expect(await importReplace(doc.markdown, B, 'yt', match)).toMatchObject({ ok: true });
    expect(semantic(B)).toEqual(semantic(A));
  });

  it('an internal ID with no known tracker address is written as its stored ID, named, and never as a link', async () => {
    workspaces = [{ id: A, name: 'Alpha', backend: null }];
    fill(A, [['issue', 'yt:2-45']]);
    const doc = await exportOf(A);
    expect(doc.markdown).toBe('## Alpha\n\n- [ ] yt:2-45\n');
    expect(doc.issues).toEqual([expect.objectContaining({ code: 'ticket-without-link', position: 1, itemId: 'yt:2-45', written: 'stored-id' })]);
  });

  it('a Jira numeric ID: the Runway refuses to store one, and a row that has one anyway is reported, not turned into a link', async () => {
    expect(() => store.addIssue(A, 'jira:10042')).toThrow(/Not a YouTrack or Jira ticket ID/);
    workspaces = [{ id: A, name: 'Jira A', backend: JIRA }];
    fill(A, [['issue', 'jira:ABC-1']]);
    db.prepare("UPDATE runway_item SET item_id = 'jira:10042'").run();
    const doc = await exportOf(A);
    expect(doc.markdown).toBe('## Jira A\n\n- [ ] jira:10042\n');
    expect(doc.issues).toEqual([expect.objectContaining({ code: 'ticket-without-link', itemId: 'jira:10042', written: 'stored-id' })]);
  });

  it('a note with carriage returns is reported alone, and everything else still comes back', async () => {
    fill(A, [['note', '\tone\r\n\ttwo\rthree', 1], ['note', '\tafter', 0], ['issue', 'yt:READ-1']]);
    const doc = await exportOf(A);
    expect(doc.issues).toEqual([expect.objectContaining({ code: 'not-round-trip', position: 1, message: expect.stringContaining('carriage returns') })]);
    expect(await importReplace(doc.markdown, B)).toMatchObject({ ok: true });
    expect(semantic(B)).toEqual([{ kind: 'note', text: '\tone\n\ttwo\nthree', depth: 1 }, ...semantic(A).slice(1)]);
  });

  it('a workspace with no tracker URL: keys alone, named; nothing invented', async () => {
    workspaces = [{ id: A, name: 'Alpha', backend: null }];
    fill(A, [['issue', 'yt:READ-1']]);
    const doc = await exportOf(A);
    expect(doc.markdown).toBe('## Alpha\n\n- [ ] READ-1\n');
    expect(doc.issues).toEqual([expect.objectContaining({ code: 'ticket-without-link', written: 'key' })]);
  });
});

describe('read-only, offline, isolated, locked', () => {
  it('leaves the database byte-identical and calls no tracker', async () => {
    fill(A, FIXTURES.populated);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const before = readFileSync(dbPath);
    const doc = await exportOf(A);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(doc.counts).toEqual({ tickets: 3, sections: 3, notes: 3 });
    expect(trackerCalls).toBe(0);
  });

  it('exporting A contains nothing from B', async () => {
    fill(A, [['issue', 'yt:READ-1'], ['note', 'alpha note', 0]]);
    fill(B, [['issue', 'yt:SECRETPROJ-9'], ['note', 'beta-only note', 0], ['section', 'Beta section', 0]]);
    const doc = await exportOf(A);
    expect(doc.markdown).not.toMatch(/SECRETPROJ|beta-only|Beta section|Beta/);
  });

  it('is refused while an unfinished operation holds the workspace, reading nothing', async () => {
    fill(A, [['issue', 'yt:READ-1']]);
    lock = { state: 'locked', operationId: 'op-123', reason: 'workspace move' };
    const list = vi.spyOn(store, 'list');
    const r = await readRunwayMarkdownExport(deps(), { workspaceId: A });
    expect(r).toMatchObject({ ok: false, code: 'workspace-locked' });
    expect(!r.ok && r.error).toContain('op-123');
    expect(list).not.toHaveBeenCalled();
  });

  it('fails closed when the lock state cannot be established', async () => {
    lock = { state: 'unknown', reason: 'lock table damaged' };
    expect(await readRunwayMarkdownExport(deps(), { workspaceId: A })).toMatchObject({ ok: false, code: 'state-unavailable' });
  });

  it('refuses an unknown workspace and malformed arguments', async () => {
    expect(await readRunwayMarkdownExport(deps(), { workspaceId: C })).toMatchObject({ ok: false, code: 'unknown-workspace' });
    expect(await readRunwayMarkdownExport(deps(), {})).toMatchObject({ ok: false, code: 'invalid-args' });
    expect(await readRunwayMarkdownExport(deps(), { workspaceId: A, known: [] })).toMatchObject({ ok: false, code: 'invalid-args' });
  });
});

describe('the workspace configuration cannot be read (VERM-279)', () => {
  const SERVER = 'https://yt.example.test';
  let session: SessionWorkspaces;
  let names: Map<string, string>;
  let asked: number;
  const offline = (activeId = A) => ({
    ...deps(),
    workspaces: async () => (asked++, null),
    activeId: async () => activeId,
    known: (id: string) =>
      knownExportWorkspace({ session, server: async () => SERVER, activeId: async () => activeId, localNames: async () => names, hasRows: (w) => store.list(w).length > 0 }, id),
  });
  beforeEach(() => {
    session = new SessionWorkspaces();
    names = new Map();
    asked = 0;
  });

  it('after a good reading this session: the same file, from memory, without asking again inside the gate', async () => {
    fill(A, FIXTURES.populated);
    const online = await exportOf(A);
    session.remember(SERVER, workspaces);
    const r = await readRunwayMarkdownExport(offline(), { workspaceId: A });
    expect(r).toMatchObject({ ok: true, source: 'session', workspaceName: 'Alpha' });
    expect(r.ok && r.document.markdown).toBe(online.markdown);
    expect(asked).toBe(1);
    expect(trackerCalls).toBe(0);
  });

  it('after a start with no reading: keys without links under the locally saved name, and the file imports as the same Runway', async () => {
    names.set(A, 'Alpha (saved)');
    fill(A, FIXTURES.populated);
    const r = await readRunwayMarkdownExport(offline(), { workspaceId: A });
    if (!r.ok) throw new Error(r.error);
    expect(r).toMatchObject({ source: 'local', workspaceName: 'Alpha (saved)' });
    expect(r.document.markdown).toMatch(/^## Alpha \(saved\)\n/);
    expect(r.document.markdown).toContain('- [ ] READ-12\n');
    expect(r.document.markdown).not.toContain('://');
    expect(await importReplace(r.document.markdown, B)).toMatchObject({ ok: true });
    expect(semantic(B)).toEqual(semantic(A));
  });

  it('a request with no workspace is for the one this computer last showed, on its own tracker, and holds nothing of another', async () => {
    fill(A, [['issue', 'jira:ABC-1']]);
    fill(B, [['issue', 'yt:SECRETPROJ-9']]);
    const r = await readRunwayMarkdownExport(offline(), { workspaceId: '' });
    expect(r).toMatchObject({ ok: true, workspaceId: A, workspaceName: '' });
    expect(r.ok && r.document.markdown).toBe('## Runway\n\n- [ ] ABC-1\n');
  });

  it('a listing from another server is not used', async () => {
    fill(A, [['issue', 'yt:READ-1']]);
    session.remember('https://other.example.test', [{ id: A, name: 'Other', backend: { ...YT, serverUrl: 'https://other.example.test' } as ActiveBackendContext }]);
    expect(await readRunwayMarkdownExport(offline(), { workspaceId: A })).toMatchObject({ ok: true, source: 'local', workspaceName: '' });
  });

  it('nothing known here is a refusal that says so; a listing that answers without the workspace is believed', async () => {
    expect(await readRunwayMarkdownExport(offline(), { workspaceId: C })).toMatchObject({ ok: false, code: 'config-unavailable' });
    expect(await readRunwayMarkdownExport(offline(''), { workspaceId: '' })).toMatchObject({ ok: false, code: 'config-unavailable' });
    session.remember(SERVER, [{ id: C, name: 'Gone', backend: YT }]);
    expect(await readRunwayMarkdownExport({ ...offline(), workspaces: async () => workspaces }, { workspaceId: C })).toMatchObject({ ok: false, code: 'unknown-workspace' });
  });

  it('is still refused while the workspace is locked', async () => {
    session.remember(SERVER, workspaces);
    lock = { state: 'locked', operationId: 'op-7', reason: 'move' };
    expect(await readRunwayMarkdownExport(offline(), { workspaceId: A })).toMatchObject({ ok: false, code: 'workspace-locked' });
  });
});

describe('credential exclusion', () => {
  const SECRET = 'perm:cm9vdA==.NDctMQ==.Zm9vYmFyYmF6cXV4MTIzNDU2';
  const FINGERPRINT = 'fp-7f3a9c2e41d8';
  const COMMAND = 'op read op://Private/yt-token/credential';
  const TOKEN_FILE = '/home/someone/.secrets/yt-token.txt';
  const SCOPE = 'kv/app/youtrack-token';

  it('values in the workspace and app configuration never reach the file', async () => {
    // The export's input is the workspace as the configuration reader gives it: a document
    // carrying credential material alongside its name and backend.
    workspaces = [
      {
        id: A,
        name: 'Alpha',
        backend: { kind: 'youtrack', serverUrl: 'https://yt.example.test', credentialRef: `ref-${FINGERPRINT}` },
        ...({
          ai: { credentialRef: 'anthropic-1' },
          credentialSources: { youtrackTokenCommand: COMMAND, youtrackTokenFile: TOKEN_FILE, openbaoScopes: [SCOPE] },
          token: SECRET,
          fingerprint: FINGERPRINT,
        } as object),
      },
    ];
    fill(A, [['issue', 'yt:READ-1'], ['note', 'ordinary note', 0]]);
    const doc = await exportOf(A);
    for (const value of [SECRET, FINGERPRINT, COMMAND, TOKEN_FILE, SCOPE, 'ref-', 'anthropic-1', 'cred-yt-1']) {
      expect(doc.markdown).not.toContain(value);
    }
    expect(doc.violations).toEqual([]);
  });

  it('a secret-shaped value on the Runway itself withholds the export, naming the line and never the value', async () => {
    fill(A, [['issue', 'yt:READ-1'], ['note', `token ${SECRET}`, 0]]);
    const r = await readRunwayMarkdownExport(deps(), { workspaceId: A });
    expect(r).toMatchObject({ ok: false, code: 'secret' });
    expect(!r.ok && r.error).toContain('line 5');
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it('a secret-shaped summary sent by the caller withholds the export too', async () => {
    fill(A, [['issue', 'yt:READ-1']]);
    const r = await readRunwayMarkdownExport(deps(), { workspaceId: A, known: { 'yt:READ-1': { summary: `leaked ${SECRET}` } } });
    expect(r).toMatchObject({ ok: false, code: 'secret' });
  });
});

describe('Export Markdown… to a file (VERM-279)', () => {
  const save = (over: Partial<RunwayMarkdownSaveDeps> = {}): RunwayMarkdownSaveDeps => ({
    ...deps(),
    confirmReplace: async () => {
      throw new Error('not asked in this test');
    },
    chooseFile: async (name: string) => join(dir, name),
    write: (file: string, text: string) => writeFileAtomic(file, text),
    now: () => new Date(2026, 11, 19, 10, 15, 0),
    ...over,
  });

  it('suggests <workspace>-runway-<local time>.md, writes the file and reports counts and omissions', async () => {
    fill(A, FIXTURES.populated);
    let suggested = '';
    const r = await exportRunwayMarkdownToFile(save({ chooseFile: async (n) => ((suggested = n), join(dir, n)) }), { workspaceId: A });
    expect(suggested).toBe('Alpha-runway-20261219-101500.md');
    expect(r).toMatchObject({ ok: true, canceled: false, path: join(dir, suggested), counts: { tickets: 3, sections: 3, notes: 3 }, omitted: ['tracker-priority', 'tracker-dependencies', 'project-associations'] });
    expect(readFileSync(join(dir, suggested), 'utf8')).toBe((await exportOf(A)).markdown);
  });

  it('cancel writes nothing and is not an error', async () => {
    fill(A, [['issue', 'yt:READ-1']]);
    const write = vi.fn();
    expect(await exportRunwayMarkdownToFile(save({ chooseFile: async () => null, write }), { workspaceId: A })).toEqual({ ok: true, canceled: true });
    expect(write).not.toHaveBeenCalled();
  });

  it('a name typed without an extension gets .md', async () => {
    const r = await exportRunwayMarkdownToFile(save({ chooseFile: async () => join(dir, 'plan') }), { workspaceId: A });
    expect(r).toMatchObject({ ok: true, path: join(dir, 'plan.md') });
  });

  it('adding .md to a name whose .md file exists asks first: declined writes nothing, confirmed replaces it', async () => {
    fill(A, [['issue', 'yt:READ-1']]);
    const target = join(dir, 'plan.md');
    writeFileSync(target, 'precious');
    const asked: string[] = [];
    const answer = (yes: boolean) => save({ chooseFile: async () => join(dir, 'plan'), confirmReplace: async (f) => (asked.push(f), yes) });
    expect(await exportRunwayMarkdownToFile(answer(false), { workspaceId: A })).toEqual({ ok: true, canceled: true });
    expect(readFileSync(target, 'utf8')).toBe('precious');
    expect(await exportRunwayMarkdownToFile(answer(true), { workspaceId: A })).toMatchObject({ ok: true, canceled: false, path: target });
    expect(readFileSync(target, 'utf8')).toContain('/issue/READ-1');
    expect(asked).toEqual([target, target]);
  });

  it('a name typed with .md was confirmed by Save As itself and is not asked about twice', async () => {
    const target = join(dir, 'plan.md');
    writeFileSync(target, 'old');
    expect(await exportRunwayMarkdownToFile(save({ chooseFile: async () => target }), { workspaceId: A })).toMatchObject({ ok: true, path: target });
  });

  it('a failed write leaves the existing file unchanged and says why', async () => {
    fill(A, [['issue', 'yt:READ-1']]);
    const ro = join(dir, 'read-only');
    mkdirSync(ro);
    const target = join(ro, 'existing.md');
    writeFileSync(target, 'precious');
    chmodSync(ro, 0o500);
    try {
      const r = await exportRunwayMarkdownToFile(save({ chooseFile: async () => target }), { workspaceId: A });
      expect(r).toMatchObject({ ok: false, code: 'write-failed' });
      expect(!r.ok && r.error).toMatch(/existing\.md was not written: permission denied.*unchanged/);
      expect(readFileSync(target, 'utf8')).toBe('precious');
      expect(readdirSync(ro)).toEqual(['existing.md']);
    } finally {
      chmodSync(ro, 0o700);
    }
  });

  it('a refusal comes before any dialog', async () => {
    lock = { state: 'locked', operationId: 'op-9', reason: 'move' };
    const chooseFile = vi.fn();
    expect(await exportRunwayMarkdownToFile(save({ chooseFile }), { workspaceId: A })).toMatchObject({ ok: false, code: 'workspace-locked' });
    expect(chooseFile).not.toHaveBeenCalled();
  });
});
