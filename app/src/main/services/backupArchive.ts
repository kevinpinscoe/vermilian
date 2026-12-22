// Backup…: Vermilian's local application state in one portable ZIP (VERM-271,
// rescoped VERM-270). A simple backup, not a disaster-recovery system: no
// scheduling, rotation or incremental copies.
//
// What goes in is fixed (shared/backupArchive.ts): the two SQLite databases,
// the settings and workspace files on an allowlist, and a manifest with every
// file's SHA-256. The encrypted credential store and separate secret files
// never do; the settings files may hold secrets embedded in credential-source
// commands (BACKUP_CREDENTIAL_WARNING).
//
// How each part is captured, reusing what already exists:
//   - the state database: SQLite's online backup API from the open connection
//     (writeVerifiedBackup), made self-contained (no -wal), recorded inside as
//     a backup (backup_meta, so the VERM-175 restore path accepts it), then
//     verified: integrity_check and the journal read-back the automatic state
//     backups use (verifyReadBack);
//   - the Runway database: the Runway snapshot export (VERM-50), which is the
//     format the snapshot import restores;
//   - the allowlisted files: read as they are; a missing one is recorded as
//     absent.
// The caller runs this inside one turn of the application write gate, so no
// local write lands between the copies.
//
// Publication never exposes a partial ZIP and never damages an existing file:
// the archive is written to a private temporary file beside the destination,
// flushed, read back and checked entry by entry against the manifest, and only
// then renamed over the chosen name (the Save dialog has already asked about
// replacing it). On any failure the temporary files are removed and the
// destination is left exactly as it was.
//
// No Electron import, so it runs under vitest; main/backupAction.ts owns the
// menu, the dialogs and the messages.

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import {
  BACKUP_ARCHIVE_FORMAT,
  BACKUP_ARCHIVE_KIND,
  BACKUP_DATABASES,
  BACKUP_ENTRY_NAMES,
  BACKUP_EXCLUSIONS,
  BACKUP_FILES,
  BACKUP_MANIFEST_ENTRY,
  TRACKER_CONFIGURATION_NOTE,
  type BackupDatabaseName,
  type BackupFileEntry,
  type BackupManifest,
} from '../../shared/backupArchive';
import { DATA_BUILD, type WorkspaceStorageMode } from '../../shared/storageActivation';
import { verifyReadBack } from './stateBackup';
import { directorySyncSupported, fsyncDirectory } from './stateFiles';
import { checkIntegrity, writeVerifiedBackup } from './sqliteStore';
import { exportRunwaySnapshot } from './runwaySnapshot';

/** The `backup_meta.kind` recorded inside the state database copy. */
export const ZIP_BACKUP_KIND = 'zip-backup';

/** Private working directory in the data directory, removed after every run. */
export const BACKUP_STAGING_DIRNAME = 'backup-staging';

export interface BackupSources {
  /** The open state database connection; null when this computer has none. */
  state: DatabaseSync | null;
  /** The open Runway database connection; null when this computer has none. */
  runway: DatabaseSync | null;
}

export interface CreateBackupInput {
  dataDir: string;
  /** Absolute path the user chose. */
  destination: string;
  sources: BackupSources;
  appVersion: string;
  storageMode: WorkspaceStorageMode;
  now?: () => Date;
  platform?: NodeJS.Platform;
  /** Recorded in the Runway snapshot (default: this host's name). */
  computerName?: string;
  /** Test seam: runs after the temporary ZIP is verified, before it is renamed into place. */
  beforePublish?: (tmpFile: string) => void;
}

export type CreateBackupResult =
  | { ok: true; path: string; manifest: BackupManifest; bytes: number }
  | { ok: false; message: string };

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readPlainFile(path: string): Buffer | null {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (!st.isFile()) throw new Error(`${basename(path)} is not a regular file`);
  return readFileSync(path);
}

/** The state database copy: online backup, self-contained, recorded as a backup, verified. */
async function copyStateDatabase(live: DatabaseSync, dest: string, takenAt: string): Promise<number> {
  let schemaVersion = 0;
  await writeVerifiedBackup(live, dest, {
    verify: (path) => {
      const copy = new DatabaseSync(path);
      try {
        copy.exec('PRAGMA journal_mode = DELETE');
        const inst = copy.prepare('SELECT installation_id FROM installation WHERE singleton = 1').get() as { installation_id: string } | undefined;
        copy
          .prepare('INSERT OR REPLACE INTO backup_meta (singleton, kind, taken_at, installation_id, operation_id) VALUES (1, ?, ?, ?, NULL)')
          .run(ZIP_BACKUP_KIND, takenAt, inst?.installation_id ?? 'unknown');
      } finally {
        copy.close();
      }
      const check = new DatabaseSync(path, { readOnly: true });
      try {
        const integrity = checkIntegrity(check, 'full');
        if (!integrity.ok) throw new Error(`integrity_check failed: ${integrity.messages.slice(0, 3).join('; ')}`);
        verifyReadBack(check, live);
        schemaVersion = Number((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      } finally {
        check.close();
      }
    },
  });
  return schemaVersion;
}

function installationIdOf(stateCopy: string): string | null {
  const db = new DatabaseSync(stateCopy, { readOnly: true });
  try {
    const row = db.prepare('SELECT installation_id FROM installation WHERE singleton = 1').get() as { installation_id: string } | undefined;
    return row?.installation_id ?? null;
  } finally {
    db.close();
  }
}

/** Every entry of `zip` checked against the manifest that built it; throws on the first difference. */
export function verifyArchiveBytes(zip: Uint8Array, manifest: BackupManifest, manifestBytes: Uint8Array): void {
  const entries = unzipSync(zip);
  const expected = new Set<string>([BACKUP_MANIFEST_ENTRY, ...manifest.files.filter((f) => f.present).map((f) => f.name)]);
  const names = Object.keys(entries);
  for (const n of names) if (!expected.has(n)) throw new Error(`the archive holds an unexpected entry ${n}`);
  for (const n of expected) if (!entries[n]) throw new Error(`the archive is missing ${n}`);
  if (sha256(entries[BACKUP_MANIFEST_ENTRY]) !== sha256(manifestBytes)) throw new Error('the manifest did not read back exactly');
  for (const f of manifest.files) {
    if (!f.present) continue;
    const bytes = entries[f.name];
    if (bytes.length !== f.size || sha256(bytes) !== f.sha256) throw new Error(`${f.name} did not read back exactly`);
  }
}

function writePrivateFile(path: string, data: Uint8Array): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off, data.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes the backup ZIP to `input.destination`. Resolves with what was
 * written, or with the reason nothing was; never throws. On failure no
 * partial file is left and an existing destination is untouched.
 */
export async function createBackupArchive(input: CreateBackupInput): Promise<CreateBackupResult> {
  const now = (input.now ?? (() => new Date()))();
  const platform = input.platform ?? process.platform;
  const dest = input.destination;
  if (typeof dest !== 'string' || !isAbsolute(dest) || basename(dest) === '') {
    return { ok: false, message: 'Choose a file to save the backup to.' };
  }

  const stagingRoot = join(input.dataDir, BACKUP_STAGING_DIRNAME);
  let tmp: string | null = null;
  try {
    // A run that crashed leaves its staging behind; nothing in it was ever published.
    rmSync(stagingRoot, { recursive: true, force: true });
    mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
    const staging = mkdtempSync(join(stagingRoot, 'run-'));

    const takenAt = now.toISOString();
    const files: BackupFileEntry[] = [];
    const content: Zippable = {};
    let installationId: string | null = null;

    for (const name of BACKUP_DATABASES) {
      const live: DatabaseSync | null = name === 'vermilian-state.sqlite' ? input.sources.state : input.sources.runway;
      if (!live) {
        files.push({ name, type: 'database', present: false });
        continue;
      }
      const copy = join(staging, name);
      let schemaVersion: number;
      try {
        if (name === 'vermilian-state.sqlite') {
          schemaVersion = await copyStateDatabase(live, copy, takenAt);
          installationId = installationIdOf(copy);
        } else {
          schemaVersion = (await exportRunwaySnapshot(live, copy, { now: () => now, computerName: input.computerName })).schemaVersion;
        }
      } catch (err) {
        throw new Error(`${name} could not be copied: ${errorText(err)}`, { cause: err });
      }
      const bytes = readFileSync(copy);
      files.push({ name: name as BackupDatabaseName, type: 'database', present: true, size: bytes.length, sha256: sha256(bytes), schemaVersion });
      content[name] = bytes;
    }

    for (const name of BACKUP_FILES) {
      const bytes = readPlainFile(join(input.dataDir, name));
      if (!bytes) {
        files.push({ name, type: 'file', present: false });
        continue;
      }
      files.push({ name, type: 'file', present: true, size: bytes.length, sha256: sha256(bytes) });
      content[name] = bytes;
    }

    // In BACKUP_ENTRY_NAMES order, which the manifest parser requires.
    files.sort((a, b) => BACKUP_ENTRY_NAMES.indexOf(a.name) - BACKUP_ENTRY_NAMES.indexOf(b.name));
    const trackerConfigurationExcluded = input.storageMode !== 'machine-local';
    const manifest: BackupManifest = {
      kind: BACKUP_ARCHIVE_KIND,
      format: BACKUP_ARCHIVE_FORMAT,
      createdAt: takenAt,
      appVersion: input.appVersion,
      dataBuild: DATA_BUILD,
      platform,
      storageMode: input.storageMode,
      installationId,
      trackerConfigurationExcluded,
      notes: trackerConfigurationExcluded ? [TRACKER_CONFIGURATION_NOTE] : [],
      exclusions: [...BACKUP_EXCLUSIONS],
      files,
    };
    const manifestBytes = strToU8(`${JSON.stringify(manifest, null, 2)}\n`);
    const zip = zipSync({ [BACKUP_MANIFEST_ENTRY]: manifestBytes, ...content }, { level: 6, mtime: now });

    tmp = join(dirname(dest), `.${basename(dest)}.${process.pid}-${randomBytes(6).toString('hex')}.partial`);
    writePrivateFile(tmp, zip);
    verifyArchiveBytes(readFileSync(tmp), manifest, manifestBytes);
    input.beforePublish?.(tmp);
    renameSync(tmp, dest);
    tmp = null;
    // Best effort: the file is complete under its name; some destinations
    // (network shares, removable media) cannot flush a directory.
    if (directorySyncSupported(platform)) {
      try {
        fsyncDirectory(dirname(dest));
      } catch {
        /* the rename stands */
      }
    }
    return { ok: true, path: dest, manifest, bytes: zip.length };
  } catch (err) {
    return { ok: false, message: `The backup was not saved: ${errorText(err)}` };
  } finally {
    if (tmp && existsSync(tmp)) rmSync(tmp, { force: true });
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}
