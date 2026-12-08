import { useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { IssueDetail } from '../../../shared/workspace';
import { useToastStore } from '../../stores/toast';
import { RUNWAY_TICKETS_QUERY_KEY, editRefreshesRunway } from '../runway/api';
import { readTracker } from '../../../shared/ticketAvailability';
import { retryTrackerRead, useTrackerContext } from '../tracker-context/trackerContext';

/** The detail read's key: the issue, under the tracker context it was read in (VERM-204). */
export const youtrackIssueKey = (issueId: string | null, context: string | null) => ['youtrack', 'issue', issueId, context] as const;

export function useIssueDetail(issueId: string | null) {
  const context = useTrackerContext();
  const queryKey = useMemo(() => youtrackIssueKey(issueId, context), [issueId, context]);
  const query = useQuery<IssueDetail>({
    queryKey,
    queryFn: () => readTracker(window.vermilian.getIssueDetail(issueId as string, context as string)),
    enabled: Boolean(issueId) && context !== null,
    retry: retryTrackerRead,
  });
  return { ...query, queryKey };
}

/**
 * `runwayWorkspaceId`, when given, is the workspace whose Runway tickets are
 * re-read after a successful edit of a field the Runway shows: a status edit
 * (VERM-98), so the edited ticket and its dependents show their new blocker
 * state, or an Affected host edit (VERM-227), for its column. The re-read
 * never writes the Runway order.
 */
export function usePatchIssue(issueId: string, projectShortName: string | null, runwayWorkspaceId: string | null = null) {
  const queryClient = useQueryClient();
  const showToast = useToastStore((s) => s.show);

  return useMutation({
    mutationFn: (args: { field: string; value: string | number | null }) =>
      window.vermilian.patchIssue({ issueId, ...args }),
    onSuccess: (result, args) => {
      if (!result.ok) {
        showToast('negative', result.error ?? 'Save failed');
        return;
      }
      showToast('positive', 'Saved.', 2000);
      void queryClient.invalidateQueries({ queryKey: ['youtrack', 'issue', issueId] });
      if (runwayWorkspaceId && editRefreshesRunway(args.field)) {
        void queryClient.invalidateQueries({ queryKey: RUNWAY_TICKETS_QUERY_KEY(runwayWorkspaceId) });
      }
      if (projectShortName) {
        void queryClient.invalidateQueries({
          queryKey: ['youtrack', 'issues', projectShortName],
        });
      }
    },
    onError: (err: Error) => {
      showToast('negative', err.message ?? 'Save failed');
    },
  });
}

export function useDeleteIssue(projectShortName: string | null) {
  const queryClient = useQueryClient();
  const showToast = useToastStore((s) => s.show);

  return useMutation({
    mutationFn: (issueId: string) => window.vermilian.deleteIssue(issueId),
    onSuccess: (result, issueId) => {
      if (!result.ok) {
        showToast('negative', result.error ?? 'Delete failed');
        return;
      }
      showToast('positive', 'Task deleted.', 2000);
      void queryClient.removeQueries({ queryKey: ['youtrack', 'issue', issueId] });
      if (projectShortName) {
        void queryClient.invalidateQueries({
          queryKey: ['youtrack', 'issues', projectShortName],
        });
      }
    },
    onError: (err: Error) => {
      showToast('negative', err.message ?? 'Delete failed');
    },
  });
}
