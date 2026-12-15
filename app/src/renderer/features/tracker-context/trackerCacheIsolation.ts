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

/** Where the current context id is kept (TRACKER_CONTEXT_QUERY_KEY in trackerContext.ts). */
const CONTEXT_KEY = ['tracker-context'] as const;

/**
 * Whether a query holds data read from a tracker: anything under 'youtrack'
 * or 'jira', a per-workspace Jira read ('workspace', 'jira-…'), and the Runway
 * tickets. Local data — configuration, workspace documents, board settings,
 * Runway rows, credential status — is not tracker data and is left alone.
 */
export function isTrackerDataKey(key: QueryKey): boolean {
  const [root, sub] = key;
  if (root === 'youtrack' || root === 'jira' || root === 'runway-tickets') return true;
  return root === 'workspace' && typeof sub === 'string' && sub.startsWith('jira-');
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
 * flight), then the id is published. The first id seen resets nothing.
 */
export function adoptTrackerContext(queryClient: QueryClient, id: string): Promise<void> {
  const held = currentTrackerContext(queryClient);
  if (held === id) return Promise.resolve();
  const reset = held === null ? Promise.resolve() : queryClient.resetQueries({ predicate: (q) => isTrackerDataKey(q.queryKey) });
  queryClient.setQueryData(CONTEXT_KEY, id);
  return reset;
}
