// Tracker-data caches never cross a connection or credential boundary
// (VERM-248, ADR-0015 D14).
//
// The main process owns the tracker context (main/services/trackerContext.ts):
// an opaque id derived from the active workspace and, for every tracker read,
// the tracker kind, server or site, credential reference and a fingerprint of
// the credential. A change of any of them moves the id on. Nothing about the
// credential reaches the renderer; the id is all it sees.
//
// Some reads put the id in their query keys (VERM-204). Every other tracker
// read is isolated here, at one point: before the renderer adopts a new id,
// every cached tracker-data query is reset. Its data is dropped, so nothing
// read under the old context is shown under the new one, and a read still in
// flight is cancelled silently, so its late answer is never stored. Active
// queries read again under the new context.
//
// Optimistic updates and the manual refresh put earlier data back after a
// failure. They do that only while the context is the one their data was read
// under (contextUnchanged), so a rollback can never restore another context's
// data after a reset.
//
// Pure apart from the QueryClient it is given, so it runs under vitest.

import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { classifyTicketReadError, TrackerReadError } from '../../../shared/ticketAvailability';

/** Where the current context id is kept (TRACKER_CONTEXT_QUERY_KEY in trackerContext.ts). */
const CONTEXT_KEY = ['tracker-context'] as const;

/**
 * Every query-key root the renderer uses, classified (VERM-248 review). A
 * root that is in neither list fails the source scan in
 * trackerCacheIsolation.test.ts, so a new cache must be accounted for here.
 *
 * Tracker data: anything read from a tracker, or derived from such a read.
 */
export const TRACKER_DATA_ROOTS = [
  'youtrack', // issues, projects, field values, master plan, Daily Review, priority orders, ticket detail
  'jira', // the legacy Jira board
  'runway-tickets', // Runway tickets read from their trackers
  'runway-import-identity', // which tracker items a Runway import names
  'jira-profile', // the shared Jira profile, read from YouTrack
] as const;

/** Under 'workspace': per-workspace Jira reads are tracker data ('jira-…'); these are local. */
export const LOCAL_WORKSPACE_SUBKEYS = ['active', 'config', 'storage-status', 'unsaved-default'] as const;

/** Local data: configuration, workspace documents, board settings, Runway rows, credential status. */
export const LOCAL_DATA_ROOTS = [
  'tracker-context', 'config', 'cred-status', 'settings-damage', 'openbao-state', 'board-config',
  'credential-ref-status', 'credential-ref-save-error', 'runway-items', 'runway-clear-recovery',
  'priorityDesk', 'save-workspace-config', 'saveConfig', 'move-recovery',
  'recovered-workspaces', // VERM-259: what this computer's state database records, checked here
] as const;

/**
 * Whether a query holds data read from a tracker: a TRACKER_DATA_ROOTS root,
 * or a per-workspace Jira read ('workspace', 'jira-…'). Local data is left alone.
 */
export function isTrackerDataKey(key: QueryKey): boolean {
  const [root, sub] = key;
  if ((TRACKER_DATA_ROOTS as readonly unknown[]).includes(root)) return true;
  return root === 'workspace' && typeof sub === 'string' && sub.startsWith('jira-');
}

/**
 * The error a renderer-side read ends with when the context moved while it
 * ran: shown as loading, never as an error, and never stored as data.
 */
export function supersededRead(): TrackerReadError {
  return new TrackerReadError(classifyTicketReadError({ reason: 'superseded', message: 'The tracker connection changed while reading; reading again.' }));
}

/** The context id the renderer currently holds, or null before it is known. */
export function currentTrackerContext(queryClient: QueryClient): string | null {
  return queryClient.getQueryData<string>(CONTEXT_KEY) ?? null;
}

/** Whether the renderer still holds the context `since` was taken under. */
export function contextUnchanged(queryClient: QueryClient, since: string | null): boolean {
  return currentTrackerContext(queryClient) === since;
}

/**
 * Adopts a new context id. When it differs from the one held, every
 * tracker-data query is reset first (dropping its data and cancelling a read in
 * flight), then the id is published. The first id resets too: anything read
 * before the renderer knew its context was read under an unidentified one.
 */
export function adoptTrackerContext(queryClient: QueryClient, id: string): Promise<void> {
  const held = currentTrackerContext(queryClient);
  if (held === id) return Promise.resolve();
  const reset = queryClient.resetQueries({ predicate: (q) => isTrackerDataKey(q.queryKey) });
  queryClient.setQueryData(CONTEXT_KEY, id);
  return reset;
}
