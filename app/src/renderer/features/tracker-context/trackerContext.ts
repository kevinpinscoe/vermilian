// The tracker context in the renderer (VERM-204). The main process owns it
// (main/services/trackerContext.ts): an opaque id that changes with the active
// workspace, the tracker instance, the connection or the credential. The
// affected reads — the ticket detail panels, All tasks' project lists, the
// Runway tickets and the Jira search — put it at the end of their query keys
// and send it with the read, so nothing read under one context is shown under
// another, and a late answer from an earlier one is refused by main.
//
// Appended last, so the existing prefix invalidations still reach them.

import { useQuery, type QueryClient } from '@tanstack/react-query';
import { trackerFailureOf } from '../../../shared/ticketAvailability';
import { adoptTrackerContext } from './trackerCacheIsolation';

export const TRACKER_CONTEXT_QUERY_KEY = ['tracker-context'] as const;

/** The current tracker context id; null until it is known (affected reads wait). */
export function useTrackerContext(): string | null {
  const q = useQuery({
    queryKey: TRACKER_CONTEXT_QUERY_KEY,
    queryFn: () => window.vermilian.getTrackerContext(),
    staleTime: Infinity,
  });
  return q.data ?? null;
}

/**
 * Follows main's context changes; called once, by Providers. Every other
 * tracker-data cache is reset before a new id is adopted (VERM-248,
 * trackerCacheIsolation.ts).
 */
export function followTrackerContext(queryClient: QueryClient): void {
  window.vermilian.onTrackerContextChanged((id) => {
    void adoptTrackerContext(queryClient, id);
  });
}

/** Whether a read failed only because its context was superseded (shown as loading, never as an error). */
export function isSuperseded(err: unknown): boolean {
  const f = trackerFailureOf(err);
  return f?.scope === 'connection' && f.cause === 'superseded';
}

/**
 * React Query's retry for the affected reads: a ticket that cannot be read, a
 * refused credential, or a superseded context is not asked again by itself;
 * Retry, Refresh or a new context ask again. Anything else gets one retry,
 * as every other query does.
 */
export function retryTrackerRead(failureCount: number, err: unknown): boolean {
  const f = trackerFailureOf(err);
  if (f && (f.scope === 'ticket' || ['unauthorized', 'credential', 'superseded'].includes(f.cause))) return false;
  return failureCount < 1;
}
