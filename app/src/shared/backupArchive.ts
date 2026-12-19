// The Backup… ZIP (VERM-270, VERM-271): what it holds and how its manifest
// reads. Pure TypeScript, shared by the writer (main/services/backupArchive.ts)
// and the restore that validates it (VERM-272).
//
// A backup is a plain ZIP, readable by any standard unzip, holding:
//   manifest.json               what the archive is and every file's SHA-256
//   vermilian-state.sqlite      the state database, as a verified copy
//   runway-metadata.sqlite      the Runway database, as a Runway snapshot
//   app-config.json …           the settings and workspace files on a fixed allowlist
//
// Nothing else is ever written into it. In particular, credential secrets are
// never included: no safeStorage blobs (`credentials/`), tokens or secret
// files. Settings keep only the names of credential references and the
// commands and paths that resolve them, as they always have.

import type { WorkspaceStorageMode } from './storageActivation';

export const BACKUP_ARCHIVE_KIND = 'vermilian-backup';
export const BACKUP_ARCHIVE_FORMAT = 1;
export const BACKUP_MANIFEST_ENTRY = 'manifest.json';

/** The databases, each captured with SQLite's online backup API, never copied raw. */
export const BACKUP_DATABASES = ['vermilian-state.sqlite', 'runway-metadata.sqlite'] as const;
export type BackupDatabaseName = (typeof BACKUP_DATABASES)[number];

/**
 * The settings, preference and workspace files, copied as they are. A fixed
 * allowlist: a file not named here is never in a backup.
 */
export const BACKUP_FILES = [
  'app-config.json',
  'workspace-storage.json',
  'active-workspace.json',
  'workspace-config.json',
  'field-identity.json',
] as const;
export type BackupPlainFileName = (typeof BACKUP_FILES)[number];

export type BackupEntryName = BackupDatabaseName | BackupPlainFileName;

/** Every name a backup may hold besides its manifest. */
export const BACKUP_ENTRY_NAMES: readonly BackupEntryName[] = [...BACKUP_DATABASES, ...BACKUP_FILES];

/**
 * What a backup leaves out on purpose, stated in its manifest so a reader of
 * the archive knows without reading the code.
 */
export const BACKUP_EXCLUSIONS = [
  'Credential secrets: tokens, API keys and the encrypted credential store are never included.',
  'Timer recovery files and worklogs still to be logged: they are never restored onto another start.',
  'Automatic database backups, recovery copies, caches, locks and logs.',
] as const;

/** Stated in the manifest and the success message while workspaces are still read from YouTrack. */
export const TRACKER_CONFIGURATION_NOTE =
  'Workspace configuration held in YouTrack (the _vermilian-config and workspace articles) is not in this backup. ' +
  'It stays in YouTrack.';

/**
 * Shown when a backup is saved and before a restore, and in the README and
 * RUNBOOK (Kevin, 2026-12-19): the archive is a plain ZIP.
 */
export const BACKUP_UNENCRYPTED_WARNING =
  'Backups are not encrypted. A backup can contain sensitive configuration: the commands and file paths set up to fetch ' +
  'credentials, tracker addresses, and workspace and Runway data. The secrets themselves (tokens and keys) are never in it. ' +
  'Keep backup files somewhere private, as you would other personal files.';

export type BackupFileEntry =
  | { name: BackupDatabaseName; type: 'database'; present: true; size: number; sha256: string; schemaVersion: number }
  | { name: BackupPlainFileName; type: 'file'; present: true; size: number; sha256: string }
  | { name: BackupEntryName; type: 'database' | 'file'; present: false };

export interface BackupManifest {
  kind: typeof BACKUP_ARCHIVE_KIND;
  format: typeof BACKUP_ARCHIVE_FORMAT;
  /** ISO 8601, UTC. */
  createdAt: string;
  /** The Vermilian version that wrote it. */
  appVersion: string;
  /** The writer's DATA_BUILD (shared/storageActivation.ts). */
  dataBuild: number;
  platform: string;
  /** Where workspace configuration was read from on the computer that wrote it. */
  storageMode: WorkspaceStorageMode;
  /** The installation that wrote it, or null when it could not be read. */
  installationId: string | null;
  /** True when workspace configuration held in YouTrack is not in the archive. */
  trackerConfigurationExcluded: boolean;
  notes: string[];
  exclusions: string[];
  /** One entry for every database and allowlisted file, present or not, in BACKUP_ENTRY_NAMES order. */
  files: BackupFileEntry[];
}

/** `vermilian-backup-YYYYMMDD-HHMMSS.zip`, in local time. */
export function backupArchiveFileName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `vermilian-backup-${stamp}.zip`;
}

const SHA256 = /^[0-9a-f]{64}$/;
const STORAGE_MODES: readonly WorkspaceStorageMode[] = ['legacy', 'per-workspace', 'machine-local'];

function isEntry(v: unknown): v is BackupFileEntry {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Record<string, unknown>;
  const isDb = (BACKUP_DATABASES as readonly unknown[]).includes(e.name);
  const isFile = (BACKUP_FILES as readonly unknown[]).includes(e.name);
  if (!isDb && !isFile) return false;
  if (e.type !== (isDb ? 'database' : 'file')) return false;
  if (e.present === false) return Object.keys(e).length === 3;
  if (e.present !== true) return false;
  if (typeof e.size !== 'number' || !Number.isSafeInteger(e.size) || e.size < 0) return false;
  if (typeof e.sha256 !== 'string' || !SHA256.test(e.sha256)) return false;
  if (isDb && (typeof e.schemaVersion !== 'number' || !Number.isSafeInteger(e.schemaVersion) || e.schemaVersion < 0)) return false;
  return true;
}

/**
 * The manifest, when `text` is exactly a format-1 Vermilian backup manifest
 * listing every database and allowlisted file once, in order; otherwise null.
 */
export function parseBackupManifest(text: string): BackupManifest | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const m = v as Record<string, unknown>;
  if (m.kind !== BACKUP_ARCHIVE_KIND || m.format !== BACKUP_ARCHIVE_FORMAT) return null;
  if (typeof m.createdAt !== 'string' || Number.isNaN(Date.parse(m.createdAt))) return null;
  if (typeof m.appVersion !== 'string' || typeof m.platform !== 'string') return null;
  if (typeof m.dataBuild !== 'number' || !Number.isSafeInteger(m.dataBuild) || m.dataBuild < 1) return null;
  if (!STORAGE_MODES.includes(m.storageMode as WorkspaceStorageMode)) return null;
  if (m.installationId !== null && typeof m.installationId !== 'string') return null;
  if (typeof m.trackerConfigurationExcluded !== 'boolean') return null;
  if (!Array.isArray(m.notes) || !m.notes.every((n) => typeof n === 'string')) return null;
  if (!Array.isArray(m.exclusions) || !m.exclusions.every((n) => typeof n === 'string')) return null;
  if (!Array.isArray(m.files) || m.files.length !== BACKUP_ENTRY_NAMES.length) return null;
  for (let i = 0; i < BACKUP_ENTRY_NAMES.length; i++) {
    const e = m.files[i];
    if (!isEntry(e) || e.name !== BACKUP_ENTRY_NAMES[i]) return null;
  }
  return v as BackupManifest;
}
