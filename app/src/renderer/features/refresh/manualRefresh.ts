// The Refresh buttons of All tasks, the Jira board and the two ticket detail
// panels (VERM-163). React Query keeps the last data when a read throws, but a
// Jira or Runway read answers a failure as a normal { ok: false } result, which
// would replace what is on screen. A manual refresh puts the last good result
// back and reports the failure instead. A rejected credential is left in place,
// so the reconnect state still shows (VERM-40).

import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { needsJiraReconnect } from '../../../shared/jiraConnection';
import { contextUnchanged, currentTrackerContext } from '../tracker-context/trackerCacheIsolation';

export interface RefreshOutcome {
  /** Why the read failed; null when it succeeded, was cancelled by a newer read, or the tracker context moved. */
  error: string | null;
  /** The failed result was replaced by the last good one, so no view shows the failure itself. */
  restored: boolean;
}

interface Answer { ok: boolean; message?: unknown; error?: unknown; reason?: unknown }

function asAnswer(data: unknown): Answer | null {
  return typeof data === 'object' && data !== null && typeof (data as Answer).ok === 'boolean' ? (data as Answer) : null;
}

function messageOf(e: unknown): string {
  const m = (e as { message?: unknown } | null)?.message;
  return typeof m === 'string' && m ? m : String(e);
}

/** Re-reads one query past its cache, keeping what was loaded if the read fails. */
export async function refreshKeepingData(queryClient: QueryClient, queryKey: QueryKey): Promise<RefreshOutcome> {
  const before = queryClient.getQueryState(queryKey);
  const context = currentTrackerContext(queryClient);
  await queryClient.refetchQueries({ queryKey, exact: true });
  // The tracker context moved while reading (VERM-248): the caches were reset,
  // and neither this read's failure nor the data from before belongs to the
  // new context, so nothing is reported or put back.
  if (!contextUnchanged(queryClient, context)) return { error: null, restored: false };
  const after = queryClient.getQueryState(queryKey);
  if (after?.status === 'error') return { error: messageOf(after.error), restored: false };

  const answer = asAnswer(after?.data);
  if (!answer || answer.ok) return { error: null, restored: false };
  const error = [answer.message, answer.error].find((m): m is string => typeof m === 'string' && m !== '') ?? 'The read failed.';
  // Unchanged since before: the read was cancelled, and this is an older failure.
  if (after?.dataUpdateCount === before?.dataUpdateCount) return { error: null, restored: false };
  if (asAnswer(before?.data)?.ok !== true || needsJiraReconnect(answer)) return { error, restored: false };
  queryClient.setQueryData(queryKey, before?.data, { updatedAt: before?.dataUpdatedAt });
  return { error, restored: true };
}

/** The read of each named query, and "name: why" for each that failed. */
export async function refreshAll(
  queryClient: QueryClient,
  reads: readonly { name: string; queryKey: QueryKey; onlyIfRestored?: boolean }[],
): Promise<string[]> {
  const outcomes = await Promise.all(reads.map((r) => refreshKeepingData(queryClient, r.queryKey)));
  return outcomes.flatMap((o, i) =>
    o.error !== null && (o.restored || !reads[i].onlyIfRestored) ? [`${reads[i].name}: ${o.error}`] : [],
  );
}

/**
 * The key All tasks reads a project's issues under, with the tracker context
 * last (VERM-204): ['youtrack', 'issues', shortName] stays its prefix, so the
 * views' invalidations still reach it, but it is never another context's list.
 */
export const projectIssuesQueryKey = (shortName: string, showClosed: boolean, context: string | null): QueryKey =>
  showClosed ? ['youtrack', 'issues', shortName, 'all', context] : ['youtrack', 'issues', shortName, context];
