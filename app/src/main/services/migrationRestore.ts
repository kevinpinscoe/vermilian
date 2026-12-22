// Restore to before migration (ADR-0015 D10 item 2, VERM-253): puts back the
// local files a move to machine-local storage started from, out of the move's
// own verified migration source (VERM-251).
//
// Two halves, so that no store is ever open while its file is replaced:
//
//   1. In the app: previewMigrationRestore checks everything and changes
//      nothing; requestMigrationRestore checks again and records the confirmed
//      request. Vermilian then restarts.
//   2. At the next start, before any store, cache or window is opened:
//      runMigrationRestore.
//        - checks again: the installation, this move still being the one in
//          force, no running timer and no held or uncertain worklog, no other
//          unfinished operation, and the source, byte for byte;
//        - copies the current files (with their SQLite side files) into a
//          sealed displaced-… directory, which is kept, and stages verified
//          copies of the source's files. Until here nothing was replaced, and
//          any failure is a refusal;
//        - replaces the files one at a time, each by a rename, each read back.
//          `workspace-storage.json` is last: it is what makes this computer
//          read legacy storage, so the legacy workspace-config.json cache is
//          back, or gone, and verified before anything could read it;
//        - on a failure puts the displaced files back and verifies them.
//      A start that finds a restore interrupted part-way carries it on from the
//      evidence on disk, or puts it back when it may no longer go ahead. When
//      neither can be verified, Vermilian does not open the data.
//
// The displaced directory holds whatever was there, including a
// workspace-config.json an older build rewrote after the move: evidence, never
// read again by Vermilian.
//
// No tracker is contacted and no credential store is read or copied. No
// Electron import, so it runs under vitest.

import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import {
  RESTORE_NOTES,
  RESTORE_ORDER,
  type MigrationRestoreOutcome,
  type MigrationRestorePreviewResult,
  type MigrationRestoreRequest,
  type MigrationRestoreState,
  type RestoredFileName,
} from '../../shared/migrationRestore';
import type { MigrationSourceManifest } from '../../shared/machineLocalMigration';
import { parseLocalStorageState } from '../../shared/storageActivation';
import { verifyMigrationSource } from './migrationSource';
import type { OperationJournal } from './operationJournal';
import { INSTALLATION_FILENAME, UNFINISHED_STATUSES, withPrivateCopy } from './stateDb';
import { directorySyncSupported, fsyncDirectory, writeFileAtomicSync } from './stateFiles';
import { timerWorklogBlockers, type StateStore } from './stateStore';
import { MIGRATION_KIND, migrationSourceDir, sourceSealSha256 } from './workspaceMigrationApply';

/** userData subdirectory (0700): the request, the last result and every displaced-… directory. */
export const RESTORE_DIRNAME = 'pre-migration-restore';
const REQUEST_FILE = 'request.json';
const RESULT_FILE = 'result.json';
const STAGED_DIRNAME = 'staged';
export const DISPLACED_MANIFEST_FILE = 'displaced.json';
const DISPLACED_NAME = /^displaced-\d{8}T\d{6}Z-[0-9a-f]{8}$/;

const DATABASES: readonly string[] = ['runway-metadata.sqlite', 'vermilian-state.sqlite'];
/** Persistent SQLite side files: copied and put back with their database. A -shm is rebuilt, so only removed. */
const SIDES = ['-wal', '-journal'] as const;

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\.\s*$/, '');

/** A file as recorded, or its recorded absence. */
interface FileRecord {
  name: string;
  /** null: it did not exist. */
  sha256: string | null;
  mode: number;
}

interface StoredRequest extends MigrationRestoreRequest {
  schema: 1;
  id: string;
  installationId: string;
  requestedAt: string;
  /** `replacing` and `putting-back`: files may differ from both ends; the displaced copy is complete. */
  phase: 'requested' | 'replacing' | 'putting-back';
  displacedDir: string | null;
  displaced: FileRecord[];
  /** Why it is being put back. */
  problem: string | null;
}

const restoreDir = (dataDir: string) => join(dataDir, RESTORE_DIRNAME);
const requestPath = (dataDir: string) => join(restoreDir(dataDir), REQUEST_FILE);
const resultPath = (dataDir: string) => join(restoreDir(dataDir), RESULT_FILE);

function syncDir(dir: string): void {
  if (directorySyncSupported()) fsyncDirectory(dir);
}

function readOrNull(file: string): Buffer | null {
  try {
    return readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function writeNew(file: string, data: Buffer | string, mode: number): void {
  const fd = openSync(file, 'wx', 0o600);
  try {
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(file, mode);
}

function parseRequest(raw: string): StoredRequest | null {
  try {
    const r = JSON.parse(raw) as StoredRequest;
    const hex = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
    if (r?.schema !== 1 || !hex(r.sealSha256)) return null;
    if (!/^[0-9a-f]{8}-/.test(String(r.id))) return null;
    if (![r.sourceId, r.operationId, r.installationId, r.requestedAt].every((v) => typeof v === 'string' && v)) return null;
    if (!['requested', 'replacing', 'putting-back'].includes(r.phase) || !Array.isArray(r.displaced)) return null;
    if (r.phase !== 'requested') {
      if (typeof r.displacedDir !== 'string' || !DISPLACED_NAME.test(r.displacedDir)) return null;
      const known = new Set(protectedNames());
      if (r.displaced.length !== known.size) return null;
      if (!r.displaced.every((f) => known.delete(f?.name) && (f.sha256 === null || hex(f.sha256)) && Number.isInteger(f.mode))) return null;
    }
    return r;
  } catch {
    return null;
  }
}

/** Every file a restore replaces or removes, side files included. */
function protectedNames(): string[] {
  return RESTORE_ORDER.flatMap((n) => (DATABASES.includes(n) ? [n, ...SIDES.map((s) => n + s)] : [n]));
}

// ─── Checks ──────────────────────────────────────────────────────────────────

/** A running timer's checkpoint, or held or uncertain worklogs, on disk now. */
function timerRefusals(dataDir: string): string[] {
  const out = timerWorklogBlockers(dataDir, 'restoring').map((b) => `${b}.`);
  if (existsSync(join(dataDir, 'timer-state.json'))) out.push('A timer is running or its time is not logged yet: stop it, and log or discard its time, first.');
  return out;
}

/** The source the move recorded, verified in full; the legacy cache, or its recorded absence, is part of it. */
function checkSource(dataDir: string, want: { sourceId: string; sealSha256: string; installationId: string | null }): { ok: true; dir: string; manifest: MigrationSourceManifest } | { ok: false; problem: string } {
  const no = (why: string) => ({ ok: false as const, problem: `The migration source cannot be used: ${why}.` });
  const dir = migrationSourceDir(dataDir, want.sourceId);
  if (!dir) return no('it is not named like one');
  if (sourceSealSha256(dir) !== want.sealSha256) return no('its seal is not the one the move recorded');
  const v = verifyMigrationSource(dir);
  if (!v.ok) return no(v.problems.join('; '));
  if (v.manifest.installationId !== want.installationId) return no('it was made by another installation');
  for (const name of RESTORE_ORDER) {
    if (v.manifest.files.filter((f) => f.name === name).length !== 1) return no(`it does not record ${name} exactly once`);
  }
  if (!v.manifest.files.some((f) => f.name === 'vermilian-state.sqlite' && f.present)) return no('it holds no state database');
  return { ok: true, dir, manifest: v.manifest };
}

/** The move this computer's storage file names, or why there is none to undo. */
function moveInForce(dataDir: string): { ok: true; operationId: string } | { ok: false; problem: string } {
  let raw: string | null;
  try {
    raw = readOrNull(join(dataDir, 'workspace-storage.json'))?.toString('utf8') ?? null;
  } catch (err) {
    return { ok: false, problem: `workspace-storage.json cannot be read (${reasonOf(err)}).` };
  }
  const local = parseLocalStorageState(raw);
  if (local.corrupt) return { ok: false, problem: 'This computer\'s workspace-storage.json cannot be used by this version, so its storage is not certain.' };
  if (local.state.mode !== 'machine-local') return { ok: false, problem: 'The workspaces have not moved to this computer, so there is nothing to restore.' };
  if (!local.state.operationId) return { ok: false, problem: 'This computer\'s storage does not record which move made it.' };
  return { ok: true, operationId: local.state.operationId };
}

const othersUnfinished = (kinds: string[]) => `${kinds.length} other operation(s) are unfinished (${kinds.join(', ')}); finish or recover them first.`;

export interface MigrationRestoreDeps {
  dataDir: string;
  store: StateStore;
  journal: OperationJournal;
  /** The window's own knowledge of a running timer. */
  timerRunning: boolean;
}

/** Every check, and what the restore would do. Changes nothing. */
export async function previewMigrationRestore(deps: MigrationRestoreDeps): Promise<MigrationRestorePreviewResult> {
  const refusals = timerRefusals(deps.dataDir);
  if (deps.timerRunning && !existsSync(join(deps.dataDir, 'timer-state.json'))) refusals.push('A timer is running: stop it, and log or discard its time, first.');
  const move = moveInForce(deps.dataDir);
  if (!move.ok) return { ok: false, refusals: [...refusals, move.problem] };
  const unfinished = deps.store.unfinishedState();
  if (unfinished.state === 'unknown') return { ok: false, refusals: [...refusals, unfinished.reason] };
  const others = unfinished.operations.filter((o) => o.operationId !== move.operationId);
  if (others.length > 0) refusals.push(othersUnfinished(others.map((o) => o.kind)));

  let recorded: { sourceId?: unknown; seal?: unknown } | null = null;
  try {
    const op = await deps.journal.get(move.operationId);
    const intent = op?.intent as { change?: { stagedInputSha256?: unknown; change?: { sourceId?: unknown } } } | null | undefined;
    if (op?.kind === MIGRATION_KIND) recorded = { sourceId: intent?.change?.change?.sourceId, seal: intent?.change?.stagedInputSha256 };
  } catch (err) {
    return { ok: false, refusals: [...refusals, `The record of the move cannot be read (${reasonOf(err)}).`] };
  }
  if (typeof recorded?.sourceId !== 'string' || typeof recorded.seal !== 'string') {
    return { ok: false, refusals: [...refusals, 'The move does not record its migration source, so what to put back is not certain.'] };
  }
  const source = checkSource(deps.dataDir, { sourceId: recorded.sourceId, sealSha256: recorded.seal, installationId: deps.store.installationId });
  if (!source.ok) refusals.push(source.problem);
  if (!source.ok || refusals.length > 0) return { ok: false, refusals };
  return {
    ok: true,
    preview: {
      sourceId: recorded.sourceId,
      sealSha256: recorded.seal,
      operationId: move.operationId,
      takenAt: source.manifest.createdAt,
      storageMode: source.manifest.storageMode,
      files: RESTORE_ORDER.map((name) => ({ name, present: wanted(source.manifest, name).sha256 !== null })),
      notes: RESTORE_NOTES,
    },
  };
}

/**
 * Records the confirmed restore for the next start. Runs in the application
 * write gate's exclusive turn (the caller's). Replaces no data.
 */
export async function requestMigrationRestore(deps: MigrationRestoreDeps, confirmed: MigrationRestoreRequest, now: Date): Promise<{ ok: true } | { ok: false; message: string }> {
  const again = await previewMigrationRestore(deps);
  if (!again.ok) return { ok: false, message: `${again.refusals.join(' ')} Nothing was changed.` };
  const p = again.preview;
  if (p.sourceId !== confirmed.sourceId || p.sealSha256 !== confirmed.sealSha256 || p.operationId !== confirmed.operationId) {
    return { ok: false, message: 'What would be restored changed since the preview. Preview again. Nothing was changed.' };
  }
  const request: StoredRequest = {
    schema: 1, id: randomUUID(), sourceId: p.sourceId, sealSha256: p.sealSha256, operationId: p.operationId,
    installationId: deps.store.installationId as string, requestedAt: now.toISOString(), phase: 'requested', displacedDir: null, displaced: [], problem: null,
  };
  try {
    mkdirSync(restoreDir(deps.dataDir), { recursive: true, mode: 0o700 });
    chmodSync(restoreDir(deps.dataDir), 0o700);
    syncDir(deps.dataDir);
    saveRequest(deps.dataDir, request);
  } catch (err) {
    return { ok: false, message: `The restore could not be recorded (${reasonOf(err)}). Nothing was changed.` };
  }
  return { ok: true };
}

function saveRequest(dataDir: string, r: StoredRequest): void {
  writeFileAtomicSync(requestPath(dataDir), JSON.stringify(r, null, 2));
}

/** A request waiting for the next start, or the last start's result. */
export function migrationRestoreState(dataDir: string): MigrationRestoreState {
  const request = readOrNull(requestPath(dataDir));
  const r = request && parseRequest(request.toString('utf8'));
  if (r) return { state: 'pending', requestedAt: r.requestedAt, sourceId: r.sourceId };
  try {
    const o = JSON.parse(readFileSync(resultPath(dataDir), 'utf8')) as MigrationRestoreOutcome;
    if (['restored', 'refused', 'put-back'].includes(o?.outcome) && typeof o.message === 'string') return { state: 'result', ...o };
  } catch {
    // No result, or one that cannot be read: nothing to report.
  }
  return { state: 'none' };
}

/** Withdraws a request that has not run. Once files are being replaced only a start can settle it. */
export function cancelMigrationRestore(dataDir: string): void {
  const raw = readOrNull(requestPath(dataDir));
  if (raw && parseRequest(raw.toString('utf8'))?.phase === 'requested') removeDurably(requestPath(dataDir));
}

/** Forgets the reported result. The displaced data stays. */
export function dismissMigrationRestoreResult(dataDir: string): void {
  rmSync(resultPath(dataDir), { force: true });
}

function removeDurably(file: string): void {
  if (!existsSync(file)) return;
  rmSync(file, { force: true });
  syncDir(join(file, '..'));
}

// ─── The next start ──────────────────────────────────────────────────────────

/** Where a start can be stopped, by the harness or a crash: each boundary between durable steps. */
export const RESTORE_KILL_POINTS = ['before-displace', 'after-displace', 'before-replace', ...RESTORE_ORDER.map((n) => `after-${n}` as const), 'before-finish'] as const;
export type RestoreKillPoint = (typeof RESTORE_KILL_POINTS)[number] | 'put-back';

/** Thrown by a harness `at` hook in place of a process kill: passes through every handler. */
export class SimulatedCrash extends Error {}

export type RestoreRun =
  | { state: 'none' }
  | { state: 'done'; result: MigrationRestoreOutcome }
  /** The data is part-way and could not be put right: nothing may open it. The next start tries again. */
  | { state: 'blocked'; message: string };

export interface RunOptions {
  now?: Date;
  /** Called at each point (e2e kill, unit tests). An error thrown there is a failure of that step. */
  at?: (point: RestoreKillPoint) => void;
}

function wanted(manifest: MigrationSourceManifest, name: RestoredFileName): FileRecord {
  const f = manifest.files.find((x) => x.name === name);
  return f?.present ? { name, sha256: f.sha256, mode: f.mode | 0o600 } : { name, sha256: null, mode: 0o600 };
}

/** The records of every protected file when the source is in place: no side file beside a restored database. */
function targetRecords(manifest: MigrationSourceManifest): FileRecord[] {
  return protectedNames().map((n) => ((RESTORE_ORDER as readonly string[]).includes(n) ? wanted(manifest, n as RestoredFileName) : { name: n, sha256: null, mode: 0o600 }));
}

function holds(dataDir: string, r: FileRecord): boolean {
  const bytes = readOrNull(join(dataDir, r.name));
  return (bytes === null ? null : sha256(bytes)) === r.sha256;
}

const mismatches = (dataDir: string, records: FileRecord[]) => records.filter((r) => !holds(dataDir, r)).map((r) => r.name);

/** Copies every protected file into a new sealed displaced-… directory. Nothing is moved. */
function displace(dataDir: string, r: StoredRequest, now: Date): { dir: string; files: FileRecord[] } {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const name = `displaced-${stamp}-${r.id.slice(0, 8)}`;
  const partial = join(restoreDir(dataDir), `.partial-${name}`);
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { mode: 0o700 });
  try {
    const files = protectedNames().map((n): FileRecord => {
      const live = join(dataDir, n);
      const bytes = readOrNull(live);
      if (bytes === null) return { name: n, sha256: null, mode: 0o600 };
      writeNew(join(partial, n), bytes, 0o600);
      const copied = sha256(readFileSync(join(partial, n)));
      if (copied !== sha256(bytes) || !holds(dataDir, { name: n, sha256: copied, mode: 0 })) throw new Error(`${n} did not copy exactly`);
      return { name: n, sha256: copied, mode: statSync(live).mode & 0o777 };
    });
    const manifest = JSON.stringify({ kind: 'vermilian-displaced-data', schema: 1, displacedAt: now.toISOString(), operationId: r.operationId, sourceId: r.sourceId, files }, null, 2);
    writeNew(join(partial, DISPLACED_MANIFEST_FILE), manifest, 0o600);
    syncDir(partial);
    renameSync(partial, join(restoreDir(dataDir), name));
    syncDir(restoreDir(dataDir));
    return { dir: name, files };
  } catch (err) {
    rmSync(partial, { recursive: true, force: true });
    throw err;
  }
}

/** Unfinished operations other than the move, read from the displaced copy (the live file is never opened). */
function otherUnfinishedIn(stateDb: string, operationId: string): string[] {
  return withPrivateCopy(stateDb, (db) => (db.prepare('SELECT operation_id AS id, kind, status FROM operation').all() as { id: string; kind: string; status: string }[]))
    .filter((o) => (UNFINISHED_STATUSES as readonly string[]).includes(o.status) && o.id !== operationId)
    .map((o) => o.kind);
}

/** Verified private copies of `records`, ready to be renamed into place, so running out of space is found before anything is replaced. */
function stage(dataDir: string, from: string, records: FileRecord[]): string {
  const dir = join(restoreDir(dataDir), STAGED_DIRNAME);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { mode: 0o700 });
  for (const r of records) {
    if (r.sha256 === null) continue;
    writeNew(join(dir, r.name), readFileSync(join(from, r.name)), r.mode);
    if (sha256(readFileSync(join(dir, r.name))) !== r.sha256) throw new Error(`the kept copy of ${r.name} does not match its recorded SHA-256`);
  }
  syncDir(dir);
  return dir;
}

/** Puts one file, with its side files, at `records`, from the staged copies, and reads it back. */
function place(dataDir: string, staged: string, name: string, records: FileRecord[]): void {
  const group = records.filter((r) => r.name === name || SIDES.some((s) => r.name === name + s));
  if (DATABASES.includes(name)) {
    // Never a restored database beside another one's WAL.
    for (const s of [...SIDES, '-shm']) rmSync(join(dataDir, name + s), { force: true });
    syncDir(dataDir);
  }
  for (const r of group) {
    if (r.sha256 === null) rmSync(join(dataDir, r.name), { force: true });
    else renameSync(join(staged, r.name), join(dataDir, r.name));
  }
  syncDir(dataDir);
  const wrong = mismatches(dataDir, group);
  if (wrong.length > 0) throw new Error(`${wrong.join(' and ')} did not read back as written`);
}

/** Keeps files that are neither the displaced nor the wanted version (another build ran in between) before they are replaced. */
function keepUnexpected(dataDir: string, r: StoredRequest, target: FileRecord[]): void {
  const dir = join(restoreDir(dataDir), r.displacedDir as string);
  for (const t of target) {
    const bytes = readOrNull(join(dataDir, t.name));
    if (bytes === null) continue;
    const found = sha256(bytes);
    if (found === t.sha256 || found === r.displaced.find((d) => d.name === t.name)?.sha256) continue;
    const kept = join(dir, `${t.name}.changed-during-restore-${found.slice(0, 16)}`);
    if (sha256(readOrNull(kept) ?? '') === found) continue; // an earlier start kept it
    rmSync(kept, { force: true });
    writeNew(kept, bytes, 0o600);
  }
  syncDir(dir);
}

function finish(dataDir: string, result: MigrationRestoreOutcome): RestoreRun {
  writeFileAtomicSync(resultPath(dataDir), JSON.stringify(result, null, 2));
  rmSync(join(restoreDir(dataDir), STAGED_DIRNAME), { recursive: true, force: true });
  removeDurably(requestPath(dataDir));
  return { state: 'done', result };
}

/**
 * Carries out a recorded restore. Called once per start, by the process that
 * owns the data directory, before any store, cache or window exists.
 * Synchronous: nothing else runs meanwhile.
 */
export function runMigrationRestore(dataDir: string, options: RunOptions = {}): RestoreRun {
  const now = options.now ?? new Date();
  const at = options.at ?? (() => undefined);
  const blocked = (why: string): RestoreRun => ({
    state: 'blocked',
    message:
      `Restore to before migration could not be completed or undone: ${why}. Vermilian has not opened its data. ` +
      `Start it again to retry. The data and the evidence are in ${restoreDir(dataDir)}; see "Restore to before migration" in the RUNBOOK.`,
  });

  let r: StoredRequest;
  try {
    const raw = readOrNull(requestPath(dataDir));
    if (raw === null) return { state: 'none' };
    const parsed = parseRequest(raw.toString('utf8'));
    if (!parsed) return blocked('its record cannot be read, so how far it got is not known');
    r = parsed;
  } catch (err) {
    return blocked(reasonOf(err));
  }

  try {
    if (r.phase === 'requested') {
      const ready = prepare(dataDir, r, now, at);
      if (!ready.ok) return finish(dataDir, { outcome: 'refused', message: ready.problem, displacedDir: null, finishedAt: now.toISOString() });
      r = ready.request;
    }
    if (r.phase === 'replacing') {
      try {
        const source = checkSource(dataDir, r);
        if (!source.ok) throw new Error(source.problem);
        const target = targetRecords(source.manifest);
        if (mismatches(dataDir, target).length > 0) {
          const timers = timerRefusals(dataDir);
          if (timers.length > 0) throw new Error(timers.join(' '));
          keepUnexpected(dataDir, r, target);
          const staged = stage(dataDir, source.dir, target);
          at('before-replace');
          for (const name of RESTORE_ORDER) {
            // The commit point: everything else, the legacy cache first of all, is verified in place.
            if (name === 'workspace-storage.json') {
              const wrong = mismatches(dataDir, target.filter((t) => t.name !== name));
              if (wrong.length > 0) throw new Error(`${wrong.join(' and ')} did not verify against the migration source`);
            }
            place(dataDir, staged, name, target);
            at(`after-${name}`);
          }
          const wrong = mismatches(dataDir, target);
          if (wrong.length > 0) throw new Error(`${wrong.join(' and ')} did not verify against the migration source`);
        }
        at('before-finish');
        const cache = wanted(source.manifest, 'workspace-config.json').sha256 !== null;
        return finish(dataDir, {
          outcome: 'restored',
          message:
            `The local data is back as it was on ${source.manifest.createdAt}, and every file was verified against the migration source. ` +
            (cache ? 'The workspace layout copy (workspace-config.json) from before the move was put back. ' : 'There was no workspace layout copy (workspace-config.json) before the move, so none is in use now. ') +
            'Worklogs already sent to YouTrack or Jira were not changed.',
          displacedDir: join(restoreDir(dataDir), r.displacedDir as string),
          finishedAt: now.toISOString(),
        });
      } catch (err) {
        if (err instanceof SimulatedCrash) throw err;
        r = { ...r, phase: 'putting-back', problem: reasonOf(err) };
        saveRequest(dataDir, r);
      }
    }
    // Putting back: the displaced files, side files included.
    const from = join(restoreDir(dataDir), r.displacedDir as string);
    at('put-back');
    keepUnexpected(dataDir, r, r.displaced);
    if (mismatches(dataDir, r.displaced).length > 0) {
      const staged = stage(dataDir, from, r.displaced);
      for (const name of RESTORE_ORDER) place(dataDir, staged, name, r.displaced);
      const wrong = mismatches(dataDir, r.displaced);
      if (wrong.length > 0) throw new Error(`${wrong.join(' and ')} could not be put back`);
    }
    return finish(dataDir, { outcome: 'put-back', message: `It stopped because: ${r.problem ?? 'unknown'}. The data that was here before the restore was put back and verified.`, displacedDir: from, finishedAt: now.toISOString() });
  } catch (err) {
    if (err instanceof SimulatedCrash) throw err;
    return blocked(reasonOf(err));
  }
}

/** Everything before the first replacement: the checks, the displaced copy, and the record that replacing begins. */
function prepare(dataDir: string, r: StoredRequest, now: Date, at: (p: RestoreKillPoint) => void): { ok: true; request: StoredRequest } | { ok: false; problem: string } {
  let displaced: { dir: string; files: FileRecord[] } | null = null;
  try {
    const refuse = (why: string): never => {
      throw new Error(why);
    };
    const installation = JSON.parse(readFileSync(join(dataDir, INSTALLATION_FILENAME), 'utf8')) as { installationId?: unknown };
    if (installation.installationId !== r.installationId) refuse('The restore was confirmed on another installation.');
    const timers = timerRefusals(dataDir);
    if (timers.length > 0) refuse(timers.join(' '));
    const move = moveInForce(dataDir);
    if (!move.ok) refuse(move.problem);
    else if (move.operationId !== r.operationId) refuse('This computer\'s workspaces were moved again since the restore was confirmed.');
    const source = checkSource(dataDir, r);
    if (!source.ok) refuse(source.problem);
    // This request's own copies from a start that stopped before recording one: nothing was replaced then, so the live files still hold it all.
    for (const n of readdirSync(restoreDir(dataDir))) {
      if (n.startsWith('.partial-') || (DISPLACED_NAME.test(n) && n.endsWith(`-${r.id.slice(0, 8)}`))) rmSync(join(restoreDir(dataDir), n), { recursive: true, force: true });
    }
    at('before-displace');
    displaced = displace(dataDir, r, now);
    at('after-displace');
    const others = otherUnfinishedIn(join(restoreDir(dataDir), displaced.dir, 'vermilian-state.sqlite'), r.operationId);
    if (others.length > 0) refuse(othersUnfinished(others));
    // Staged once here only to find a full disk or an unreadable source before anything is replaced.
    if (source.ok) stage(dataDir, source.dir, targetRecords(source.manifest));
    const next: StoredRequest = { ...r, phase: 'replacing', displacedDir: displaced.dir, displaced: displaced.files };
    saveRequest(dataDir, next);
    return { ok: true, request: next };
  } catch (err) {
    if (err instanceof SimulatedCrash) throw err;
    // Nothing was replaced, so the copy of unchanged data is not evidence of anything.
    if (displaced) rmSync(join(restoreDir(dataDir), displaced.dir), { recursive: true, force: true });
    return { ok: false, problem: `${reasonOf(err)}.` };
  }
}
