// Restore… (VERM-272): archive validation and every refusal, the existing
// guards, the round trip into a second installation through the real state
// store and Runway import, and the put-back when a later step fails.

import { AsyncResource } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BACKUP_FILES, BACKUP_MANIFEST_ENTRY, type BackupManifest } from '../../shared/backupArchive';
import { rawZip } from './backupZipFixture';
import { StateRecoveryError } from './stateRecovery';
import { MACHINE_LOCAL_STORAGE_STATE_SCHEMA } from '../../shared/storageActivation';
import { ApplicationWriteGate } from './applicationWriteGate';
import { writeFileAtomic } from './atomicFile';
import { createBackupArchive } from './backupArchive';
import { createFieldIdentityStore } from './fieldIdentity';
import {
  PRE_RESTORE_LABEL,
  RESTORE_STAGING_DIRNAME,
  applyRestore,
  describeRestoreFailure,
  entryProblem,
  openBackupArchive,
  prepareRestore,
  replaceRunwayData,
  RunwayReplacementError,
  type RestoreDeps,
  type RestoreFailure,
  type RunwayReplaced,
} from './backupRestore';
import { type RunwayImportHooks } from './runwayImport';
import { RUNWAY_DB_FILENAME, openRunwayDb } from './runwayDb';
import { StateStore, timerSafeguardParticipant } from './stateStore';
import { seedOperation, tempDataDir } from './stateTestFixtures';

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

// ─── Installation A: the source of the backup ───────────────────────────────

let srcDir: string;
let outDir: string;
let zipPath: string;
let srcState: StateStore;
let srcRunway: DatabaseSync;
let sourceStorageMode: 'legacy' | 'machine-local' = 'legacy';

const machineLocal = (operationId: string) =>
  JSON.stringify({ schema: MACHINE_LOCAL_STORAGE_STATE_SCHEMA, mode: 'machine-local', generation: null, changedAt: '2026-12-19T10:00:00Z', backupFile: null, operationId, minimum_build: 1 });

async function makeBackup(): Promise<void> {
  srcDir = tempDataDir();
  if (sourceStorageMode === 'machine-local') writeFileSync(join(srcDir, 'workspace-storage.json'), machineLocal('op-source-migration'));
  srcState = new StateStore({ dataDir: srcDir });
  if (srcState.open().state !== 'ready') throw new Error('source state not ready');
  const db = srcState.requireJournal('seed');
  seedOperation(db, { id: 'op-src-1', installationId: srcState.installationId as string, status: 'completed' });
  seedOperation(db, { id: 'op-src-2', installationId: srcState.installationId as string, status: 'completed' });
  srcRunway = openRunwayDb(join(srcDir, RUNWAY_DB_FILENAME));
  for (const id of ['jira:SRC-1', 'jira:SRC-2', 'jira:SRC-3']) {
    srcRunway.prepare("INSERT INTO runway_entry (workspace_id, issue_id, focus, deferred, updated_at) VALUES ('ws-src', ?, 1, 0, '2026-12-19T10:00:00Z')").run(id);
  }
  writeFileSync(join(srcDir, 'app-config.json'), JSON.stringify({ youtrackUrl: 'https://source.example', theme: 'dark' }));
  writeFileSync(join(srcDir, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: 'ws-src' }));
  writeFileSync(join(srcDir, 'workspace-config.json'), JSON.stringify({ workspaces: [{ id: 'ws-src', folders: [] }] }));
  outDir = mkdtempSync(join(tmpdir(), 'vermilian-restore-out-'));
  zipPath = join(outDir, 'backup.zip');
  const r = await createBackupArchive({
    dataDir: srcDir,
    destination: zipPath,
    sources: { state: db, runway: srcRunway },
    appVersion: '1.9.0',
    storageMode: sourceStorageMode,
    computerName: 'source-host',
  });
  if (!r.ok) throw new Error(r.message);
}

// ─── Installation B: where it is restored ───────────────────────────────────

let dstDir: string;
let dstState: StateStore;
let dstRunway: DatabaseSync;
let gate: ApplicationWriteGate;
let stagingRoot: string;

function openDestination(): void {
  dstDir = tempDataDir();
  gate = new ApplicationWriteGate(() => null);
  dstState = new StateStore({
    dataDir: dstDir,
    participants: [timerSafeguardParticipant(dstDir)],
    requiredParticipants: ['timer-worklogs'],
    writeGate: gate,
  });
  if (dstState.open().state !== 'ready') throw new Error('destination state not ready');
  seedOperation(dstState.requireJournal('seed'), { id: 'op-dst-1', installationId: dstState.installationId as string, status: 'completed' });
  dstRunway = openRunwayDb(join(dstDir, RUNWAY_DB_FILENAME));
  dstRunway.prepare("INSERT INTO runway_entry (workspace_id, issue_id, focus, deferred, updated_at) VALUES ('ws-dst', 'jira:DST-1', 1, 0, '2026-12-18T10:00:00Z')").run();
  writeFileSync(join(dstDir, 'app-config.json'), JSON.stringify({ youtrackUrl: 'https://destination.example' }));
  writeFileSync(join(dstDir, 'field-identity.json'), JSON.stringify({ 'https://destination.example': { id: '1-1', name: 'Affected host' } }));
  stagingRoot = join(dstDir, RESTORE_STAGING_DIRNAME);
}

/** Replaces B's Runway data as main/ipc.ts restorePorts does: only inside the restore's gate turn. */
function replaceRunwayInTurn(snapshot: string, hooks?: RunwayImportHooks): Promise<RunwayReplaced> {
  if (!gate.inside()) return Promise.reject(new Error('replaceRunway called outside the restore\'s gate turn'));
  return replaceRunwayData(dstRunway, snapshot, { stagingDir: join(stagingRoot, 'runway'), backupDir: join(dstDir, 'runway-backups'), hooks });
}

/** The ports as main/ipc.ts restorePorts builds them, on B's real state store and Runway database. */
function deps(extra: Partial<RestoreDeps> = {}): RestoreDeps {
  // Inside the restore's gate turn, recovery enters only the store's queue.
  const held = <T>(work: () => Promise<T>): Promise<T> => (gate.inside() ? dstState.withHeldGate(work) : work());
  return {
    dataDir: dstDir,
    state: {
      preview: (p) => held(() => dstState.recovery.preview(p)),
      apply: (t, c) => held(() => dstState.recovery.apply(t, c)),
      cancel: () => held(() => dstState.recovery.cancel()),
    },
    replaceRunway: (snapshot) => replaceRunwayInTurn(snapshot),
    exclusive: (work) => gate.exclusive(work),
    holdState: () => dstState.holdOthers(),
    checkWritable: () => Promise.resolve(),
    ...extra,
  };
}

/** Time for anything not held to have run. */
const settled = () => new Promise<void>((r) => setTimeout(r, 100));

/** Everything the restore may change in B, in a comparable form. */
function destinationImage(): string {
  const ops = (dstState.requireJournal('read').prepare('SELECT operation_id FROM operation ORDER BY operation_id').all() as Array<{ operation_id: string }>).map((r) => r.operation_id);
  const runway = (dstRunway.prepare('SELECT workspace_id, issue_id FROM runway_entry ORDER BY issue_id').all() as Array<Record<string, string>>).map((r) => `${r.workspace_id}/${r.issue_id}`);
  const files = BACKUP_FILES.map((n) => (existsSync(join(dstDir, n)) ? `${n}:${sha256(readFileSync(join(dstDir, n)))}` : `${n}:absent`));
  return JSON.stringify({ ops, runway, files });
}

beforeEach(async () => {
  await makeBackup();
  openDestination();
});

afterEach(() => {
  for (const c of [() => srcState.close(), () => srcRunway.close(), () => dstState.close(), () => dstRunway.close()]) {
    try {
      c();
    } catch {
      /* closed */
    }
  }
  for (const d of [srcDir, outDir, dstDir]) rmSync(d, { recursive: true, force: true });
});

// ─── Building variants of the archive ───────────────────────────────────────

function entries(): Record<string, Uint8Array> {
  return unzipSync(readFileSync(zipPath));
}

/** Rewrites the archive, with the manifest's checksums recomputed unless `keepManifest`. */
function rezip(change: (e: Record<string, Uint8Array>, m: BackupManifest) => Zippable | void, keepManifest = false): string {
  const e = entries();
  const m = JSON.parse(new TextDecoder().decode(e[BACKUP_MANIFEST_ENTRY])) as BackupManifest;
  const replaced = change(e, m);
  const content: Zippable = replaced ?? e;
  if (!keepManifest && !replaced) {
    m.files = m.files.map((f) => {
      const b = e[f.name];
      return f.present && b ? { ...f, size: b.length, sha256: sha256(b) } : f;
    });
    content[BACKUP_MANIFEST_ENTRY] = strToU8(JSON.stringify(m));
  }
  const p = join(outDir, `variant-${Math.random().toString(16).slice(2)}.zip`);
  writeFileSync(p, zipSync(content));
  return p;
}

function withDatabase(name: string, mutate: (db: DatabaseSync) => void): (e: Record<string, Uint8Array>, m: BackupManifest) => void {
  return (e, m) => {
    const x = mkdtempSync(join(tmpdir(), 'vermilian-restore-db-'));
    try {
      const p = join(x, name);
      writeFileSync(p, e[name]);
      const db = new DatabaseSync(p);
      mutate(db);
      const v = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      db.close();
      e[name] = readFileSync(p);
      m.files = m.files.map((f) => (f.name === name && f.present && f.type === 'database' ? { ...f, schemaVersion: v } : f));
    } finally {
      rmSync(x, { recursive: true, force: true });
    }
  };
}

async function expectRefusedUnchanged(zip: string, pattern: RegExp): Promise<void> {
  const before = destinationImage();
  const o = openBackupArchive(zip, stagingRoot);
  let problem: string;
  if (!o.ok) problem = o.problem;
  else {
    const p = await prepareRestore(o.backup, deps());
    problem = p.ok ? 'prepared' : p.problem;
  }
  expect(problem).toMatch(pattern);
  expect(destinationImage()).toBe(before);
}

async function prepared(): Promise<{ plan: Extract<Awaited<ReturnType<typeof prepareRestore>>, { ok: true }>['plan'] }> {
  const o = openBackupArchive(zipPath, stagingRoot);
  if (!o.ok) throw new Error(o.problem);
  const p = await prepareRestore(o.backup, deps());
  if (!p.ok) throw new Error(p.problem);
  return { plan: p.plan };
}

// ─── Validation ─────────────────────────────────────────────────────────────

describe('openBackupArchive', () => {
  it('extracts a valid backup into private staging', () => {
    const o = openBackupArchive(zipPath, stagingRoot);
    expect(o.ok).toBe(true);
    if (!o.ok) return;
    expect(Object.keys(o.backup.paths).sort()).toEqual(['active-workspace.json', 'app-config.json', 'runway-metadata.sqlite', 'vermilian-state.sqlite', 'workspace-config.json']);
    expect(o.backup.dir.startsWith(stagingRoot)).toBe(true);
  });

  it('reads a backup repacked by a standard zip tool', () => {
    // Fedora side of archive compatibility: what `zip` writes, the restore reads.
    const x = mkdtempSync(join(tmpdir(), 'vermilian-restore-repack-'));
    try {
      for (const [n, b] of Object.entries(entries())) writeFileSync(join(x, n), b);
      const repacked = join(outDir, 'repacked.zip');
      try {
        execFileSync('zip', ['-q', '-X', repacked, ...readdirSync(x)], { cwd: x });
      } catch {
        return; // no zip on this machine
      }
      expect(openBackupArchive(repacked, stagingRoot).ok).toBe(true);
    } finally {
      rmSync(x, { recursive: true, force: true });
    }
  });

  it('refuses a file that is not a ZIP, and a truncated one', async () => {
    const junk = join(outDir, 'junk.zip');
    writeFileSync(junk, 'not a zip at all');
    await expectRefusedUnchanged(junk, /not a ZIP archive/);
    const cut = join(outDir, 'cut.zip');
    const raw = readFileSync(zipPath);
    writeFileSync(cut, raw.subarray(0, Math.floor(raw.length / 2)));
    await expectRefusedUnchanged(cut, /not a ZIP archive/);
  });

  it('refuses a missing file', async () => {
    await expectRefusedUnchanged(rezip((e) => void delete e['runway-metadata.sqlite'], true), /incomplete: runway-metadata\.sqlite is missing/);
  });

  it('refuses a checksum mismatch', async () => {
    // Same length, different bytes: only the checksum can tell.
    await expectRefusedUnchanged(rezip((e) => void (e['app-config.json'] = strToU8(new TextDecoder().decode(e['app-config.json']).replace('source', 'evilxx'))), true), /app-config\.json does not match its checksum/);
  });

  it('refuses path traversal, absolute names, folders and unknown entries', async () => {
    await expectRefusedUnchanged(rezip((e) => ({ ...e, '../evil.json': strToU8('{}') })), /points outside the backup/);
    await expectRefusedUnchanged(rezip((e) => ({ ...e, '/tmp/evil.json': strToU8('{}') })), /points outside the backup/);
    await expectRefusedUnchanged(rezip((e) => ({ ...e, 'credentials/youtrack.token.bin': strToU8('x') })), /in a folder/);
    await expectRefusedUnchanged(rezip((e) => ({ ...e, 'timer-state.json': strToU8('{}') })), /not part of a Vermilian backup/);
  });

  it('refuses a link entry', async () => {
    const link = rezip((e) => ({ ...e, 'app-config.json': [e['app-config.json'], { os: 3, attrs: 0o120777 * 65536 }] }));
    await expectRefusedUnchanged(link, /app-config\.json is a link/);
  });

  it('refuses a database newer than this build', async () => {
    await expectRefusedUnchanged(rezip(withDatabase('vermilian-state.sqlite', (db) => db.exec('PRAGMA user_version = 99'))), /newer version of Vermilian \(schema 99/);
    await expectRefusedUnchanged(rezip(withDatabase('runway-metadata.sqlite', (db) => db.exec('PRAGMA user_version = 99'))), /runway-metadata\.sqlite was written by a newer version/);
  });

  it('refuses a damaged database whose checksums were recomputed', async () => {
    const damaged = rezip((e) => {
      const b = Buffer.from(e['runway-metadata.sqlite']);
      b.fill(0xff, 4096, 8192); // the second page
      e['runway-metadata.sqlite'] = b;
    });
    await expectRefusedUnchanged(damaged, /runway-metadata\.sqlite (failed its integrity check|cannot be read)/);
  });

  it('refuses a storage file for a newer build', async () => {
    const newer = rezip((e, m) => {
      e['workspace-storage.json'] = strToU8(JSON.stringify({ schema: MACHINE_LOCAL_STORAGE_STATE_SCHEMA, mode: 'machine-local', minimum_build: 99 }));
      m.files = m.files.map((f) => (f.name === 'workspace-storage.json' ? { name: f.name, type: 'file', present: true, size: 0, sha256: '0'.repeat(64) } : f));
    });
    await expectRefusedUnchanged(newer, /needs a newer version of Vermilian \(minimum build 99/);
  });

  it('refuses a manifest it does not know', async () => {
    await expectRefusedUnchanged(rezip((e, m) => void (m.format = 2 as 1)), /manifest is not recognised/);
  });

  it('leaves nothing in staging after a refusal', () => {
    const p = rezip((e) => void (e['app-config.json'] = strToU8('not json')));
    expect(openBackupArchive(p, stagingRoot)).toMatchObject({ ok: false, problem: expect.stringMatching(/app-config\.json is not valid JSON/) });
    expect(readdirSync(stagingRoot)).toEqual([]);
  });

  it('entryProblem accepts the file types fflate and standard tools write', () => {
    expect(entryProblem({ name: 'app-config.json', attrs: 0, size: 1 })).toBeNull();
    expect(entryProblem({ name: 'app-config.json', attrs: 0o100644 * 65536, size: 1 })).toBeNull();
    expect(entryProblem({ name: 'app-config.json', attrs: 0o40755 * 65536, size: 1 })).toMatch(/not a regular file/);
    expect(entryProblem({ name: 'app-config.json', attrs: 0x10, size: 1 })).toMatch(/not a regular file/);
    expect(entryProblem({ name: 'C:evil', attrs: 0, size: 1 })).toMatch(/outside/);
  });
});

// ─── The guards, the round trip and the put-back ────────────────────────────

describe('restoring into a second installation', () => {
  it('restores both databases and the settings files to match the source, keeping what was there', async () => {
    const o = openBackupArchive(zipPath, stagingRoot);
    if (!o.ok) throw new Error(o.problem);
    const prepared = await prepareRestore(o.backup, deps());
    if (!prepared.ok) throw new Error(prepared.problem);
    expect(prepared.plan.files).toEqual([
      { name: 'app-config.json', action: 'replace' },
      { name: 'active-workspace.json', action: 'create' },
      { name: 'workspace-config.json', action: 'create' },
      { name: 'field-identity.json', action: 'remove' },
    ]);
    const before = { app: readFileSync(join(dstDir, 'app-config.json')), field: readFileSync(join(dstDir, 'field-identity.json')) };

    const out = await applyRestore(prepared.plan, deps());
    if (!out.ok) throw new Error(out.reason);

    // State database: the source's operations, the destination's own gone.
    const ops = (dstState.requireJournal('read').prepare('SELECT operation_id FROM operation ORDER BY operation_id').all() as Array<{ operation_id: string }>).map((r) => r.operation_id);
    expect(ops).toEqual(['op-src-1', 'op-src-2']);
    expect(dstState.status().state).toBe('ready');
    // Runway: the source's rows.
    const rows = (dstRunway.prepare('SELECT issue_id FROM runway_entry ORDER BY issue_id').all() as Array<{ issue_id: string }>).map((r) => r.issue_id);
    expect(rows).toEqual(['jira:SRC-1', 'jira:SRC-2', 'jira:SRC-3']);
    // Settings files: byte-identical to the source; a file the backup lacks is removed.
    for (const n of ['app-config.json', 'active-workspace.json', 'workspace-config.json']) {
      expect(readFileSync(join(dstDir, n)).equals(readFileSync(join(srcDir, n)))).toBe(true);
    }
    expect(existsSync(join(dstDir, 'field-identity.json'))).toBe(false);

    // What was replaced is kept.
    expect(out.stateKept.kind).toBe('pre-recovery-backup');
    expect(out.stateKept.path && existsSync(out.stateKept.path)).toBe(true);
    expect(out.runwayKept && existsSync(out.runwayKept)).toBe(true);
    const keptApp = out.filesKept.find((f) => f.includes(`app-config.json.${PRE_RESTORE_LABEL}-`));
    const keptField = out.filesKept.find((f) => f.includes(`field-identity.json.${PRE_RESTORE_LABEL}-`));
    expect(keptApp && readFileSync(keptApp).equals(before.app)).toBe(true);
    expect(keptField && readFileSync(keptField).equals(before.field)).toBe(true);
  });

  it('a held or uncertain worklog refuses the restore and changes nothing', async () => {
    writeFileSync(join(dstDir, 'timer-recovery-abc.json'), '{"state":"held"}');
    await expectRefusedUnchanged(zipPath, /cannot go ahead: .*(held|uncertain|logged)/i);
  });

  it('a failure in a later step puts everything back, and says exactly what was applied and put back', async () => {
    const before = destinationImage();
    const { plan } = await prepared();
    const out = await applyRestore(
      plan,
      deps({
        beforeStep: (step) => {
          if (step === 'file:workspace-config.json') throw new Error('disk full');
        },
      }),
    );
    if (out.ok) throw new Error('expected a failure');
    expect(out.reason).toMatch(/settings files: disk full/);
    expect(out.applied).toEqual(['the state database', 'the Runway database', 'app-config.json', 'active-workspace.json']);
    expect(out.rolledBack).toEqual(out.applied);
    expect(out.notRolledBack).toEqual([]);
    expect(out.changed).toBe(false);
    expect(out.kept.map((k) => k.split(':')[0])).toEqual(['State database', 'Runway data', 'Settings']);
    const d = describeRestoreFailure(out);
    expect(d.message).toBe('The restore did not complete. What it had changed was put back.');
    expect(d.detail).toMatch(/put back as it was: the state database, the Runway database, app-config\.json, active-workspace\.json/);
    expect(d.detail).not.toMatch(/restart/);
    expect(destinationImage()).toBe(before);
    expect(dstState.status().state).toBe('ready');
  });

  it('a Runway failure puts the state database back', async () => {
    const before = destinationImage();
    const { plan } = await prepared();
    const out = await applyRestore(plan, deps({ replaceRunway: () => Promise.reject(new RunwayReplacementError('the Runway database is busy', 'no', null, null)) }));
    expect(out).toMatchObject({ ok: false, applied: ['the state database'], rolledBack: ['the state database'], notRolledBack: [], changed: false });
    expect(destinationImage()).toBe(before);
  });

  it('a failed put-back is reported as not put back, never as a clean rollback', async () => {
    const { plan } = await prepared();
    let calls = 0;
    const real = deps().replaceRunway;
    const out = await applyRestore(
      plan,
      deps({
        // The import succeeds; putting the earlier Runway back fails.
        replaceRunway: (p) => (++calls === 1 ? real(p) : Promise.reject(new Error('the Runway backup is unreadable'))),
        beforeStep: (step) => {
          if (step === 'file:app-config.json') throw new Error('disk full');
        },
      }),
    );
    if (out.ok) throw new Error('expected a failure');
    expect(out.rolledBack).toEqual(['the state database']);
    expect(out.notRolledBack).toEqual([{ what: 'the Runway database', problem: expect.stringMatching(/^the Runway backup is unreadable; what it holds now could not be established\. The earlier data is kept at .*runway-backups/) }]);
    expect(out.changed).toBe(true);
    const d = describeRestoreFailure(out);
    expect(d.message).toBe('The restore did not complete, and not everything could be put back.');
    expect(d.detail).toMatch(/Not put back:\n• the Runway database: the Runway backup is unreadable/);
    expect(d.detail).not.toMatch(/Nothing was changed/);
    expect(d.detail).toMatch(/Runway data: .*runway-backups/);
    expect(d.detail).toMatch(/will restart/);
  });

  it('a state replacement that may have happened is reported as uncertain, not as nothing changed', async () => {
    const { plan } = await prepared();
    const out = await applyRestore(
      plan,
      deps({
        state: {
          ...deps().state,
          apply: () => Promise.reject(new StateRecoveryError('replacement-failed', 'The restore replaced the state database, but the replacement could not be made durable')),
        },
      }),
    );
    if (out.ok) throw new Error('expected a failure');
    expect(out.applied).toEqual([]);
    expect(out.notRolledBack).toEqual([{ what: 'the state database', problem: expect.stringMatching(/may already have been replaced/) }]);
    expect(out.changed).toBe(true);
    expect(describeRestoreFailure(out).message).toMatch(/not everything could be put back/);
  });

  it('a refused state restore changes nothing, and says so', async () => {
    const before = destinationImage();
    const { plan: p } = await prepared();
    // The confirmation no longer matches the preview.
    const plan = { ...p, statePreview: { ...p.statePreview, backup: { ...p.statePreview.backup, sha256: 'f'.repeat(64) } } };
    const out = await applyRestore(plan, deps());
    expect(out).toMatchObject({ ok: false, applied: [], rolledBack: [], notRolledBack: [], changed: false });
    expect(describeRestoreFailure(out as RestoreFailure)).toMatchObject({ message: 'Nothing was restored.', detail: expect.stringMatching(/could not be restored: .*Nothing was changed\./s) });
    expect(destinationImage()).toBe(before);
  });

  it('never restores into a directory that is not the destination', async () => {
    const o = openBackupArchive(zipPath, stagingRoot);
    if (!o.ok) throw new Error(o.problem);
    mkdirSync(join(dstDir, 'credentials'), { recursive: true });
    writeFileSync(join(dstDir, 'credentials', 'youtrack.token.bin'), 'local secret blob');
    const prepared = await prepareRestore(o.backup, deps());
    if (!prepared.ok) throw new Error(prepared.problem);
    const out = await applyRestore(prepared.plan, deps());
    expect(out.ok).toBe(true);
    // The local credential store is untouched: a backup never carries one.
    expect(readFileSync(join(dstDir, 'credentials', 'youtrack.token.bin'), 'utf8')).toBe('local secret blob');
  });
});

// ─── VERM-272 corrections (Kevin, 2026-12-19) ───────────────────────────────

/** The real backup's entries, rewritten byte by byte so the central directory can lie. */
function rawVariant(change: (list: Array<{ name: string; data: Uint8Array; declaredSize?: number; rawData?: Uint8Array }>) => void): string {
  const list = Object.entries(entries()).map(([name, data]) => ({ name, data }) as { name: string; data: Uint8Array; declaredSize?: number; rawData?: Uint8Array });
  change(list);
  const p = join(outDir, `raw-${Math.random().toString(16).slice(2)}.zip`);
  writeFileSync(p, rawZip(list));
  return p;
}

const NOT_DEFLATE = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

describe('ZIP checks before anything is decompressed', () => {
  it('reads the byte-built copy of a real backup (the fixture is faithful)', () => {
    expect(openBackupArchive(rawVariant(() => undefined), stagingRoot).ok).toBe(true);
  });

  it('refuses a duplicate entry name, exact or after normalization, before decompressing', async () => {
    // The duplicates' data is not even deflate: a decompress would fail with a different message.
    await expectRefusedUnchanged(rawVariant((l) => void l.push({ name: 'app-config.json', data: strToU8('{}'), rawData: NOT_DEFLATE })), /entry "app-config\.json" appears more than once/);
    await expectRefusedUnchanged(rawVariant((l) => void l.push({ name: 'App-Config.JSON', data: strToU8('{}'), rawData: NOT_DEFLATE })), /entry "App-Config\.JSON" appears more than once/);
    await expectRefusedUnchanged(rawVariant((l) => void l.push({ name: 'manifest.json.', data: strToU8('{}'), rawData: NOT_DEFLATE })), /appears more than once/);
  });

  it('refuses more entries than a backup can hold', async () => {
    const many = rawVariant((l) => {
      for (let i = 0; i < 4; i++) l.push({ name: `extra-${i}.json`, data: strToU8('{}') });
    });
    await expectRefusedUnchanged(many, /holds 10 entries; a Vermilian backup holds at most 8/);
  });

  it('refuses a total declared size above the limit without decompressing anything', async () => {
    const huge = rawVariant((l) => {
      for (const e of l) if (e.name !== BACKUP_MANIFEST_ENTRY) Object.assign(e, { declaredSize: 400 * 1024 * 1024, rawData: NOT_DEFLATE });
    });
    await expectRefusedUnchanged(huge, /would expand beyond the size limit/);
  });

  it('refuses one entry declaring more than the per-entry limit, and a large manifest', async () => {
    await expectRefusedUnchanged(rawVariant((l) => void Object.assign(l.find((e) => e.name === 'app-config.json') as object, { declaredSize: 600 * 1024 * 1024, rawData: NOT_DEFLATE })), /app-config\.json is too large/);
    await expectRefusedUnchanged(rawVariant((l) => void Object.assign(l.find((e) => e.name === BACKUP_MANIFEST_ENTRY) as object, { declaredSize: 2 * 1024 * 1024, rawData: NOT_DEFLATE })), /manifest\.json is too large/);
  });

  it('refuses entries whose declared sizes differ from the manifest before decompressing them', async () => {
    await expectRefusedUnchanged(rawVariant((l) => void Object.assign(l.find((e) => e.name === 'app-config.json') as object, { declaredSize: 7, rawData: NOT_DEFLATE })), /app-config\.json is not the size its manifest records/);
  });

  it('stops an entry that expands beyond its declared size', async () => {
    const bomb = rawVariant((l) => {
      const m = l.find((e) => e.name === BACKUP_MANIFEST_ENTRY) as { data: Uint8Array; declaredSize?: number };
      m.declaredSize = 40; // the real manifest is far longer
    });
    await expectRefusedUnchanged(bomb, /manifest\.json" expands beyond its declared size/);
  });
});

describe('workspace storage mode', () => {
  it('refuses a legacy backup on a computer whose workspaces are on this computer', async () => {
    writeFileSync(join(dstDir, 'workspace-storage.json'), machineLocal('op-dst-migration'));
    await expectRefusedUnchanged(zipPath, /backup's workspace storage is legacy .* this computer's is on this computer .*never changes how a computer stores/s);
  });

  it('refuses a machine-local backup on a computer that was never migrated', async () => {
    sourceStorageMode = 'machine-local';
    try {
      await makeBackup();
    } finally {
      sourceStorageMode = 'legacy';
    }
    await expectRefusedUnchanged(zipPath, /backup's workspace storage is on this computer .* this computer's is legacy/s);
  });

  it('restores between two machine-local computers and never writes the storage marker', async () => {
    sourceStorageMode = 'machine-local';
    try {
      await makeBackup();
    } finally {
      sourceStorageMode = 'legacy';
    }
    writeFileSync(join(dstDir, 'workspace-storage.json'), machineLocal('op-dst-migration'));
    const marker = readFileSync(join(dstDir, 'workspace-storage.json'));
    const { plan } = await prepared();
    expect(plan.storageMode).toBe('machine-local');
    expect(plan.files.map((f) => f.name)).not.toContain('workspace-storage.json');
    const out = await applyRestore(plan, deps());
    expect(out.ok).toBe(true);
    expect(readFileSync(join(dstDir, 'workspace-storage.json')).equals(marker)).toBe(true);
  });

  it('refuses a backup whose storage file contradicts its manifest', async () => {
    const lying = rezip((e, m) => void (m.storageMode = 'per-workspace'));
    await expectRefusedUnchanged(lying, /workspace-storage\.json \(legacy\) does not match its manifest \(per-workspace\)/);
  });
});

describe('a stale confirmation', () => {
  async function expectStale(mutate: (plan: Awaited<ReturnType<typeof prepared>>['plan']) => void, pattern: RegExp, extra: Partial<RestoreDeps> = {}): Promise<void> {
    const { plan } = await prepared();
    mutate(plan);
    const before = destinationImage();
    const out = await applyRestore(plan, deps(extra));
    if (out.ok) throw new Error('expected a refusal');
    expect(out).toMatchObject({ applied: [], rolledBack: [], notRolledBack: [], changed: false });
    expect(out.reason).toMatch(pattern);
    expect(describeRestoreFailure(out)).toMatchObject({ message: 'Nothing was restored.', detail: expect.stringMatching(/Choose Restore… again.*Nothing was changed\./s) });
    expect(destinationImage()).toBe(before);
    // The state restore's pending preview is gone too.
    await expect(dstState.recovery.apply(plan.statePreview.token, { sha256: plan.statePreview.backup.sha256, workspaceIds: [], acknowledgeCredentialProblems: true, acknowledgeQuarantine: true })).rejects.toThrow(/no previewed restore/);
  }

  it('refuses when the backup file changed after it was checked', async () => {
    await expectStale(() => writeFileSync(zipPath, Buffer.concat([readFileSync(zipPath), Buffer.from('x')])), /backup file changed after it was checked/);
  });

  it('refuses when the backup file is gone', async () => {
    await expectStale(() => rmSync(zipPath), /no longer where it was/);
  });

  it('refuses when the extracted copy changed', async () => {
    await expectStale((plan) => writeFileSync(plan.backup.paths['app-config.json'] as string, '{"youtrackUrl":"https://evil.example"}'), /extracted copy of the backup changed/);
  });

  it('refuses when a settings file on this computer changed after the confirmation', async () => {
    await expectStale(() => writeFileSync(join(dstDir, 'app-config.json'), '{"youtrackUrl":"https://changed.example"}'), /app-config\.json changed after the restore was confirmed/);
  });

  it('refuses when the storage marker changed after the confirmation', async () => {
    await expectStale(() => writeFileSync(join(dstDir, 'workspace-storage.json'), machineLocal('op-late')), /workspace-storage\.json changed after the restore was confirmed/);
  });

  it('refuses when an operation took a workspace lock after the confirmation', async () => {
    await expectStale(() => undefined, /locked by unfinished operation op-x/, {
      checkWritable: () => Promise.reject(new Error('This change to every workspace was refused: it is locked by unfinished operation op-x (migration). Finish or resolve that operation first. Nothing was changed.')),
    });
  });

  it('a settings file changed while the restore ran is not overwritten, and the rest is put back', async () => {
    const before = destinationImage();
    const { plan } = await prepared();
    const out = await applyRestore(
      plan,
      deps({
        beforeStep: (step) => {
          if (step === 'file:app-config.json') writeFileSync(join(dstDir, 'app-config.json'), '{"youtrackUrl":"https://edited-meanwhile.example"}');
        },
      }),
    );
    if (out.ok) throw new Error('expected a failure');
    expect(out.reason).toMatch(/app-config\.json on this computer changed while the restore ran/);
    expect(out.rolledBack).toEqual(['the state database', 'the Runway database']);
    // The edit made meanwhile is still there.
    expect(readFileSync(join(dstDir, 'app-config.json'), 'utf8')).toContain('edited-meanwhile');
    expect(JSON.parse(destinationImage()).ops).toEqual(JSON.parse(before).ops);
  });
});

describe('unfinished operations', () => {
  it('refuses to prepare while a workspace lock is held, through the gate\'s own check', async () => {
    const lockedGate = new ApplicationWriteGate(() => ({ lockState: () => ({ state: 'locked', operationId: 'op-mig', reason: 'moving workspaces to this computer' }) }));
    const before = destinationImage();
    const o = openBackupArchive(zipPath, stagingRoot);
    if (!o.ok) throw new Error(o.problem);
    const p = await prepareRestore(o.backup, deps({ checkWritable: () => lockedGate.run(() => undefined, 'all') }));
    expect(p).toMatchObject({ ok: false, problem: expect.stringMatching(/cannot go ahead: .*locked by unfinished operation op-mig .*Nothing was changed\.$/) });
    expect(destinationImage()).toBe(before);
  });
});

// ─── VERM-272 round 3 (Kevin, 2026-12-20) ───────────────────────────────────

describe('one exclusive restore operation (correction A)', () => {
  it('holds one gate turn for the whole apply and its report: a write requested during it never lands in between', async () => {
    const { plan } = await prepared();
    const events: string[] = [];
    const writes: Array<Promise<unknown>> = [];
    // An ordinary write arrives from its own async context (an IPC handler), not from the restore's turn.
    const requestWrite = AsyncResource.bind((label: string) => writes.push(gate.run(() => void events.push(`write after ${label}`), 'none')));
    const out = await applyRestore(
      plan,
      deps({
        checkWritable: () => {
          // The lock check runs inside the turn, without taking the gate again.
          events.push(`lock check, in turn: ${gate.inside()}`);
        },
        beforeStep: (step) => {
          events.push(`${step}, in turn: ${gate.inside()}`);
          if (step === 'state' || step === 'runway' || step === 'file:app-config.json') requestWrite(step);
        },
      }),
      async (result) => {
        events.push(`report: ${result.ok}`);
      },
    );
    expect(out.ok).toBe(true);
    await settled();
    expect(writes).toHaveLength(3);
    expect(events).toEqual([
      'lock check, in turn: true',
      'state, in turn: true',
      'runway, in turn: true',
      'file:app-config.json, in turn: true',
      'file:active-workspace.json, in turn: true',
      'file:workspace-config.json, in turn: true',
      'file:field-identity.json, in turn: true',
      'report: true',
      // The three writes are held until the app exits.
    ]);
  });

  it('a write that lands before the turn starts is seen inside it, and refuses the restore with nothing changed', async () => {
    const { plan } = await prepared();
    let release!: () => void;
    let started!: () => void;
    const running = new Promise<void>((s) => (started = s));
    const busy = gate.exclusive(
      () =>
        new Promise<void>((r) => {
          release = r;
          started();
        }),
    );
    // Queued behind the busy turn, ahead of the restore.
    const write = gate.run(() => writeFileSync(join(dstDir, 'app-config.json'), JSON.stringify({ youtrackUrl: 'https://written-meanwhile.example' })), 'none');
    const restoring = applyRestore(plan, deps());
    await running;
    release();
    await busy;
    await write;
    const after = destinationImage();
    const out = await restoring;
    if (out.ok) throw new Error('expected a refusal');
    expect(out.reason).toMatch(/app-config\.json changed after the restore was confirmed/);
    expect(out).toMatchObject({ applied: [], notRolledBack: [], changed: false });
    expect(destinationImage()).toBe(after);
  });

  it('a timer or an unsaved edit found inside the turn refuses with nothing changed', async () => {
    const before = destinationImage();
    const { plan } = await prepared();
    const out = await applyRestore(plan, deps({ activityProblem: () => (gate.inside() ? 'A timer is running. Stop it (and log its time) before restoring.' : null) }));
    if (out.ok) throw new Error('expected a refusal');
    expect(out).toMatchObject({ applied: [], notRolledBack: [], changed: false });
    expect(describeRestoreFailure(out)).toMatchObject({ message: 'Nothing was restored.', detail: expect.stringMatching(/A timer is running.*Nothing was changed\./s) });
    expect(destinationImage()).toBe(before);
  });

  it('a recovery runs inside a gate turn only through withHeldGate; it is never nested otherwise', async () => {
    await expect(gate.exclusive(() => dstState.recovery.cancel())).rejects.toThrow(/cannot start from inside an application write/);
    await expect(gate.exclusive(() => dstState.withHeldGate(() => dstState.recovery.cancel()))).resolves.toBeUndefined();
    await expect(dstState.withHeldGate(() => dstState.recovery.cancel())).rejects.toThrow(/must hold the application write gate/);
    await expect(gate.exclusive(() => dstState.run(() => dstState.withHeldGate(() => dstState.recovery.cancel())))).rejects.toThrow(/cannot start from inside a state database write/);
  });
});

describe('a failure after a replacement already happened (correction B)', () => {
  it('replaceRunwayData says whether the live Runway data was replaced, and where the pre-import backup is', async () => {
    const snapshot = (await prepared()).plan.backup.paths['runway-metadata.sqlite'] as string;
    const runwayRows = () => (dstRunway.prepare('SELECT issue_id FROM runway_entry ORDER BY issue_id').all() as Array<{ issue_id: string }>).map((r) => r.issue_id);
    // Before the replacement transaction: unchanged.
    const early = await gate.exclusive(() => replaceRunwayInTurn(snapshot, { afterBackup: () => { throw new Error('stopped before replacing'); } })).catch((e: unknown) => e);
    expect(early).toBeInstanceOf(RunwayReplacementError);
    expect(early).toMatchObject({ replaced: 'no', kept: expect.stringMatching(/runway-backups/) });
    expect(runwayRows()).toEqual(['jira:DST-1']);
    // After COMMIT, before the import returns: replaced, and the backup is found.
    const late = await gate.exclusive(() => replaceRunwayInTurn(snapshot, { afterCommit: () => { throw new Error('stopped after commit'); } })).catch((e: unknown) => e);
    expect(late).toMatchObject({ replaced: 'yes', message: 'stopped after commit', kept: expect.stringMatching(/runway-backups/) });
    expect(runwayRows()).toEqual(['jira:SRC-1', 'jira:SRC-2', 'jira:SRC-3']);
    expect(existsSync((late as RunwayReplacementError).kept as string)).toBe(true);
  });

  it('a Runway import that fails after it committed is put back from its pre-import backup, verified, with the state database', async () => {
    const before = destinationImage();
    const { plan } = await prepared();
    let calls = 0;
    const out = await applyRestore(
      plan,
      deps({ replaceRunway: (p) => replaceRunwayInTurn(p, ++calls === 1 ? { afterCommit: () => { throw new Error('the verification read failed'); } } : undefined) }),
    );
    if (out.ok) throw new Error('expected a failure');
    expect(out.reason).toMatch(/Runway database: the verification read failed/);
    expect(out.applied).toEqual(['the state database', 'the Runway database']);
    expect(out.rolledBack).toEqual(['the state database', 'the Runway database']);
    expect(out).toMatchObject({ notRolledBack: [], changed: false });
    expect(out.kept).toEqual([expect.stringMatching(/^State database: /), expect.stringMatching(/^Runway data: .*runway-backups/)]);
    expect(describeRestoreFailure(out).message).toBe('The restore did not complete. What it had changed was put back.');
    expect(destinationImage()).toBe(before);
  });

  it('when that put-back fails too, it says the Runway data was not put back and where the copy is, never that nothing changed', async () => {
    const { plan } = await prepared();
    let calls = 0;
    const out = await applyRestore(
      plan,
      deps({
        replaceRunway: (p) =>
          ++calls === 1
            ? replaceRunwayInTurn(p, { afterCommit: () => { throw new Error('the verification read failed'); } })
            : Promise.reject(new RunwayReplacementError('the Runway database is busy', 'no', null, null)),
      }),
    );
    if (out.ok) throw new Error('expected a failure');
    expect(out.rolledBack).toEqual(['the state database']);
    expect(out.notRolledBack).toEqual([{ what: 'the Runway database', problem: expect.stringMatching(/busy; it still holds the backup's Runway data\. The earlier data is kept at .*runway-backups/) }]);
    expect(out.changed).toBe(true);
    const d = describeRestoreFailure(out);
    expect(d.message).toBe('The restore did not complete, and not everything could be put back.');
    expect(d.detail).not.toMatch(/Nothing was changed/);
    expect(d.detail).toMatch(/Runway data: .*runway-backups/);
  });

  it('a Runway failure whose result cannot be established is put back, not reported as unchanged', async () => {
    const { plan } = await prepared();
    let calls = 0;
    const real = deps().replaceRunway;
    const out = await applyRestore(
      plan,
      deps({
        // A plain error: whether the data was replaced is unknown, and no copy is named.
        replaceRunway: (p) => (++calls === 1 ? Promise.reject(new Error('the import stopped')) : real(p)),
      }),
    );
    if (out.ok) throw new Error('expected a failure');
    expect(out.applied).toEqual(['the state database', 'the Runway database']);
    expect(out.notRolledBack).toEqual([{ what: 'the Runway database', problem: 'no copy of the earlier Runway data was found to put back' }]);
    expect(out.changed).toBe(true);
  });

  it('a settings file replaced before its step failed is put back and verified, with everything before it', async () => {
    const before = destinationImage();
    const { plan } = await prepared();
    const out = await applyRestore(
      plan,
      deps({
        afterReplace: (step) => {
          if (step === 'file:app-config.json') throw new Error('the directory could not be flushed');
        },
      }),
    );
    if (out.ok) throw new Error('expected a failure');
    expect(out.reason).toMatch(/settings files: the directory could not be flushed/);
    expect(out.applied).toEqual(['the state database', 'the Runway database', 'app-config.json']);
    expect(out.rolledBack).toEqual(out.applied);
    expect(out).toMatchObject({ notRolledBack: [], changed: false });
    expect(out.kept.at(-1)).toMatch(/^Settings: .*app-config\.json\.pre-restore-/);
    expect(destinationImage()).toBe(before);
  });

  it('a settings file that cannot be put back is reported as not put back, with its kept copy', async () => {
    const { plan } = await prepared();
    const original = readFileSync(join(dstDir, 'app-config.json'));
    const out = await applyRestore(
      plan,
      deps({
        afterReplace: (step) => {
          if (step !== 'file:app-config.json') return;
          // Something now stands where the file was, so it cannot be written back.
          rmSync(join(dstDir, 'app-config.json'));
          mkdirSync(join(dstDir, 'app-config.json', 'blocker'), { recursive: true });
          throw new Error('the replacement could not be confirmed');
        },
      }),
    );
    if (out.ok) throw new Error('expected a failure');
    expect(out.rolledBack).toEqual(['the state database', 'the Runway database']);
    expect(out.notRolledBack).toEqual([{ what: 'app-config.json', problem: expect.stringMatching(/could not be put back .*The earlier copy is kept at .*app-config\.json\.pre-restore-/) }]);
    expect(out.changed).toBe(true);
    const copy = out.kept.at(-1)?.replace(/^Settings: /, '') as string;
    expect(readFileSync(copy)).toEqual(original);
    const d = describeRestoreFailure(out);
    expect(d.message).toBe('The restore did not complete, and not everything could be put back.');
    expect(d.detail).toMatch(/Not put back:\n• app-config\.json: /);
    expect(d.detail).not.toMatch(/Nothing was changed/);
    expect(d.detail).toMatch(/will restart/);
  });
});

describe('nothing changes the restored data before the restart (Kevin, 2026-12-21)', () => {
  // The ways the app writes what a restore replaces, asked for from their own
  // async context (an IPC handler, a timer), and which of them finished.
  function ordinaryWrites() {
    const done: string[] = [];
    const start = AsyncResource.bind(() => {
      void gate.run(() => dstRunway.prepare("UPDATE runway_entry SET why_now = 'stale'").run(), 'none').then(() => done.push('queued Runway write'));
      void gate.run(() => writeFileAtomic(join(dstDir, 'app-config.json'), '{"stale":1}'), 'none').then(() => done.push('queued settings write'));
      // These take no gate.
      void writeFileAtomic(join(dstDir, 'active-workspace.json'), '{"stale":1}').then(() => done.push('active workspace'));
      void writeFileAtomic(join(dstDir, 'workspace-config.json'), '{"stale":1}').then(() => done.push('layout'));
      void dstState.run(() => dstState.requireJournal('stale').exec("UPDATE operation SET kind = 'stale'")).then(() => done.push('state database'));
      try {
        createFieldIdentityStore(dstDir).write('youtrack:https://stale.example', { prototypeId: '1-2', name: 'stale' });
        done.push('field identity');
      } catch {
        /* refused; pinned again on a later read */
      }
    });
    return { done, start };
  }
  const ALL = ['active workspace', 'layout', 'queued Runway write', 'queued settings write', 'state database'];
  const stateRows = () => JSON.stringify(dstState.requireJournal('read').prepare('SELECT * FROM operation ORDER BY operation_id').all());
  const runwayRows = () => JSON.stringify(dstRunway.prepare('SELECT * FROM runway_entry ORDER BY issue_id').all());
  const image = () => destinationImage() + stateRows() + runwayRows();

  for (const when of ['during the apply', 'while the result is shown', 'after it returned'] as const) {
    it(`writes asked for ${when} never reach the restored data, and closing the databases does not wait for them`, async () => {
      const { plan } = await prepared();
      const w = ordinaryWrites();
      let restored = '';
      const out = await applyRestore(
        plan,
        deps({ beforeStep: (step) => { if (when === 'during the apply' && step === 'runway') w.start(); } }),
        async () => {
          restored = image();
          if (when === 'while the result is shown') w.start();
          await settled();
        },
      );
      expect(out.ok).toBe(true);
      if (when === 'after it returned') w.start();
      await settled();
      expect(w.done).toEqual([]);
      expect(image()).toBe(restored);
      expect(JSON.parse(readFileSync(join(dstDir, 'app-config.json'), 'utf8'))).toMatchObject({ youtrackUrl: 'https://source.example' });
      // What will-quit does: synchronous, with the writes still held.
      dstState.close();
      dstRunway.close();
      await settled();
      expect(w.done).toEqual([]);
    });
  }

  it('a failed restore that ends in a restart holds them too', async () => {
    const { plan } = await prepared();
    const w = ordinaryWrites();
    const out = await applyRestore(plan, deps({ replaceRunway: () => Promise.reject(new Error('the import stopped')) }), async () => w.start());
    expect(out).toMatchObject({ ok: false, changed: true });
    const after = image();
    await settled();
    expect(w.done).toEqual([]);
    expect(image()).toBe(after);
  });

  it('a failed restore that was put back lets them go ahead, once it has finished', async () => {
    const before = destinationImage();
    const { plan } = await prepared();
    const w = ordinaryWrites();
    const out = await applyRestore(
      plan,
      deps({
        beforeStep: (step) => {
          if (step === 'runway') w.start();
          if (step === 'file:workspace-config.json') throw new Error('disk full');
        },
      }),
      async () => {
        await settled();
        expect(w.done).toEqual([]);
        expect(destinationImage()).toBe(before);
      },
    );
    expect(out).toMatchObject({ ok: false, changed: false });
    await expect.poll(() => [...w.done].sort()).toEqual(ALL);
    expect(readFileSync(join(dstDir, 'active-workspace.json'), 'utf8')).toBe('{"stale":1}');
    // And the app keeps working: nothing is still held.
    await expect(gate.run(() => 'ran', 'none')).resolves.toBe('ran');
    await expect(dstState.run(() => 'ran')).resolves.toBe('ran');
  });

  it('a settings save already under way when the restore starts finishes first, and refuses it', async () => {
    const { plan } = await prepared();
    const save = writeFileAtomic(join(dstDir, 'active-workspace.json'), '{"activeWorkspaceId":"ws-late"}');
    const out = await applyRestore(plan, deps());
    await save;
    expect(out).toMatchObject({ ok: false, applied: [], changed: false, reason: expect.stringMatching(/active-workspace\.json changed after the restore was confirmed/) });
    expect(readFileSync(join(dstDir, 'active-workspace.json'), 'utf8')).toContain('ws-late');
  });
});
