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
// A key prefixed "board:" applies to the Jira board-membership check for that
// key instead of the ticket read; "project:" to a YouTrack project's list
// (VERM-204). Read on every call, so one launch's map holds, unless a spec
// replaces it while the app runs (setTicketFaultsForTests, VERM-204: Retry
// after the tracker recovers).

export type TicketFault = number | 'network' | 'timeout' | 'unknown-key' | 'slow';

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
  return fault !== undefined && fault !== 'slow';
}

/** Throws the configured failure for `key`, if any; returns otherwise. */
export function injectTicketFault(key: string): void {
  const fault = faults()[key];
  if (fault === undefined || fault === 'slow') return;
  if (typeof fault === 'number') throw { status: fault, message: `Fake tracker answered HTTP ${fault} for ${key}` };
  if (fault === 'network') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  if (fault === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const bare = key.replace(/^(board|project):/, '');
  throw { status: 400, message: `An issue with key '${bare}' does not exist for field 'key'.` };
}

/** Waits E2E_SLOW_MS for a key configured "slow" (VERM-204); returns at once otherwise. */
export async function delayTicketRead(key: string): Promise<void> {
  if (faults()[key] === 'slow') await new Promise((r) => setTimeout(r, E2E_SLOW_MS));
}
