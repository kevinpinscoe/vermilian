// Priority Desk Foundation (VERM-4, ADR-0007) — the Focus toggle and the
// Focus-rank invariant (at most one issue per rank per active workspace).
//
// Split deliberately: the decision logic below (holdersOfRank,
// decideRankAssignment, findDuplicateRanks) is pure and unit-testable per
// this project's convention (vitest, plain Node, no DOM — see
// focus.test.ts); the hooks that fetch data and commit changes wrap it for
// the React components (FocusControl, FocusRankRepairBanner).
import { useQueries, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { BoardIssue } from '../../../shared/workspace';
import { useWorkspaceStore } from '../../stores/workspace';
import { useToastStore } from '../../stores/toast';
import { useProjects, useWorkspaceConfig } from '../workspace-nav/api';
import { readTracker } from '../../../shared/ticketAvailability';

export type FocusRank = 1 | 2 | 3;

export function isFocusRank(v: number | null | undefined): v is FocusRank {
  return v === 1 || v === 2 || v === 3;
}

export interface FocusRankHolder {
  issue: BoardIssue;
  projectShortName: string;
}

// ─── Pure decision logic ───────────────────────────────────────────────────

/**
 * A completed issue: resolved in YouTrack, or set to Done but not yet re-read
 * (Done is a resolved state; the cached `resolved` lags a status edit until the
 * next fetch). K6, docs/requirements.md, decided 2026-11-08: a completed issue
 * leaves Now/Next/Then, Blocked focused work and Needs attention, and reserves
 * no Focus rank. Its stored Focus and Focus rank are never cleared or
 * rewritten; reopening it into a collision is shown for repair (no winner).
 *
 * Needed because the live getIssues returns resolved issues even with
 * includeResolved: false (the fake honours the flag). The boards rely on that
 * to show Done issues, so the filter lives here, in the focus consumers.
 */
export function isCompletedIssue(issue: BoardIssue): boolean {
  return issue.resolved != null || issue.fields.status === 'Done';
}

/** Active (not completed) issues holding a Focus rank, grouped by rank. */
export function groupFocusRankHolders(
  perProject: ReadonlyArray<{ projectShortName: string; issues: readonly BoardIssue[] }>,
): Map<FocusRank, FocusRankHolder[]> {
  const byRank = new Map<FocusRank, FocusRankHolder[]>();
  for (const { projectShortName, issues } of perProject) {
    for (const issue of issues) {
      const rank = issue.fields.focusRank;
      if (!isFocusRank(rank) || isCompletedIssue(issue)) continue;
      const list = byRank.get(rank) ?? [];
      list.push({ issue, projectShortName });
      byRank.set(rank, list);
    }
  }
  return byRank;
}

/** Every OTHER issue currently holding `rank`, excluding `excludeIssueId`. */
export function holdersOfRank(
  byRank: ReadonlyMap<FocusRank, readonly FocusRankHolder[]>,
  rank: FocusRank,
  excludeIssueId?: string,
): FocusRankHolder[] {
  return (byRank.get(rank) ?? []).filter((h) => h.issue.id !== excludeIssueId);
}

export type RankAssignDecision =
  // No one else holds this rank — safe to assign directly.
  | { kind: 'direct' }
  // Exactly one other issue holds it — a normal conflict; ask which issue
  // keeps the slot rather than silently overwriting it (docs/requirements.md
  // § Priority Desk, "Focus-rank invariant").
  | { kind: 'confirm'; holder: FocusRankHolder }
  // Two or more other issues already share this rank — a pre-existing
  // duplicate (stale state / an external edit). The picker refuses to add a
  // third claimant; the repair banner is the only path to fix this.
  | { kind: 'blocked'; holders: FocusRankHolder[] };

export function decideRankAssignment(
  byRank: ReadonlyMap<FocusRank, readonly FocusRankHolder[]>,
  rank: FocusRank,
  targetIssueId: string,
): RankAssignDecision {
  const others = holdersOfRank(byRank, rank, targetIssueId);
  if (others.length === 0) return { kind: 'direct' };
  if (others.length === 1) return { kind: 'confirm', holder: others[0] };
  return { kind: 'blocked', holders: others };
}

export interface DuplicateRank {
  rank: FocusRank;
  holders: FocusRankHolder[];
}

/** Every rank (1-3) currently held by more than one issue — the repair state. */
export function findDuplicateRanks(
  byRank: ReadonlyMap<FocusRank, readonly FocusRankHolder[]>,
): DuplicateRank[] {
  const dups: DuplicateRank[] = [];
  for (const rank of [1, 2, 3] as const) {
    const holders = byRank.get(rank) ?? [];
    if (holders.length > 1) dups.push({ rank, holders: [...holders] });
  }
  return dups;
}

// ─── Data hooks ─────────────────────────────────────────────────────────────

/**
 * Project short names in the active workspace. Mirrors AppShell's own
 * workspaceShortNames computation (falls back to the first workspace when
 * none is active yet) so every surface agrees on what "the active workspace"
 * means without threading the list through props.
 */
export function useActiveWorkspaceProjectShortNames(): string[] {
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const projects = useProjects();
  const workspaceConfig = useWorkspaceConfig();
  const activeWorkspace =
    workspaceConfig.data?.workspaces.find((w) => w.id === activeWorkspaceId) ??
    workspaceConfig.data?.workspaces[0];
  const workspaceProjectIds = new Set(
    activeWorkspace?.folders.flatMap((f) => f.projectIds) ?? [],
  );
  return (projects.data ?? [])
    .filter((p) => workspaceProjectIds.has(p.id))
    .map((p) => p.shortName);
}

/**
 * Every active (not completed, see isCompletedIssue) issue in the active
 * workspace currently holding a Focus rank, grouped by rank. Reuses the same ['youtrack','issues',shortName] query key
 * as the project board and "All tasks" workspace board, so this rides their
 * cache instead of firing extra requests when either is already mounted.
 */
export function useWorkspaceFocusRankHolders(): {
  byRank: Map<FocusRank, FocusRankHolder[]>;
  isLoading: boolean;
  /** A project's issues could not be read: the holders are unknown, not absent (VERM-233). */
  error: unknown;
  /** Reads every project's issues again. */
  refetch: () => void;
} {
  const projectShortNames = useActiveWorkspaceProjectShortNames();
  const results = useQueries({
    queries: projectShortNames.map((sn) => ({
      queryKey: ['youtrack', 'issues', sn],
      queryFn: () => readTracker(window.vermilian.getIssues({ projectShortName: sn, includeResolved: false })),
      staleTime: 60_000,
    })),
  });

  const byRank = groupFocusRankHolders(results.map((r, i) => ({
    projectShortName: projectShortNames[i],
    issues: (r.data as BoardIssue[] | undefined) ?? [],
  })));

  return {
    byRank,
    isLoading: projectShortNames.length > 0 && results.every((r) => !r.data),
    error: results.find((r) => r.isError)?.error ?? null,
    refetch: () => { for (const r of results) void r.refetch(); },
  };
}

// ─── Pure write-orchestration logic ────────────────────────────────────────
//
// Each of these issues 1-3 sequential PATCH-equivalent writes through a
// caller-supplied `patch` function. They are deliberately independent of
// React Query / IPC / toasts so the safety-critical bit — which write
// happens first, and that a failed write stops the rest rather than
// continuing blindly — is directly unit-testable (see focus.test.ts) without
// mocking a hook. useFocusMutations below wires them to the real `patch`
// and to cache invalidation.

export type PatchFn = (issueId: string, field: string, value: string | number | null) => Promise<void>;

/**
 * Turn Focus on/off. Turning OFF clears Focus rank BEFORE Focus itself.
 *
 * If only the first write of a pair lands, this order leaves the issue
 * unranked-but-still-focused — safe, since no rank invariant is at stake.
 * The reverse order (Focus first) risks the opposite: Focus = null with a
 * non-null Focus rank still sitting in it, an "invisible" holder that no
 * longer shows as focused anywhere in the UI but still occupies a slot
 * `decideRankAssignment` won't let another issue take (review finding on
 * VERM-4's PR).
 */
export async function runToggleFocus(
  patch: PatchFn, issueId: string, currentlyFocused: boolean,
): Promise<void> {
  if (currentlyFocused) {
    await patch(issueId, 'focusRank', null);
    await patch(issueId, 'focus', null);
  } else {
    await patch(issueId, 'focus', 'Yes');
  }
}

/** Clear just the rank — used both as a standalone "Clear rank" action and,
 * via runSetRank, to displace the previous holder when resolving a
 * conflict. Focus itself is left alone (still Yes, now unranked and
 * starred in Choose-next). Single write; extracted mainly so every
 * mutation goes through the same shape as the others. */
export async function runClearRank(patch: PatchFn, issueId: string): Promise<void> {
  await patch(issueId, 'focusRank', null);
}

/**
 * Assign `rank` to the target issue, always implying Focus = Yes. Pass
 * `displace` when a conflict was confirmed: the previous holder's rank is
 * cleared FIRST, then the target is focused, then ranked.
 *
 * That order means a partial failure can leave the rank held by neither
 * issue (safe — no invariant violation) but never by both: the old holder
 * is never left in place at the same time the new one is assigned.
 */
export async function runSetRank(
  patch: PatchFn,
  target: { issueId: string },
  rank: FocusRank,
  displace?: FocusRankHolder,
): Promise<void> {
  if (displace) {
    await patch(displace.issue.id, 'focusRank', null);
  }
  await patch(target.issueId, 'focus', 'Yes');
  await patch(target.issueId, 'focusRank', rank);
}

/**
 * Runs `fn`, then always runs `invalidate` — including when `fn` throws
 * partway through a multi-write sequence. Without this, a partial failure
 * leaves the query cache showing whatever it had *before* the first write,
 * which matches neither the old nor the new true state; invalidating
 * unconditionally forces a refetch of the real YouTrack state so the UI
 * never shows a fabricated "rolled back" view (review finding on VERM-4's
 * PR). The error itself still propagates — this only guarantees the
 * refetch, it does not swallow or hide the failure.
 */
export async function withInvalidate(fn: () => Promise<void>, invalidate: () => void): Promise<void> {
  try {
    await fn();
  } finally {
    invalidate();
  }
}

// ─── Mutations ──────────────────────────────────────────────────────────────

/**
 * Refetch everything that shows a focus or rank after a write: each project's
 * issue lists (the board, Kanban, desk and Daily Review share them; the prefix
 * also covers the 'all' variant) and each touched issue's own detail query,
 * which TaskDetailPanel renders its FocusControl from. Without the detail key
 * the panel kept the old star while the board updated (K7, Kevin's A3,
 * 2026-11-08).
 */
export function invalidateFocusQueries(
  qc: QueryClient, shortNames: Iterable<string>, issueIds: Iterable<string>,
) {
  for (const sn of new Set(shortNames)) {
    void qc.invalidateQueries({ queryKey: ['youtrack', 'issues', sn] });
  }
  for (const id of new Set(issueIds)) {
    void qc.invalidateQueries({ queryKey: ['youtrack', 'issue', id] });
  }
}

export function useFocusMutations() {
  const qc = useQueryClient();
  const showToast = useToastStore((s) => s.show);

  const patch: PatchFn = async (issueId, field, value) => {
    const result = await window.vermilian.patchIssue({ issueId, field, value });
    if (!result.ok) {
      showToast('negative', result.error ?? 'Save failed');
      throw new Error(result.error ?? 'Save failed');
    }
  };

  /**
   * Toggle Focus on/off. Turning off clears Focus rank too, but Why now is
   * left untouched so a deferred item's reasoning survives for later
   * reconsideration (ADR-0007).
   */
  async function toggleFocus(issueId: string, projectShortName: string, currentlyFocused: boolean) {
    await withInvalidate(
      () => runToggleFocus(patch, issueId, currentlyFocused),
      () => invalidateFocusQueries(qc, [projectShortName], [issueId]),
    );
  }

  /** Clear just the rank — used both as a standalone "Unrank" action and to
   * displace the previous holder when resolving a conflict. Focus itself is
   * left alone (still Yes, now unranked and starred in Choose-next). */
  async function clearRank(issueId: string, projectShortName: string) {
    await withInvalidate(
      () => runClearRank(patch, issueId),
      () => invalidateFocusQueries(qc, [projectShortName], [issueId]),
    );
  }

  /** Assign `rank` to the target issue, always implying Focus = Yes. Pass
   * `displace` when a conflict was confirmed, so the previous holder is
   * cleared first — never leaving two issues sharing a rank. */
  async function setRank(
    target: { issueId: string; projectShortName: string },
    rank: FocusRank,
    displace?: FocusRankHolder,
  ) {
    await withInvalidate(
      () => runSetRank(patch, target, rank, displace),
      () => invalidateFocusQueries(
        qc,
        [target.projectShortName, displace?.projectShortName].filter(Boolean) as string[],
        [target.issueId, displace?.issue.id].filter(Boolean) as string[],
      ),
    );
  }

  return { toggleFocus, clearRank, setRank };
}
