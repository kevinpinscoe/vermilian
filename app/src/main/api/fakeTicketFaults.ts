// e2e only (VERM-203): make chosen tickets fail in the fake trackers.
//
// VERMILIAN_E2E_TICKET_FAULTS is a JSON map from a ticket key to the failure
// its read should produce:
//   a number      → the tracker answers that HTTP status ({ status, message })
//   "network"     → no answer at all (fetch's TypeError, ECONNREFUSED)
//   "timeout"     → a timed-out request
//   "unknown-key" → Jira JQL rejecting the key (400, "does not exist for field 'key'")
//   "slow"        → answers normally, but only after E2E_SLOW_MS (VERM-204: a late
//                   response, to switch workspace or credential while it is in flight)
//   "hold"        → waits until releaseTicketReadsForTests, then answers normally
//   "hold-fail"   → waits likewise, then answers HTTP 503 (VERM-204: a late
//                   success or failure, synchronized by the spec rather than a sleep)
//   "empty"       → answers successfully with nothing (VERM-233: the key
//                   "projects:list" for a YouTrack that genuinely has no projects)
// A key prefixed "board:" applies to the Jira board-membership check for that
// key instead of the ticket read; "project:" to a YouTrack project's list
// (VERM-204); the key "projects:list" to the YouTrack project list (VERM-233); "articles:list" to the
// workspace configuration articles' listing (VERM-279); the key "probe:jira" to the fake Jira's token probe, which every
// Jira provider build makes (VERM-204: a build in flight during a credential change). Read on every call, so one launch's map holds, unless a spec
// replaces it while the app runs (setTicketFaultsForTests, VERM-204: Retry
// after the tracker recovers).

import { refFromE2eFakeYouTrackToken } from '../../shared/e2eFakeCredentials';

export type TicketFault = number | 'network' | 'timeout' | 'unknown-key' | 'slow' | 'hold' | 'hold-fail' | 'empty';
const DELAYS = new Set<unknown>(['slow', 'hold', 'hold-fail']);
/** Faults that answer successfully: a delay, or an empty answer. */
const ANSWERS = new Set<unknown>([...DELAYS, 'empty']);

export const E2E_SLOW_MS = 2500;

let override: Record<string, TicketFault> | null = null;

/** e2e (VERM-204): replaces the map until the app quits; null restores the environment's. */
export function setTicketFaultsForTests(map: Record<string, TicketFault> | null): void {
  override = map && typeof map === 'object' ? { ...map } : null;
}

function faults(): Record<string, TicketFault> {
  if (override) return override;
  const raw = process.env.VERMILIAN_E2E_TICKET_FAULTS;
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, TicketFault>;
  } catch {
    return {};
  }
}

/** Whether `key` has a failing fault (not "slow"). */
export function hasTicketFault(key: string): boolean {
  const fault = faults()[key];
  return fault !== undefined && !ANSWERS.has(fault);
}

/** Whether `key` is configured to answer with nothing (VERM-233). */
export function answersEmpty(key: string): boolean {
  return faults()[key] === 'empty';
}

/** Throws the configured failure for `key`, if any; returns otherwise. */
export function injectTicketFault(key: string): void {
  const fault = faults()[key];
  if (fault === undefined || ANSWERS.has(fault)) return;
  if (typeof fault === 'number') throw { status: fault, message: `Fake tracker answered HTTP ${fault} for ${key}` };
  if (fault === 'network') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  if (fault === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const bare = key.replace(/^(board|project):/, '');
  throw { status: 400, message: `An issue with key '${bare}' does not exist for field 'key'.` };
}

/**
 * Waits E2E_SLOW_MS for a key configured "slow", or until released for "hold"
 * and "hold-fail" (which then fails with 503) (VERM-204); returns at once otherwise.
 */
export async function delayTicketRead(key: string): Promise<void> {
  const fault = faults()[key];
  if (fault === 'slow') await new Promise((r) => setTimeout(r, E2E_SLOW_MS));
  if (fault === 'hold' || fault === 'hold-fail') {
    await new Promise<void>((r) => held.push(r));
    if (fault === 'hold-fail') throw { status: 503, message: `Fake tracker answered HTTP 503 for ${key}` };
  }
}

const held: Array<() => void> = [];
/** e2e (VERM-204): how many reads are waiting on a hold, so a spec knows one is in flight. */
export function heldTicketReadsForTests(): number {
  return held.length;
}
/** e2e (VERM-204): lets every held read answer. */
export function releaseTicketReadsForTests(): void {
  for (const release of held.splice(0)) release();
}

// e2e (VERM-204): synthetic credentials with less authority, accepted by both
// fake trackers. A ticket read with the limited one is refused with 403 (a
// token without permission to browse the ticket); with the revoked one, 401.
// Fictional values, never real credentials.
export const E2E_LIMITED_TOKEN = 'e2e-limited-token-fictional';
export const E2E_REVOKED_TOKEN = 'e2e-revoked-token-fictional';
// VERM-233: the synthetic token an e2e spec stores as a replacement, so a read
// can be shown to have used it. Accepted like any other.
export const E2E_REPLACEMENT_TOKEN = 'e2e-replacement-token-fictional';
export type E2eTokenLabel = 'limited' | 'revoked' | 'replacement' | 'other';

// Which kind of synthetic token each ticket read used — a label only, never
// the token or a fingerprint of it — so a spec can tell whether a replaced
// credential is in use. Each read also keeps, for attribution, the server it
// was sent to and the credential reference its fictional e2e stand-in token
// names (e2eFakeCredentials.ts): a reference name, never a value. A token that
// is not a stand-in (Settings, replacement, limited, revoked) names none.
export interface AttributedTicketRead {
  tracker: 'youtrack' | 'jira';
  key: string;
  token: E2eTokenLabel;
  credentialRef: string | null;
  serverUrl: string | null;
}
const ticketReads: AttributedTicketRead[] = [];
export function ticketReadsForTests(): Array<{ tracker: 'youtrack' | 'jira'; key: string; token: E2eTokenLabel }> {
  return ticketReads.map(({ tracker, key, token }) => ({ tracker, key, token }));
}
/** e2e (VERM-146): every ticket read with the reference and server it was made with. */
export function attributedTicketReadsForTests(): AttributedTicketRead[] {
  return ticketReads.map((r) => ({ ...r }));
}

function labelOf(token: string, revoked: readonly string[]): E2eTokenLabel {
  if (token === E2E_LIMITED_TOKEN) return 'limited';
  if (token === E2E_REVOKED_TOKEN || revoked.includes(token)) return 'revoked';
  return token === E2E_REPLACEMENT_TOKEN ? 'replacement' : 'other';
}

function record(tracker: 'youtrack' | 'jira', key: string, token: string, label: E2eTokenLabel, serverUrl: string | null): void {
  const credentialRef = tracker === 'youtrack' ? refFromE2eFakeYouTrackToken(token) : null;
  ticketReads.push({ tracker, key, token: label, credentialRef, serverUrl });
}

/** Records which kind of synthetic token a read used, and refuses nothing (VERM-233: the project list). */
export function recordSyntheticTokenRead(tracker: 'youtrack' | 'jira', key: string, token: string, serverUrl: string | null = null): void {
  record(tracker, key, token, labelOf(token, []), serverUrl);
}

/** Records the read and refuses it as its synthetic token requires. */
export function checkSyntheticToken(tracker: 'youtrack' | 'jira', key: string, token: string, revoked: readonly string[] = [], serverUrl: string | null = null): void {
  const label = labelOf(token, revoked);
  record(tracker, key, token, label, serverUrl);
  if (label === 'revoked') throw { status: 401, message: 'Unauthorized: the credential was revoked.' };
  if (label === 'limited') throw { status: 403, message: 'You do not have permission to view this issue.' };
}
