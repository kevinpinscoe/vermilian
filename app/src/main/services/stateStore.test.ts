// The state store at run time and its recovery (VERM-175, ADR-0014 §2, §5–§7):
//   - demonstrated restoration, not only integrity checks on backup files:
//     write journal rows, back up, damage the live file (truncation,
//     overwritten pages, a failed row checksum), reopen, confirm it is
//     preserved and fails closed, restore through the recovery code path the
//     dialog uses, and confirm the rows, checksums and journal work again;
//   - fail closed: journal-dependent operations refused, and the local Runway
//     edit rule with a damaged journal (with and without an unfinished
//     operation) and an unreadable lock table;
//   - cross-computer disaster recovery: explicit selection, failed
//     verification refused, destination preserved first, protected backups
//     kept, another installation's operations quarantined, an unresolvable
//     credential reference reported, refusal with a held worklog, and no
//     change without confirmation;
//   - salvage, start new, maintenance and migration through the store.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { listPublishedBackups } from './stateBackup';
import { INSTALLATION_FILENAME, STATE_DB_FILENAME, STATE_SCHEMA_VERSION, readMinimumBuild, readOperation, recordMinimumBuildIn, statePaths, transitionOperation, verifyJournalChecksums } from './stateDb';
import { DATA_BUILD } from '../../shared/storageActivation';
import { inImmediateTransaction, pragmaInt } from './sqliteStore';
import { StateRecoveryError, type RestoreParticipant } from './stateRecovery';
import { JournalUnavailableError, RecoveryNestingError, StateStore, timerSafeguardParticipant } from './stateStore';
import { ApplicationWriteGate, WorkspaceWriteRefusedError } from './applicationWriteGate';
import { damageHeader, damagePage, seedOperation, tamperLock, tamperOperation, tempDataDir, truncateHalf } from './stateTestFixtures';

const dirs: string[] = [];
const stores: StateStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function newDir(): string {
  const d = tempDataDir();
  dirs.push(d);
  return d;
}

function store(dataDir: string, opts: Partial<ConstructorParameters<typeof StateStore>[0]> = {}): StateStore {
  const s = new StateStore({ dataDir, now: () => new Date('2026-12-12T10:00:00Z'), ...opts });
  stores.push(s);
  s.open();
  return s;
}

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const journal = (s: StateStore) => s.requireJournal('test');

/** A store with journal rows (many pages) and a published daily backup holding them. */
async function withBackup(dataDir: string, participants: RestoreParticipant[] = [], opts: Partial<ConstructorParameters<typeof StateStore>[0]> = {}) {
  const s = store(dataDir, { participants, ...opts });
  const db = journal(s);
  const id = (s.status() as { installationId: string }).installationId;
  for (let i = 0; i < 150; i++) seedOperation(db, { id: `done-${i}`, installationId: id, status: 'completed', padding: 400 });
  seedOperation(db, { id: 'open-op', installationId: id, status: 'applying', workspaceId: 'ws-a', lock: true, steps: 3 });
  const backup = await s.backupNow('daily');
  const before = readOperation(db, 'open-op');
  return { s, id, backup, before };
}

describe('demonstrated restoration', () => {
  const damage: Record<string, (path: string) => void> = {
    truncation: truncateHalf,
    'overwritten pages': (p) => {
      damagePage(p, 8);
      damagePage(p, 9);
      damagePage(p, 10);
    },
    'a failed row checksum': (p) => tamperOperation(p, 'done-3'),
  };

  for (const [name, inflict] of Object.entries(damage)) {
    it(`after ${name}: preserved, fails closed, restored through the recovery path, journal works again`, async () => {
      const dataDir = newDir();
      const { s, before } = await withBackup(dataDir);
      s.close();
      const live = statePaths(dataDir).db;
      inflict(live);
      const damagedSha = sha(live);

      // Reopen: preserved and fail closed.
      s.open();
      const status = s.status();
      expect(status.state).toBe('damaged');
      if (status.state !== 'damaged') return;
      expect(sha(join(status.preservedDir, STATE_DB_FILENAME))).toBe(damagedSha);
      expect(sha(live)).toBe(damagedSha);
      expect(() => s.requireJournal('A membership change')).toThrow(JournalUnavailableError);
      expect(() => s.requireJournal('A membership change')).toThrow(/A membership change cannot start: the state database is damaged/);

      // Restore the backup the user selects, through the recovery dialog's code path.
      const candidates = s.recovery.candidates();
      expect(candidates).toHaveLength(1);
      expect(candidates[0].verification.ok).toBe(true);
      const preview = await s.recovery.preview(candidates[0].path);
      expect(preview.foreign).toBe(false);
      expect(preview.liveState).toBe('damaged');
      expect(preview.unfinishedOperations).toEqual([
        { id: 'open-op', kind: 'membership-add', owner: 'membership', workspaceId: 'ws-a', status: 'applying', becomes: 'applied-unverified' },
      ]);
      const result = await s.recovery.apply(preview.token, { sha256: preview.backup.sha256, workspaceIds: [] });
      expect(result.destinationKept.kind).toBe('preserved');
      expect(result.markedAppliedUnverified).toEqual(['open-op']);

      // The journal works again: rows and checksums intact, and it accepts writes.
      expect(s.status().state).toBe('ready');
      const db = journal(s);
      expect(verifyJournalChecksums(db)).toEqual([]);
      const after = readOperation(db, 'open-op');
      expect(after?.steps).toEqual(before?.steps); // every column, the checksums included
      expect(after?.operation.status).toBe('applied-unverified');
      expect(after?.events.at(-1)).toMatchObject({ from_status: 'applying', to_status: 'applied-unverified' });
      expect((db.prepare('SELECT count(*) AS n FROM operation').get() as { n: number }).n).toBe(151);
      inImmediateTransaction(db, () => transitionOperation(db, 'open-op', 'unresolved', '2026-12-12T11:00:00Z', 'reconciled', 'original-state'));
      expect(readOperation(db, 'open-op')?.operation.status).toBe('unresolved');
      await expect(s.backupNow('daily')).resolves.toMatchObject({ kind: 'daily' });
      // The damaged file is still kept.
      expect(sha(join(status.preservedDir, STATE_DB_FILENAME))).toBe(damagedSha);
      expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    });
  }
});

describe('fail closed: local Runway edits', () => {
  it('a damaged journal without an unfinished operation on the workspace: permitted, decided from the intact lock table', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    s.close();
    tamperOperation(statePaths(dataDir).db, 'done-1');
    s.open();
    expect(s.status()).toMatchObject({ state: 'damaged', cause: 'journal-checksums' });
    expect(s.runwayEdit('ws-b')).toEqual({ ok: true });
  });

  it('a damaged journal with an unfinished operation on the workspace: refused (its lock is held)', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    s.close();
    tamperOperation(statePaths(dataDir).db, 'done-1');
    s.open();
    expect(s.runwayEdit('ws-a')).toMatchObject({ ok: false, reason: expect.stringMatching(/open-op/) });
  });

  it('an unreadable lock table: every workspace counts as locked', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    s.close();
    tamperLock(statePaths(dataDir).db, 'ws-a');
    s.open();
    expect(s.status().state).toBe('damaged');
    expect(s.runwayEdit('ws-b')).toMatchObject({ ok: false });
  });

  it('a damaged file (no independent determination possible): refused', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    s.close();
    damageHeader(statePaths(dataDir).db);
    s.open();
    expect(s.runwayEdit('ws-b')).toMatchObject({ ok: false, reason: expect.stringMatching(/cannot be read reliably/) });
  });

  it('a ready database: the lock table decides', async () => {
    const { s } = await withBackup(newDir());
    expect(s.runwayEdit('ws-b')).toEqual({ ok: true });
    expect(s.runwayEdit('ws-a').ok).toBe(false);
  });
});

// VERM-247 (ADR-0014 §5): the same rule enforced inside the application write
// gate, for every local write path, against a real state database.
describe('fail closed: the application write gate', () => {
  const attempt = async (s: StateStore, workspaceId: string) => {
    let ran = false;
    const gate = new ApplicationWriteGate(() => s);
    const r = await gate.run(() => { ran = true; return 'written'; }, { workspaces: [workspaceId] }).catch((e: unknown) => e);
    return { r, ran };
  };

  it('a damaged journal without an unfinished operation on the workspace: the write goes ahead', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    s.close();
    tamperOperation(statePaths(dataDir).db, 'done-1');
    s.open();
    expect(s.status()).toMatchObject({ state: 'damaged', cause: 'journal-checksums' });
    expect(await attempt(s, 'ws-b')).toEqual({ r: 'written', ran: true });
  });

  it('a damaged journal with an unfinished operation on the workspace: refused, naming the operation; nothing runs', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    s.close();
    tamperOperation(statePaths(dataDir).db, 'done-1');
    s.open();
    const { r, ran } = await attempt(s, 'ws-a');
    expect(ran).toBe(false);
    expect(r).toBeInstanceOf(WorkspaceWriteRefusedError);
    expect(r).toMatchObject({ code: 'workspace-locked', operationId: 'open-op', message: expect.stringMatching(/operation open-op/) });
  });

  it('an unreadable lock table: every workspace counts as locked', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    s.close();
    tamperLock(statePaths(dataDir).db, 'ws-a');
    s.open();
    const { r, ran } = await attempt(s, 'ws-b');
    expect(ran).toBe(false);
    expect(r).toMatchObject({ code: 'state-unavailable' });
  });

  it('a damaged file: refused for every workspace; a write that touches none still goes ahead', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    s.close();
    damageHeader(statePaths(dataDir).db);
    s.open();
    expect((await attempt(s, 'ws-b')).r).toMatchObject({ code: 'state-unavailable' });
    expect(await new ApplicationWriteGate(() => s).run(() => 'setting saved', 'none')).toBe('setting saved');
  });

  it('a whole-database write (snapshot import) is refused while any workspace is locked', async () => {
    const { s } = await withBackup(newDir());
    const r = await new ApplicationWriteGate(() => s).run(() => 'imported', 'all').catch((e: unknown) => e);
    expect(r).toMatchObject({ code: 'workspace-locked', operationId: 'open-op' });
  });
});

describe('cross-computer disaster recovery', () => {
  const other = '99999999-8888-4777-8666-555555555555';

  /** A backup written on "another computer": its own data directory and installation. */
  async function foreignBackup(): Promise<string> {
    const sourceDir = newDir();
    writeFileSync(join(sourceDir, INSTALLATION_FILENAME), JSON.stringify({ installationId: other, createdAt: 'x' }));
    const src = store(sourceDir);
    seedOperation(journal(src), { id: 'their-open', installationId: other, status: 'pending', workspaceId: 'ws-x', lock: true });
    seedOperation(journal(src), { id: 'their-done', installationId: other, status: 'completed' });
    const b = await src.backupNow('daily');
    const elsewhere = join(newDir(), 'copied-backup.sqlite');
    copyFileSync(b.path, elsewhere);
    return elsewhere;
  }

  const workspaces: RestoreParticipant = { name: 'workspaces', inspect: () => ({ workspaces: [{ id: 'ws-x', name: 'Home' }] }) };
  const credentials: RestoreParticipant = {
    name: 'credentials',
    inspect: () => ({ credentialProblems: [{ reference: 'openbao:kv/jira#token', problem: 'not found on this computer' }] }),
  };

  it('previews the explicitly selected backup with both installations, quarantine, workspaces and credential problems', async () => {
    const path = await foreignBackup();
    const dest = store(newDir(), { participants: [workspaces, credentials] });
    const p = await dest.recovery.preview(path);
    expect(p.foreign).toBe(true);
    expect(p.backup.sourceInstallationId).toBe(other);
    expect(p.destinationInstallationId).toBe((dest.status() as { installationId: string }).installationId);
    expect(p.backup.path).toBe(path);
    expect(p.unfinishedOperations).toEqual([expect.objectContaining({ id: 'their-open', becomes: 'quarantined' })]);
    expect(p.workspaces).toEqual([{ id: 'ws-x', name: 'Home' }]);
    expect(p.credentialProblems).toHaveLength(1);
    expect(p.blockers).toEqual([]);
  });

  it('changes nothing without the exact confirmation', async () => {
    const path = await foreignBackup();
    const dataDir = newDir();
    const dest = store(dataDir, { participants: [workspaces, credentials] });
    seedOperation(journal(dest), { id: 'mine', installationId: (dest.status() as { installationId: string }).installationId });
    const liveBefore = readOperation(journal(dest), 'mine')?.checksums;
    const p = await dest.recovery.preview(path);
    const full = { sha256: p.backup.sha256, workspaceIds: ['ws-x'], acknowledgeCredentialProblems: true, acknowledgeQuarantine: true };
    for (const wrong of [
      { ...full, sha256: 'f'.repeat(64) },
      { ...full, workspaceIds: [] },
      { ...full, workspaceIds: ['ws-x', 'ws-y'] },
      { ...full, acknowledgeCredentialProblems: false },
      { ...full, acknowledgeQuarantine: false },
    ]) {
      await expect(dest.recovery.apply(p.token, wrong)).rejects.toMatchObject({ code: 'not-confirmed' });
    }
    await expect(dest.recovery.apply('another-token', full)).rejects.toMatchObject({ code: 'no-preview' });
    expect(readOperation(journal(dest), 'mine')?.checksums).toEqual(liveBefore);
    expect(listPublishedBackups(statePaths(dataDir).backups)).toEqual([]); // not even a pre-recovery backup
  });

  it('restores: destination backed up first, protected backups kept, their operations quarantined', async () => {
    const path = await foreignBackup();
    const dataDir = newDir();
    const dest = store(dataDir, { participants: [workspaces, credentials] });
    const destId = (dest.status() as { installationId: string }).installationId;
    seedOperation(journal(dest), { id: 'mine-open', installationId: destId, status: 'applying' });
    const protectedOne = await dest.backupNow('daily');

    const p = await dest.recovery.preview(path);
    const r = await dest.recovery.apply(p.token, {
      sha256: p.backup.sha256,
      workspaceIds: ['ws-x'],
      acknowledgeCredentialProblems: true,
      acknowledgeQuarantine: true,
    });
    expect(r.quarantined).toEqual(['their-open']);
    expect(r.destinationKept.kind).toBe('pre-recovery-backup');
    expect(existsSync(protectedOne.path)).toBe(true);
    const kept = new DatabaseSync(r.destinationKept.path as string, { readOnly: true });
    try {
      expect(readOperation(kept, 'mine-open')?.operation.status).toBe('applying'); // the destination's own state, kept
    } finally {
      kept.close();
    }

    const db = journal(dest);
    expect(readOperation(db, 'their-open')?.operation.status).toBe('quarantined');
    expect(readOperation(db, 'their-done')?.operation.status).toBe('completed');
    expect(db.prepare('SELECT installation_id FROM installation').get()).toEqual({ installation_id: destId });
    expect(db.prepare('SELECT count(*) AS n FROM backup_meta').get()).toEqual({ n: 0 });
    expect(dest.status()).toMatchObject({ state: 'ready' });
    expect(verifyJournalChecksums(db)).toEqual([]);
  });

  it('refuses a backup that fails verification: it is never offered', async () => {
    const path = await foreignBackup();
    damagePage(path, 2);
    const dest = store(newDir());
    await expect(dest.recovery.preview(path)).rejects.toMatchObject({ code: 'verification-failed' });
    expect(readdirSync(join(dirs.at(-1) as string, 'state-restore'))).toEqual([]); // staging discarded
  });

  it('refuses a file that is not a published backup (a copied live database)', async () => {
    const sourceDir = newDir();
    const src = store(sourceDir);
    src.close();
    const dest = store(newDir());
    await expect(dest.recovery.preview(statePaths(sourceDir).db)).rejects.toThrow(/not a published Vermilian state backup/);
  });

  it('refuses while a held or uncertain worklog exists', async () => {
    const path = await foreignBackup();
    const dataDir = newDir();
    const dest = store(dataDir, { participants: [timerSafeguardParticipant(dataDir)] });
    writeFileSync(join(dataDir, 'timer-recovery-abc.json'), '{}');
    const p = await dest.recovery.preview(path);
    expect(p.blockers).toEqual([expect.stringMatching(/held or uncertain/)]);
    await expect(
      dest.recovery.apply(p.token, { sha256: p.backup.sha256, workspaceIds: [], acknowledgeQuarantine: true }),
    ).rejects.toMatchObject({ code: 'blocked' });
    rmSync(join(dataDir, 'timer-recovery-abc.json'));
    const ok = await dest.recovery.preview(path);
    expect(ok.blockers).toEqual([]);
    expect(ok.notes.join(' ')).toMatch(/never reverses/);
  });

  it('refuses to restore when the destination cannot be backed up first', async () => {
    const path = await foreignBackup();
    const dataDir = newDir();
    const dest = store(dataDir, {
      backupFaults: {
        'directory-sync': () => {
          throw new Error('injected');
        },
      },
    });
    const p = await dest.recovery.preview(path);
    await expect(
      dest.recovery.apply(p.token, { sha256: p.backup.sha256, workspaceIds: [], acknowledgeQuarantine: true }),
    ).rejects.toMatchObject({ code: 'destination-not-preserved' });
    expect(readOperation(journal(dest), 'their-open')).toBeNull(); // nothing restored
  });
});

describe('database recovery takes the application write gate first (VERM-247)', () => {
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
  };
  // One full event-loop turn: lets every queued step that can run, run. Not a timed wait.
  const settle = () => new Promise<void>((r) => setImmediate(r));

  /** A store wired to its own gate, as main/ipc.ts wires the application's. */
  async function gated(participants: RestoreParticipant[] = []) {
    const dataDir = newDir();
    let current: StateStore | null = null;
    const gate = new ApplicationWriteGate(() => current);
    const b = await withBackup(dataDir, participants, { writeGate: gate });
    current = b.s;
    return { ...b, gate, dataDir };
  }

  /** Damages the live file and reopens: preserved, fail closed. */
  function damage(s: StateStore, dataDir: string, inflict: (path: string) => void = damageHeader) {
    s.close();
    inflict(statePaths(dataDir).db);
    s.open();
    expect(s.status().state).toBe('damaged');
  }

  it('1. a write already running: recovery waits for it and never overlaps it', async () => {
    const { s, gate, dataDir } = await gated();
    damage(s, dataDir);
    const hold = deferred();
    const log: string[] = [];
    const write = gate.run(async () => {
      log.push('write start');
      await hold.promise;
      log.push('write end');
    }, 'none');
    const recovery = s.recovery.startNew({ acceptLossOfUnresolvedRecords: true }).then(() => log.push('recovered'));
    await settle();
    expect(log).toEqual(['write start']);
    expect(s.status().state).toBe('damaged'); // nothing replaced while the write runs
    hold.resolve();
    await Promise.all([write, recovery]);
    expect(log).toEqual(['write start', 'write end', 'recovered']);
    expect(s.status().state).toBe('ready');
  });

  it('2. recovery running: a write waits until it finishes, then its lock checks run against the restored database', async () => {
    const hold = deferred();
    let armed = false;
    const entered = deferred();
    const participant: RestoreParticipant = {
      name: 'held',
      inspect: async () => {
        if (armed) { entered.resolve(); await hold.promise; }
        return {};
      },
    };
    const { s, gate, dataDir } = await gated([participant]);
    damage(s, dataDir);
    const preview = await s.recovery.preview(s.recovery.candidates()[0].path);
    armed = true;
    const restore = s.recovery.apply(preview.token, { sha256: preview.backup.sha256, workspaceIds: [] });
    await entered.promise; // the restore is inside the gate and the store's queue
    let ran = false;
    const write = gate.run(() => { ran = true; }, { workspaces: ['ws-a'] }).catch((e: unknown) => e);
    await settle();
    expect(ran).toBe(false);
    hold.resolve();
    await restore;
    // Checked again after the restore: open-op (restored, applied-unverified) still locks ws-a.
    expect(await write).toMatchObject({ code: 'workspace-locked', operationId: 'open-op' });
    expect(ran).toBe(false);
    await expect(gate.run(() => 'written', { workspaces: ['ws-b'] })).resolves.toBe('written');
  });

  it('3. a failed recovery releases the gate and the queue', async () => {
    const { s, gate } = await gated();
    await expect(s.recovery.startNew({ acceptLossOfUnresolvedRecords: true })).rejects.toThrow(/usable/);
    await expect(s.recovery.salvage({ confirmed: true })).rejects.toMatchObject({ code: 'not-damaged' });
    await expect(gate.run(() => 'written', { workspaces: ['ws-b'] })).resolves.toBe('written');
    await expect(s.backupNow('daily')).resolves.toMatchObject({ kind: 'daily' });
    expect(gate.inside()).toBe(false);
  });

  it('4. competing writes and recovery requests all settle, in order, without deadlock', async () => {
    const { s, gate, dataDir } = await gated();
    damage(s, dataDir, (p) => tamperOperation(p, 'done-7')); // salvageable
    const log: string[] = [];
    const work = [
      gate.run(() => { log.push('w1'); }, 'none'),
      s.recovery.salvage({ confirmed: true }).then(() => log.push('salvage'), () => log.push('salvage refused')),
      gate.run(() => { log.push('w2'); }, { workspaces: ['ws-b'] }).catch(() => log.push('w2 refused')),
      s.recovery.startNew({ acceptLossOfUnresolvedRecords: true }).then(() => log.push('start new'), () => log.push('start new refused')),
      gate.exclusive(() => { log.push('w3'); }),
    ];
    await Promise.all(work);
    // Salvage made the database usable, so start new is refused (revalidated in its turn).
    expect(log).toEqual(['w1', 'salvage', 'w2', 'start new refused', 'w3']);
    // A recovery requested from inside a write or the store's queue is refused, not nested.
    await expect(gate.run(() => s.recovery.startNew({ acceptLossOfUnresolvedRecords: true }), 'none')).rejects.toBeInstanceOf(RecoveryNestingError);
    await expect(s.run(() => s.recovery.salvage({ confirmed: true }))).rejects.toBeInstanceOf(RecoveryNestingError);
    await expect(gate.run(() => 'still free', 'none')).resolves.toBe('still free');
  });

  it('5. a confirmation that went stale while waiting for the gate is refused', async () => {
    const { s, gate, id } = await gated();
    const preview = await s.recovery.preview(s.recovery.candidates()[0].path);
    const hold = deferred();
    const write = gate.exclusive(async () => {
      await hold.promise;
      // While the restore waited: another unfinished operation appears on this computer.
      seedOperation(journal(s), { id: 'late-op', installationId: id, status: 'applying', workspaceId: 'ws-c', lock: true, steps: 1 });
    });
    const restore = s.recovery.apply(preview.token, { sha256: preview.backup.sha256, workspaceIds: [] }).catch((e: unknown) => e);
    hold.resolve();
    await write;
    expect(await restore).toMatchObject({ code: 'stale-preview' });
    expect(readOperation(journal(s), 'late-op')?.operation.status).toBe('applying'); // nothing replaced
  });
});

describe('minimum build through recovery (VERM-249, R1)', () => {
  it('a backup recorded for a newer build is never restored by this one', async () => {
    const dataDir = newDir();
    const s = store(dataDir);
    inImmediateTransaction(journal(s), () => recordMinimumBuildIn(journal(s), DATA_BUILD + 1, new Date('2026-12-15T10:00:00Z')));
    await s.backupNow('daily');
    // The live database goes back to this build's minimum; only the backup needs a newer build.
    journal(s).prepare('UPDATE compatibility SET minimum_build = ?').run(DATA_BUILD);
    const preview = await s.recovery.preview(s.recovery.candidates()[0].path);
    expect(preview.blockers.join(' ')).toMatch(new RegExp(`needs a newer version of Vermilian \\(minimum build ${DATA_BUILD + 1}`));
    await expect(s.recovery.apply(preview.token, { sha256: preview.backup.sha256, workspaceIds: [] })).rejects.toMatchObject({ code: 'blocked' });
  });

  it('a backup recorded for this build restores with its minimum build', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    inImmediateTransaction(journal(s), () => recordMinimumBuildIn(journal(s), DATA_BUILD, new Date('2026-12-15T10:00:00Z')));
    const newest = await s.backupNow('daily');
    const preview = await s.recovery.preview(newest.path);
    expect(preview.blockers).toEqual([]);
    await s.recovery.apply(preview.token, { sha256: preview.backup.sha256, workspaceIds: [] });
    expect(readMinimumBuild(journal(s))).toBe(DATA_BUILD);
  });

  it('salvage keeps the recorded minimum build', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    inImmediateTransaction(journal(s), () => recordMinimumBuildIn(journal(s), DATA_BUILD, new Date('2026-12-15T10:00:00Z')));
    s.close();
    tamperOperation(statePaths(dataDir).db, 'done-7');
    s.open();
    await s.recovery.salvage({ confirmed: true });
    expect(readMinimumBuild(journal(s))).toBe(DATA_BUILD);
  });

  it('a live database recorded for a newer build is incompatible: never replaced by a restore', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    inImmediateTransaction(journal(s), () => recordMinimumBuildIn(journal(s), DATA_BUILD + 1, new Date('2026-12-15T10:00:00Z')));
    s.close();
    const before = sha(statePaths(dataDir).db);
    s.open();
    expect(s.status()).toMatchObject({ state: 'unavailable', cause: 'newer-build' });
    await expect(s.recovery.startNew({ acceptLossOfUnresolvedRecords: true })).rejects.toMatchObject({ code: 'incompatible' });
    await expect(s.recovery.salvage({ confirmed: true })).rejects.toMatchObject({ code: 'incompatible' });
    expect(sha(statePaths(dataDir).db)).toBe(before);
  });
});

describe('salvage and start new', () => {
  it('salvages readable rows with valid checksums, keeping the damaged file', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    s.close();
    tamperOperation(statePaths(dataDir).db, 'done-7');
    s.open();
    const damagedDir = (s.status() as { preservedDir: string }).preservedDir;
    await expect(s.recovery.salvage({ confirmed: false })).rejects.toBeInstanceOf(StateRecoveryError);
    const r = await s.recovery.salvage({ confirmed: true });
    expect(r.rejected.operation).toBe(1);
    expect(r.salvaged.operation).toBe(150);
    expect(r.rejected.operation_step).toBe(2); // done-7's steps have no operation left
    expect(r.markedAppliedUnverified).toEqual(['open-op']);
    // Reported as incomplete: what was rejected, and the operation its other records refer to.
    expect(r.complete).toBe(false);
    expect(r.missingOperations).toEqual(['done-7']);
    expect(r.unreadableTables).toEqual([]);
    expect(r.preservedDir).toBe(damagedDir);
    expect(existsSync(join(damagedDir, STATE_DB_FILENAME))).toBe(true);
    const db = journal(s);
    expect(verifyJournalChecksums(db)).toEqual([]);
    expect(s.runwayEdit('ws-a').ok).toBe(false); // the lock survived salvage
  });

  it('starts a new database only after loss is confirmed, keeping the damaged file', async () => {
    const dataDir = newDir();
    const { s, id } = await withBackup(dataDir);
    s.close();
    damageHeader(statePaths(dataDir).db);
    s.open();
    await expect(s.recovery.startNew({ acceptLossOfUnresolvedRecords: false })).rejects.toThrow(/needs confirmation/);
    const r = await s.recovery.startNew({ acceptLossOfUnresolvedRecords: true });
    expect(existsSync(join(r.preservedDir as string, STATE_DB_FILENAME))).toBe(true);
    expect(s.status()).toMatchObject({ state: 'ready', installationId: id });
    expect(journal(s).prepare('SELECT count(*) AS n FROM operation').get()).toEqual({ n: 0 });
  });

  it('never replaces a usable database', async () => {
    const { s } = await withBackup(newDir());
    await expect(s.recovery.startNew({ acceptLossOfUnresolvedRecords: true })).rejects.toThrow(/usable/);
  });
});

describe('maintenance', () => {
  it('takes the daily backup once a day and keeps protected backups', async () => {
    const dataDir = newDir();
    let now = new Date('2026-12-01T09:00:00');
    const s = store(dataDir, { now: () => now });
    seedOperation(journal(s), { id: 'open', installationId: (s.status() as { installationId: string }).installationId, status: 'pending' });
    const first = await s.maintenance();
    expect(first.daily?.kind).toBe('daily');
    expect((await s.maintenance()).daily).toBeNull();
    now = new Date('2026-12-30T09:00:00');
    const later = await s.maintenance();
    expect(later.daily?.kind).toBe('daily');
    // The expired first backup is the open operation's oldest recovery point: a newer copy never displaces it.
    expect(later.protectedBackups).toEqual([first.daily?.name]);
    expect(later.removedBackups).toEqual([]);
    expect(later.retentionSuspended).toBeNull();
    expect(s.inventory()).toMatchObject({ count: 2, protected: [later.daily?.name, first.daily?.name], protectionKnown: true });
  });

  it('records a failed daily backup and still removes nothing it cannot classify', async () => {
    const s = store(newDir(), {
      backupFaults: {
        fsync: () => {
          throw new Error('injected');
        },
      },
    });
    const r = await s.maintenance();
    expect(r.daily).toBeNull();
    expect(s.status()).toMatchObject({ state: 'ready', lastFailure: expect.stringMatching(/daily backup: .*fsync/) });
  });

  it('does nothing while the database is damaged', async () => {
    const dataDir = newDir();
    const { s } = await withBackup(dataDir);
    s.close();
    damageHeader(statePaths(dataDir).db);
    s.open();
    expect(await s.maintenance()).toMatchObject({ daily: null, removedBackups: [] });
    expect(s.inventory().protectionKnown).toBe(false);
  });
});

describe('migration through the store', () => {
  it('publishes a verified pre-migration backup, then migrates', async () => {
    const dataDir = newDir();
    const v1 = store(dataDir, { currentVersion: 1 });
    seedOperation(journal(v1), { id: 'op', installationId: (v1.status() as { installationId: string }).installationId });
    v1.close();
    const v2 = store(dataDir);
    const status = v2.status();
    expect(status).toMatchObject({ state: 'ready', migratedFrom: { version: 1 } });
    expect(pragmaInt(journal(v2), 'user_version')).toBe(STATE_SCHEMA_VERSION);
    const backups = listPublishedBackups(statePaths(dataDir).backups);
    expect(backups.map((b) => b.kind)).toEqual(['pre-migration']);
    const copy = new DatabaseSync(backups[0].path, { readOnly: true });
    try {
      expect(pragmaInt(copy, 'user_version')).toBe(1);
      expect(readOperation(copy, 'op')).not.toBeNull();
    } finally {
      copy.close();
    }
  });

  it('a failed pre-migration backup leaves the database unmigrated and the journal refused', () => {
    const dataDir = newDir();
    store(dataDir, { currentVersion: 1 }).close();
    const s = store(dataDir, {
      backupFaults: {
        integrity: () => {
          throw new Error('injected');
        },
      },
    });
    expect(s.status()).toMatchObject({ state: 'unavailable', cause: 'migration-backup-failed' });
    expect(() => s.requireJournal('A repair')).toThrow(/A repair cannot start/);
    const db = new DatabaseSync(statePaths(dataDir).db, { readOnly: true });
    try {
      expect(pragmaInt(db, 'user_version')).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('installation file', () => {
  it('is never replaced, even when unreadable', () => {
    const dataDir = newDir();
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, INSTALLATION_FILENAME), 'garbage');
    const s = store(dataDir);
    expect(s.status()).toMatchObject({ state: 'unavailable', cause: 'installation-id' });
    expect(readFileSync(join(dataDir, INSTALLATION_FILENAME), 'utf8')).toBe('garbage');
  });
});
