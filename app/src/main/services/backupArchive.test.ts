// Backup… ZIP (VERM-271): the file list, the manifest, the database copies,
// secret exclusion, and that a failure or a cancel leaves nothing behind and
// never damages an existing file.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BACKUP_CREDENTIAL_WARNING,
  BACKUP_ENTRY_NAMES,
  BACKUP_MANIFEST_ENTRY,
  TRACKER_CONFIGURATION_NOTE,
  backupArchiveFileName,
  parseBackupManifest,
} from '../../shared/backupArchive';
import { BACKUP_STAGING_DIRNAME, ZIP_BACKUP_KIND, createBackupArchive, type CreateBackupInput } from './backupArchive';
import { openRunwayDb, RUNWAY_DB_FILENAME } from './runwayDb';
import { openStateDb } from './stateDb';
import { verifyStateBackup } from './stateRecovery';
import { inspectRunwaySnapshot } from './runwayImport';
import { seedOperation, tempDataDir } from './stateTestFixtures';

// Synthetic secrets: never real credentials. Each is placed where a real one
// would live; none may appear anywhere in the archive.
const SECRET_SAFESTORAGE = 'SYNTHETIC-SAFESTORAGE-SECRET-7f3a91';
const SECRET_PLAINTEXT_LEGACY = 'SYNTHETIC-LEGACY-PLAINTEXT-SECRET-c41e';
const SECRET_TOKEN_FILE = 'SYNTHETIC-TOKEN-FILE-SECRET-0b9d22';
const SECRET_COMMAND_OUTPUT = 'SYNTHETIC-COMMAND-OUTPUT-SECRET-5e6f';
const SECRETS = [SECRET_SAFESTORAGE, SECRET_PLAINTEXT_LEGACY, SECRET_TOKEN_FILE, SECRET_COMMAND_OUTPUT];

let dataDir: string;
let outDir: string;
let secretDir: string;
let stateDb: DatabaseSync;
let runwayDb: DatabaseSync;
let installationId: string;

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function seedDataDir(): void {
  const r = openStateDb(dataDir);
  if (r.kind !== 'ready') throw new Error('state database not ready');
  stateDb = r.db;
  installationId = r.installationId;
  seedOperation(stateDb, { id: 'op-completed', installationId, status: 'completed' });

  runwayDb = openRunwayDb(join(dataDir, RUNWAY_DB_FILENAME));
  runwayDb
    .prepare("INSERT INTO runway_entry (workspace_id, issue_id, focus, focus_rank, why_now, deferred, updated_at) VALUES ('ws-1', 'jira:DEMO-1', 1, 1, 'Due Friday', 0, '2026-12-19T10:00:00Z')")
    .run();

  // Credential references in settings: a command and a file that resolve a
  // secret. The references stay; what they resolve to never enters the archive.
  writeFileSync(join(secretDir, 'token'), SECRET_TOKEN_FILE);
  writeFileSync(join(secretDir, 'cmd-secret'), SECRET_COMMAND_OUTPUT);
  writeFileSync(
    join(dataDir, 'app-config.json'),
    JSON.stringify({
      youtrackUrl: 'https://tracker.example',
      youtrackTokenCommand: `cat ${join(secretDir, 'cmd-secret')}`,
      youtrackTokenFile: join(secretDir, 'token'),
      theme: 'dark',
    }),
  );
  writeFileSync(join(dataDir, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: 'ws-1' }));
  writeFileSync(join(dataDir, 'workspace-config.json'), JSON.stringify({ workspaces: [{ id: 'ws-1', name: 'Home', folders: [] }] }));
  writeFileSync(join(dataDir, 'field-identity.json'), JSON.stringify({ 'https://tracker.example': { id: '157-32', name: 'Affected host' } }));
  // workspace-storage.json deliberately absent: recorded as absent.

  // The encrypted credential store, a legacy plain-text copy, and files a backup leaves out.
  mkdirSync(join(dataDir, 'credentials'));
  writeFileSync(join(dataDir, 'credentials', 'youtrack.token.bin'), SECRET_SAFESTORAGE);
  writeFileSync(join(dataDir, 'credentials', 'claude.key.txt'), SECRET_PLAINTEXT_LEGACY);
  writeFileSync(join(dataDir, 'timer-state.json'), '{"running":true}');
  writeFileSync(join(dataDir, 'app-config.json.last-good'), SECRET_SAFESTORAGE);
  mkdirSync(join(dataDir, 'runway-backups'));
  writeFileSync(join(dataDir, 'runway-backups', 'old.sqlite'), 'x');
}

beforeEach(() => {
  dataDir = tempDataDir();
  outDir = mkdtempSync(join(tmpdir(), 'vermilian-backup-out-'));
  secretDir = mkdtempSync(join(tmpdir(), 'vermilian-backup-secret-'));
  seedDataDir();
});

afterEach(() => {
  for (const db of [stateDb, runwayDb]) {
    try {
      db.close();
    } catch {
      /* closed */
    }
  }
  for (const d of [dataDir, outDir, secretDir]) rmSync(d, { recursive: true, force: true });
});

const NOW = new Date('2026-12-19T14:30:05Z');

function input(extra: Partial<CreateBackupInput> = {}): CreateBackupInput {
  return {
    dataDir,
    destination: join(outDir, 'backup.zip'),
    sources: { state: stateDb, runway: runwayDb },
    appVersion: '1.9.0',
    storageMode: 'per-workspace',
    now: () => NOW,
    computerName: 'test-host',
    ...extra,
  };
}

describe('backupArchiveFileName', () => {
  it('is vermilian-backup-YYYYMMDD-HHMMSS.zip in local time', () => {
    const d = new Date(2026, 11, 9, 7, 5, 3);
    expect(backupArchiveFileName(d)).toBe('vermilian-backup-20261209-070503.zip');
  });
});

describe('a backup of a populated installation', () => {
  it('holds the manifest, both databases and the allowlisted files that exist, nothing else', async () => {
    const r = await createBackupArchive(input());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const entries = unzipSync(readFileSync(r.path));
    expect(Object.keys(entries).sort()).toEqual(
      [BACKUP_MANIFEST_ENTRY, 'vermilian-state.sqlite', 'runway-metadata.sqlite', 'app-config.json', 'active-workspace.json', 'workspace-config.json', 'field-identity.json'].sort(),
    );
  });

  it('writes a manifest that parses, lists every name in order, and records absences', async () => {
    const r = await createBackupArchive(input());
    if (!r.ok) throw new Error(r.message);
    const entries = unzipSync(readFileSync(r.path));
    const manifest = parseBackupManifest(new TextDecoder().decode(entries[BACKUP_MANIFEST_ENTRY]));
    expect(manifest).not.toBeNull();
    expect(manifest?.files.map((f) => f.name)).toEqual([...BACKUP_ENTRY_NAMES]);
    expect(manifest?.files.find((f) => f.name === 'workspace-storage.json')).toEqual({ name: 'workspace-storage.json', type: 'file', present: false });
    expect(manifest).toMatchObject({ kind: 'vermilian-backup', format: 1, appVersion: '1.9.0', createdAt: NOW.toISOString(), storageMode: 'per-workspace', installationId });
  });

  it('records a SHA-256 and size for every file that matches the archived bytes', async () => {
    const r = await createBackupArchive(input());
    if (!r.ok) throw new Error(r.message);
    const entries = unzipSync(readFileSync(r.path));
    for (const f of r.manifest.files) {
      if (!f.present) continue;
      expect(sha256(entries[f.name])).toBe(f.sha256);
      expect(entries[f.name].length).toBe(f.size);
    }
    // Plain files are archived byte for byte.
    expect(Buffer.from(entries['app-config.json']).equals(readFileSync(join(dataDir, 'app-config.json')))).toBe(true);
  });

  it('archives both databases intact, self-contained and restorable by their existing restore paths', async () => {
    const r = await createBackupArchive(input());
    if (!r.ok) throw new Error(r.message);
    const entries = unzipSync(readFileSync(r.path));
    const x = mkdtempSync(join(tmpdir(), 'vermilian-backup-x-'));
    try {
      for (const name of ['vermilian-state.sqlite', 'runway-metadata.sqlite']) {
        const p = join(x, name);
        writeFileSync(p, entries[name]);
        const db = new DatabaseSync(p, { readOnly: true });
        try {
          expect((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
          expect((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('delete');
        } finally {
          db.close();
        }
      }
      // The state copy is a published backup to the VERM-175 restore path, with the live rows.
      const v = verifyStateBackup(join(x, 'vermilian-state.sqlite'));
      expect(v).toMatchObject({ ok: true, facts: { kind: ZIP_BACKUP_KIND, sourceInstallationId: installationId, operationCount: 1 } });
      // The Runway copy is a snapshot the snapshot import accepts, with the live row.
      const inspection = inspectRunwaySnapshot(join(x, 'runway-metadata.sqlite'));
      expect(inspection.rowCounts.runway_entry).toBe(1);
    } finally {
      rmSync(x, { recursive: true, force: true });
    }
  });

  it('is readable by a standard unzip', async () => {
    const r = await createBackupArchive(input());
    if (!r.ok) throw new Error(r.message);
    let listing: string;
    try {
      listing = execFileSync('unzip', ['-Z1', r.path], { encoding: 'utf8' });
    } catch {
      return; // no unzip on this machine; the CI and e2e runs have one
    }
    expect(listing.trim().split('\n').sort()).toEqual(Object.keys(unzipSync(readFileSync(r.path))).sort());
    execFileSync('unzip', ['-tq', r.path]);
  });

  it('is private to the user (0600)', async () => {
    const r = await createBackupArchive(input());
    if (!r.ok) throw new Error(r.message);
    if (process.platform !== 'win32') expect((await import('node:fs')).statSync(r.path).mode & 0o777).toBe(0o600);
  });

  it('leaves no staging or temporary files behind', async () => {
    const r = await createBackupArchive(input());
    expect(r.ok).toBe(true);
    expect(existsSync(join(dataDir, BACKUP_STAGING_DIRNAME))).toBe(false);
    expect(readdirSync(outDir)).toEqual(['backup.zip']);
  });

  it('records an absent database as absent', async () => {
    const r = await createBackupArchive(input({ sources: { state: stateDb, runway: null } }));
    if (!r.ok) throw new Error(r.message);
    expect(r.manifest.files.find((f) => f.name === 'runway-metadata.sqlite')).toEqual({ name: 'runway-metadata.sqlite', type: 'database', present: false });
    expect(Object.keys(unzipSync(readFileSync(r.path)))).not.toContain('runway-metadata.sqlite');
  });
});

describe('secrets are never archived', () => {
  it('contains none of the synthetic secrets in any entry, compressed or not', async () => {
    const r = await createBackupArchive(input());
    if (!r.ok) throw new Error(r.message);
    const raw = readFileSync(r.path);
    const entries = unzipSync(raw);
    for (const secret of SECRETS) {
      expect(raw.includes(Buffer.from(secret))).toBe(false);
      for (const [name, bytes] of Object.entries(entries)) {
        expect(Buffer.from(bytes).includes(Buffer.from(secret)), `${secret} in ${name}`).toBe(false);
      }
    }
    // No credential store, timer recovery or automatic backup entries.
    expect(Object.keys(entries).some((n) => /credentials|timer|last-good|runway-backups/.test(n))).toBe(false);
  });

  it('keeps the credential references in settings', async () => {
    const r = await createBackupArchive(input());
    if (!r.ok) throw new Error(r.message);
    const cfg = JSON.parse(new TextDecoder().decode(unzipSync(readFileSync(r.path))['app-config.json'])) as Record<string, string>;
    expect(cfg.youtrackTokenFile).toBe(join(secretDir, 'token'));
    expect(cfg.youtrackTokenCommand).toContain('cmd-secret');
  });

  it('carries a secret embedded in a credential-source command, and its manifest says so (VERM-272)', async () => {
    // Synthetic: a command with the secret written into it, not read from a file.
    const inline = 'SYNTHETIC-INLINE-COMMAND-SECRET-272';
    writeFileSync(join(dataDir, 'app-config.json'), JSON.stringify({ youtrackUrl: 'https://tracker.example', youtrackTokenCommand: `printf %s ${inline}` }));
    const r = await createBackupArchive(input());
    if (!r.ok) throw new Error(r.message);
    const cfg = new TextDecoder().decode(unzipSync(readFileSync(r.path))['app-config.json']);
    expect(cfg).toContain(inline);
    // So no statement may say secrets are never in a backup.
    expect(r.manifest.exclusions[0]).toBe(BACKUP_CREDENTIAL_WARNING);
    expect(BACKUP_CREDENTIAL_WARNING).toBe(
      'The encrypted credential store and separate secret files are excluded. Configuration may contain sensitive information, ' +
        'including secrets embedded in credential-source commands. Backups are unencrypted. Keep backups private and restore only archives you trust.',
    );
    for (const text of [...r.manifest.exclusions, ...r.manifest.notes]) expect(text).not.toMatch(/never (included|in it)|secrets .* never/i);
  });
});

describe('the YouTrack configuration statement', () => {
  it('is in the manifest before the move to this computer', async () => {
    for (const storageMode of ['legacy', 'per-workspace'] as const) {
      const r = await createBackupArchive(input({ storageMode, destination: join(outDir, `${storageMode}.zip`) }));
      if (!r.ok) throw new Error(r.message);
      expect(r.manifest.trackerConfigurationExcluded).toBe(true);
      expect(r.manifest.notes).toContain(TRACKER_CONFIGURATION_NOTE);
    }
  });

  it('is not there once workspaces are stored on this computer', async () => {
    const r = await createBackupArchive(input({ storageMode: 'machine-local' }));
    if (!r.ok) throw new Error(r.message);
    expect(r.manifest.trackerConfigurationExcluded).toBe(false);
    expect(r.manifest.notes).toEqual([]);
  });
});

describe('failures leave nothing behind and never damage an existing file', () => {
  it('a failure before the rename leaves an existing destination byte-identical and no partial file', async () => {
    const dest = join(outDir, 'backup.zip');
    writeFileSync(dest, 'an older backup');
    const r = await createBackupArchive(input({ beforePublish: () => { throw new Error('disk full'); } }));
    expect(r).toEqual({ ok: false, message: 'The backup was not saved: disk full' });
    expect(readFileSync(dest, 'utf8')).toBe('an older backup');
    expect(readdirSync(outDir)).toEqual(['backup.zip']);
    expect(existsSync(join(dataDir, BACKUP_STAGING_DIRNAME))).toBe(false);
  });

  it('a database that cannot be copied fails the backup and writes nothing', async () => {
    stateDb.close();
    const r = await createBackupArchive(input());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toMatch(/vermilian-state\.sqlite could not be copied/);
    expect(readdirSync(outDir)).toEqual([]);
  });

  it('an allowlisted name that is not a regular file fails the backup', async () => {
    rmSync(join(dataDir, 'field-identity.json'));
    symlinkSync(join(secretDir, 'token'), join(dataDir, 'field-identity.json'));
    const r = await createBackupArchive(input());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toMatch(/field-identity\.json is not a regular file/);
    expect(readdirSync(outDir)).toEqual([]);
  });

  it('an unwritable destination directory fails the backup', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    chmodSync(outDir, 0o500);
    try {
      const r = await createBackupArchive(input());
      expect(r.ok).toBe(false);
    } finally {
      chmodSync(outDir, 0o700);
    }
    expect(readdirSync(outDir)).toEqual([]);
  });

  it('refuses a relative destination', async () => {
    const r = await createBackupArchive(input({ destination: 'backup.zip' }));
    expect(r.ok).toBe(false);
  });

  it('removes a staging directory a crashed run left behind', async () => {
    mkdirSync(join(dataDir, BACKUP_STAGING_DIRNAME, 'run-old'), { recursive: true });
    writeFileSync(join(dataDir, BACKUP_STAGING_DIRNAME, 'run-old', 'x'), 'x');
    const r = await createBackupArchive(input());
    expect(r.ok).toBe(true);
    expect(existsSync(join(dataDir, BACKUP_STAGING_DIRNAME))).toBe(false);
  });
});

describe('parseBackupManifest', () => {
  const valid = async () => {
    const r = await createBackupArchive(input());
    if (!r.ok) throw new Error(r.message);
    return r.manifest;
  };

  it('refuses anything but an exact format-1 manifest', async () => {
    const m = await valid();
    expect(parseBackupManifest(JSON.stringify(m))).not.toBeNull();
    expect(parseBackupManifest('not json')).toBeNull();
    expect(parseBackupManifest(JSON.stringify({ ...m, format: 2 }))).toBeNull();
    expect(parseBackupManifest(JSON.stringify({ ...m, kind: 'other' }))).toBeNull();
    expect(parseBackupManifest(JSON.stringify({ ...m, files: m.files.slice(1) }))).toBeNull();
    expect(parseBackupManifest(JSON.stringify({ ...m, files: [...m.files].reverse() }))).toBeNull();
    const extra = { ...m.files[0], name: '../credentials/youtrack.token.bin' };
    expect(parseBackupManifest(JSON.stringify({ ...m, files: [extra, ...m.files.slice(1)] }))).toBeNull();
    const badSum = m.files.map((f) => (f.present ? { ...f, sha256: 'zz' } : f));
    expect(parseBackupManifest(JSON.stringify({ ...m, files: badSum }))).toBeNull();
  });
});
