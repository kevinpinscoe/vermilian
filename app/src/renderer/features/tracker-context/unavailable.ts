// What a ticket detail panel shows when its ticket could not be read
// (VERM-204): one block for YouTrack and Jira, from the shared classification
// (shared/ticketAvailability.ts, VERM-203). Pure, so the wording and the
// rules for the actions run under vitest.
//
// Wording (Kevin, 2026-12-04): a 404 is never presented as proof of deletion.

import type { TicketReadFailure } from '../../../shared/ticketAvailability';
import { describeTicketReadFailure } from '../../../shared/ticketAvailability';

export interface UnavailableView {
  /** The class, for tests and styling: a ticket state or a connection cause. */
  state: string;
  title: string;
  /** What the tracker said: the status and its message, when it gave one. */
  detail: string | null;
  /** The ticket itself could not be read (not the connection). */
  ticketScope: boolean;
}

const TITLES: Record<string, string> = {
  'missing-or-unreadable': 'Unavailable — deleted, moved, or not visible to this account.',
  'not-readable': 'Permission denied.',
  missing: 'The tracker reports that this resource is gone.',
  unauthorized: 'Authentication required.',
  network: 'Unable to connect to the tracker.',
  server: 'Tracker returned a server error.',
  timeout: 'The tracker did not answer in time.',
};

export function unavailableView(failure: TicketReadFailure): UnavailableView {
  const state = failure.scope === 'ticket' ? failure.state : failure.cause;
  const title = TITLES[state] ?? describeTicketReadFailure(failure);
  const said = failure.message && !title.includes(failure.message) && failure.message !== `HTTP ${failure.status}` ? failure.message : '';
  const detail = failure.status !== null ? `HTTP ${failure.status}${said ? `: ${said}` : ''}` : said || null;
  return { state, title, detail, ticketScope: failure.scope === 'ticket' };
}

/** The confirmation the Remove local reference action asks for. */
export function removeLocalReferenceText(ticketKey: string, trackerName: string): string {
  return (
    `Remove ${ticketKey} from this workspace's Runway? ` +
    `This changes only this computer's local SQLite database. ` +
    `The ticket in ${trackerName} is not changed or deleted.`
  );
}

/**
 * The saved Runway row a panel's ticket is, if any: the row the panel was
 * opened from, else the one whose stored ID names the ticket. Only a saved
 * row offers Remove local reference.
 */
export function savedRunwayItemId(
  items: readonly { kind: string; itemId: string }[] | null | undefined,
  tracker: 'youtrack' | 'jira',
  ids: readonly string[],
  openedFrom: string | null = null,
): string | null {
  const saved = (items ?? []).filter((i) => i.kind === 'issue').map((i) => i.itemId);
  if (openedFrom) return saved.includes(openedFrom) ? openedFrom : null;
  const prefix = tracker === 'jira' ? 'jira:' : 'yt:';
  return saved.find((s) => ids.some((id) => id && s === `${prefix}${id}`)) ?? null;
}

/**
 * Whether ticket data already loaded may stay on screen, marked as out of
 * date, after the latest read failed (VERM-204). Only when the tracker could
 * not be reached or failed itself (network, timeout, server error, a local
 * failure): nothing then says access changed. After an authentication or
 * permission failure, a refused or missing ticket, or a credential problem,
 * what was read before is withheld. A superseded read is another context's,
 * so never kept either.
 */
export function keepsLastRead(failure: TicketReadFailure): boolean {
  return failure.scope === 'connection' && ['network', 'timeout', 'server', 'local'].includes(failure.cause);
}

/** "Last read at 07:42", for data kept after a failed refresh. */
export function lastReadText(updatedAt: number): string {
  const at = new Date(updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `Could not refresh. Showing what was last read at ${at}; it may be out of date. Editing and deleting are off until it is read again.`;
}

/**
 * Exactly one local reference a Remove local reference confirmation is for
 * (VERM-204): the workspace, its tracker, the saved Runway row and the tracker
 * context the panel was showing. A confirmation opened for one binding never
 * removes under another.
 */
export interface RemovalBinding {
  workspaceId: string;
  tracker: 'youtrack' | 'jira';
  itemId: string;
  context: string | null;
}

export function sameRemovalBinding(a: RemovalBinding | null, b: RemovalBinding | null): boolean {
  return a !== null && b !== null && a.workspaceId === b.workspaceId && a.tracker === b.tracker && a.itemId === b.itemId && a.context === b.context;
}
