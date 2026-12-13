// Snapshot import cannot reach the operation journal (VERM-176, ADR-0014 §3):
// a Runway snapshot never carries journal records, and importing one touches
// only the Runway database, never `vermilian-state.sqlite`.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OperationJournal } from './operationJournal';
import { registerOperationKind } from './operationKinds';
import { openRunwayDb } from './runwayDb';
import { RunwayImportError, importRunwaySnapshot, stageRunwaySnapshot } from './runwayImport';
import { exportRunwaySnapshot } from './runwaySnapshot';
import { STATE_DB_FILENAME } from './stateDb';
import { StateStore } from './stateStore';

registerOperationKind({ kind: 'test.snapshot-guard', owner: 'config', idempotent: true, recognition: 'observable', recognizedBy: 'the value read back' });

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0).reverse()) c();
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

async function withJournal(dataDir: string) {
  const store = new StateStore({ dataDir });
  cleanup.push(() => store.close());
  expect(store.open().state).toBe('ready');
  const journal = new OperationJournal(store);
  const h = await journal.begin({ kind: 'test.snapshot-guard', workspaceIds: ['ws-a'], trackerContext: null, baseState: { v: 1 }, change: { v: 2 }, steps: ['set'] });
  store.close();
  return h.operationId;
}

describe('snapshot import and the operation journal', () => {
  it('the snapshot modules never import the state database or the journal', () => {
    for (const file of ['runwaySnapshot.ts', 'runwayImport.ts', 'runwayImportSession.ts']) {
      const src = readFileSync(join(__dirname, file), 'utf8');
      expect(src, file).not.toMatch(/from '\.\/(stateDb|stateStore|stateBackup|stateRecovery|operationJournal|operationKinds)'/);
      expect(src, file).not.toContain(STATE_DB_FILENAME);
    }
  });

  it('importing a snapshot leaves the state database and its journal byte-for-byte unchanged', async () => {
    const dataDir = tmp('vermilian-snap-journal-');
    const opId = await withJournal(dataDir);
    const stateBefore = sha(join(dataDir, STATE_DB_FILENAME));

    const otherDir = tmp('vermilian-snap-other-');
    const other = openRunwayDb(join(otherDir, 'runway-metadata.sqlite'));
    other.prepare(`INSERT INTO runway_entry (workspace_id, issue_id, focus, focus_rank, why_now, deferred, updated_at) VALUES ('ws-a', 'jira:DEMO-1', 1, 1, NULL, 0, '2026-12-12T10:00:00.000Z')`).run();
    const snapshot = join(otherDir, 'snapshot.sqlite');
    await exportRunwaySnapshot(other, snapshot);
    other.close();

    const live = openRunwayDb(join(dataDir, 'runway-metadata.sqlite'));
    cleanup.push(() => live.close());
    const staged = stageRunwaySnapshot(snapshot, join(dataDir, 'runway-import-staging'));
    await importRunwaySnapshot(live, staged, { backupDir: join(dataDir, 'runway-backups') });

    expect(sha(join(dataDir, STATE_DB_FILENAME))).toBe(stateBefore);
    const store = new StateStore({ dataDir });
    cleanup.push(() => store.close());
    store.open();
    expect((await new OperationJournal(store).get(opId))?.status).toBe('pending');
  });

  it('refuses a snapshot that carries journal tables, so none can be imported', async () => {
    const otherDir = tmp('vermilian-snap-forged-');
    const other = openRunwayDb(join(otherDir, 'runway-metadata.sqlite'));
    const snapshot = join(otherDir, 'snapshot.sqlite');
    await exportRunwaySnapshot(other, snapshot);
    other.close();
    // A forged snapshot: the journal's tables added to an otherwise valid file.
    const { DatabaseSync } = await import('node:sqlite');
    const forged = new DatabaseSync(snapshot);
    forged.exec(`CREATE TABLE operation (operation_id TEXT PRIMARY KEY, status TEXT); INSERT INTO operation VALUES ('replay-me', 'pending');
                 CREATE TABLE workspace_lock (workspace_id TEXT PRIMARY KEY, operation_id TEXT)`);
    forged.close();
    const stagingDir = tmp('vermilian-snap-staging-');
    let refused: unknown;
    try {
      stageRunwaySnapshot(snapshot, stagingDir);
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(RunwayImportError);
    expect((refused as RunwayImportError).code).toBe('schema-mismatch');
    expect((refused as Error).message).toMatch(/unexpected: table operation .*table workspace_lock/);
  });
});
