// Restore…: put back Vermilian's local application state from a Backup… ZIP
// (VERM-272, rescoped VERM-270). A simple restore, not a recovery system: no
// selective restore, reconciliation or rebuilding.
//
// Three stages, each with its own guarantee:
//
//   1. openBackupArchive: validates the ZIP without changing anything. From
//      the central directory alone, before anything is decompressed (VERM-272
//      corrections): no more entries than a backup can hold, every entry name
//      a plain known file name (no directory part, no `..`, no absolute path),
//      no duplicates even after Unicode and case normalization, no links or
//      directories, each declared size and their total within fixed limits.
//      Then the manifest alone is decompressed, the archive must hold exactly
//      the files it lists at the sizes it records, and each file is
//      decompressed with a hard stop at its declared size. Every checksum as
//      the manifest records; both databases pass integrity_check, are
//      Vermilian's, and are not newer than this build; the settings files are
//      JSON; workspace-storage.json is readable and not for a newer build.
//      Valid files are extracted into a private staging directory.
//   2. prepareRestore: the existing guards, still without changing anything:
//      the backup's workspace storage mode must be this computer's (a restore
//      never moves a computer between legacy, per-workspace and machine-local
//      storage; ADR-0015, VERM-249), no unfinished operation may hold a
//      workspace lock (VERM-247 gate), and the state database's own restore
//      preview (VERM-175), whose blockers (held or uncertain worklogs, newer
//      data, a minimum build it would lower) refuse the restore. It records
//      what this computer's files are, so the apply can tell they changed.
//   3. applyRestore, after the user confirms, in ONE exclusive turn of the
//      application write gate (VERM-272 round 3): no ordinary write runs
//      between the steps, the put-back or the report. Inside the turn,
//      everything the confirmation described is checked again (a timer or an
//      unsaved edit, the backup file, the extracted copy, this computer's
//      files, the workspace locks); any change refuses with nothing changed.
//      Then the state database through the VERM-175 restore path (it keeps a
//      pre-recovery backup and checks its own preview is still current; it
//      enters only the state store's queue, StateStore.withHeldGate), the
//      Runway database through the snapshot import (it keeps its pre-import
//      backup), then the allowlisted files, each checked unchanged, kept first
//      as `<file>.pre-restore-…` and replaced atomically. workspace-storage.json,
//      the storage marker, is never written. If a step fails, including after
//      its replacement already happened, what was changed is put back from
//      what was kept and verified, and the result states exactly what was
//      applied, what was put back, what could not be (or could not be
//      verified), and where the kept copies are.
//      Some writers take no gate, so the turn also holds the settings files
//      (atomicFile.holdFiles) and the state store's queue (holdOthers). When
//      the app must restart, none of it is ever released: a queued or
//      background write from before the restore is dropped with the process.
//
// The restore never submits a worklog or writes to a tracker. No Electron
// import, so it runs under vitest; main/restoreAction.ts owns the dialogs.

import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BACKUP_ENTRY_NAMES,
  BACKUP_FILES,
  BACKUP_MANIFEST_ENTRY,
  parseBackupManifest,
  type BackupEntryName,
  type BackupManifest,
  type BackupPlainFileName,
} from '../../shared/backupArchive';
import { DATA_BUILD, parseLocalStorageState, type WorkspaceStorageMode } from '../../shared/storageActivation';
import { holdFiles, keepCopy, removeFile, writeFileAtomic, type FileHold } from './atomicFile';
import { ZipFormatError, inflateZipEntry, readZipDirectory, zipNameKey, type ZipEntry } from './backupZip';
import { RUNWAY_APPLICATION_ID, RUNWAY_SCHEMA_VERSION } from './runwayDb';
import {
  RunwayImportError,
  discardStagedSnapshot,
  importRunwaySnapshot,
  runwayFingerprint,
  stageRunwaySnapshot,
  type ImportRunwaySnapshotOptions,
  type RunwayImportHooks,
  type StagedRunwaySnapshot,
} from './runwayImport';
import { SCHEMA4_BASELINE_MINIMUM_BUILD, STATE_APPLICATION_ID, STATE_SCHEMA_VERSION } from './stateDb';
import { StateRecoveryError, type RestoreConfirmation, type RestorePreview, type RestoreResult } from './stateRecovery';

/** Private working directory in the data directory, removed after every run. */
export const RESTORE_STAGING_DIRNAME = 'backup-restore-staging';

/** A backup ZIP larger than this is refused unread. */
export const BACKUP_ARCHIVE_MAX_BYTES = 1024 * 1024 * 1024;
/** No entry may declare more than this uncompressed. */
export const BACKUP_ENTRY_MAX_BYTES = 512 * 1024 * 1024;
/** All entries together may declare no more than this uncompressed. */
export const BACKUP_EXPANDED_MAX_BYTES = 1024 * 1024 * 1024;
/** The manifest may declare no more than this. */
export const BACKUP_MANIFEST_MAX_BYTES = 1024 * 1024;
/** The most entries a backup can hold: the manifest and every file it may list. */
export const BACKUP_MAX_ENTRIES = 1 + BACKUP_ENTRY_NAMES.length;

/**
 * The storage marker: checked, never written by a restore. Only activation
 * and the migration move a computer between storage modes (ADR-0015).
 */
export const STORAGE_FILE = 'workspace-storage.json';
/** The settings files a restore may write: every backed-up file but the storage marker. */
export const RESTORED_FILES: readonly BackupPlainFileName[] = BACKUP_FILES.filter((f) => f !== STORAGE_FILE);

/** The `kind` label kept copies of the replaced files get. */
export const PRE_RESTORE_LABEL = 'pre-restore';

export interface OpenedBackup {
  /** The ZIP that was checked, and its SHA-256 then: the apply checks it again. */
  archivePath: string;
  archiveSha256: string;
  manifest: BackupManifest;
  /** The private staging directory holding the extracted files. */
  dir: string;
  /** Extracted path of each file the backup holds. */
  paths: Partial<Record<BackupEntryName, string>>;
}

export type OpenResult = { ok: true; backup: OpenedBackup } | { ok: false; problem: string };

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const ALLOWED = new Set<string>([BACKUP_MANIFEST_ENTRY, ...BACKUP_ENTRY_NAMES]);

/** Why an entry may not be extracted, or null. Names only, never content. */
export function entryProblem(info: Pick<ZipEntry, 'name' | 'attrs' | 'size'>): string | null {
  const n = info.name;
  if (n.length === 0 || n.includes('\0')) return 'an entry has no usable name';
  if (n.startsWith('/') || /^[A-Za-z]:/.test(n) || n.includes('\\') || n.split('/').includes('..')) return `the entry ${JSON.stringify(n)} points outside the backup`;
  if (n.includes('/')) return `the entry ${JSON.stringify(n)} is in a folder; a backup holds plain files only`;
  if (!ALLOWED.has(n)) return `the entry ${JSON.stringify(n)} is not part of a Vermilian backup`;
  const type = (info.attrs >>> 28) & 0xf;
  if (type === 0xa) return `the entry ${n} is a link`;
  if (type !== 0 && type !== 0x8) return `the entry ${n} is not a regular file`;
  if (info.attrs & 0x18) return `the entry ${n} is not a regular file`; // DOS directory or volume label
  if (info.size > (n === BACKUP_MANIFEST_ENTRY ? BACKUP_MANIFEST_MAX_BYTES : BACKUP_ENTRY_MAX_BYTES)) return `the entry ${n} is too large`;
  return null;
}

function databaseProblem(name: string, path: string, applicationId: number, currentVersion: number, manifestVersion: number): string | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const integrity = (db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>).map((r) => r.integrity_check);
    if (integrity.length !== 1 || integrity[0] !== 'ok') return `${name} failed its integrity check`;
    const appId = Number((db.prepare('PRAGMA application_id').get() as { application_id: number }).application_id);
    if (appId !== applicationId) return `${name} is not a Vermilian database`;
    const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (version > currentVersion) return `${name} was written by a newer version of Vermilian (schema ${version}; this version reads up to ${currentVersion})`;
    if (version !== manifestVersion) return `${name} does not match the manifest`;
    return null;
  } catch (err) {
    return `${name} cannot be read as a database (${(err as Error).message})`;
  } finally {
    db?.close();
  }
}

/** The storage file's mode and minimum build, or why it cannot be used. `raw` null: no file (never migrated, legacy). */
export function storageSetting(raw: string | null): { ok: true; mode: WorkspaceStorageMode; minimum: number } | { ok: false; problem: string } {
  const local = parseLocalStorageState(raw);
  if (local.refusal === 'newer-build') return { ok: false, problem: `it needs a newer version of Vermilian (minimum build ${local.state.minimum_build}; this version is build ${DATA_BUILD})` };
  if (local.corrupt) return { ok: false, problem: 'it cannot be read' };
  if (local.state.mode === 'machine-local') {
    if (!local.state.minimum_build) return { ok: false, problem: 'it does not record a valid minimum build' };
    return { ok: true, mode: 'machine-local', minimum: local.state.minimum_build };
  }
  return { ok: true, mode: local.state.mode, minimum: SCHEMA4_BASELINE_MINIMUM_BUILD };
}

/**
 * Validates the backup at `zipPath` and extracts it into a new private
 * directory under `stagingRoot`. Changes nothing else. On failure nothing is
 * left in staging.
 */
export function openBackupArchive(zipPath: string, stagingRoot: string): OpenResult {
  let bytes: Buffer;
  try {
    const st = lstatSync(zipPath);
    if (!st.isFile()) return { ok: false, problem: 'The chosen item is not a file.' };
    if (st.size > BACKUP_ARCHIVE_MAX_BYTES) return { ok: false, problem: 'The file is too large to be a Vermilian backup.' };
    bytes = readFileSync(zipPath);
  } catch (err) {
    return { ok: false, problem: `The file cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'}).` };
  }
  const unusable = (why: string): OpenResult => ({ ok: false, problem: `This is not a usable Vermilian backup: ${why}.` });

  // 1. The central directory alone: nothing is decompressed until it passes.
  let listed: ZipEntry[];
  try {
    listed = readZipDirectory(bytes, BACKUP_MAX_ENTRIES);
  } catch (err) {
    if (err instanceof ZipFormatError) return unusable(err.message);
    return { ok: false, problem: 'The file is not a readable ZIP archive.' };
  }
  const byKey = new Map<string, ZipEntry>();
  let declared = 0;
  for (const e of listed) {
    const key = zipNameKey(e.name);
    if (byKey.has(key)) return unusable(`the entry ${JSON.stringify(e.name)} appears more than once`);
    byKey.set(key, e);
    const p = entryProblem(e);
    if (p) return unusable(p);
    declared += e.size;
  }
  if (declared > BACKUP_EXPANDED_MAX_BYTES) return unusable('it would expand beyond the size limit');

  // 2. The manifest, then the directory checked against it, still before any file is decompressed.
  const manifestEntry = listed.find((e) => e.name === BACKUP_MANIFEST_ENTRY);
  if (!manifestEntry) return { ok: false, problem: 'This is not a Vermilian backup: it has no manifest.' };
  let manifest: BackupManifest | null;
  try {
    manifest = parseBackupManifest(new TextDecoder().decode(inflateZipEntry(bytes, manifestEntry)));
  } catch (err) {
    return unusable(err instanceof ZipFormatError ? err.message : 'its manifest cannot be read');
  }
  if (!manifest) return { ok: false, problem: 'This is not a Vermilian backup this version can read: its manifest is not recognised.' };
  const present = manifest.files.filter((f) => f.present);
  for (const e of listed) {
    if (e === manifestEntry) continue;
    const f = manifest.files.find((m) => m.name === e.name);
    if (!f || !f.present) return { ok: false, problem: `The backup holds ${e.name}, which its manifest records as absent.` };
    if (e.size !== f.size) return { ok: false, problem: `The backup is damaged: ${f.name} is not the size its manifest records.` };
  }
  for (const f of present) {
    if (!listed.some((e) => e.name === f.name)) return { ok: false, problem: `The backup is incomplete: ${f.name} is missing.` };
  }
  if (listed.length !== present.length + 1) return unusable('it holds entries its manifest does not list');
  if (!present.some((f) => f.name === 'vermilian-state.sqlite')) {
    return { ok: false, problem: 'The backup is incomplete: it holds no state database.' };
  }

  // 3. Each file decompressed on its own (stopped at its declared size), checked and staged.
  let dir: string | null = null;
  try {
    mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
    dir = mkdtempSync(join(stagingRoot, 'run-'));
    const paths: Partial<Record<BackupEntryName, string>> = {};
    for (const f of present) {
      const entry = listed.find((e) => e.name === f.name) as ZipEntry;
      let data: Buffer;
      try {
        data = inflateZipEntry(bytes, entry);
      } catch (err) {
        throw new Error(err instanceof ZipFormatError ? err.message : `${f.name} cannot be decompressed`, { cause: err });
      }
      if (data.length !== f.size || sha256(data) !== f.sha256) throw new DamagedError(`The backup is damaged: ${f.name} does not match its checksum.`);
      const p = join(dir, f.name);
      writeFileSync(p, data, { flag: 'wx', mode: 0o600 });
      paths[f.name] = p;
    }

    for (const f of present) {
      const p = paths[f.name] as string;
      if (f.type === 'database') {
        const problem = f.name === 'vermilian-state.sqlite'
          ? databaseProblem(f.name, p, STATE_APPLICATION_ID, STATE_SCHEMA_VERSION, f.schemaVersion)
          : databaseProblem(f.name, p, RUNWAY_APPLICATION_ID, RUNWAY_SCHEMA_VERSION, f.schemaVersion);
        if (problem) throw new Error(problem);
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(p, 'utf8'));
      } catch {
        throw new Error(`${f.name} is not valid JSON`);
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${f.name} does not hold settings`);
    }
    const storage = paths[STORAGE_FILE];
    const setting = storageSetting(storage ? readFileSync(storage, 'utf8') : null);
    if (!setting.ok) throw new Error(`its ${STORAGE_FILE}: ${setting.problem}`);
    if (setting.mode !== manifest.storageMode) throw new Error(`its ${STORAGE_FILE} (${setting.mode}) does not match its manifest (${manifest.storageMode})`);
    return { ok: true, backup: { archivePath: zipPath, archiveSha256: sha256(bytes), manifest, dir, paths } };
  } catch (err) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (err instanceof DamagedError) return { ok: false, problem: err.message };
    return { ok: false, problem: `This backup cannot be restored: ${(err as Error).message}.` };
  }
}

class DamagedError extends Error {}

// ─── Preparing and applying ──────────────────────────────────────────────────

/** The VERM-175 restore path, as the state store exposes it. */
export interface StateRestorePort {
  preview(path: string): Promise<RestorePreview>;
  apply(token: string, confirmation: RestoreConfirmation): Promise<RestoreResult>;
  cancel(): Promise<void>;
}

/** A Runway replacement that completed and verified. */
export interface RunwayReplaced {
  /** The automatic pre-import backup of the Runway data that was replaced. */
  kept: string;
  /** Fingerprint of the live Runway data before, and after, the replacement. */
  before: string;
  after: string;
}

/**
 * A Runway replacement that did not complete. `replaced` is what the live
 * data was found to be afterwards: 'no' (still as before), 'yes' (already the
 * new data) or 'unknown' (neither could be established).
 */
export class RunwayReplacementError extends Error {
  constructor(
    message: string,
    readonly replaced: 'no' | 'yes' | 'unknown',
    /** The pre-import backup, when one was written. */
    readonly kept: string | null,
    /** Fingerprint of the live Runway data before the replacement, when it could be read. */
    readonly before: string | null,
  ) {
    super(message);
    this.name = 'RunwayReplacementError';
  }
}

export interface RestoreDeps {
  dataDir: string;
  /**
   * The state store's restore path. Called inside the restore's gate turn
   * during the apply, where it must not take the gate again (StateStore
   * withHeldGate); outside it while preparing.
   */
  state: StateRestorePort;
  /**
   * Replaces the live Runway data with the snapshot at `path` through the
   * snapshot import (replaceRunwayData). Called only inside the restore's
   * gate turn, so it takes no gate itself. Rejects with a
   * RunwayReplacementError saying what the live data is afterwards.
   */
  replaceRunway(path: string): Promise<RunwayReplaced>;
  /**
   * Runs `work` in one exclusive turn of the application write gate: the
   * whole apply, any put-back and the report, so no ordinary write runs
   * between the steps.
   */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Makes every state database operation but the restore's own wait, until the
   * returned function is called (StateStore.holdOthers). Called inside the turn.
   */
  holdState(): () => void;
  /**
   * Rejects (or throws), with a message to show, unless every workspace can
   * be shown to be unlocked: no unfinished coordinated operation or
   * migration holds a lock, and the lock state can be read (the gate's own
   * check, fail closed). Inside the restore's turn it checks without taking
   * the gate again.
   */
  checkWritable(): void | Promise<void>;
  /**
   * Why the restore may not go ahead now (a timer running, an edit not
   * saved), or null. Asked again inside the restore's gate turn.
   */
  activityProblem?(): string | null;
  /** Test seam: called before each step of the apply, by name. */
  beforeStep?(step: 'state' | 'runway' | `file:${BackupPlainFileName}`): void | Promise<void>;
  /** Test seam: called after a settings file is replaced, before its step returns. */
  afterReplace?(step: `file:${BackupPlainFileName}`): void | Promise<void>;
}

export type FileChange = { name: BackupPlainFileName; action: 'replace' | 'create' | 'remove' | 'unchanged' };

export interface RestorePlan {
  backup: OpenedBackup;
  statePreview: RestorePreview;
  runway: 'replace' | 'keep';
  /** The settings files the restore writes (never the storage marker). */
  files: FileChange[];
  /** This computer's workspace storage mode, which the backup matches and the restore keeps. */
  storageMode: WorkspaceStorageMode;
  /** SHA-256 of each of this computer's backed-up files when the plan was made (null: absent). */
  live: Record<BackupPlainFileName, string | null>;
}

function readLive(dataDir: string, name: string): Buffer | null {
  try {
    return readFileSync(join(dataDir, name));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

const fingerprint = (b: Buffer | null): string | null => (b === null ? null : sha256(b));

/** A file's fingerprint now (null: absent), or undefined when it cannot be read. */
function fingerprintNow(dataDir: string, name: string): string | null | undefined {
  try {
    return fingerprint(readLive(dataDir, name));
  } catch {
    return undefined;
  }
}

const MODE_NAMES: Record<WorkspaceStorageMode, string> = {
  legacy: 'legacy (YouTrack configuration article)',
  'per-workspace': 'per-workspace (YouTrack workspace articles)',
  'machine-local': 'on this computer (machine-local)',
};

async function writableProblem(deps: RestoreDeps): Promise<string | null> {
  try {
    await deps.checkWritable();
    return null;
  } catch (err) {
    return (err as Error).message.replace(/\s*Nothing was changed\.?\s*$/, '').replace(/\.\s*$/, '');
  }
}

/**
 * Runs the restore's guards against this computer and previews the state
 * database restore. Changes nothing; a refusal leaves no pending preview.
 */
export async function prepareRestore(backup: OpenedBackup, deps: RestoreDeps): Promise<{ ok: true; plan: RestorePlan } | { ok: false; problem: string }> {
  const live = {} as Record<BackupPlainFileName, string | null>;
  let liveSetting: ReturnType<typeof storageSetting>;
  try {
    for (const name of BACKUP_FILES) live[name] = fingerprint(readLive(deps.dataDir, name));
    const raw = readLive(deps.dataDir, STORAGE_FILE);
    liveSetting = storageSetting(raw === null ? null : raw.toString('utf8'));
  } catch (err) {
    return { ok: false, problem: `This computer's settings files cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'}). Nothing was changed.` };
  }
  if (!liveSetting.ok) return { ok: false, problem: `This computer's ${STORAGE_FILE}: ${liveSetting.problem}. Nothing was changed.` };
  const storagePath = backup.paths[STORAGE_FILE];
  const fromBackup = storageSetting(storagePath ? readFileSync(storagePath, 'utf8') : null);
  if (!fromBackup.ok) return { ok: false, problem: `The backup's ${STORAGE_FILE}: ${fromBackup.problem}. Nothing was changed.` };

  // A restore never moves this computer between storage modes (ADR-0015): only
  // activation and the migration do, with their own guards and recovery.
  if (fromBackup.mode !== liveSetting.mode) {
    return {
      ok: false,
      problem:
        `The backup's workspace storage is ${MODE_NAMES[fromBackup.mode]}, but this computer's is ${MODE_NAMES[liveSetting.mode]}. ` +
        'A restore never changes how a computer stores its workspaces; only activation or the migration to this computer does that. Nothing was changed.',
    };
  }
  // The marker is kept, so its minimum build stays; the backup's data must not need a higher one.
  if (fromBackup.minimum > liveSetting.minimum) {
    return { ok: false, problem: `The backup requires minimum build ${fromBackup.minimum}, above this computer's ${liveSetting.minimum}; a restore never changes the storage setting. Nothing was changed.` };
  }
  const locked = await writableProblem(deps);
  if (locked) return { ok: false, problem: `The restore cannot go ahead: ${locked}. Nothing was changed.` };

  let preview: RestorePreview;
  try {
    preview = await deps.state.preview(backup.paths['vermilian-state.sqlite'] as string);
  } catch (err) {
    return { ok: false, problem: `${(err as Error).message.replace(/\.\s*$/, '')}. Nothing was changed.` };
  }
  if (preview.blockers.length > 0) {
    await deps.state.cancel().catch(() => undefined);
    return { ok: false, problem: `The restore cannot go ahead: ${preview.blockers.join('; ')}. Nothing was changed.` };
  }

  const files: FileChange[] = [];
  for (const name of RESTORED_FILES) {
    const current = live[name];
    const p = backup.paths[name];
    const wanted = p ? sha256(readFileSync(p)) : null;
    const action = wanted === null ? (current === null ? 'unchanged' : 'remove') : current === null ? 'create' : current === wanted ? 'unchanged' : 'replace';
    files.push({ name, action });
  }
  return {
    ok: true,
    plan: { backup, statePreview: preview, runway: backup.paths['runway-metadata.sqlite'] ? 'replace' : 'keep', files, storageMode: liveSetting.mode, live },
  };
}

/**
 * Whether anything the confirmation described has changed since the plan was
 * made: the backup file, its extracted copy, this computer's settings files
 * (the storage marker included) and the workspace locks. A message, or null.
 * (The state database's restore path checks its own preview, VERM-175.)
 */
export async function staleProblem(plan: RestorePlan, deps: RestoreDeps): Promise<string | null> {
  try {
    const st = lstatSync(plan.backup.archivePath);
    if (!st.isFile() || sha256(readFileSync(plan.backup.archivePath)) !== plan.backup.archiveSha256) return 'The backup file changed after it was checked';
  } catch {
    return 'The backup file is no longer where it was when it was checked';
  }
  for (const f of plan.backup.manifest.files) {
    if (!f.present) continue;
    try {
      if (sha256(readFileSync(plan.backup.paths[f.name] as string)) !== f.sha256) return 'The extracted copy of the backup changed after it was checked';
    } catch {
      return 'The extracted copy of the backup is no longer complete';
    }
  }
  for (const name of BACKUP_FILES) {
    const now = fingerprintNow(deps.dataDir, name);
    if (now === undefined) return `This computer's ${name} cannot be read`;
    if (now !== plan.live[name]) return `This computer's ${name} changed after the restore was confirmed`;
  }
  return writableProblem(deps);
}

/**
 * Replaces the live Runway data with the snapshot at `snapshotPath` through
 * the existing snapshot import (stage, automatic pre-import backup,
 * transactional replacement, verification). The caller holds the
 * application write gate. On failure it establishes what the live data is
 * now, from its fingerprint: unchanged, already the snapshot's, or neither,
 * and which pre-import backup was written; a failure after the replacement
 * committed is never reported as unchanged. Removing the staged copy
 * afterwards is cleanup and never fails a replacement that completed.
 */
export async function replaceRunwayData(
  live: DatabaseSync,
  snapshotPath: string,
  opts: { stagingDir: string; backupDir: string; pruneBackups?: ImportRunwaySnapshotOptions['pruneBackups']; hooks?: RunwayImportHooks },
): Promise<RunwayReplaced> {
  let before: string | null;
  try {
    before = runwayFingerprint(live);
  } catch {
    before = null;
  }
  const backupsBefore = backupNames(opts.backupDir);
  let staged: StagedRunwaySnapshot;
  try {
    staged = stageRunwaySnapshot(snapshotPath, opts.stagingDir);
  } catch (err) {
    throw new RunwayReplacementError(`the snapshot could not be prepared (${(err as Error).message})`, 'no', null, before);
  }
  try {
    const result = await importRunwaySnapshot(live, staged, { backupDir: opts.backupDir, pruneBackups: opts.pruneBackups, hooks: opts.hooks });
    let after: string;
    try {
      after = runwayFingerprint(live);
    } catch (err) {
      throw new RunwayReplacementError(`the Runway data could not be read back after the replacement (${(err as Error).message})`, 'unknown', result.backupPath, before);
    }
    return { kept: result.backupPath, before: before ?? after, after };
  } catch (err) {
    if (err instanceof RunwayReplacementError) throw err;
    // What the live data is now decides what the failure means.
    let now: string | null;
    try {
      now = runwayFingerprint(live);
    } catch {
      now = null;
    }
    const replaced = now !== null && before !== null && now === before ? 'no' : now !== null && now === staged.fingerprint ? 'yes' : 'unknown';
    const kept = err instanceof RunwayImportError && err.backupPath ? err.backupPath : newBackup(opts.backupDir, backupsBefore);
    throw new RunwayReplacementError((err as Error).message, replaced, kept, before);
  } finally {
    try {
      discardStagedSnapshot(staged);
    } catch {
      // The staging directory is removed when the restore ends.
    }
  }
}

function backupNames(dir: string): Set<string> {
  try {
    return new Set(readdirSync(dir));
  } catch {
    return new Set();
  }
}

/** The one file that appeared in `dir` since `before` was listed (the pre-import backup), or null. */
function newBackup(dir: string, before: Set<string>): string | null {
  const added = [...backupNames(dir)].filter((n) => !before.has(n) && /\.sqlite$/.test(n));
  return added.length === 1 ? join(dir, added[0]) : null;
}

export interface RestoreOutcome {
  ok: true;
  /** The state database there before, kept by the restore path. */
  stateKept: RestoreResult['destinationKept'];
  /** The Runway data there before (automatic pre-import backup), when the Runway was replaced. */
  runwayKept: string | null;
  /** Each settings file there before, kept beside it. */
  filesKept: string[];
  quarantined: string[];
}

export interface RestoreFailure {
  ok: false;
  /** Why it stopped. */
  reason: string;
  /** What the restore had changed (or may have changed) before it stopped, in order. */
  applied: string[];
  /** Of those, what was put back as it was, and verified. */
  rolledBack: string[];
  /** What could not be put back, or not verified as put back (or may have changed), and why. */
  notRolledBack: Array<{ what: string; problem: string }>;
  /** Copies of the data that was there before, kept by the steps that ran. */
  kept: string[];
  /** True when anything on disk may differ from before: the app restarts to read it. */
  changed: boolean;
}

/** The headline and the detail a failure is reported with. Never claims more than happened. */
export function describeRestoreFailure(f: RestoreFailure): { message: string; detail: string } {
  const lines = [f.reason.replace(/\.?\s*$/, '.')];
  let message: string;
  if (f.applied.length === 0 && f.notRolledBack.length === 0) {
    message = 'Nothing was restored.';
    lines.push('Nothing was changed.');
  } else if (f.notRolledBack.length === 0) {
    message = 'The restore did not complete. What it had changed was put back.';
    lines.push(`Restored before it stopped, then put back as it was: ${f.rolledBack.join(', ')}.`);
  } else {
    message = 'The restore did not complete, and not everything could be put back.';
    if (f.rolledBack.length) lines.push(`Put back as it was: ${f.rolledBack.join(', ')}.`);
    lines.push(`Not put back:\n${f.notRolledBack.map((n) => `• ${n.what}: ${n.problem}`).join('\n')}`);
  }
  if (f.kept.length) lines.push(`Copies of the data that was there before the restore:\n${f.kept.join('\n')}`);
  if (f.changed) lines.push('Vermilian will restart so that it reads what is now on disk.');
  return { message, detail: lines.join('\n\n') };
}

async function rollBackState(kept: RestoreResult['destinationKept'], state: StateRestorePort): Promise<void> {
  if (kept.kind !== 'pre-recovery-backup' || !kept.path) {
    throw new Error(kept.path ? `the earlier state database was preserved at ${kept.path}, not as a backup that can be restored automatically` : 'there was no earlier state database to put back');
  }
  const p = await state.preview(kept.path);
  if (p.blockers.length > 0) {
    await state.cancel().catch(() => undefined);
    throw new Error(`the earlier state database (${kept.path}) cannot be put back: ${p.blockers.join('; ')}`);
  }
  await state.apply(p.token, { sha256: p.backup.sha256, workspaceIds: p.workspaces.map((w) => w.id), acknowledgeCredentialProblems: true, acknowledgeQuarantine: true });
}

/** Puts the earlier Runway data back from its pre-import backup, through the same import, and verifies it. */
async function rollBackRunway(kept: string | null, before: string | null, deps: RestoreDeps): Promise<void> {
  if (!kept) throw new Error('no copy of the earlier Runway data was found to put back');
  let r: RunwayReplaced;
  try {
    r = await deps.replaceRunway(kept);
  } catch (err) {
    const state = err instanceof RunwayReplacementError && err.replaced === 'no' ? 'it still holds the backup\'s Runway data' : 'what it holds now could not be established';
    throw new Error(`${(err as Error).message}; ${state}. The earlier data is kept at ${kept}`, { cause: err });
  }
  if (before !== null && r.after !== before) throw new Error(`it was put back from ${kept}, but it does not match the Runway data from before the restore`);
}

/** Puts a settings file back as it was (or removes it, if there was none), then reads it back to verify. */
async function rollBackFile(dataDir: string, name: string, before: Buffer | null, copy: string | null, hold: FileHold): Promise<void> {
  const file = join(dataDir, name);
  const where = copy ? ` The earlier copy is kept at ${copy}` : '';
  try {
    if (before === null) await removeFile(file, hold);
    else await writeFileAtomic(file, before, { hold });
  } catch (err) {
    throw new Error(`it could not be put back (${(err as Error).message}).${where}`, { cause: err });
  }
  const now = fingerprintNow(dataDir, name);
  if (now === undefined || now !== fingerprint(before)) throw new Error(`it could not be verified as put back.${where}`);
}

/**
 * Applies a confirmed plan in one exclusive turn of the application write
 * gate: the re-checks, every step, any put-back and `settle` (the report)
 * run with no ordinary write in between. Resolves with what was kept, or
 * with exactly what happened; never throws. Anything the confirmation
 * described that changed since refuses before a step runs. A failure at any
 * step, including one after a replacement had already happened, puts back
 * what the steps changed from the copies they kept, and verifies it.
 *
 * When the app must restart (needsRestart), the turn and the holds on the
 * files and the state database are never released: the caller must exit.
 */
export async function applyRestore(
  plan: RestorePlan,
  deps: RestoreDeps,
  settle?: (result: RestoreOutcome | RestoreFailure) => Promise<void>,
): Promise<RestoreOutcome | RestoreFailure> {
  return new Promise((resolve) => {
    void deps
      .exclusive(async () => {
        const releases: Array<() => void> = [];
        let result: RestoreOutcome | RestoreFailure;
        let applying = false;
        try {
          // Not every writer takes the gate, so the files and the state
          // database's queue are held as well, before anything is checked.
          const files = holdFiles(BACKUP_FILES.map((name) => join(deps.dataDir, name)));
          releases.push(files.release);
          releases.push(deps.holdState());
          await files.drained;
          applying = true;
          result = await applyInTurn(plan, deps, files);
        } catch (err) {
          // applyInTurn reports its failures; this is for one it did not foresee.
          result = applying ? stoppedUnexpectedly(err) : couldNotStart(err);
        }
        if (settle) await settle(result).catch(() => undefined);
        if (needsRestart(result)) {
          // Never let go: what was queued or saved meanwhile comes from before
          // the restore, and is dropped when the app exits.
          resolve(result);
          await new Promise<never>(() => undefined);
        }
        for (const release of releases) release();
        resolve(result);
      })
      .catch((err: unknown) => resolve(couldNotStart(err)));
  });
}

/** Whether the app must restart: what is on disk is no longer what is in memory. */
export const needsRestart = (r: RestoreOutcome | RestoreFailure): boolean => r.ok || r.changed;

const couldNotStart = (err: unknown): RestoreFailure => ({
  ok: false, reason: `The restore could not start: ${(err as Error).message}`, applied: [], rolledBack: [], notRolledBack: [], kept: [], changed: false,
});

const stoppedUnexpectedly = (err: unknown): RestoreFailure => ({
  ok: false,
  reason: `The restore stopped unexpectedly: ${(err as Error).message}`,
  applied: [],
  rolledBack: [],
  notRolledBack: [{ what: 'this computer\'s Vermilian data', problem: 'what the restore changed could not be established' }],
  kept: [],
  changed: true,
});

async function applyInTurn(plan: RestorePlan, deps: RestoreDeps, hold: FileHold): Promise<RestoreOutcome | RestoreFailure> {
  const applied: string[] = [];
  const kept: string[] = [];
  const undo: Array<{ what: string; run: () => Promise<void> }> = [];
  const failure = (reason: string, extra: Partial<RestoreFailure> = {}): RestoreFailure => {
    const notRolledBack = extra.notRolledBack ?? [];
    return { ok: false, reason, applied, rolledBack: extra.rolledBack ?? [], notRolledBack, kept, changed: notRolledBack.length > 0 };
  };
  const fail = async (step: string, err: unknown): Promise<RestoreFailure> => {
    const rolledBack: string[] = [];
    const notRolledBack: RestoreFailure['notRolledBack'] = [];
    for (const u of [...undo].reverse()) {
      try {
        await u.run();
        rolledBack.push(u.what);
      } catch (e) {
        notRolledBack.push({ what: u.what, problem: (e as Error).message });
      }
    }
    return failure(`The restore failed while restoring ${step}: ${(err as Error).message}`, { rolledBack: rolledBack.reverse(), notRolledBack: notRolledBack.reverse() });
  };

  // 0. Inside the turn: nothing the confirmation described may have changed since.
  const busy = deps.activityProblem?.() ?? null;
  const stale = busy ? null : await staleProblem(plan, deps);
  if (busy || stale) {
    await deps.state.cancel().catch(() => undefined);
    return failure(busy ? busy.replace(/\.?\s*$/, '') : `${stale}. Choose Restore… again to check the backup afresh`);
  }

  // 1. The state database, through the VERM-175 restore path.
  let stateResult: RestoreResult;
  try {
    await deps.beforeStep?.('state');
    const p = plan.statePreview;
    stateResult = await deps.state.apply(p.token, {
      sha256: p.backup.sha256,
      workspaceIds: p.workspaces.map((w) => w.id),
      // The confirmation the user gave listed these.
      acknowledgeCredentialProblems: true,
      acknowledgeQuarantine: true,
    });
  } catch (err) {
    await deps.state.cancel().catch(() => undefined);
    const message = (err as Error).message;
    // Only these two say the live database may already have been replaced (stateRecovery finish()).
    if (err instanceof StateRecoveryError && (err.code === 'replacement-failed' || err.code === 'reopen-failed')) {
      return failure(`The state database step failed: ${message}`, {
        notRolledBack: [{ what: 'the state database', problem: 'it may already have been replaced; it was not put back automatically (see the state database recovery steps in the RUNBOOK)' }],
      });
    }
    return failure(`The state database could not be restored: ${message}`);
  }
  applied.push('the state database');
  if (stateResult.destinationKept.path) kept.push(`State database: ${stateResult.destinationKept.path}`);
  undo.push({ what: 'the state database', run: () => rollBackState(stateResult.destinationKept, deps.state) });

  // 2. The Runway database, through the snapshot import.
  let runwayKept: string | null = null;
  if (plan.runway === 'replace') {
    try {
      await deps.beforeStep?.('runway');
      const r = await deps.replaceRunway(plan.backup.paths['runway-metadata.sqlite'] as string);
      runwayKept = r.kept;
      kept.push(`Runway data: ${r.kept}`);
      applied.push('the Runway database');
      undo.push({ what: 'the Runway database', run: () => rollBackRunway(r.kept, r.before, deps) });
    } catch (err) {
      const e = err instanceof RunwayReplacementError ? err : null;
      if (e?.kept) kept.push(`Runway data: ${e.kept}`);
      // A failure after the replacement committed, or one whose result is unknown, is put back too.
      if (e?.replaced !== 'no') {
        applied.push('the Runway database');
        undo.push({ what: 'the Runway database', run: () => rollBackRunway(e?.kept ?? null, e?.before ?? null, deps) });
      }
      return fail('the Runway database', err);
    }
  }

  // 3. The settings files: each checked unchanged, kept, then replaced atomically.
  const filesKept: string[] = [];
  try {
    for (const change of plan.files) {
      if (change.action === 'unchanged') continue;
      await deps.beforeStep?.(`file:${change.name}`);
      const file = join(deps.dataDir, change.name);
      const before = readLive(deps.dataDir, change.name);
      if (fingerprint(before) !== plan.live[change.name]) throw new Error(`${change.name} on this computer changed while the restore ran`);
      let copy: string | null = null;
      if (before !== null) {
        copy = await keepCopy(file, PRE_RESTORE_LABEL);
        filesKept.push(copy);
        kept.push(`Settings: ${copy}`);
      }
      const putBack = { what: change.name, run: () => rollBackFile(deps.dataDir, change.name, before, copy, hold) };
      try {
        if (change.action === 'remove') await removeFile(file, hold);
        else await writeFileAtomic(file, readFileSync(plan.backup.paths[change.name] as string), { mode: 0o600, hold });
        await deps.afterReplace?.(`file:${change.name}`);
      } catch (err) {
        // The replacement may have happened before the failure: unless the
        // file is provably as it was, it counts as changed and is put back.
        if (fingerprintNow(deps.dataDir, change.name) !== fingerprint(before)) {
          applied.push(change.name);
          undo.push(putBack);
        }
        throw err;
      }
      applied.push(change.name);
      undo.push(putBack);
    }
  } catch (err) {
    return fail('the settings files', err);
  }

  return { ok: true, stateKept: stateResult.destinationKept, runwayKept, filesKept, quarantined: stateResult.quarantined };
}

/** Removes the extracted files. Safe to call more than once. */
export function discardOpenedBackup(backup: OpenedBackup | null | undefined): void {
  if (backup) rmSync(backup.dir, { recursive: true, force: true });
}
