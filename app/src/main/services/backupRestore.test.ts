// Restore… (VERM-272): archive validation and every refusal, the existing
// guards, the round trip into a second installation through the real state
// store and Runway import, and the put-back when a later step fails.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BACKUP_FILES, BACKUP_MANIFEST_ENTRY, type BackupManifest } from '../../shared/backupArchive';
import { MACHINE_LOCAL_STORAGE_STATE_SCHEMA } from '../../shared/storageActivation';
import { ApplicationWriteGate } from './applicationWriteGate';
import { createBackupArchive } from './backupArchive';
import {
  PRE_RESTORE_LABEL,
  RESTORE_STAGING_DIRNAME,
  applyRestore,
  entryProblem,
  openBackupArchive,
  prepareRestore,
  type RestoreDeps,
} from './backupRestore';
import { importRunwaySnapshot, stageRunwaySnapshot, discardStagedSnapshot } from './runwayImport';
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

async function makeBackup(): Promise<void> {
  srcDir = tempDataDir();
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
    storageMode: 'per-workspace',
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

function deps(extra: Partial<RestoreDeps> = {}): RestoreDeps {
  return {
    dataDir: dstDir,
    state: {
      preview: (p) => dstState.recovery.preview(p),
      apply: (t, c) => dstState.recovery.apply(t, c),
      cancel: () => dstState.recovery.cancel(),
    },
    replaceRunway: async (snapshot) => {
      const staged = stageRunwaySnapshot(snapshot, join(stagingRoot, 'runway'));
      try {
        return (await gate.exclusive(() => importRunwaySnapshot(dstRunway, staged, { backupDir: join(dstDir, 'runway-backups') }))).backupPath;
      } finally {
        discardStagedSnapshot(staged);
      }
    },
    exclusive: (work) => gate.exclusive(work),
    ...extra,
  };
}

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
    await expectRefusedUnchanged(junk, /not a readable ZIP|no manifest/);
    const cut = join(outDir, 'cut.zip');
    const raw = readFileSync(zipPath);
    writeFileSync(cut, raw.subarray(0, Math.floor(raw.length / 2)));
    await expectRefusedUnchanged(cut, /not a readable ZIP|no manifest/);
  });

  it('refuses a missing file', async () => {
    await expectRefusedUnchanged(rezip((e) => void delete e['runway-metadata.sqlite'], true), /incomplete: runway-metadata\.sqlite is missing/);
  });

  it('refuses a checksum mismatch', async () => {
    await expectRefusedUnchanged(rezip((e) => void (e['app-config.json'] = strToU8('{"youtrackUrl":"https://evil.example"}')), true), /app-config\.json does not match its checksum/);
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
    expect(entryProblem({ name: 'app-config.json', attrs: 0, originalSize: 1 })).toBeNull();
    expect(entryProblem({ name: 'app-config.json', attrs: 0o100644 * 65536, originalSize: 1 })).toBeNull();
    expect(entryProblem({ name: 'app-config.json', attrs: 0o40755 * 65536, originalSize: 1 })).toMatch(/not a regular file/);
    expect(entryProblem({ name: 'app-config.json', attrs: 0x10, originalSize: 1 })).toMatch(/not a regular file/);
    expect(entryProblem({ name: 'C:evil', attrs: 0, originalSize: 1 })).toMatch(/outside/);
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
      { name: 'workspace-storage.json', action: 'unchanged' },
      { name: 'active-workspace.json', action: 'create' },
      { name: 'workspace-config.json', action: 'create' },
      { name: 'field-identity.json', action: 'remove' },
    ]);
    const before = { app: readFileSync(join(dstDir, 'app-config.json')), field: readFileSync(join(dstDir, 'field-identity.json')) };

    const out = await applyRestore(prepared.plan, deps());
    if (!out.ok) throw new Error(out.message);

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

  it('a failure in a later step puts everything back', async () => {
    const before = destinationImage();
    const o = openBackupArchive(zipPath, stagingRoot);
    if (!o.ok) throw new Error(o.problem);
    const prepared = await prepareRestore(o.backup, deps());
    if (!prepared.ok) throw new Error(prepared.problem);
    const out = await applyRestore(
      prepared.plan,
      deps({
        beforeStep: (step) => {
          if (step === 'file:workspace-config.json') throw new Error('disk full');
        },
      }),
    );
    expect(out).toMatchObject({ ok: false, rolledBack: true, message: expect.stringMatching(/settings files: disk full\. Everything was put back/) });
    expect(destinationImage()).toBe(before);
    expect(dstState.status().state).toBe('ready');
  });

  it('a Runway failure puts the state database back', async () => {
    const before = destinationImage();
    const o = openBackupArchive(zipPath, stagingRoot);
    if (!o.ok) throw new Error(o.problem);
    const prepared = await prepareRestore(o.backup, deps());
    if (!prepared.ok) throw new Error(prepared.problem);
    const out = await applyRestore(prepared.plan, deps({ replaceRunway: () => Promise.reject(new Error('the Runway database is busy')) }));
    expect(out).toMatchObject({ ok: false, rolledBack: true });
    expect(destinationImage()).toBe(before);
  });

  it('a refused state restore changes nothing', async () => {
    const before = destinationImage();
    const o = openBackupArchive(zipPath, stagingRoot);
    if (!o.ok) throw new Error(o.problem);
    const prepared = await prepareRestore(o.backup, deps());
    if (!prepared.ok) throw new Error(prepared.problem);
    // The confirmation no longer matches the preview.
    const plan = { ...prepared.plan, statePreview: { ...prepared.plan.statePreview, backup: { ...prepared.plan.statePreview.backup, sha256: 'f'.repeat(64) } } };
    const out = await applyRestore(plan, deps());
    expect(out).toMatchObject({ ok: false, rolledBack: true, message: expect.stringMatching(/did not start: .*Nothing was changed/) });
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
