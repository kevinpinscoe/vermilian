// Why a tracker read of one ticket failed (VERM-203): the one availability
// classification Vermilian uses, for YouTrack and Jira. It is the Runway rule
// (VERM-84) generalized, and the Runway refresh, the Runway add and every other
// single-ticket read classify through it, so they cannot disagree.
//
// No Electron, no React: safe in either process and under vitest.
//
// A failure is about the ticket, or about the connection:
//
//   status            scope       class
//   403               ticket      not-readable           (permission denied)
//   404               ticket      missing-or-unreadable  (deleted, moved, or not
//                                                         visible to this account:
//                                                         the tracker answers 404
//                                                         for all three)
//   410               ticket      missing                (the tracker says it is gone)
//   401               connection  unauthorized
//   408, 504, abort   connection  timeout
//   no answer         connection  network                (offline, DNS, TLS, refused)
//   other 5xx         connection  server
//   any other         connection  rejected               (400, 409, 429, …)
//   (no credential)   connection  credential             (never reached the tracker; for a
//                                                         workspace connection, `credential`
//                                                         says whether the reference is missing
//                                                         or its configured source failed)
//   (context changed) connection  superseded             (the workspace, connection or
//                                                         credential changed during the
//                                                         read; its answer was discarded,
//                                                         VERM-204)
//   anything else     connection  local                  (Vermilian's own error; never
//                                                         sent, so nothing about the ticket)
//
// A read that is not about one ticket — a list, such as the project list
// (VERM-233) — classifies through classifyTrackerListError: there a 403 is the
// account's permission to read at all (connection, forbidden), and a 404 or
// 410 is the server's answer, not a ticket's (connection, rejected).
//
// Only the three ticket classes say anything about the ticket. Authentication,
// permission to connect, timeouts, the network and the tracker's own failures
// never mark a ticket unavailable. A 404 is never taken as proof of deletion.

export type TicketAvailabilityState = 'missing-or-unreadable' | 'not-readable' | 'missing';

export type ConnectionFailureCause = 'unauthorized' | 'forbidden' | 'credential' | 'timeout' | 'network' | 'server' | 'rejected' | 'local' | 'superseded';

/**
 * Which credential failed, for a workspace connection (VERM-233): a reference
 * that is missing (none chosen, malformed, or nothing configured for it here)
 * or one whose configured source failed. Names only: never a value, command
 * or path.
 */
export interface CredentialFailureDetail {
  /**
   * missing: no reference, or nothing provides it here. source-failed: its
   * configured source failed. binding: the reference belongs on this computer
   * to another tracker or service (VERM-233 review), so it was not resolved.
   */
  kind: 'missing' | 'source-failed' | 'binding';
  credentialRef: string | null;
  workspaceId: string | null;
}

export type TicketReadFailure =
  | { scope: 'ticket'; state: TicketAvailabilityState; status: number; message: string }
  | { scope: 'connection'; cause: ConnectionFailureCause; status: number | null; message: string; credential?: CredentialFailureDetail };

/** A key-shaped search term whose direct lookup failed: what was asked, and why it failed. */
export interface KeyLookupFailure {
  key: string;
  failure: TicketReadFailure;
}

export function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

export function messageOf(err: unknown, fallback: string): string {
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message ? message : fallback;
}

/** No answer in time: 408, 504, or an aborted or timed-out fetch. */
export function isTimeout(err: unknown): boolean {
  const e = err as { name?: unknown; code?: unknown; cause?: { name?: unknown; code?: unknown } } | null;
  const names = [e?.name, e?.code, e?.cause?.name, e?.cause?.code].filter((v): v is string => typeof v === 'string');
  return statusOf(err) === 408 || statusOf(err) === 504 || names.some((n) => n === 'TimeoutError' || n === 'AbortError' || n.includes('TIMEOUT'));
}

/** No answer at all: fetch's TypeError, or a socket/DNS/TLS error code. */
export function isNetworkError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  const e = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
  const codes = [e?.code, e?.cause?.code].filter((v): v is string => typeof v === 'string');
  return e?.name === 'FetchError' || codes.some((c) => /^(E[A-Z_]+|UND_ERR_[A-Z_]+|ERR_TLS_[A-Z_]+|CERT_[A-Z_]+)$/.test(c));
}

/**
 * Classifies a thrown tracker error ({ status, message } from the YouTrack and
 * Jira clients, or a fetch failure). An error already classified passes through.
 */
export function classifyTicketReadError(err: unknown): TicketReadFailure {
  const known = trackerFailureOf(err);
  if (known) return known;
  const status = statusOf(err);
  const message = messageOf(err, status === undefined ? 'The tracker could not be reached.' : `HTTP ${status}`);
  switch (status) {
    case 403:
      return { scope: 'ticket', state: 'not-readable', status, message };
    case 404:
      return { scope: 'ticket', state: 'missing-or-unreadable', status, message };
    case 410:
      return { scope: 'ticket', state: 'missing', status, message };
    case 401:
      return { scope: 'connection', cause: 'unauthorized', status, message };
  }
  const reason = (err as { reason?: unknown } | null)?.reason;
  if (reason === 'credential') return { scope: 'connection', cause: 'credential', status: null, message };
  if (reason === 'superseded') return { scope: 'connection', cause: 'superseded', status: null, message };
  if (isTimeout(err)) return { scope: 'connection', cause: 'timeout', status: status ?? null, message };
  if (status === undefined) return { scope: 'connection', cause: isNetworkError(err) ? 'network' : 'local', status: null, message };
  if (status >= 500) return { scope: 'connection', cause: 'server', status, message };
  return { scope: 'connection', cause: 'rejected', status, message };
}

/**
 * Classifies a failed list read (VERM-233: the project list), which is about
 * the connection, never a ticket: 403 is forbidden, 404 and 410 rejected.
 */
export function classifyTrackerListError(err: unknown): TicketReadFailure {
  const f = classifyTicketReadError(err);
  if (f.scope === 'connection') return f;
  return { scope: 'connection', cause: f.status === 403 ? 'forbidden' : 'rejected', status: f.status, message: f.message };
}

/** Whether the failure says the ticket itself cannot be read (never a connection failure). */
export function isTicketUnavailable(f: TicketReadFailure): boolean {
  return f.scope === 'ticket';
}

/** The plain-language summary of a failure. UI-free; views may word it their own way. */
export function describeTicketReadFailure(f: TicketReadFailure): string {
  if (f.scope === 'ticket') {
    switch (f.state) {
      case 'missing-or-unreadable':
        return 'Unavailable — deleted, moved, or not visible to this account.';
      case 'not-readable':
        return 'Permission denied.';
      case 'missing':
        return 'The tracker reports that this resource is gone.';
    }
  }
  switch (f.cause) {
    case 'unauthorized':
      return 'Authentication required.';
    case 'forbidden':
      return 'The tracker account is not permitted to read this.';
    case 'credential':
      return `No usable credential: ${f.message}`;
    case 'timeout':
      return 'The tracker did not answer in time.';
    case 'network':
      return 'Unable to connect to the tracker.';
    case 'server':
      return `Tracker returned a server error (HTTP ${f.status}).`;
    case 'rejected':
      return `The tracker rejected the request (HTTP ${f.status}): ${f.message}`;
    case 'local':
      return `The request could not be made: ${f.message}`;
    case 'superseded':
      return 'The tracker connection changed; reading again.';
  }
}

// ── Across the Electron IPC boundary ─────────────────────────────────────────
//
// Electron passes only an Error's message from an ipcMain.handle rejection to
// the renderer (a plain object becomes "[object Object]"), and contextBridge
// drops custom properties. So the main process throws an Error whose message
// carries the classified failure after a marker, and the renderer rebuilds a
// TrackerReadError from it with readTracker().

const MARKER = '⟦vermilian-tracker-failure:';
const END = '⟧';

/** An Error carrying a classified tracker failure; its message is the summary. */
export class TrackerReadError extends Error {
  readonly failure: TicketReadFailure;
  constructor(failure: TicketReadFailure) {
    super(describeTicketReadFailure(failure));
    this.name = 'TrackerReadError';
    this.failure = failure;
  }
}

/** The Error the main process throws across IPC for a tracker failure. */
export function trackerIpcError(err: unknown): Error {
  const failure = classifyTicketReadError(err);
  return new Error(`${describeTicketReadFailure(failure)} ${MARKER}${JSON.stringify(failure)}${END}`, { cause: err });
}

const SCOPES = new Set(['ticket', 'connection']);

function isFailure(v: unknown): v is TicketReadFailure {
  const f = v as Partial<Record<string, unknown>> | null;
  if (!f || typeof f !== 'object' || !SCOPES.has(f.scope as string) || typeof f.message !== 'string') return false;
  if (f.scope === 'ticket') return ['missing-or-unreadable', 'not-readable', 'missing'].includes(f.state as string) && typeof f.status === 'number';
  return ['unauthorized', 'forbidden', 'credential', 'timeout', 'network', 'server', 'rejected', 'local', 'superseded'].includes(f.cause as string)
    && (f.status === null || typeof f.status === 'number')
    && (f.credential === undefined || isCredentialDetail(f.credential));
}

function isCredentialDetail(v: unknown): v is CredentialFailureDetail {
  const d = v as Partial<Record<string, unknown>> | null;
  const name = (x: unknown) => x === null || typeof x === 'string';
  return !!d && typeof d === 'object' && (d.kind === 'missing' || d.kind === 'source-failed' || d.kind === 'binding') && name(d.credentialRef) && name(d.workspaceId);
}

/** The classified failure in an error, its message, or null. */
export function trackerFailureOf(err: unknown): TicketReadFailure | null {
  if (err instanceof TrackerReadError) return err.failure;
  const message = typeof err === 'string' ? err : (err as { message?: unknown } | null)?.message;
  if (typeof message !== 'string') return null;
  const start = message.lastIndexOf(MARKER);
  if (start < 0) return null;
  const end = message.indexOf(END, start);
  if (end < 0) return null;
  try {
    const parsed: unknown = JSON.parse(message.slice(start + MARKER.length, end));
    return isFailure(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Awaits a tracker read made across IPC and, if it failed with a classified
 * failure, rethrows it as a TrackerReadError whose message is the plain summary.
 * Any other error is rethrown unchanged.
 */
export async function readTracker<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (e) {
    const failure = trackerFailureOf(e);
    throw failure ? new TrackerReadError(failure) : e;
  }
}
