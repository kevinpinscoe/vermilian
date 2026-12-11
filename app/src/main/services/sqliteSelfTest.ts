// SQLite compatibility self-test (ADR-0011).
//
// Proves that Node's built-in `node:sqlite` works inside the running process —
// in particular inside the packaged Electron app, where the RunAsNode fuse is
// off and the main bundle is built by Vite. It exercises exactly the features
// the Runway metadata store depends on: opening a file database, the
// application_id / user_version pragmas, a unique index, the online backup API
// used for export snapshots, and a read-only integrity check of the copy.
//
// It only ever touches a fresh temporary directory, never the user's data.

import * as fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

/** Arbitrary 32-bit tag used only by this self-test database. */
export const SELFTEST_APPLICATION_ID = 0x564d5354; // "VMST"
const SELFTEST_USER_VERSION = 1;
const ROWS = 3;

export interface SqliteSelfTestResult {
  ok: boolean;
  node: string;
  sqlite: string | undefined;
  platform: string;
  arch: string;
  checks: Record<string, boolean>;
  error?: string;
}

function pragmaValue(db: DatabaseSync, name: string): unknown {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
  return row ? Object.values(row)[0] : undefined;
}

export async function runSqliteSelfTest(): Promise<SqliteSelfTestResult> {
  const checks: Record<string, boolean> = {};
  const result: SqliteSelfTestResult = {
    ok: false,
    node: process.versions.node,
    sqlite: process.versions.sqlite,
    platform: process.platform,
    arch: process.arch,
    checks,
  };
  const dir = mkdtempSync(join(tmpdir(), 'vermilian-sqlite-selftest-'));
  let source: DatabaseSync | undefined;
  let copy: DatabaseSync | undefined;
  try {
    source = new DatabaseSync(join(dir, 'source.db'));
    source.exec(`PRAGMA application_id = ${SELFTEST_APPLICATION_ID}`);
    source.exec(`PRAGMA user_version = ${SELFTEST_USER_VERSION}`);
    source.exec(
      'CREATE TABLE runway (workspace_id TEXT NOT NULL, issue_id TEXT NOT NULL, ' +
        'focus_rank INTEGER, PRIMARY KEY (workspace_id, issue_id))',
    );
    source.exec(
      'CREATE UNIQUE INDEX runway_rank ON runway (workspace_id, focus_rank) ' +
        'WHERE focus_rank IS NOT NULL',
    );
    const insert = source.prepare('INSERT INTO runway VALUES (?, ?, ?)');
    for (let i = 1; i <= ROWS; i++) insert.run('ws-a', `jira:DEMO-${i}`, i);
    checks.write = true;

    try {
      insert.run('ws-a', 'jira:DEMO-99', 1);
      checks.uniqueRankEnforced = false;
    } catch {
      checks.uniqueRankEnforced = true;
    }

    const copyPath = join(dir, 'snapshot.db');
    const pages = await backup(source, copyPath);
    checks.backup = pages > 0;

    copy = new DatabaseSync(copyPath, { readOnly: true });
    checks.integrity = pragmaValue(copy, 'integrity_check') === 'ok';
    checks.applicationId = pragmaValue(copy, 'application_id') === SELFTEST_APPLICATION_ID;
    checks.userVersion = pragmaValue(copy, 'user_version') === SELFTEST_USER_VERSION;
    const count = copy.prepare('SELECT COUNT(*) AS n FROM runway').get() as { n: number };
    checks.rowCount = count.n === ROWS;

    result.ok = Object.values(checks).every(Boolean);
  } catch (err) {
    result.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  } finally {
    copy?.close();
    source?.close();
    rmSync(dir, { recursive: true, force: true });
  }
  return result;
}

// ─── Result file (VERM-174) ──────────────────────────────────────────────────
//
// The self-test is exempt from the single-instance lock, so its result file
// must never overwrite anything or land in the application data directory.
// The file is acquired before the test starts, by exclusive creation in a
// parent directory that has been resolved and checked, and the result is
// written through that descriptor only; the path is never opened again.
//
// Remaining limitation: Node has no openat() or O_BENEATH, so the parent
// directory is named by path when the file is created. If a directory on that
// path is swapped for a link between the check and the creation, the new
// (empty) file can be created elsewhere. Exclusive creation means it can
// never replace or truncate an existing file, and the checks after creation
// detect the swap: the result is not written, and the new file is removed if
// it is still the one created. A swap after those checks cannot redirect the
// write, which goes to the acquired descriptor.

/** Exit codes of the self-test run (CI reads the result file, not only the code). */
export const SELFTEST_EXIT = { ok: 0, failed: 1, error: 2, refused: 3, writeFailed: 4 } as const;

/** The filesystem calls the result file uses; replaceable in tests. */
export interface SelfTestOutputFs {
  realpathSync(p: string): string;
  lstatSync(p: string): { dev: number; ino: number; isSymbolicLink(): boolean };
  openSync(p: string, flags: number, mode: number): number;
  fstatSync(fd: number): { dev: number; ino: number; nlink: number; isFile(): boolean };
  writeSync(fd: number, buffer: Uint8Array, offset: number, length: number): number;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
  unlinkSync(p: string): void;
}

export const nodeSelfTestOutputFs: SelfTestOutputFs = {
  realpathSync: (p) => fs.realpathSync.native(p),
  lstatSync: (p) => fs.lstatSync(p),
  openSync: (p, flags, mode) => fs.openSync(p, flags, mode),
  fstatSync: (fd) => fs.fstatSync(fd),
  writeSync: (fd, buffer, offset, length) => fs.writeSync(fd, buffer, offset, length),
  fsyncSync: (fd) => fs.fsyncSync(fd),
  closeSync: (fd) => fs.closeSync(fd),
  unlinkSync: (p) => fs.unlinkSync(p),
};

/** Why a result file was refused. */
export class SelfTestOutputRefused extends Error {
  override name = 'SelfTestOutputRefused';
}

function errCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null ? (err as { code?: string }).code : undefined;
}

/** True when `child` is `parent` or inside it (both already canonical). */
function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

// The canonical path of the data directory. A data directory that does not
// exist yet (nothing at that path, not even a link) is placed under its
// nearest existing ancestor; any other resolution failure is refused.
function canonicalDataDir(dir: string, f: SelfTestOutputFs): string {
  const abs = resolve(dir);
  try {
    return f.realpathSync(abs);
  } catch (err) {
    let absent = false;
    try {
      f.lstatSync(abs);
    } catch (e) {
      absent = errCode(e) === 'ENOENT';
    }
    const parent = dirname(abs);
    if (!absent || parent === abs) {
      throw new SelfTestOutputRefused(`the data directory cannot be resolved (${errCode(err) ?? String(err)})`);
    }
    return join(canonicalDataDir(parent, f), basename(abs));
  }
}

/** A result file acquired for writing. */
export interface SelfTestOutput {
  fd: number;
  /** The canonical path it was created at. */
  path: string;
}

/**
 * Creates the result file exclusively, or refuses. Refused: a relative path;
 * a parent directory that does not resolve (for any reason) or lies in or
 * under `dataDir`; any existing entry at the path, including a hard link, a
 * symbolic link (dangling or not) and a directory; a creation that did not
 * land where it was checked. Never overwrites, follows or truncates anything.
 */
export function acquireSelfTestOutput(
  outputPath: string,
  dataDir: string,
  f: SelfTestOutputFs = nodeSelfTestOutputFs,
): SelfTestOutput {
  if (!isAbsolute(outputPath)) throw new SelfTestOutputRefused('the result path is not absolute');
  const name = basename(outputPath);
  if (!name || name === '.' || name === '..' || /[\\/]$/.test(outputPath)) {
    throw new SelfTestOutputRefused('the result path does not name a file');
  }
  const data = canonicalDataDir(dataDir, f);
  let parent: string;
  try {
    parent = f.realpathSync(dirname(outputPath));
  } catch (err) {
    throw new SelfTestOutputRefused(`the result directory cannot be resolved (${errCode(err) ?? String(err)})`);
  }
  if (within(data, parent)) throw new SelfTestOutputRefused('the result path is inside the application data directory');

  const target = join(parent, name);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = f.openSync(target, flags, 0o600);
  } catch (err) {
    const code = errCode(err);
    throw new SelfTestOutputRefused(code === 'EEXIST' ? 'the result file already exists' : `the result file cannot be created (${code ?? String(err)})`);
  }

  // Check that the file created is a new, single-linked regular file at the
  // checked place: the parent still resolves to the same directory, outside
  // the data directory, and the name there is this descriptor's file.
  try {
    const st = f.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new SelfTestOutputRefused('the created result file is not a new regular file');
    let parentNow: string;
    try {
      parentNow = f.realpathSync(parent);
    } catch (err) {
      throw new SelfTestOutputRefused(`the result directory changed during creation (${errCode(err) ?? String(err)})`);
    }
    if (parentNow !== parent || within(data, parentNow)) {
      throw new SelfTestOutputRefused('the result directory changed during creation');
    }
    let at: { dev: number; ino: number; isSymbolicLink(): boolean };
    try {
      at = f.lstatSync(target);
    } catch (err) {
      throw new SelfTestOutputRefused(`the result file changed during creation (${errCode(err) ?? String(err)})`);
    }
    if (at.isSymbolicLink() || at.dev !== st.dev || at.ino !== st.ino) {
      throw new SelfTestOutputRefused('the result file changed during creation');
    }
    return { fd, path: target };
  } catch (err) {
    discardCreated(fd, target, f);
    throw err instanceof SelfTestOutputRefused ? err : new SelfTestOutputRefused(String(err));
  }
}

// Closes `fd` and removes the file it created, but only while the name still
// refers to that file: whatever replaced it is left alone.
function discardCreated(fd: number, target: string, f: SelfTestOutputFs): void {
  try {
    const st = f.fstatSync(fd);
    const at = f.lstatSync(target);
    if (!at.isSymbolicLink() && at.dev === st.dev && at.ino === st.ino) f.unlinkSync(target);
  } catch {
    // Nothing to remove, or it cannot be identified: leave it.
  } finally {
    try {
      f.closeSync(fd);
    } catch {
      // Already closed.
    }
  }
}

function writeAll(fd: number, text: string, f: SelfTestOutputFs): void {
  const data = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < data.length) {
    const n = f.writeSync(fd, data, offset, data.length - offset);
    if (n <= 0) throw new Error('the result file accepted no data');
    offset += n;
  }
  f.fsyncSync(fd);
}

/**
 * The packaged-app self-test run (ADR-0011, VERM-174): acquires the result
 * file, runs the test, writes the result (passed, failed or errored) through
 * the acquired descriptor and closes it on every path. Returns the exit code.
 * A refused result file is reported on stderr; the test is then not run.
 */
export async function runSqliteSelfTestTo(
  outputPath: string,
  dataDir: string,
  f: SelfTestOutputFs = nodeSelfTestOutputFs,
  run: () => Promise<SqliteSelfTestResult> = runSqliteSelfTest,
): Promise<number> {
  let out: SelfTestOutput;
  try {
    out = acquireSelfTestOutput(outputPath, dataDir, f);
  } catch (err) {
    process.stderr.write(`sqlite self-test: result file refused: ${err instanceof Error ? err.message : String(err)}\n`);
    return SELFTEST_EXIT.refused;
  }
  try {
    let code: number;
    let text: string;
    try {
      const result = await run();
      code = result.ok ? SELFTEST_EXIT.ok : SELFTEST_EXIT.failed;
      text = JSON.stringify(result, null, 2);
    } catch (err) {
      code = SELFTEST_EXIT.error;
      text = JSON.stringify({ ok: false, error: String(err) });
    }
    try {
      writeAll(out.fd, text, f);
    } catch (err) {
      process.stderr.write(`sqlite self-test: result not written: ${String(err)}\n`);
      return SELFTEST_EXIT.writeFailed;
    }
    return code;
  } finally {
    try {
      f.closeSync(out.fd);
    } catch {
      // Already closed.
    }
  }
}
