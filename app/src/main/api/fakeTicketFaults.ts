// e2e only (VERM-203): make chosen tickets fail in the fake trackers.
//
// VERMILIAN_E2E_TICKET_FAULTS is a JSON map from a ticket key to the failure
// its read should produce:
//   a number      → the tracker answers that HTTP status ({ status, message })
//   "network"     → no answer at all (fetch's TypeError, ECONNREFUSED)
//   "timeout"     → a timed-out request
//   "unknown-key" → Jira JQL rejecting the key (400, "does not exist for field 'key'")
// A key prefixed "board:" applies to the Jira board-membership check for that
// key instead of the ticket read. Read on every call, so one launch's map holds.

export type TicketFault = number | 'network' | 'timeout' | 'unknown-key';

function faults(): Record<string, TicketFault> {
  const raw = process.env.VERMILIAN_E2E_TICKET_FAULTS;
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, TicketFault>;
  } catch {
    return {};
  }
}

/** Throws the configured failure for `key`, if any; returns otherwise. */
export function injectTicketFault(key: string): void {
  const fault = faults()[key];
  if (fault === undefined) return;
  if (typeof fault === 'number') throw { status: fault, message: `Fake tracker answered HTTP ${fault} for ${key}` };
  if (fault === 'network') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  if (fault === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const bare = key.replace(/^board:/, '');
  throw { status: 400, message: `An issue with key '${bare}' does not exist for field 'key'.` };
}
