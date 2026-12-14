// Unit tests for coordinated local operations (VERM-244). The interruption
// and recovery matrix is in coordinatedOperation.harness.test.ts.

import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CoordinatedOperations,
  RecoveryRefusedError,
  canonicalJson,
  jsonFilePreferenceParticipant,
  runwayItemKeys,
  runwayParticipant,
  valueSha256,
} from './coordinatedOperation';
import { JournalRefusedError, OperationJournal } from './operationJournal';
import { operationKind } from './operationKinds';
import { pruneRunwayBackups } from './runwayImport';
import { RUNWAY_BACKUP_DIRNAME, RUNWAY_DB_FILENAME, openRunwayDb } from './runwayDb';
import { StateStore } from './stateStore';
import { tempDataDir } from './stateTestFixtures';

const GATE = { writeGateEnforced: true };
const dirs: string[] = [];
const closers: (() => void)[] = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dataDir = tempDataDir();
  dirs.push(dataDir);
  const store = new StateStore({ dataDir });
  store.open();
  const runway = openRunwayDb(join(dataDir, RUNWAY_DB_FILENAME));
  closers.push(() => {
    store.close();
    runway.close();
  });
  const journal = new OperationJournal(store);
  const prefsFile = join(dataDir, 'preferences.json');
  const coord = new CoordinatedOperations(journal, store, {
    runway: runwayParticipant(() => runway, join(dataDir, RUNWAY_BACKUP_DIRNAME)),
    preferences: jsonFilePreferenceParticipant(prefsFile),
  }, GATE);
  return { dataDir, store, runway, journal, coord, prefsFile };
}

const AT = '2026-12-14T10:00:00.000Z';
const item = (position: number) => canonicalJson({ kind: 'issue', position, depth: 0, text: null, added_at: AT, updated_at: AT });

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof JournalRefusedError) return err.code;
    throw err;
  }
  throw new Error('expected a refusal');
}

describe('values', () => {
  it('canonical JSON sorts keys at every depth', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { f: 1, e: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"e":2,"f":1}]},"b":1}');
  });

  it('the absent value and every text value have distinct SHA-256s', () => {
    expect(valueSha256(null)).not.toBe(valueSha256('null'));
    expect(valueSha256('""')).not.toBe(valueSha256(null));
  });
});

describe('operation kinds', () => {
  it('registers the coordinated local kinds of ADR-0015 D13', () => {
    for (const kind of ['local.workspace-migration', 'local.workspace-import', 'local.workspace-delete', 'local.membership-change', 'local.import-association']) {
      expect(operationKind(kind)).toMatchObject({ coordinated: true, idempotent: true });
    }
    expect(operationKind('tracker.field-set')?.coordinated).toBeUndefined();
  });
});

describe('begin refuses, writing nothing', () => {
  it('a kind that is not coordinated', async () => {
    const { coord, journal } = setup();
    expect(await refusal(coord.begin({ kind: 'tracker.field-set', workspaceIds: ['ws-a'], change: null, steps: [{ store: 'preferences', description: 'x', writes: [] }] }))).toBe('unknown-kind');
    expect(await journal.list()).toEqual([]);
  });

  it('a write to a workspace the operation does not lock', async () => {
    const { coord, journal } = setup();
    const code = await refusal(
      coord.begin({ kind: 'local.workspace-import', workspaceIds: ['ws-a'], change: null, steps: [{ store: 'preferences', description: 'x', writes: [{ workspaceId: 'ws-b', key: 'k', value: '1' }] }] }),
    );
    expect(code).toBe('invalid');
    expect(await journal.list()).toEqual([]);
  });

  it('an item written by two steps', async () => {
    const { coord } = setup();
    const w = { workspaceId: 'ws-a', key: 'k', value: '1' };
    expect(
      await refusal(
        coord.begin({
          kind: 'local.workspace-import',
          workspaceIds: ['ws-a'],
          change: null,
          steps: [
            { store: 'preferences', description: 'one', writes: [w] },
            { store: 'preferences', description: 'two', writes: [w] },
          ],
        }),
      ),
    ).toBe('invalid');
  });

  it('a value that is not JSON text, and a store with no participant', async () => {
    const { coord } = setup();
    expect(await refusal(coord.begin({ kind: 'local.workspace-import', workspaceIds: ['ws-a'], change: null, steps: [{ store: 'preferences', description: 'x', writes: [{ workspaceId: 'ws-a', key: 'k', value: 'not json' }] }] }))).toBe('invalid');
    expect(await refusal(coord.begin({ kind: 'local.workspace-import', workspaceIds: ['ws-a'], change: null, steps: [{ store: 'state', description: 'x', writes: [] }] }))).toBe('invalid');
  });

  it('a credential in the described change', async () => {
    const { coord } = setup();
    expect(await refusal(coord.begin({ kind: 'local.workspace-import', workspaceIds: ['ws-a'], change: { token: 'perm:abc.def.ghi' }, steps: [{ store: 'preferences', description: 'x', writes: [] }] }))).toBe('credential');
  });
});

describe('records', () => {
  it('records before- and after-images (absent included), the locks and the Runway backup in the intent', async () => {
    const { coord, store, runway, prefsFile } = setup();
    writeFileSync(prefsFile, JSON.stringify({ 'ws-a.sort': { key: 'rank' } }));
    runway.prepare("INSERT INTO runway_item (workspace_id, item_id, kind, position, depth, text, added_at, updated_at) VALUES ('ws-a', 'yt:A-1', 'issue', 1, 0, NULL, ?, ?)").run(AT, AT);
    const h = await coord.begin({
      kind: 'local.workspace-import',
      workspaceIds: ['ws-a'],
      change: { file: 'runway.md' },
      steps: [
        { store: 'runway', description: 'rows', writes: [{ workspaceId: 'ws-a', key: 'item:yt:A-1', value: null }, { workspaceId: 'ws-a', key: 'item:yt:A-2', value: item(1) }] },
        { store: 'preferences', description: 'sort', writes: [{ workspaceId: 'ws-a', key: 'ws-a.sort', value: '{"key":"title"}' }, { workspaceId: 'ws-a', key: 'ws-a.new', value: '{ "b": 2, "a": 1 }' }] },
      ],
    });
    const db = store.requireJournal('test');
    const images = db.prepare('SELECT step_no, store, item_key, before_value, after_value FROM operation_image WHERE operation_id = ? ORDER BY step_no, item_key').all(h.operationId);
    expect(images).toEqual([
      { step_no: 1, store: 'runway', item_key: 'item:yt:A-1', before_value: item(1), after_value: null },
      { step_no: 1, store: 'runway', item_key: 'item:yt:A-2', before_value: null, after_value: item(1) },
      { step_no: 2, store: 'preferences', item_key: 'ws-a.new', before_value: null, after_value: '{"a":1,"b":2}' },
      { step_no: 2, store: 'preferences', item_key: 'ws-a.sort', before_value: '{"key":"rank"}', after_value: '{"key":"title"}' },
    ]);
    expect(store.lockState('ws-a')).toMatchObject({ state: 'locked', operationId: h.operationId });
    const backup = db.prepare('SELECT store, name FROM operation_backup WHERE operation_id = ?').get(h.operationId) as { store: string; name: string };
    expect(backup.store).toBe('runway');
    expect(existsSync(backup.name)).toBe(true);
    // Named unlike the pre-import backups: their retention never removes it.
    expect(pruneRunwayBackups(join(backup.name, '..'), 0)).toEqual([]);
    expect(existsSync(backup.name)).toBe(true);

    expect(await h.run()).toMatchObject({ status: 'completed' });
    expect(store.lockState('ws-a')).toEqual({ state: 'unlocked' });
    expect(JSON.parse(readFileSync(prefsFile, 'utf8'))).toEqual({ 'ws-a.sort': { key: 'title' }, 'ws-a.new': { a: 1, b: 2 } });
    expect(runwayItemKeys(runway, 'ws-a')).toEqual(['item:yt:A-2']);
  });

  it('a step that fails is rolled back by its store: failed when nothing applied, locks released', async () => {
    const { coord, store, prefsFile } = setup();
    writeFileSync(prefsFile, '[]'); // not an object: the preference step throws before writing
    const h = await coord.begin({ kind: 'local.workspace-import', workspaceIds: ['ws-a'], change: null, steps: [{ store: 'preferences', description: 'sort', writes: [{ workspaceId: 'ws-a', key: 'k', value: '1' }] }] }).catch((e: unknown) => e);
    // The before-image read already fails on a non-object file: nothing started.
    expect(h).toBeInstanceOf(Error);
    expect(store.lockState('ws-a')).toEqual({ state: 'unlocked' });
  });

  it('a later step that fails leaves the operation for recovery, locks kept', async () => {
    const { coord, store, runway, dataDir } = setup();
    const prefs = jsonFilePreferenceParticipant(join(dataDir, 'preferences.json'));
    const failing = new CoordinatedOperations(new OperationJournal(store), store, {
      runway: runwayParticipant(() => runway, join(dataDir, RUNWAY_BACKUP_DIRNAME)),
      preferences: { read: prefs.read, apply: () => Promise.reject(new Error('disk full')) },
    }, GATE);
    const h = await failing.begin({
      kind: 'local.workspace-import',
      workspaceIds: ['ws-a'],
      change: null,
      steps: [
        { store: 'runway', description: 'rows', writes: [{ workspaceId: 'ws-a', key: 'item:yt:A-1', value: item(1) }] },
        { store: 'preferences', description: 'sort', writes: [{ workspaceId: 'ws-a', key: 'k', value: '1' }] },
      ],
    });
    await expect(h.run()).rejects.toMatchObject({ name: 'CoordinatedStepError', status: 'applied-unverified' });
    expect(store.lockState('ws-a')).toMatchObject({ state: 'locked' });
    const inspection = await coord.inspect(h.operationId);
    expect(inspection.steps.map((s) => s.applied)).toEqual([true, false]);
    expect(inspection.options.discard.offered).toBe(true);
    expect(await coord.recover(h.operationId, 'discard')).toMatchObject({ status: 'failed' });
    expect(runwayItemKeys(runway, 'ws-a')).toEqual([]);
    expect(store.lockState('ws-a')).toEqual({ state: 'unlocked' });
  });
});

describe('the Runway participant', () => {
  it('applies a step once: the marker is checked first, so a repeat adds no row', () => {
    const { runway, dataDir } = setup();
    const p = runwayParticipant(() => runway, join(dataDir, RUNWAY_BACKUP_DIRNAME));
    const ctx = { operationId: 'op-1', actionId: '', stepNo: 1, at: AT };
    p.apply(ctx, [{ workspaceId: 'ws-a', key: 'item:yt:A-1', value: item(1) }]);
    runway.prepare("UPDATE runway_item SET text = 'edited' WHERE item_id = 'yt:A-1'").run();
    p.apply(ctx, [{ workspaceId: 'ws-a', key: 'item:yt:A-1', value: item(1) }]);
    expect(runway.prepare('SELECT count(*) AS n, max(text) AS t FROM runway_item').get()).toEqual({ n: 1, t: 'edited' });
    expect(p.hasMarker(ctx)).toBe(true);
    // A marker belongs to one recovery action: another action's is separate evidence.
    expect(p.hasMarker({ ...ctx, actionId: 'action-2' })).toBe(false);
  });

  it('rows that trade positions are written without colliding on the position index', () => {
    const { runway, dataDir } = setup();
    const p = runwayParticipant(() => runway, join(dataDir, RUNWAY_BACKUP_DIRNAME));
    p.apply({ operationId: 'op-1', actionId: '', stepNo: 1, at: AT }, [
      { workspaceId: 'ws-a', key: 'item:yt:A-1', value: item(1) },
      { workspaceId: 'ws-a', key: 'item:yt:A-2', value: item(2) },
    ]);
    p.apply({ operationId: 'op-2', actionId: '', stepNo: 1, at: AT }, [
      { workspaceId: 'ws-a', key: 'item:yt:A-1', value: item(2) },
      { workspaceId: 'ws-a', key: 'item:yt:A-2', value: item(1) },
    ]);
    expect(runway.prepare('SELECT item_id FROM runway_item ORDER BY position').all()).toEqual([{ item_id: 'yt:A-2' }, { item_id: 'yt:A-1' }]);
  });

  it('a failing write rolls back the rows and the marker together', () => {
    const { runway, dataDir } = setup();
    const p = runwayParticipant(() => runway, join(dataDir, RUNWAY_BACKUP_DIRNAME));
    const ctx = { operationId: 'op-1', actionId: '', stepNo: 1, at: AT };
    expect(() =>
      p.apply(ctx, [
        { workspaceId: 'ws-a', key: 'item:yt:A-1', value: item(1) },
        { workspaceId: 'ws-a', key: 'item:yt:A-2', value: item(1) }, // same position: refused by the index
      ]),
    ).toThrow();
    expect(runway.prepare('SELECT count(*) AS n FROM runway_item').get()).toEqual({ n: 0 });
    expect(p.hasMarker(ctx)).toBe(false);
  });

  it('refuses an item key it does not know', () => {
    const { runway, dataDir } = setup();
    const p = runwayParticipant(() => runway, join(dataDir, RUNWAY_BACKUP_DIRNAME));
    expect(() => p.read([{ workspaceId: 'ws-a', key: 'bogus:1' }])).toThrow(/Not a Runway item key/);
  });
});

describe('recovery refusals', () => {
  it('a completed operation is not recovered and not left unresolved', async () => {
    const { coord } = setup();
    const h = await coord.begin({ kind: 'local.workspace-import', workspaceIds: ['ws-a'], change: null, steps: [{ store: 'preferences', description: 'x', writes: [{ workspaceId: 'ws-a', key: 'k', value: '1' }] }] });
    await h.run();
    const inspection = await coord.inspect(h.operationId);
    expect(inspection.options.complete.offered).toBe(false);
    expect(inspection.options.discard.reasons.join()).toMatch(/completed/);
    await expect(coord.recover(h.operationId, 'discard')).rejects.toBeInstanceOf(RecoveryRefusedError);
    await expect(coord.leaveUnresolved(h.operationId, 'x')).rejects.toBeInstanceOf(RecoveryRefusedError);
  });

  it('a single step that fails: failed, nothing written, locks released', async () => {
    const { store, journal, dataDir } = setup();
    const prefs = jsonFilePreferenceParticipant(join(dataDir, 'preferences.json'));
    const failing = new CoordinatedOperations(journal, store, { preferences: { read: prefs.read, apply: () => Promise.reject(new Error('disk full')) } }, GATE);
    const h = await failing.begin({ kind: 'local.workspace-import', workspaceIds: ['ws-a'], change: null, steps: [{ store: 'preferences', description: 'one', writes: [{ workspaceId: 'ws-a', key: 'k', value: '1' }] }] });
    await expect(h.run()).rejects.toMatchObject({ status: 'failed' });
    expect(readdirSync(dataDir)).not.toContain('preferences.json');
    expect(store.lockState('ws-a')).toEqual({ state: 'unlocked' });
  });

  it('tracker reconciliation refuses a coordinated operation: only Kevin\'s recovery decides it', async () => {
    const { store, journal, runway, dataDir } = setup();
    const prefs = jsonFilePreferenceParticipant(join(dataDir, 'preferences.json'));
    const failing = new CoordinatedOperations(journal, store, {
      runway: runwayParticipant(() => runway, join(dataDir, RUNWAY_BACKUP_DIRNAME)),
      preferences: { read: prefs.read, apply: () => Promise.reject(new Error('disk full')) },
    }, GATE);
    const h = await failing.begin({
      kind: 'local.workspace-import',
      workspaceIds: ['ws-a'],
      change: null,
      steps: [
        { store: 'runway', description: 'rows', writes: [{ workspaceId: 'ws-a', key: 'item:yt:A-1', value: item(1) }] },
        { store: 'preferences', description: 'sort', writes: [{ workspaceId: 'ws-a', key: 'k', value: '1' }] },
      ],
    });
    await expect(h.run()).rejects.toMatchObject({ status: 'applied-unverified' });
    expect(await refusal(journal.reconcile(h.operationId, () => Promise.resolve({ state: 'intended' })))).toBe('not-reconcilable');
  });
});
