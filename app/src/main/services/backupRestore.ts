// Restore…: put back Vermilian's local application state from a Backup… ZIP
// (VERM-272, rescoped VERM-270). A simple restore, not a recovery system: no
// selective restore, reconciliation or rebuilding.
//
// Three stages, each with its own guarantee:
//
//   1. openBackupArchive: validates the ZIP without changing anything. Only a
//      known manifest and the files it lists; every entry name a plain file
//      name (no directory part, no `..`, no absolute path), no links, no
//      directories, no duplicates, sizes bounded; every checksum and size as
//      the manifest records; both databases pass integrity_check, are
//      Vermilian's, and are not newer than this build; the settings files are
//      JSON; workspace-storage.json is readable and not for a newer build.
//      Valid files are extracted into a private staging directory.
//   2. prepareRestore: the existing guards, still without changing anything:
//      the storage minimum build never goes down and never above this build
//      (VERM-249), and the state database's own restore preview (VERM-175),
//      whose blockers (held or uncertain worklogs, newer data, a minimum build
//      it would lower) refuse the restore.
//   3. applyRestore, after the user confirms: the state database through the
//      VERM-175 restore path (it keeps a pre-recovery backup), the Runway
//      database through the snapshot import (it keeps its pre-import backup),
//      then the allowlisted files, each kept first as `<file>.pre-restore-…`
//      and replaced atomically. If a later step fails, the earlier ones are put
//      back from what they kept, so a failure leaves the data as it was.
//
// The restore never submits a worklog or writes to a tracker. No Electron
// import, so it runs under vitest; main/restoreAction.ts owns the dialogs.

import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unzipSync, type UnzipFileInfo } from 'fflate';
import {
  BACKUP_ENTRY_NAMES,
  BACKUP_FILES,
  BACKUP_MANIFEST_ENTRY,
  parseBackupManifest,
  type BackupEntryName,
  type BackupManifest,
  type BackupPlainFileName,
} from '../../shared/backupArchive';
import { DATA_BUILD, parseLocalStorageState } from '../../shared/storageActivation';
import { keepCopy, removeFile, writeFileAtomic } from './atomicFile';
import { RUNWAY_APPLICATION_ID, RUNWAY_SCHEMA_VERSION } from './runwayDb';
import { SCHEMA4_BASELINE_MINIMUM_BUILD, STATE_APPLICATION_ID, STATE_SCHEMA_VERSION } from './stateDb';
import type { RestoreConfirmation, RestorePreview, RestoreResult } from './stateRecovery';

/** Private working directory in the data directory, removed after every run. */
export const RESTORE_STAGING_DIRNAME = 'backup-restore-staging';

/** A backup ZIP larger than this is refused unread. */
export const BACKUP_ARCHIVE_MAX_BYTES = 1024 * 1024 * 1024;
/** No entry may expand beyond this, and all of them together no further than the archive limit. */
export const BACKUP_ENTRY_MAX_BYTES = 512 * 1024 * 1024;

/** The `kind` label kept copies of the replaced files get. */
export const PRE_RESTORE_LABEL = 'pre-restore';

export interface OpenedBackup {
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
export function entryProblem(info: Pick<UnzipFileInfo, 'name' | 'attrs' | 'originalSize'>): string | null {
  const n = info.name;
  if (n.length === 0 || n.includes('\0')) return 'an entry has no usable name';
  if (n.startsWith('/') || /^[A-Za-z]:/.test(n) || n.includes('\\') || n.split('/').includes('..')) return `the entry ${JSON.stringify(n)} points outside the backup`;
  if (n.includes('/')) return `the entry ${JSON.stringify(n)} is in a folder; a backup holds plain files only`;
  if (!ALLOWED.has(n)) return `the entry ${JSON.stringify(n)} is not part of a Vermilian backup`;
  const type = (info.attrs >>> 28) & 0xf;
  if (type === 0xa) return `the entry ${n} is a link`;
  if (type !== 0 && type !== 0x8) return `the entry ${n} is not a regular file`;
  if (info.attrs & 0x18) return `the entry ${n} is not a regular file`; // DOS directory or volume label
  if (info.originalSize > BACKUP_ENTRY_MAX_BYTES) return `the entry ${n} is too large`;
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

/** The storage file's minimum build, or why it cannot be used. `raw` null: no file (never migrated). */
export function storageMinimum(raw: string | null): { ok: true; minimum: number } | { ok: false; problem: string } {
  const local = parseLocalStorageState(raw);
  if (local.refusal === 'newer-build') return { ok: false, problem: `it needs a newer version of Vermilian (minimum build ${local.state.minimum_build}; this version is build ${DATA_BUILD})` };
  if (local.corrupt) return { ok: false, problem: 'it cannot be read' };
  if (local.state.mode === 'machine-local') {
    if (!local.state.minimum_build) return { ok: false, problem: 'it does not record a valid minimum build' };
    return { ok: true, minimum: local.state.minimum_build };
  }
  return { ok: true, minimum: SCHEMA4_BASELINE_MINIMUM_BUILD };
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

  const problems: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, {
      filter: (info) => {
        const p = entryProblem(info);
        if (p) problems.push(p);
        else if (seen.has(info.name)) problems.push(`the entry ${info.name} appears more than once`);
        total += info.originalSize;
        seen.add(info.name);
        return !p;
      },
    });
  } catch {
    return { ok: false, problem: 'The file is not a readable ZIP archive.' };
  }
  if (total > BACKUP_ARCHIVE_MAX_BYTES) problems.push('the backup expands beyond the size limit');
  if (problems.length > 0) return { ok: false, problem: `This is not a usable Vermilian backup: ${problems[0]}.` };

  const manifestBytes = entries[BACKUP_MANIFEST_ENTRY];
  if (!manifestBytes) return { ok: false, problem: 'This is not a Vermilian backup: it has no manifest.' };
  const manifest = parseBackupManifest(new TextDecoder().decode(manifestBytes));
  if (!manifest) return { ok: false, problem: 'This is not a Vermilian backup this version can read: its manifest is not recognised.' };

  for (const f of manifest.files) {
    const e = entries[f.name];
    if (!f.present) {
      if (e) return { ok: false, problem: `The backup holds ${f.name}, which its manifest records as absent.` };
      continue;
    }
    if (!e) return { ok: false, problem: `The backup is incomplete: ${f.name} is missing.` };
    if (e.length !== f.size || sha256(e) !== f.sha256) return { ok: false, problem: `The backup is damaged: ${f.name} does not match its checksum.` };
  }
  if (!manifest.files.some((f) => f.name === 'vermilian-state.sqlite' && f.present)) {
    return { ok: false, problem: 'The backup is incomplete: it holds no state database.' };
  }

  let dir: string | null = null;
  try {
    mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
    dir = mkdtempSync(join(stagingRoot, 'run-'));
    const paths: Partial<Record<BackupEntryName, string>> = {};
    for (const f of manifest.files) {
      if (!f.present) continue;
      const p = join(dir, f.name);
      writeFileSync(p, entries[f.name], { flag: 'wx', mode: 0o600 });
      paths[f.name] = p;
    }

    for (const f of manifest.files) {
      if (!f.present) continue;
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
    const storage = paths['workspace-storage.json'];
    const min = storageMinimum(storage ? readFileSync(storage, 'utf8') : null);
    if (!min.ok) throw new Error(`its workspace-storage.json: ${min.problem}`);
    return { ok: true, backup: { manifest, dir, paths } };
  } catch (err) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    return { ok: false, problem: `This backup cannot be restored: ${(err as Error).message}.` };
  }
}

// ─── Preparing and applying ──────────────────────────────────────────────────

/** The VERM-175 restore path, as the state store exposes it. */
export interface StateRestorePort {
  preview(path: string): Promise<RestorePreview>;
  apply(token: string, confirmation: RestoreConfirmation): Promise<RestoreResult>;
  cancel(): Promise<void>;
}

export interface RestoreDeps {
  dataDir: string;
  state: StateRestorePort;
  /**
   * Replaces the live Runway data with the snapshot at `path` through the
   * snapshot import, in the application write gate; resolves with the
   * automatic pre-import backup's path.
   */
  replaceRunway(path: string): Promise<string>;
  /** Runs `work` in one exclusive turn of the application write gate. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** Test seam: called before each step of the apply, by name. */
  beforeStep?(step: 'state' | 'runway' | `file:${BackupPlainFileName}`): void | Promise<void>;
}

export type FileChange = { name: BackupPlainFileName; action: 'replace' | 'create' | 'remove' | 'unchanged' };

export interface RestorePlan {
  backup: OpenedBackup;
  statePreview: RestorePreview;
  runway: 'replace' | 'keep';
  files: FileChange[];
}

function readLive(dataDir: string, name: string): Buffer | null {
  try {
    return readFileSync(join(dataDir, name));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Runs the restore's guards against this computer and previews the state
 * database restore. Changes nothing; a refusal leaves no pending preview.
 */
export async function prepareRestore(backup: OpenedBackup, deps: RestoreDeps): Promise<{ ok: true; plan: RestorePlan } | { ok: false; problem: string }> {
  let live: ReturnType<typeof storageMinimum>;
  try {
    const raw = readLive(deps.dataDir, 'workspace-storage.json');
    live = storageMinimum(raw === null ? null : raw.toString('utf8'));
  } catch (err) {
    return { ok: false, problem: `This computer's workspace-storage.json cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'}). Nothing was changed.` };
  }
  if (!live.ok) return { ok: false, problem: `This computer's workspace-storage.json: ${live.problem}. Nothing was changed.` };
  const storagePath = backup.paths['workspace-storage.json'];
  const fromBackup = storageMinimum(storagePath ? readFileSync(storagePath, 'utf8') : null);
  if (!fromBackup.ok) return { ok: false, problem: `The backup's workspace-storage.json: ${fromBackup.problem}. Nothing was changed.` };
  if (fromBackup.minimum < live.minimum) {
    return { ok: false, problem: `The backup requires minimum build ${fromBackup.minimum}, below this computer's ${live.minimum}; a restore never lowers it. Nothing was changed.` };
  }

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
  for (const name of BACKUP_FILES) {
    const current = readLive(deps.dataDir, name);
    const p = backup.paths[name];
    const wanted = p ? readFileSync(p) : null;
    const action = wanted === null ? (current === null ? 'unchanged' : 'remove') : current === null ? 'create' : current.equals(wanted) ? 'unchanged' : 'replace';
    files.push({ name, action });
  }
  return { ok: true, plan: { backup, statePreview: preview, runway: backup.paths['runway-metadata.sqlite'] ? 'replace' : 'keep', files } };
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
  message: string;
  /** False when putting back an earlier step also failed: the message says what is where. */
  rolledBack: boolean;
}

async function rollBackState(kept: RestoreResult['destinationKept'], state: StateRestorePort): Promise<void> {
  if (kept.kind !== 'pre-recovery-backup' || !kept.path) {
    throw new Error(kept.path ? `the earlier state database was preserved at ${kept.path}` : 'there was no earlier state database to put back');
  }
  const p = await state.preview(kept.path);
  if (p.blockers.length > 0) {
    await state.cancel().catch(() => undefined);
    throw new Error(`the earlier state database (${kept.path}) cannot be put back: ${p.blockers.join('; ')}`);
  }
  await state.apply(p.token, { sha256: p.backup.sha256, workspaceIds: p.workspaces.map((w) => w.id), acknowledgeCredentialProblems: true, acknowledgeQuarantine: true });
}

/**
 * Applies a confirmed plan. Resolves with what was kept, or with why it
 * failed; never throws. A failure at any step puts back what the earlier
 * steps changed, from the copies they kept.
 */
export async function applyRestore(plan: RestorePlan, deps: RestoreDeps): Promise<RestoreOutcome | RestoreFailure> {
  const undo: Array<{ what: string; run: () => Promise<void> }> = [];
  const fail = async (step: string, err: unknown): Promise<RestoreFailure> => {
    const reason = `The restore failed while restoring ${step}: ${(err as Error).message}`;
    const left: string[] = [];
    for (const u of undo.reverse()) {
      try {
        await u.run();
      } catch (e) {
        left.push(`${u.what}: ${(e as Error).message}`);
      }
    }
    if (left.length === 0) return { ok: false, message: `${reason}. Everything was put back as it was.`, rolledBack: true };
    return { ok: false, message: `${reason}. Not everything could be put back (${left.join('; ')}).`, rolledBack: false };
  };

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
    return { ok: false, message: `The restore did not start: ${(err as Error).message}. Nothing was changed.`, rolledBack: true };
  }
  undo.push({ what: 'the state database', run: () => rollBackState(stateResult.destinationKept, deps.state) });

  // 2. The Runway database, through the snapshot import.
  let runwayKept: string | null = null;
  if (plan.runway === 'replace') {
    try {
      await deps.beforeStep?.('runway');
      runwayKept = await deps.replaceRunway(plan.backup.paths['runway-metadata.sqlite'] as string);
    } catch (err) {
      return fail('the Runway database', err);
    }
    const kept = runwayKept;
    undo.push({ what: 'the Runway database', run: async () => void (await deps.replaceRunway(kept)) });
  }

  // 3. The allowlisted files: each kept, then replaced atomically, in one gate turn.
  const filesKept: string[] = [];
  try {
    await deps.exclusive(async () => {
      for (const change of plan.files) {
        if (change.action === 'unchanged') continue;
        await deps.beforeStep?.(`file:${change.name}`);
        const file = join(deps.dataDir, change.name);
        const before = readLive(deps.dataDir, change.name);
        if (before !== null) filesKept.push(await keepCopy(file, PRE_RESTORE_LABEL));
        undo.push({
          what: change.name,
          run: () => deps.exclusive(() => (before === null ? removeFile(file) : writeFileAtomic(file, before))),
        });
        if (change.action === 'remove') await removeFile(file);
        else await writeFileAtomic(file, readFileSync(plan.backup.paths[change.name] as string), { mode: 0o600 });
      }
    });
  } catch (err) {
    return fail('the settings files', err);
  }

  return { ok: true, stateKept: stateResult.destinationKept, runwayKept, filesKept, quarantined: stateResult.quarantined };
}

/** Removes the extracted files. Safe to call more than once. */
export function discardOpenedBackup(backup: OpenedBackup | null | undefined): void {
  if (backup) rmSync(backup.dir, { recursive: true, force: true });
}
