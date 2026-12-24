// Timer checkpoint and recovery (VERM-168). The main process owns the file and
// every decision about logging recovered time, because it lives for the whole
// run: the renderer's views come and go (Settings replaces the board), and
// recovery that ran on every mount logged a live timer's time again.
//
// Files in userData:
//   timer-state.json   the running timer's checkpoint, written every 5 s
//   timer-recovery-<id>[.claimed-<pid>].json
//                      time from an earlier run still to be logged or decided
//
// Rules:
// - Every file operation runs in one queue, in call order. A save writes its own
//   temporary file and renames it into place; a failed one cleans up and never
//   blocks the next.
// - Before a worklog is sent, the file is marked `posting`. Once YouTrack
//   accepts it the file is removed (or, if that fails, marked `posted`). So a
//   crash or a failed clear after the worklog was accepted leaves `posting` or
//   `posted`, which is never posted again automatically.
// - A stopped timer's late checkpoints are ignored.
// - Recovery runs at most once per run, only for files from runs that have
//   ended: never this run's own checkpoint, nor one another running Vermilian
//   owns. A plain checkpoint (a genuine crash) is logged once. A `posting` one,
//   or a post whose answer was lost, is put to the user and never re-posted
//   silently. A post that failed before sending keeps its file for the next
//   start, the only automatic retry.
// - Refused means known to have logged nothing (VERM-206): a failure before
//   sending, a tracker rejection or an authentication failure. HTTP 408, 429,
//   any 5xx, a dropped connection or a timeout is uncertain, never a refusal.
// - A tracker rejection or an authentication failure at recovery is held
//   (VERM-207): the file is marked `held` and kept, across restarts, until the
//   user logs it (to this or another ticket), says it is already logged, or
//   discards it with an explicit confirmation. Held time is never sent again
//   on its own; after an authentication failure it is sent only once a
//   credential check passes.
import crypto from 'node:crypto';
import fsp from 'fs/promises';
import path from 'node:path';
import { app } from 'electron';

import type {
  HeldWorklog,
  HeldWorklogAction as HeldAction,
  HeldWorklogResult as HeldResult,
  TimerCheckpointData,
  TimerRecoveryReport as RecoveryReport,
  TimerStopResult as StopResult,
  TimerStopWithoutLoggingResult as StopWithoutLoggingResult,
  UncertainWorklog,
  WorklogRefusalReason,
  UncertainWorklogAction as UncertainAction,
  UncertainWorklogResult as ResolveResult,
} from '../../shared/ipc';

export type { TimerCheckpointData, RecoveryReport, StopResult, StopWithoutLoggingResult, UncertainWorklog, UncertainAction, ResolveResult, HeldWorklog, HeldAction, HeldResult };

type Phase = 'running' | 'posting' | 'posted' | 'held';

interface StoredCheckpoint extends TimerCheckpointData {
  v?: 2;
  phase?: Phase;
  runId?: string;
  pid?: number;
  postId?: string;
  minutes?: number;
  /** The post was sent and its answer lost (as opposed to Vermilian stopping mid-post). */
  lost?: boolean;
  /** Phase `held` (VERM-207): why the tracker refused it, its message, and when. */
  held?: { cause: HeldCause; error: string; at: number; reason?: WorklogRefusalReason };
}

type HeldCause = HeldWorklog['cause'];

/**
 * Why a refused post is known to have logged nothing (VERM-206):
 * - not-sent: it failed before the worklog was sent (`notSent`, no connection);
 * - rejected: YouTrack refused it (400, 404, 410, 422);
 * - unauthorized: authentication or permission (401, 403).
 * Only `not-sent` is proof enough for an automatic retry. Rejected and
 * unauthorized time is held for the user (VERM-207).
 */
export type RefusalCause = 'not-sent' | 'rejected' | 'unauthorized';

export type PostOutcome =
  | { kind: 'ok' }
  | { kind: 'refused'; cause: RefusalCause; error: string; reason?: WorklogRefusalReason }
  | { kind: 'unknown'; error: string };

export type WorklogPoster = (issueId: string, minutes: number, worklogType: string) => Promise<PostOutcome>;

/** Whether the tracker accepts Vermilian's credential now (VERM-207). Never posts anything. */
export type CredentialCheck = () => Promise<{ ok: true } | { ok: false; error: string }>;

const REJECTED = new Set([400, 404, 410, 422]);
const UNAUTHORIZED = new Set([401, 403]);

/**
 * Whether a worklog post is known to have logged nothing (VERM-206, VERM-205's
 * table). A failure before sending, a tracker rejection (400, 404, 410, 422) or
 * an authentication/permission failure (401, 403) is a refusal. Everything else
 * is uncertain and never re-posted on its own: 408, 429, any 5xx, a dropped
 * connection, a timeout, or any status not listed. YouTrack may have created
 * the worklog before answering with an error.
 */
export function classifyWorklogError(e: unknown): PostOutcome {
  const err = e as { status?: unknown; message?: string; notSent?: boolean } | null | undefined;
  const error = err?.message ?? 'Failed to post worklog.';
  if (err?.notSent === true) return { kind: 'refused', cause: 'not-sent', error };
  if (typeof err?.status === 'number') {
    if (REJECTED.has(err.status)) return { kind: 'refused', cause: 'rejected', error };
    if (UNAUTHORIZED.has(err.status)) return { kind: 'refused', cause: 'unauthorized', error };
  }
  return { kind: 'unknown', error };
}

/**
 * Why a refusal happened, where the project's own setting can tell (VERM-290).
 * Not every 403 means time tracking is off: only a setting read as off says
 * so. Any other 403 (or one whose setting cannot be read) is `forbidden`, a
 * likely permission problem. A 400 is explained only when the setting is off.
 * The classification itself (refused, its cause) is never changed.
 */
export async function explainWorklogRefusal(
  e: unknown,
  outcome: PostOutcome,
  timeTrackingEnabled: () => Promise<boolean>,
): Promise<PostOutcome> {
  if (outcome.kind !== 'refused' || outcome.cause === 'not-sent') return outcome;
  const status = (e as { status?: unknown } | null | undefined)?.status;
  if (status !== 403 && status !== 400) return outcome;
  let enabled: boolean | null;
  try {
    enabled = await timeTrackingEnabled();
  } catch {
    enabled = null;
  }
  if (enabled === false) return { ...outcome, reason: 'time-tracking-off' };
  if (status === 403) return { ...outcome, reason: 'forbidden' };
  return outcome;
}

export const MIN_RECOVER_MS = 60_000;
const LIVE = 'timer-state.json';
const RECOVERY_RE = /^timer-recovery-([0-9a-f]{8,32})(?:\.claimed-(\d+))?\.json$/;

const message = (e: unknown) => (e as { message?: string })?.message ?? String(e);
const code = (e: unknown) => (e as { code?: string })?.code;

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return code(e) === 'EPERM';
  }
}

function isCheckpoint(v: unknown): v is StoredCheckpoint {
  const c = v as StoredCheckpoint;
  return Boolean(c) && typeof c.issueId === 'string' && typeof c.checkpointWorkMs === 'number';
}

const identity = (d: TimerCheckpointData) => `${d.issueId}|${d.startedAt}`;
const checkpointOnly = (d: TimerCheckpointData): TimerCheckpointData => ({
  issueId: d.issueId,
  issueReadableId: d.issueReadableId,
  summary: d.summary,
  worklogType: d.worklogType,
  checkpointWorkMs: d.checkpointWorkMs,
  startedAt: d.startedAt,
});

export interface StoreOptions {
  dir: () => string;
  post?: WorklogPoster;
  checkCredential?: CredentialCheck;
  runId?: string;
  pid?: number;
  isAlive?: (pid: number) => boolean;
}

interface Pending {
  entry: UncertainWorklog;
  file: string;
  record: StoredCheckpoint;
  deferred: boolean;
}

interface Held {
  entry: HeldWorklog;
  file: string;
  record: StoredCheckpoint;
  /** "Keep holding": not asked again in this run; asked at the next start. */
  kept: boolean;
}

export class TimerCheckpointStore {
  private queue: Promise<unknown> = Promise.resolve();
  private tmpCount = 0;
  private finished = new Set<string>();
  /** Timers whose Stop & log was refused but whose checkpoint stayed marked `posting` (VERM-290). */
  private refusedPosting = new Set<string>();
  private recovered = false;
  private pending = new Map<string, Pending>();
  private holds = new Map<string, Held>();
  private readonly runId: string;
  private readonly pid: number;
  private readonly isAlive: (pid: number) => boolean;
  private poster: WorklogPoster | undefined;
  private credentialCheck: CredentialCheck | undefined;

  constructor(private readonly opts: StoreOptions) {
    this.runId = opts.runId ?? crypto.randomUUID();
    this.pid = opts.pid ?? process.pid;
    this.isAlive = opts.isAlive ?? defaultIsAlive;
    this.poster = opts.post;
    this.credentialCheck = opts.checkCredential;
  }

  setPoster(post: WorklogPoster): void {
    this.poster = post;
  }

  setCredentialCheck(check: CredentialCheck): void {
    this.credentialCheck = check;
  }

  /** Resolves once every operation queued so far has finished (VERM-204: exit on a signal). */
  idle(): Promise<void> {
    return this.run(async () => undefined);
  }

  /** Run `fn` after every earlier operation, whether that succeeded or not. */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private file(name: string): string {
    return path.join(this.opts.dir(), name);
  }

  private async atomicWrite(target: string, value: StoredCheckpoint): Promise<void> {
    this.tmpCount += 1;
    const tmp = `${target}.${this.pid}.${this.runId.slice(0, 8)}.${this.tmpCount}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify(value), 'utf8');
      await fsp.rename(tmp, target);
    } catch (e) {
      await fsp.unlink(tmp).catch(() => undefined);
      throw e;
    }
  }

  private async readJson(target: string): Promise<StoredCheckpoint | null | 'invalid'> {
    let raw: string;
    try {
      raw = await fsp.readFile(target, 'utf8');
    } catch (e) {
      if (code(e) === 'ENOENT') return null;
      throw e;
    }
    try {
      const v = JSON.parse(raw) as unknown;
      return isCheckpoint(v) ? v : 'invalid';
    } catch {
      return 'invalid';
    }
  }

  /** Remove a file; true when it is gone (or never existed). */
  private async remove(target: string): Promise<boolean> {
    try {
      await fsp.unlink(target);
      return true;
    } catch (e) {
      return code(e) === 'ENOENT';
    }
  }

  private stamp(d: TimerCheckpointData, extra: Partial<StoredCheckpoint> = {}): StoredCheckpoint {
    return { ...checkpointOnly(d), v: 2, phase: 'running', runId: this.runId, pid: this.pid, ...extra };
  }

  private async post(issueId: string, minutes: number, worklogType: string): Promise<PostOutcome> {
    if (!this.poster) return { kind: 'refused', cause: 'not-sent', error: 'Worklog posting is not available.' };
    try {
      return await this.poster(issueId, minutes, worklogType);
    } catch (e) {
      // A poster that throws has not classified the failure: never assume it was not sent.
      return { kind: 'unknown', error: message(e) };
    }
  }

  /** After YouTrack accepted the worklog: remove the file, or at least mark it posted. */
  private async settle(target: string, record: StoredCheckpoint): Promise<void> {
    if (await this.remove(target)) return;
    await this.atomicWrite(target, { ...record, phase: 'posted' }).catch(() => undefined);
    // If that failed too the file stays `posting`: the next start asks, never re-posts.
  }

  // ─── The running timer ──────────────────────────────────────────────────────

  write(data: TimerCheckpointData): Promise<void> {
    return this.run(async () => {
      if (this.finished.has(identity(data))) return; // a late tick from a stopped timer
      await this.atomicWrite(this.file(LIVE), this.stamp(data));
    });
  }

  /** Remove the running checkpoint. Rejects when it could not be removed. */
  clear(): Promise<void> {
    return this.run(async () => {
      try {
        await fsp.unlink(this.file(LIVE));
      } catch (e) {
        if (code(e) !== 'ENOENT') throw e;
      }
    });
  }

  read(): Promise<TimerCheckpointData | null> {
    return this.run(async () => {
      const v = await this.readJson(this.file(LIVE)).catch(() => null);
      return v && v !== 'invalid' ? checkpointOnly(v) : null;
    });
  }

  /** Stop & log: post the timer's time once, with the file marked while it is in flight. */
  stopAndLog(data: TimerCheckpointData, minutes: number): Promise<StopResult> {
    return this.run(async () => {
      const live = this.file(LIVE);
      const record = this.stamp(data, { phase: 'posting', postId: crypto.randomUUID(), minutes });
      try {
        await this.atomicWrite(live, record);
      } catch (e) {
        // Without the mark, a crash after the post would leave a plain checkpoint
        // that is logged again. Remove the checkpoint instead, or log nothing.
        if (!(await this.remove(live))) {
          return { status: 'refused', error: `Could not save the timer state, so nothing was logged: ${message(e)}` };
        }
      }

      const outcome = await this.post(data.issueId, minutes, data.worklogType);
      if (outcome.kind === 'ok') {
        this.finished.add(identity(data));
        await this.settle(live, record);
        return { status: 'logged', minutes };
      }
      if (outcome.kind === 'refused') {
        // Nothing was logged: keep the timer and its checkpoint for a crash.
        try {
          await this.atomicWrite(live, this.stamp(data));
          this.refusedPosting.delete(identity(data));
        } catch {
          // Still marked `posting`, though known not logged (VERM-290 may clear it).
          this.refusedPosting.add(identity(data));
        }
        return outcome.reason
          ? { status: 'refused', error: outcome.error, reason: outcome.reason }
          : { status: 'refused', error: outcome.error };
      }
      // Unknown answer: the timer ends; its time is put to the user.
      this.finished.add(identity(data));
      const id = crypto.randomBytes(8).toString('hex');
      const file = this.file(`timer-recovery-${id}.claimed-${this.pid}.json`);
      const lost: StoredCheckpoint = { ...record, lost: true };
      try {
        await this.atomicWrite(file, lost);
        await this.remove(live);
      } catch {
        // The `posting` checkpoint (if any) stays as timer-state.json; the next start asks about it.
      }
      const entry = this.track(id, file, lost, 'no-answer');
      return { status: 'uncertain', error: outcome.error, entry };
    });
  }

  /**
   * Stop without logging (VERM-290), after the user's explicit confirmation.
   * Sends nothing. Removes only the running timer's own checkpoint, so a crash
   * cannot log it later; held and uncertain time in recovery files is never
   * touched. A checkpoint marked `posting` or `posted` is removed only when its
   * post is known to have been refused, so time that may have been logged is
   * never discarded. A timer that has already ended is not stopped again.
   */
  stopWithoutLogging(data: TimerCheckpointData, confirmed: true): Promise<StopWithoutLoggingResult> {
    return this.run(async (): Promise<StopWithoutLoggingResult> => {
      if (confirmed !== true) {
        return { status: 'error', error: 'Stopping without logging needs an explicit confirmation; the timer keeps running.' };
      }
      const id = identity(data);
      if (this.finished.has(id)) {
        return { status: 'error', error: 'This timer has already ended; nothing was discarded.' };
      }
      const live = this.file(LIVE);
      let current: StoredCheckpoint | null | 'invalid';
      try {
        current = await this.readJson(live);
      } catch (e) {
        return { status: 'error', error: `Could not read the timer state, so the timer keeps running: ${message(e)}` };
      }
      const own = current && current !== 'invalid' && identity(current) === id ? current : null;
      if (own && own.phase && own.phase !== 'running' && !(own.phase === 'posting' && this.refusedPosting.has(id))) {
        return { status: 'error', error: 'Vermilian cannot tell whether this time was already sent, so nothing was discarded. It will ask about it at the next start.' };
      }
      if (own && !(await this.remove(live))) {
        return { status: 'error', error: 'Could not clear the saved timer state, so the timer keeps running. Nothing was logged.' };
      }
      this.finished.add(id);
      this.refusedPosting.delete(id);
      return { status: 'stopped', minutes: Math.max(1, Math.round(data.checkpointWorkMs / 60_000)) };
    });
  }

  private track(id: string, file: string, record: StoredCheckpoint, reason: UncertainWorklog['reason']): UncertainWorklog {
    const entry: UncertainWorklog = {
      id,
      issueId: record.issueId,
      issueReadableId: record.issueReadableId,
      summary: record.summary,
      minutes: record.minutes ?? Math.max(1, Math.round(record.checkpointWorkMs / 60_000)),
      reason,
    };
    this.pending.set(id, { entry, file, record, deferred: false });
    return entry;
  }

  private visibleUncertain(): UncertainWorklog[] {
    return [...this.pending.values()].filter((p) => !p.deferred).map((p) => p.entry);
  }

  private trackHeld(id: string, file: string, record: StoredCheckpoint): HeldWorklog {
    const held = record.held ?? { cause: 'rejected' as const, error: 'YouTrack refused this worklog.', at: Date.now() };
    const entry: HeldWorklog = {
      id,
      issueId: record.issueId,
      issueReadableId: record.issueReadableId,
      summary: record.summary,
      minutes: record.minutes ?? Math.max(1, Math.round(record.checkpointWorkMs / 60_000)),
      cause: held.cause,
      error: held.error,
      ...(held.reason ? { reason: held.reason } : {}),
      startedAt: record.startedAt,
      heldAt: held.at,
    };
    this.holds.set(id, { entry, file, record, kept: false });
    return entry;
  }

  private visibleHeld(): HeldWorklog[] {
    return [...this.holds.values()].filter((h) => !h.kept).map((h) => h.entry);
  }

  /** Mark a file held: the tracker refused it, so nothing was logged. */
  private holdRecord(record: StoredCheckpoint, minutes: number, cause: HeldCause, error: string, reason?: WorklogRefusalReason): StoredCheckpoint {
    const { postId: _postId, lost: _lost, ...rest } = record;
    return { ...rest, v: 2, phase: 'held', minutes, held: { cause, error, at: Date.now(), ...(reason ? { reason } : {}) } };
  }

  // ─── Recovery ───────────────────────────────────────────────────────────────

  /**
   * At most once per run: log time a crashed run left behind, and collect what
   * must be put to the user. Later calls (a view mounted again) log nothing and
   * return only the questions still open.
   */
  recover(): Promise<RecoveryReport> {
    if (this.recovered) {
      return this.run(async () => ({ logged: [], refused: [], uncertain: this.visibleUncertain(), held: this.visibleHeld() }));
    }
    this.recovered = true;
    return this.run(() => this.doRecover());
  }

  private ownedElsewhere(pid: number | undefined): boolean {
    return typeof pid === 'number' && pid !== this.pid && this.isAlive(pid);
  }

  private async doRecover(): Promise<RecoveryReport> {
    const report: RecoveryReport = { logged: [], refused: [], uncertain: [], held: [] };
    const dir = this.opts.dir();

    // 1. A checkpoint left by an ended run becomes a recovery file, so this
    //    run's own timer can never overwrite it.
    const live = await this.readJson(this.file(LIVE)).catch(() => null);
    if (live && live !== 'invalid' && live.runId !== this.runId && !this.ownedElsewhere(live.pid)) {
      const id = crypto.randomBytes(8).toString('hex');
      await fsp.rename(this.file(LIVE), this.file(`timer-recovery-${id}.json`)).catch(() => undefined);
    }

    // 2. Claim every recovery file no running Vermilian holds.
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return report;
    }
    for (const name of names.sort()) {
      const m = RECOVERY_RE.exec(name);
      if (!m) continue;
      const [, id, claimPid] = m;
      if (claimPid && this.ownedElsewhere(Number(claimPid))) continue;
      if (this.pending.has(id) || this.holds.has(id)) continue;
      const claimed = this.file(`timer-recovery-${id}.claimed-${this.pid}.json`);
      if (path.join(dir, name) !== claimed) {
        try {
          await fsp.rename(path.join(dir, name), claimed);
        } catch {
          continue; // another start took it
        }
      }
      await this.recoverOne(id, claimed, report);
    }
    report.uncertain = this.visibleUncertain();
    report.held = this.visibleHeld();
    return report;
  }

  private async recoverOne(id: string, file: string, report: RecoveryReport): Promise<void> {
    const record = await this.readJson(file).catch(() => null);
    if (!record || record === 'invalid') return; // unreadable: left for inspection, never posted
    if (record.phase === 'posted') {
      await this.remove(file);
      return;
    }
    if (record.phase === 'posting') {
      this.track(id, file, record, record.lost ? 'no-answer' : 'interrupted');
      return;
    }
    if (record.phase === 'held') {
      this.trackHeld(id, file, record); // asked again; never posted on its own
      return;
    }
    if (record.checkpointWorkMs < MIN_RECOVER_MS) {
      await this.remove(file);
      return;
    }
    const minutes = Math.round(record.checkpointWorkMs / 60_000);
    const marked: StoredCheckpoint = { ...record, v: 2, phase: 'posting', postId: crypto.randomUUID(), minutes };
    try {
      await this.atomicWrite(file, marked);
    } catch (e) {
      report.refused.push({ issueReadableId: record.issueReadableId, minutes, error: `Could not prepare the recovery: ${message(e)}` });
      return;
    }
    const outcome = await this.post(record.issueId, minutes, record.worklogType);
    if (outcome.kind === 'ok') {
      await this.settle(file, marked);
      report.logged.push({ issueReadableId: record.issueReadableId, minutes });
    } else if (outcome.kind === 'refused' && outcome.cause !== 'not-sent') {
      // YouTrack refused it: nothing was logged, and sending it again would be
      // refused again. Held for the user, never re-posted at the next start.
      const held = this.holdRecord(record, minutes, outcome.cause, outcome.error, outcome.reason);
      try {
        await this.atomicWrite(file, held);
      } catch {
        // The file stays `posting`: the next start asks about it, never re-posts it.
        this.track(id, file, marked, 'interrupted');
        return;
      }
      this.trackHeld(id, file, held);
    } else if (outcome.kind === 'refused') {
      // Proven not sent: the only case tried again on its own, at the next start.
      await this.atomicWrite(file, { ...record, phase: 'running' }).catch(() => undefined);
      report.refused.push({ issueReadableId: record.issueReadableId, minutes, error: outcome.error });
    } else {
      const lost: StoredCheckpoint = { ...marked, lost: true };
      await this.atomicWrite(file, lost).catch(() => undefined);
      this.track(id, file, lost, 'no-answer');
    }
  }

  /** The user's answer to "was this time logged?". Never posts unless asked to. */
  resolveUncertain(id: string, action: UncertainAction): Promise<ResolveResult> {
    return this.run(async () => {
      const p = this.pending.get(id);
      if (!p) return { status: 'gone' };
      if (action === 'later') {
        p.deferred = true;
        return { status: 'deferred' };
      }
      if (action === 'discard') {
        if (!(await this.remove(p.file))) {
          return { status: 'error', error: 'Could not remove the saved time; Vermilian will ask again next time it starts.' };
        }
        this.pending.delete(id);
        return { status: 'discarded' };
      }
      const record: StoredCheckpoint = { ...p.record, phase: 'posting', postId: crypto.randomUUID(), minutes: p.entry.minutes };
      try {
        await this.atomicWrite(p.file, record);
      } catch (e) {
        return { status: 'error', error: `Could not save the timer state, so nothing was logged: ${message(e)}` };
      }
      p.record = record;
      const outcome = await this.post(record.issueId, p.entry.minutes, record.worklogType);
      if (outcome.kind === 'ok') {
        await this.settle(p.file, record);
        this.pending.delete(id);
        return { status: 'logged' };
      }
      if (outcome.kind === 'refused' && outcome.cause !== 'not-sent') {
        // YouTrack refused the new submission: nothing was logged by it. Held (VERM-207).
        const held = this.holdRecord(record, p.entry.minutes, outcome.cause, outcome.error, outcome.reason);
        try {
          await this.atomicWrite(p.file, held);
        } catch {
          return { status: 'refused', error: outcome.error };
        }
        this.pending.delete(id);
        const entry = this.trackHeld(id, p.file, held);
        return { status: 'held', error: outcome.error, entry };
      }
      // Still undecided: the file stays `posting`, so it is asked about again, never posted silently.
      if (outcome.kind === 'unknown') {
        p.record = { ...record, lost: true };
        await this.atomicWrite(p.file, p.record).catch(() => undefined);
      }
      return { status: outcome.kind === 'refused' ? 'refused' : 'uncertain', error: outcome.error };
    });
  }

  /**
   * The user's choice for held time (VERM-207). Only `log` sends anything, and
   * then exactly once; its answer is classified like any other post.
   */
  resolveHeld(id: string, action: HeldAction): Promise<HeldResult> {
    return this.run(async () => {
      const h = this.holds.get(id);
      if (!h) return { status: 'gone' };
      switch (action.type) {
        case 'keep':
          h.kept = true;
          return { status: 'kept' };
        case 'already-logged':
        case 'discard': {
          if (action.type === 'discard' && action.confirmed !== true) {
            return { status: 'error', error: 'Discarding held time needs an explicit confirmation; nothing was discarded.' };
          }
          if (!(await this.remove(h.file))) {
            return { status: 'error', error: 'Could not remove the held time; Vermilian will ask again next time it starts.' };
          }
          this.holds.delete(id);
          return { status: action.type === 'discard' ? 'discarded' : 'marked-logged' };
        }
        case 'log': {
          const other = action.issueId?.trim();
          return this.logHeld(id, h, other && other.toUpperCase() !== h.entry.issueReadableId.toUpperCase() ? other.toUpperCase() : undefined);
        }
      }
      return { status: 'error', error: 'Unknown choice; nothing was changed.' };
    });
  }

  /** One new submission of held time, to its own ticket or to `otherTicket` (an ID such as TEST-2). */
  private async logHeld(id: string, h: Held, otherTicket: string | undefined): Promise<HeldResult> {
    if (h.entry.cause === 'unauthorized') {
      // Held until the credential works: check it first, and send nothing if it fails.
      const check = this.credentialCheck
        ? await this.credentialCheck().catch((e: unknown) => ({ ok: false as const, error: message(e) }))
        : { ok: false as const, error: 'The credential cannot be checked.' };
      if (!check.ok) {
        return { status: 'held', error: `YouTrack still does not accept the credential (${check.error}). Fix it in Settings, then try again; nothing was sent.`, entry: h.entry };
      }
    }
    const minutes = h.entry.minutes;
    const issueId = otherTicket ?? h.record.issueId;
    // Sent to another ticket, a lost answer must name that ticket: it is the one to check.
    const target = otherTicket
      ? { issueId, issueReadableId: otherTicket, summary: `(time from ${h.record.issueReadableId})` }
      : {};
    const record: StoredCheckpoint = { ...h.record, ...target, phase: 'posting', postId: crypto.randomUUID(), minutes };
    delete record.held;
    try {
      await this.atomicWrite(h.file, record);
    } catch (e) {
      return { status: 'error', error: `Could not save the timer state, so nothing was logged: ${message(e)}` };
    }
    const outcome = await this.post(issueId, minutes, record.worklogType);
    if (outcome.kind === 'ok') {
      await this.settle(h.file, record);
      this.holds.delete(id);
      return { status: 'logged' };
    }
    if (outcome.kind === 'refused') {
      // Nothing was logged: still held on its own ticket. A refusal of its own
      // ticket updates the reason; a failure before sending, or a refusal of
      // another ticket, keeps the earlier one.
      const own = outcome.cause !== 'not-sent' && !otherTicket;
      const cause = outcome.cause !== 'not-sent' && !otherTicket ? outcome.cause : h.entry.cause;
      const held = this.holdRecord(h.record, minutes, cause, own ? outcome.error : h.entry.error, own ? outcome.reason : h.entry.reason);
      await this.atomicWrite(h.file, held).catch(() => undefined); // if that fails the file stays `posting`: asked, never re-posted
      this.holds.delete(id);
      const entry = this.trackHeld(id, h.file, held);
      return { status: 'held', error: outcome.error, entry };
    }
    // The answer was lost: the time may now be logged. Ask, never post again on its own.
    const lost: StoredCheckpoint = { ...record, lost: true };
    await this.atomicWrite(h.file, lost).catch(() => undefined);
    this.holds.delete(id);
    const entry = this.track(id, h.file, lost, 'no-answer');
    return { status: 'uncertain', error: outcome.error, entry };
  }
}

// ─── The app's store ──────────────────────────────────────────────────────────

let store: TimerCheckpointStore | undefined;

export function timerStore(): TimerCheckpointStore {
  store ??= new TimerCheckpointStore({ dir: () => app.getPath('userData') });
  return store;
}

export function writeCheckpoint(data: TimerCheckpointData): Promise<void> {
  return timerStore().write(data);
}

export function readCheckpoint(): Promise<TimerCheckpointData | null> {
  return timerStore().read();
}

export function clearCheckpoint(): Promise<void> {
  return timerStore().clear();
}
