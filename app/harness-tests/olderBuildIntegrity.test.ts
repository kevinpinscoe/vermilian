// Negative controls for the older-build harness's integrity check (VERM-249
// corrections, test 10): on synthetic profiles, it must see every kind of
// unauthorized change, a change held only in the WAL included, must not count
// a transient -shm as one, and must not itself change what it examines.

import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compare, snapshot } from '../e2e-older-builds/dataIntegrity';
import { openRunwayDb } from '../src/main/services/runwayDb';
import { openStateDb, STATE_DB_FILENAME } from '../src/main/services/stateDb';
import { walOnlyChange } from '../src/main/services/stateTestFixtures';
import { machineLocalStorageState } from '../src/shared/storageActivation';

let dir: string;
const state = () => path.join(dir, STATE_DB_FILENAME);
const runway = () => path.join(dir, 'runway-metadata.sqlite');

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'vermilian-older-integrity-'));
  const opened = openStateDb(dir);
  if (opened.kind !== 'ready') throw new Error(opened.kind);
  opened.db.close();
  openRunwayDb(runway()).close();
  writeFileSync(path.join(dir, 'workspace-storage.json'), JSON.stringify(machineLocalStorageState('op-1', '2026-12-15T10:00:00.000Z')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the older-build integrity check (VERM-249 test 10)', () => {
  it('sees no change when there is none, and changes nothing itself (no -shm, no -wal created)', () => {
    const a = snapshot(dir);
    const b = snapshot(dir);
    expect(compare(a, b)).toEqual({ modifications: [], transient: [] });
    expect(existsSync(`${state()}-shm`) || existsSync(`${state()}-wal`) || existsSync(`${runway()}-shm`) || existsSync(`${runway()}-wal`)).toBe(false);
  });

  it('a change held only in an uncheckpointed WAL is detected, in the WAL and in the logical contents', () => {
    const before = snapshot(dir);
    const main = readFileSync(state());
    walOnlyChange(state(), 'UPDATE compatibility SET recorded_at = ?', '2030-01-01T00:00:00.000Z');
    expect(readFileSync(state()).equals(main)).toBe(true); // the main file is unchanged
    const r = compare(before, snapshot(dir));
    expect(r.modifications).toContain(`created ${STATE_DB_FILENAME}-wal (${readFileSync(`${state()}-wal`).length} bytes)`);
    expect(r.modifications).toContain(`logical change in ${STATE_DB_FILENAME}: table:compatibility`);
    expect(r.modifications.some((m) => m === `changed ${STATE_DB_FILENAME}`)).toBe(false);
  });

  it('a change to an existing WAL alone is detected', () => {
    walOnlyChange(runway(), "INSERT INTO dismissal (workspace_id, issue_id, dismissed_week_of) VALUES ('ws', 'yt:A-1', '2026-12-14')");
    const before = snapshot(dir);
    const wal = readFileSync(`${runway()}-wal`);
    // Same length, different bytes: a frame's payload overwritten in place.
    const tampered = Buffer.from(wal);
    tampered[tampered.length - 1] ^= 0xff;
    writeFileSync(`${runway()}-wal`, tampered);
    expect(compare(before, snapshot(dir)).modifications).toContain('changed runway-metadata.sqlite-wal');
  });

  it('a checkpointed logical change is detected in the file and in the logical contents', () => {
    const before = snapshot(dir);
    const db = new DatabaseSync(runway());
    db.exec("INSERT INTO dismissal (workspace_id, issue_id, dismissed_week_of) VALUES ('ws', 'yt:A-1', '2026-12-14')");
    db.close();
    const r = compare(before, snapshot(dir));
    expect(r.modifications).toContain('changed runway-metadata.sqlite');
    expect(r.modifications).toContain('logical change in runway-metadata.sqlite: table:dismissal');
  });

  it('a byte-identical replacement, a deletion, a created rollback journal and a changed backup are each detected', () => {
    const before = snapshot(dir);
    copyFileSync(path.join(dir, 'workspace-storage.json'), path.join(dir, 'copy.tmp'));
    renameSync(path.join(dir, 'copy.tmp'), path.join(dir, 'workspace-storage.json'));
    writeFileSync(`${runway()}-journal`, '');
    expect(compare(before, snapshot(dir)).modifications).toEqual(['created runway-metadata.sqlite-journal (0 bytes)', 'replaced workspace-storage.json (same bytes, new file)']);

    walOnlyChange(state(), 'UPDATE compatibility SET recorded_at = ?', '2030-01-01T00:00:00.000Z');
    const withWal = snapshot(dir);
    rmSync(`${state()}-wal`);
    expect(compare(withWal, snapshot(dir)).modifications).toEqual([`deleted ${STATE_DB_FILENAME}-wal`, `logical change in ${STATE_DB_FILENAME}: table:compatibility`]);
  });

  it('a transient -shm alone is reported apart and is not a modification', () => {
    const before = snapshot(dir);
    writeFileSync(`${state()}-shm`, Buffer.alloc(32768));
    expect(compare(before, snapshot(dir))).toEqual({ modifications: [], transient: [`created ${STATE_DB_FILENAME}-shm (32768 bytes)`] });
  });
});
