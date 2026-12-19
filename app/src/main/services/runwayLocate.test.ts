/**
 * Find on Runways (VERM-281), main-process half, on a real Runway database:
 * listed, unlisted (quarantined) and locked workspaces, pasted links, and a
 * lookup that changes nothing.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApplicationWriteGate } from './applicationWriteGate';
import { openRunwayDb } from './runwayDb';
import { createRunwayItemStore, type RunwayItemStore } from './runwayItemStore';
import { locateTicketOnRunways, type RunwayLocateDeps, type RunwayLocateWorkspaces } from './runwayLocate';
import type { WorkspaceLockState } from './stateDb';

let dir: string;
let dbPath: string;
let db: DatabaseSync;
let store: RunwayItemStore;
let locked: Set<string>;
let workspaces: RunwayLocateWorkspaces;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vermilian-runway-locate-'));
  dbPath = join(dir, 'runway-metadata.sqlite');
  db = openRunwayDb(dbPath);
  store = createRunwayItemStore(db);
  locked = new Set();
  workspaces = {
    listed: [
      { id: 'ws-b', name: 'Beta', order: 1, backend: { kind: 'jira', siteUrl: 'https://acme.example.test', credentialRef: null } },
      { id: 'ws-a', name: 'Alpha', order: 0, backend: { kind: 'youtrack', serverUrl: 'https://yt.example.test/youtrack', credentialRef: null } },
    ],
    other: [{ id: 'ws-q', name: 'Old', why: 'This workspace is quarantined on this computer, so it cannot be opened.' }],
    listingError: null,
  };
  store.addSection('ws-a', 'Now');
  store.addIssue('ws-a', 'yt:READ-1');
  store.addIssue('ws-a', 'yt:READ-12');
  store.addIssue('ws-b', 'jira:READ-12');
  store.addIssue('ws-q', 'yt:READ-12');
  store.addIssue('ws-gone', 'yt:READ-12');
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const gate = () =>
  new ApplicationWriteGate(() => ({
    lockState: (id?: string): WorkspaceLockState => (id && locked.has(id) ? { state: 'locked', operationId: 'op-7', reason: 'move' } : { state: 'unlocked' }),
  }));

const deps = (over: Partial<RunwayLocateDeps> = {}): RunwayLocateDeps => ({
  workspaces: async () => workspaces,
  store: () => store,
  runwayWorkspaceIds: () => (db.prepare('SELECT DISTINCT workspace_id FROM runway_item ORDER BY workspace_id').all() as Array<{ workspace_id: string }>).map((r) => r.workspace_id),
  gate: gate(),
  ...over,
});

describe('locateTicketOnRunways (VERM-281)', () => {
  it('a key: every Runway, listed ones in workspace order, then those that cannot be opened', async () => {
    const r = await locateTicketOnRunways(deps(), { text: 'read-12' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.locations.map((l) => [l.workspaceId, l.workspaceName, l.tracker, l.runwayNumber, l.sections.join('/'), l.openable])).toEqual([
      ['ws-a', 'Alpha', 'youtrack', 2, 'Now', true],
      ['ws-b', 'Beta', 'jira', 1, '', true],
      ['ws-gone', null, 'youtrack', 1, '', false],
      ['ws-q', 'Old', 'youtrack', 1, '', false],
    ]);
    expect(r.locations[3].reason).toMatch(/quarantined/);
    expect(r.locations[2].reason).toMatch(/not in the workspace list/);
  });

  it('a pasted link looks only on its own tracker', async () => {
    const r = await locateTicketOnRunways(deps(), { text: 'https://acme.example.test/browse/READ-12' });
    expect(r.ok && r.locations.map((l) => l.workspaceId)).toEqual(['ws-b']);
  });

  it('a locked workspace is named as not checked; the others are still checked', async () => {
    locked.add('ws-a');
    const r = await locateTicketOnRunways(deps(), { text: 'READ-12' });
    if (!r.ok) throw new Error(r.message);
    expect(r.locations.map((l) => l.workspaceId)).not.toContain('ws-a');
    expect(r.gaps).toContainEqual({ workspaceId: 'ws-a', workspaceName: 'Alpha', message: 'It was not checked: unfinished operation op-7 holds this workspace.' });
  });

  it('an unreadable workspace list still checks the stored Runways and says so', async () => {
    const r = await locateTicketOnRunways(deps({ workspaces: () => Promise.reject(new Error('offline')) }), { text: 'READ-1' });
    if (!r.ok) throw new Error(r.message);
    expect(r.locations.map((l) => [l.workspaceId, l.openable])).toEqual([['ws-a', false]]);
    expect(r.gaps[0].message).toMatch(/workspace list could not be read: offline/);
  });

  it('a quarantined workspace with no Runway rows is named too', async () => {
    workspaces.other.push({ id: 'ws-empty', name: 'Empty', why: 'This workspace is quarantined on this computer, so it cannot be opened.' });
    const r = await locateTicketOnRunways(deps(), { text: 'READ-12' });
    expect(r.ok && r.gaps.find((g) => g.workspaceId === 'ws-empty')?.message).toMatch(/quarantined.*no Runway rows/);
  });

  it('a ticket from a detail panel; bad arguments are refused', async () => {
    const r = await locateTicketOnRunways(deps(), { ticket: { tracker: 'jira', keys: ['READ-12'], entityId: null } });
    expect(r.ok && r.locations.map((l) => l.workspaceId)).toEqual(['ws-b']);
    expect(await locateTicketOnRunways(deps(), { ticket: { tracker: 'jira', keys: [] } })).toEqual({ ok: false, message: 'No ticket was given.' });
    expect(await locateTicketOnRunways(deps(), { text: 42 })).toMatchObject({ ok: false });
    expect(await locateTicketOnRunways(deps(), null)).toMatchObject({ ok: false });
  });

  it('changes nothing: the database file is byte-identical, and nothing but list is called', async () => {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const before = readFileSync(dbPath);
    const spy = { list: vi.fn((id: string) => store.list(id)) };
    await locateTicketOnRunways(deps({ store: () => spy }), { text: 'READ-12' });
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(spy.list).toHaveBeenCalled();
  });
});
