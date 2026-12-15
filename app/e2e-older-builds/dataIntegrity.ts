// What the older-build harness protects, and how it tells a change from none
// (VERM-249 corrections, AI-151).
//
// A snapshot of a profile directory records:
//   - every protected persistent file: workspace-storage.json, both databases
//     and their persistent SQLite side files (-wal, -journal), and every file
//     in the databases' backup and damaged-copy directories; each by SHA-256,
//     size and inode, so a byte-identical replacement is still seen;
//   - the transient SQLite shared-memory files (-shm) separately: SQLite
//     rebuilds them from the WAL, so their creation alone is not a change to
//     the data, and they are reported apart from the protected files;
//   - each database's logical contents (schema, header fields and every row),
//     read from a private copy of the file and its persistent side files, so
//     what an uncheckpointed WAL holds is counted and the verification itself
//     never opens, checkpoints or creates anything beside the databases.
//
// Taking a snapshot checks itself: the raw facts are read again after the
// logical read and must be identical, or the snapshot throws.

import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { DatabaseSync } from 'node:sqlite';
import { RUNWAY_BACKUP_DIRNAME } from '../src/main/services/runwayDb';
import { STATE_BACKUP_DIRNAME, STATE_DAMAGED_DIRNAME, STATE_DB_FILENAME, withPrivateCopy } from '../src/main/services/stateDb';

export const PROTECTED_DATABASES = [STATE_DB_FILENAME, 'runway-metadata.sqlite'] as const;
export const PROTECTED_FILES = ['workspace-storage.json'] as const;
export const PROTECTED_DIRS = [STATE_BACKUP_DIRNAME, STATE_DAMAGED_DIRNAME, RUNWAY_BACKUP_DIRNAME] as const;
const PERSISTENT_SIDECARS = ['-wal', '-journal'] as const;

export interface FileFact {
  sha256: string;
  size: number;
  ino: number;
}

export interface LogicalFact {
  applicationId: number;
  userVersion: number;
  /** Per schema object: its SQL and, for a table, the SHA-256 and count of its rows. */
  objects: Record<string, { sql: string | null; rows?: number; rowsSha256?: string }>;
  sha256: string;
}

export interface Snapshot {
  files: Record<string, FileFact>;
  transient: Record<string, FileFact>;
  logical: Record<string, LogicalFact | { error: string }>;
}

export interface Comparison {
  /** Changes to protected data: any entry fails the harness. */
  modifications: string[];
  /** Transient shared-memory files created, changed or removed: reported, never by themselves a change. */
  transient: string[];
}

const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const fact = (file: string): FileFact => {
  const st = fs.statSync(file);
  return { sha256: sha256(file), size: st.size, ino: st.ino };
};

function rawFacts(dir: string): Pick<Snapshot, 'files' | 'transient'> {
  const files: Record<string, FileFact> = {};
  const transient: Record<string, FileFact> = {};
  for (const name of PROTECTED_FILES) {
    if (fs.existsSync(path.join(dir, name))) files[name] = fact(path.join(dir, name));
  }
  for (const db of PROTECTED_DATABASES) {
    for (const suffix of ['', ...PERSISTENT_SIDECARS]) {
      const p = path.join(dir, db + suffix);
      if (fs.existsSync(p)) files[db + suffix] = fact(p);
    }
    const shm = path.join(dir, `${db}-shm`);
    if (fs.existsSync(shm)) transient[`${db}-shm`] = fact(shm);
  }
  for (const sub of PROTECTED_DIRS) {
    const root = path.join(dir, sub);
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const full = path.join(entry.parentPath, entry.name);
      files[path.relative(dir, full)] = fact(full);
    }
  }
  return { files, transient };
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `bigint:${v}` : v instanceof Uint8Array ? `blob:${Buffer.from(v).toString('hex')}` : v));
}

/** The database's logical contents, read from a private copy (its -wal and -journal included). */
export function logicalContents(file: string): LogicalFact {
  return withPrivateCopy(file, (db: DatabaseSync) => {
    const pragma = (name: string) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0]);
    const objects: LogicalFact['objects'] = {};
    const schema = db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as { type: string; name: string; sql: string | null }[];
    for (const o of schema) {
      const entry: LogicalFact['objects'][string] = { sql: o.sql };
      if (o.type === 'table') {
        const rows = db.prepare(`SELECT * FROM "${o.name.replace(/"/g, '""')}"`).all().map(canonical).sort();
        entry.rows = rows.length;
        entry.rowsSha256 = createHash('sha256').update(rows.join('\n')).digest('hex');
      }
      objects[`${o.type}:${o.name}`] = entry;
    }
    const body = { applicationId: pragma('application_id'), userVersion: pragma('user_version'), objects };
    return { ...body, sha256: createHash('sha256').update(canonical(body)).digest('hex') };
  });
}

/** A snapshot of `dir`, verified not to have changed anything it examined. */
export function snapshot(dir: string): Snapshot {
  const before = rawFacts(dir);
  const logical: Snapshot['logical'] = {};
  for (const db of PROTECTED_DATABASES) {
    const p = path.join(dir, db);
    if (!fs.existsSync(p)) continue;
    try {
      logical[db] = logicalContents(p);
    } catch (err) {
      logical[db] = { error: (err as Error).message };
    }
  }
  const after = rawFacts(dir);
  if (canonical(before) !== canonical(after)) {
    throw new Error(`The integrity snapshot changed what it examined: ${canonical(before)} became ${canonical(after)}`);
  }
  return { ...before, logical };
}

function compareFiles(before: Record<string, FileFact>, after: Record<string, FileFact>, out: string[]): void {
  for (const name of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const b = before[name];
    const a = after[name];
    if (b && !a) out.push(`deleted ${name}`);
    else if (!b && a) out.push(`created ${name} (${a.size} bytes)`);
    else if (b && a && b.sha256 !== a.sha256) out.push(`changed ${name}`);
    else if (b && a && b.ino !== a.ino) out.push(`replaced ${name} (same bytes, new file)`);
  }
}

export function compare(before: Snapshot, after: Snapshot): Comparison {
  const modifications: string[] = [];
  compareFiles(before.files, after.files, modifications);
  for (const db of [...new Set([...Object.keys(before.logical), ...Object.keys(after.logical)])].sort()) {
    const b = before.logical[db];
    const a = after.logical[db];
    if (!b || !a) continue; // the file's own creation or deletion is reported above
    if ('error' in b || 'error' in a) {
      if (canonical(b) !== canonical(a)) modifications.push(`logical contents of ${db} became unreadable or changed (${'error' in a ? a.error : 'now readable'})`);
      continue;
    }
    if (b.sha256 === a.sha256) continue;
    const changed = [...new Set([...Object.keys(b.objects), ...Object.keys(a.objects)])].filter((k) => canonical(b.objects[k]) !== canonical(a.objects[k]));
    const header = b.userVersion !== a.userVersion || b.applicationId !== a.applicationId ? ['header'] : [];
    modifications.push(`logical change in ${db}: ${[...header, ...changed].join(', ')}`);
  }
  const transient: string[] = [];
  compareFiles(before.transient, after.transient, transient);
  return { modifications, transient };
}
