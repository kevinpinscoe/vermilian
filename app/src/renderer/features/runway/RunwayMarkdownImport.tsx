// The Markdown import preview (VERM-102), opened from the Runway header's
// Import from Markdown… once a file has been chosen. It shows each proposed
// workspace with its numbered tickets, sections, notes and References, and
// writes nothing. Apply is VERM-104.
//
// Nothing is mapped or checked until the workspace list has been read; a
// failed read offers Retry. Each group is then checked on its own connection
// (runwayImportMatch, VERM-101). An ambiguous heading waits for a choice.
//
// Corrections (VERM-103), kept in memory until Cancel: rename a proposed new
// workspace (an existing workspace's name is read-only), map to an existing
// workspace or New workspace, Check tickets using, merge into another group,
// split a top-level ### into its own workspace, skip and include again, and
// tick a matched Reference to schedule it. Undo reverses the last edit and
// Reset restores the preview as first opened. The rules are in
// importCorrections.ts and importPreview.ts (unit-tested).
//
// Apply (VERM-104) is offered once every included group is ready
// (importApply.ts): the main process verifies the tickets again, backs up the
// Runway database, creates the new workspaces and appends to each Runway what
// it does not have yet. A group mapped to an existing workspace shows, row by
// row, what is already on its Runway and what is added at the end, the
// tickets it has that the file does not (Not in this file), and Nothing new
// to add when there is nothing to append (VERM-105).
// A group it sends back is shown with the reason (and rechecked when its
// tickets or connection changed); after success the dialog closes and the
// current workspace stays active. While Apply runs, the preview is frozen:
// no correction, Undo, Reset or way to close the dialog until it returns, so
// what is written is what stays on screen.
//
// A group mapped to an existing workspace offers Add to existing Runway (the
// default, above) or Replace existing Runway (VERM-225). Replace shows, before
// Apply, the tickets retained, added, removed and reordered and the sections
// and notes the Runway ends with, and offers Export Runway snapshot…; Apply
// then writes a recovery copy and makes the Runway exactly the file's rows, in
// one transaction, and Restore is offered above the Runway afterwards.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { AttentionBox, Button, Modal, ModalBasicLayout, ModalContent, ModalHeader, Text } from '@vibe/core';
import { parseRunwaySchedule, type ScheduleReferenceCue, type ScheduleReferenceReason } from '../../../shared/runwaySchedule';
import {
  type GroupCheck,
  type ImportWorkspaceList,
  type ImportWorkspaceOption,
  workspaceOptionLabels,
  type PreviewReference,
  type PreviewRow,
} from './importPreview';
import {
  createImportSession,
  displayName,
  groupCandidates,
  groupPreview,
  MAX_GROUP_NAME,
  nameCollisions,
  nameProblem,
  type Correction,
  type ImportSession,
  type ImportSessionState,
  type WorkingGroup,
} from './importCorrections';
import { applyRecoveryLines, type RunwayImportApplyResult } from '../../../shared/runwayImport';
import {
  addsNothing,
  appliedSummary,
  applyBlockers,
  applyPlan,
  BLOCKER_MESSAGE,
  canApply,
  destinationOf,
  groupAppend,
  groupReplace,
  replaces,
  runwayNumbers,
  type ApplyBlocker,
  type DestinationView,
  type ImportMode,
} from './importApply';
import type { RunwayReplacePlan } from '../../../shared/runwayImportReplace';
import { destinationRows, type RunwayAppendPlan } from '../../../shared/runwayImportAppend';
import { IMPORT_IDENTITY_QUERY_KEY, RUNWAY_ITEMS_QUERY_KEY } from './api';
import { RUNWAY_CLEAR_RECOVERY_QUERY_KEY } from './RunwayClear';
import { ACTIVE_WORKSPACE_QUERY_KEY, WORKSPACE_CONFIG_QUERY_KEY, useActiveWorkspace, useWorkspaceConfig } from '../workspace-nav/api';
import { groupProjects, planProjects, projectsSummary, type GroupProjectsView, type ProjectChoices } from './importProjects';
import { ImportProjectsPanel } from './ImportProjectsPanel';
import { ImportRecoveryPanel } from './ImportRecoveryPanel';
import { useToastStore } from '../../stores/toast';
import modalLayout from '../../components/ModalLayout.module.css';
import styles from './RunwayMarkdownImport.module.css';

export interface RunwayMarkdownImportProps {
  fileName: string;
  text: string;
  activeWorkspaceId: string;
  /** The workspace list as read now; the first list read is the one used. */
  workspaces: ImportWorkspaceList;
  /** Reads the workspace list again after a failure. */
  onRetryWorkspaces(): void;
  onClose(): void;
}

const REASON: Record<ScheduleReferenceReason, string> = {
  prose: 'In prose',
  heading: 'In a heading',
  nested: 'In a nested bullet',
  table: 'In a table',
  code: 'In code',
  trailing: 'Later on a scheduled line',
  duplicate: 'Repeated',
};

const CUE: Record<ScheduleReferenceCue, string> = { see: 'after “see”', 'moved to': 'after “moved to”', 'replaced by': 'after “replaced by”' };

/** Import associations awaiting Kevin's choice (VERM-148). */
export const IMPORT_ASSOCIATION_AWAITING_QUERY_KEY = ['runway-import-association', 'awaiting'] as const;

/** The Workspace selector's value for a proposed new workspace. */
const NEW = '__new__';

export function RunwayMarkdownImport({ fileName, text, activeWorkspaceId, workspaces, onRetryWorkspaces, onClose }: RunwayMarkdownImportProps) {
  const parsed = useMemo(() => parseRunwaySchedule(text), [text]);
  const session = useRef<ImportSession | null>(null);
  const [state, setState] = useState<ImportSessionState | null>(null);

  useEffect(() => {
    const s = createImportSession(parsed, activeWorkspaceId, (args) => window.vermilian.runwayImportMatch(args), setState);
    session.current = s;
    setState(s.state());
    return () => {
      s.dispose();
      session.current = null;
    };
  }, [parsed, activeWorkspaceId]);

  // The list is handed to the session as it is read; it keeps the first one.
  // Declared after the session effect, so it runs once the session exists,
  // and again for a new session.
  useEffect(() => {
    session.current?.setWorkspaces(workspaces);
  }, [workspaces, parsed, activeWorkspaceId]);

  const list = state?.workspaces ?? { state: 'loading' as const };
  const groups = state?.groups ?? null;
  const options = list.state === 'ready' ? list.workspaces : [];
  const edits = state?.corrections.length ?? 0;
  const applyingRef = useRef(false);
  // Every correction goes through here, so nothing changes while Apply runs.
  const apply = (c: Correction) => (applyingRef.current ? false : (session.current?.apply(c) ?? false));

  // Apply (VERM-104).
  const queryClient = useQueryClient();
  const showToast = useToastStore((t) => t.show);
  const [applying, setApplying] = useState(false);
  const [problems, setProblems] = useState<Record<string, string[]>>({});
  const [applyError, setApplyError] = useState<Exclude<RunwayImportApplyResult, { ok: true }> | null>(null);
  // Add to or Replace existing Runway, per group (VERM-225); Add is the default.
  const [modes, setModes] = useState<Record<string, ImportMode>>({});
  // Problems from the last Apply are cleared by the next edit.
  useEffect(() => setProblems({}), [edits, modes]);
  const destinations = useMemo(
    () => [...new Set((groups ?? []).filter((g) => !g.skipped).flatMap((g) => destinationOf(g) ?? []))].sort(),
    [groups],
  );
  const runwayLists = useQueries({
    queries: destinations.map((id) => ({
      queryKey: RUNWAY_ITEMS_QUERY_KEY(id),
      queryFn: () => window.vermilian.runwayItemsList({ workspaceId: id }),
    })),
  });
  // The tickets already on each destination, read on its own connection (VERM-105). The key holds the
  // connection the group was checked on and the saved ticket IDs, so either changing reads them again.
  const checkedOn = (id: string) => {
    const g = (groups ?? []).find((x) => !x.skipped && destinationOf(x) === id);
    const c = g ? state?.checks[g.groupKey] : undefined;
    return c?.state === 'done' && c.match.ok ? (c.match.connectionKey ?? '') : '';
  };
  const savedIds = destinations.map((id, i) => {
    const data = runwayLists[i]?.data;
    return data?.ok ? data.items.filter((it) => it.kind === 'issue').map((it) => it.itemId) : null;
  });
  const identities = useQueries({
    queries: destinations.map((id, i) => ({
      queryKey: [...IMPORT_IDENTITY_QUERY_KEY, id, checkedOn(id), (savedIds[i] ?? []).join('|')],
      queryFn: () => window.vermilian.runwayImportIdentify({ workspaceId: id, itemIds: savedIds[i] ?? [] }),
      enabled: savedIds[i] !== null,
      retry: false,
    })),
  });
  const destinationViews: Record<string, DestinationView> = {};
  destinations.forEach((id, i) => {
    const list = runwayLists[i];
    const data = list?.data;
    if (!data) {
      destinationViews[id] = list?.isError ? { state: 'failed', error: 'The Runway could not be read.' } : { state: 'loading' };
      return;
    }
    if (!data.ok) {
      destinationViews[id] = { state: 'failed', error: data.error };
      return;
    }
    const q = identities[i];
    const r = q?.data;
    destinationViews[id] = {
      state: 'ready',
      rows: destinationRows(data.items),
      identity: !r
        ? q?.isError
          ? { state: 'failed', error: 'The tickets could not be checked.' }
          : { state: 'loading' }
        : r.ok
          ? { state: 'ready', connectionKey: r.connectionKey, items: Object.fromEntries(r.items.map((it) => [it.itemId, it])) }
          : { state: 'failed', error: r.error },
    };
  });
  const retryIdentity = (id: string) => {
    const i = destinations.indexOf(id);
    if (i >= 0) void identities[i]?.refetch();
    if (i >= 0 && destinationViews[id]?.state === 'failed') void runwayLists[i]?.refetch();
  };
  // Add referenced projects to workspace (VERM-148): machine-local only; each destination's projects read for the preview.
  const storage = useActiveWorkspace().data?.storage ?? 'legacy';
  const [projectChoices, setProjectChoices] = useState<ProjectChoices>({});
  useEffect(() => setProblems({}), [projectChoices]);
  // The destination's projects as the rail shows them; the same folders Apply reads again (VERM-147).
  const workspaceConfig = useWorkspaceConfig();
  const membersOf = (id: string | null): string[] | null => {
    if (!id || !workspaceConfig.data) return null;
    const ws = workspaceConfig.data.workspaces.find((w) => w.id === id);
    return ws ? ws.folders.flatMap((f) => f.projectIds) : null;
  };
  const projectViews: Record<string, GroupProjectsView | null> = {};
  for (const g of groups ?? []) projectViews[g.groupKey] = groupProjects(g, state?.checks[g.groupKey], membersOf(destinationOf(g)), storage, projectChoices);
  const projects = planProjects(projectViews);
  const projectsPending = Object.values(projectViews).some((v) => v?.membershipPending);
  const projectCount = projectsSummary(projectViews);
  // An earlier import with projects that did not finish: shown, and no other Apply until Kevin chooses.
  const awaiting = useQuery({
    queryKey: IMPORT_ASSOCIATION_AWAITING_QUERY_KEY,
    queryFn: () => window.vermilian.runwayImportAssociationAwaiting(),
    enabled: storage === 'machine-local',
    refetchInterval: (q) => (q.state.data === null ? 2000 : false),
  });
  const unfinished = awaiting.data ?? [];
  const blockers = groups && state ? applyBlockers(groups, state.checks, options, destinationViews, modes) : {};
  const ready = Boolean(groups && state && canApply(groups, blockers, state.checks, destinationViews, modes, projects)) && !projectsPending && unfinished.length === 0;
  async function afterRecovery() {
    await queryClient.invalidateQueries({ queryKey: IMPORT_ASSOCIATION_AWAITING_QUERY_KEY });
    await queryClient.invalidateQueries({ queryKey: IMPORT_IDENTITY_QUERY_KEY });
    for (const id of destinations) await queryClient.invalidateQueries({ queryKey: RUNWAY_ITEMS_QUERY_KEY(id) });
    await queryClient.invalidateQueries({ queryKey: WORKSPACE_CONFIG_QUERY_KEY });
  }

  async function runApply() {
    if (!groups || !state) return;
    const plan = applyPlan(groups, state.checks, destinationViews, modes, projects);
    if (!plan) return;
    applyingRef.current = true;
    setApplying(true);
    setApplyError(null);
    setProblems({});
    try {
      const result = await window.vermilian.runwayMarkdownApply(plan);
      if (result.ok) {
        await queryClient.invalidateQueries({ queryKey: WORKSPACE_CONFIG_QUERY_KEY });
        await queryClient.invalidateQueries({ queryKey: ACTIVE_WORKSPACE_QUERY_KEY });
            for (const w of result.workspaces) {
          await queryClient.invalidateQueries({ queryKey: RUNWAY_ITEMS_QUERY_KEY(w.workspaceId) });
          if (w.replaced) await queryClient.invalidateQueries({ queryKey: RUNWAY_CLEAR_RECOVERY_QUERY_KEY(w.workspaceId) });
        }
        showToast('positive', `${appliedSummary(result.workspaces)} Backup: ${result.backupPath}`, 8000);
        onClose();
        return;
      }
      const byGroup: Record<string, string[]> = {};
      for (const p of result.problems) {
        byGroup[p.groupKey] = [...(byGroup[p.groupKey] ?? []), p.message];
        // Changed tickets are read again, so the preview shows the new order before another Apply.
        if (p.reason === 'tickets-changed' || p.reason === 'check-failed' || p.reason === 'connection-changed') session.current?.retry(p.groupKey);
      }
      for (const id of destinations) await queryClient.invalidateQueries({ queryKey: RUNWAY_ITEMS_QUERY_KEY(id) });
      await queryClient.invalidateQueries({ queryKey: IMPORT_IDENTITY_QUERY_KEY });
      setProblems(byGroup);
      // Not complete (VERM-147): what was applied, and the unfinished operation, which now waits in the recovery display.
      if (result.code === 'association-incomplete') await afterRecovery();
      if (result.code !== 'review' || result.remaining.length > 0) setApplyError(result);
    } catch (err) {
      setApplyError({ ok: false, code: 'write-failed', error: err instanceof Error ? err.message : String(err), problems: [], backupPath: null, remaining: [] });
    } finally {
      applyingRef.current = false;
      setApplying(false);
    }
  }

  return (
    <Modal id="runway-markdown-import" data-testid="runway-markdown-import" show onClose={() => (applyingRef.current ? undefined : onClose())} size="large">
      <ModalBasicLayout className={modalLayout.layout}>
        <ModalHeader title={`Import preview — ${fileName}`} />
        <ModalContent>
          <div className={styles.body}>
            <Text type="text2" className={styles.lead}>
              Each <code>##</code> heading proposes a workspace. Scheduled tickets are numbered in order; other ticket
              mentions are listed under References. Correct the grouping here; nothing has been written.
            </Text>
            {list.state === 'loading' && (
              <Text type="text2" className={styles.status} data-testid="import-workspaces-loading">
                Reading your workspaces…
              </Text>
            )}
            {list.state === 'failed' && (
              <div className={styles.failure} data-testid="import-workspaces-error">
                <AttentionBox
                  className={modalLayout.attention}
                  type="warning"
                  title="Your workspaces could not be read"
                  text={`${list.error} The headings cannot be matched to workspaces, and no tickets are checked, until they are.`}
                />
                <Button size="small" kind="tertiary" onClick={onRetryWorkspaces} data-testid="import-workspaces-retry">
                  Retry
                </Button>
              </div>
            )}
            {groups && groups.length === 0 && (
              <Text type="text1" className={styles.empty} data-testid="import-empty">
                This file has no headings, tickets or notes to import.
              </Text>
            )}
            {groups?.map((g) => (
              <GroupSection
                key={g.groupKey}
                group={g}
                groups={groups}
                workspaces={options}
                check={state?.checks[g.groupKey]}
                apply={apply}
                onRetry={() => (applyingRef.current ? undefined : session.current?.retry(g.groupKey))}
                frozen={applying}
                blockers={blockers[g.groupKey] ?? []}
                problems={problems[g.groupKey] ?? []}
                mode={replaces(g, modes) ? 'replace' : 'add'}
                onMode={(m) => {
                  if (!applyingRef.current) setModes((prev) => ({ ...prev, [g.groupKey]: m }));
                }}
                append={destinationOf(g) && !replaces(g, modes) ? (groupAppend(g, state?.checks[g.groupKey], destinationViews) ?? null) : null}
                replace={replaces(g, modes) ? (groupReplace(g, state?.checks[g.groupKey], destinationViews) ?? null) : null}
                nothingNew={!g.skipped && Boolean(state) && addsNothing(g, state?.checks[g.groupKey], destinationViews, modes, projects)}
                runwayNumberOf={replaces(g, modes) ? null : runwayNumbers(g, state?.checks[g.groupKey], destinationViews)}
                onRetryRunway={() => {
                  const d = destinationOf(g);
                  if (d && !applyingRef.current) retryIdentity(d);
                }}
                projects={projectViews[g.groupKey] ?? null}
                onProjectsToggle={(on) => {
                  if (!applyingRef.current) setProjectChoices((prev) => ({ ...prev, [g.groupKey]: { ...prev[g.groupKey], on } }));
                }}
                onProjectSelect={(id, selected) => {
                  if (applyingRef.current) return;
                  setProjectChoices((prev) => {
                    const off = new Set(prev[g.groupKey]?.deselected ?? []);
                    if (selected) off.delete(id);
                    else off.add(id);
                    return { ...prev, [g.groupKey]: { ...prev[g.groupKey], deselected: [...off] } };
                  });
                }}
              />
            ))}
            <ImportRecoveryPanel items={unfinished} workspaces={options} frozen={applying} onDecided={afterRecovery} />
            {unfinished.length > 0 && (
              <Text type="text2" className={styles.status} data-testid="import-recovery-blocks">
                Choose what to do with the unfinished import above before applying another.
              </Text>
            )}
            {applyError && (
              <div className={styles.failure} data-testid="import-apply-error">
                <AttentionBox
                  className={modalLayout.attention}
                  type="negative"
                  title={applyError.code === 'association-incomplete' ? 'The import is not complete' : 'The import was not applied'}
                  text={applyError.error}
                />
                {applyError.code === 'association-incomplete' && (applyError.applied?.length ?? 0) > 0 && (
                  <Text type="text2" data-testid="import-apply-partial">
                    Applied: {applyError.applied?.map((w) => w.name).join(', ')}
                  </Text>
                )}
                {applyError.remaining.length > 0 && (
                  <div data-testid="import-apply-remaining">
                    <Text type="text2">The cleanup of these workspaces could not be confirmed:</Text>
                    <ul>
                      {applyError.remaining.map((w) => {
                        const lines = applyRecoveryLines(w);
                        return (
                          <li key={w.workspaceId} data-testid="import-apply-remaining-item">
                            {lines.workspace}
                            {lines.remove && <div data-testid="import-apply-remaining-remove">{lines.remove}</div>}
                            {lines.inspect && <div data-testid="import-apply-remaining-inspect">{lines.inspect}</div>}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
                {applyError.backupPath && (
                  <Text type="text2" data-testid="import-apply-backup">
                    Backup taken before Apply: {applyError.backupPath}
                  </Text>
                )}
              </div>
            )}
            {projectCount && (
              <Text type="text2" className={styles.status} data-testid="import-projects-summary">
                {projectCount}
              </Text>
            )}
            <div className={styles.footer}>
              <Button size="small" kind="tertiary" disabled={edits === 0 || applying} onClick={() => session.current?.undo()} data-testid="import-undo">
                Undo
              </Button>
              <Button size="small" kind="tertiary" disabled={edits === 0 || applying} onClick={() => session.current?.reset()} data-testid="import-reset">
                Reset
              </Button>
              <Button size="small" kind="secondary" onClick={onClose} disabled={applying} data-testid="import-cancel">
                Cancel
              </Button>
              <Button size="small" kind="primary" onClick={() => void runApply()} disabled={!ready || applying} data-testid="import-apply">
                {applying ? 'Applying…' : 'Apply'}
              </Button>
            </div>
          </div>
        </ModalContent>
      </ModalBasicLayout>
    </Modal>
  );
}

interface GroupSectionProps {
  group: WorkingGroup;
  groups: readonly WorkingGroup[];
  workspaces: readonly ImportWorkspaceOption[];
  check: GroupCheck | undefined;
  apply(c: Correction): boolean;
  onRetry(): void;
  /** True while Apply runs: every control is disabled. */
  frozen: boolean;
  blockers: readonly ApplyBlocker[];
  /** Why the last Apply sent this group back. */
  problems: readonly string[];
  /** Add to or Replace existing Runway (VERM-225); offered only for an existing destination. */
  mode: ImportMode;
  onMode(mode: ImportMode): void;
  /** An existing destination's append plan (VERM-105), once its Runway and saved tickets are read. */
  append: { previewIndex: number[]; plan: RunwayAppendPlan } | null;
  /** Replacing: the replace plan (VERM-225), once the destination's Runway and saved tickets are read. */
  replace: { previewIndex: number[]; plan: RunwayReplacePlan } | null;
  /** Every row is already on the destination's Runway. */
  nothingNew: boolean;
  /** An existing destination's Runway # for each preview ticket number (runwayNumbers); null for a new workspace. */
  runwayNumberOf: ((previewNumber: number) => number | null) | null;
  /** Reads the destination's Runway and saved tickets again. */
  onRetryRunway(): void;
  /** Add referenced projects to workspace (VERM-148); null until the group is checked. */
  projects: GroupProjectsView | null;
  onProjectsToggle(on: boolean): void;
  onProjectSelect(membershipId: string, selected: boolean): void;
}

/** Blockers already shown another way (the choose and checking lines). */
const SHOWN_ELSEWHERE: readonly ApplyBlocker[] = ['waiting', 'checking'];

function GroupSection({ group, groups, workspaces, check, apply, onRetry, frozen, blockers, problems, mode, onMode, append, replace, nothingNew, runwayNumberOf, onRetryRunway, projects, onProjectsToggle, onProjectSelect }: GroupSectionProps) {
  const numberOf: NumberOf = useMemo(
    () =>
      runwayNumberOf
        ? (n) => {
            const r = runwayNumberOf(n);
            return r === null ? '#?' : `#${r}`;
          }
        : plainNumber,
    [runwayNumberOf],
  );
  // Each preview row's place on the destination's Runway: already there, or added at the end.
  const placement = useMemo(() => {
    const m = new Map<number, NonNullable<Placement>>();
    append?.previewIndex.forEach((p, i) => m.set(p, append.plan.rows[i]));
    replace?.previewIndex.forEach((p, i) => m.set(p, { kept: replace.plan.keep[i] !== null }));
    return m;
  }, [append, replace]);
  const labels = useMemo(() => workspaceOptionLabels(workspaces), [workspaces]);
  const results = check?.state === 'done' && check.match.ok ? check.match.candidates : null;
  const preview = useMemo(() => groupPreview(group, results), [group, results]);
  const hasTickets = useMemo(() => groupCandidates(group).candidates.length > 0, [group]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const failure =
    check?.state === 'failed'
      ? { error: check.error, retryable: check.retryable }
      : check?.state === 'done' && !check.match.ok
        ? { error: check.match.error, retryable: check.match.retryable }
        : null;
  const waiting = group.connectionId === null;
  const checking = !waiting && (!check || check.state === 'pending');
  const title = displayName(group);
  const key = group.groupKey;
  const collisions = nameCollisions(group, groups, workspaces);
  const mergeTargets = groups.filter((o) => o.groupKey !== key && !o.skipped);
  const renameProblem = renaming === null ? null : nameProblem(renaming);

  if (group.skipped) {
    return (
      <section className={`${styles.group} ${styles.skipped}`} data-testid="import-group" data-group-key={key} data-skipped="true">
        <fieldset className={styles.fieldset} disabled={frozen}>
        <div className={styles.groupHeader}>
          <h3 className={styles.groupName} data-testid="import-group-name">
            {title}
          </h3>
          <span className={styles.tag}>Skipped</span>
          <Button size="small" kind="tertiary" onClick={() => apply({ op: 'skip', groupKey: key, skipped: false })} data-testid="import-include">
            Include again
          </Button>
        </div>
        </fieldset>
    </section>
    );
  }

  const workspaceValue =
    group.target.kind === 'existing' ? group.target.workspaceId : group.target.kind === 'active' ? group.target.workspaceId : group.target.kind === 'new' ? NEW : '';

  return (
    <section className={styles.group} data-testid="import-group" data-group-key={key}>
      {/* Disabled while Apply runs: every control inside is frozen. */}
      <fieldset className={styles.fieldset} disabled={frozen}>
      <div className={styles.groupHeader}>
        {renaming === null ? (
          <h3 className={styles.groupName} data-testid="import-group-name">
            {title}
          </h3>
        ) : (
          <form
            className={styles.rename}
            onSubmit={(e) => {
              e.preventDefault();
              if (renameProblem === null && (apply({ op: 'rename', groupKey: key, name: renaming }) || renaming.trim() === group.name)) setRenaming(null);
            }}
          >
            <input
              autoFocus
              aria-label="Workspace name"
              maxLength={MAX_GROUP_NAME + 1}
              value={renaming}
              onChange={(e) => setRenaming(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setRenaming(null);
                }
              }}
              data-testid="import-rename-input"
            />
            <Button size="small" type="submit" disabled={renameProblem !== null} data-testid="import-rename-save">
              Save
            </Button>
            <Button size="small" kind="tertiary" onClick={() => setRenaming(null)} data-testid="import-rename-cancel">
              Cancel
            </Button>
            {renameProblem && (
              <span className={styles.tagWarn} data-testid="import-rename-error">
                {renameProblem}
              </span>
            )}
          </form>
        )}
        <span className={styles.target} data-testid="import-group-target" data-kind={group.target.kind}>
          {targetText(group)}
        </span>
      </div>

      <div className={styles.controls}>
        <label className={styles.connection}>
          <span>Workspace</span>
          <select
            data-testid="import-workspace"
            value={workspaceValue}
            onChange={(e) => {
              const v = e.target.value;
              if (v) apply({ op: 'map', groupKey: key, workspaceId: v === NEW ? null : v });
            }}
          >
            {workspaceValue === '' && (
              <option value="" disabled>
                Choose a workspace…
              </option>
            )}
            <option value={NEW}>New workspace</option>
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {labels.get(w.id) ?? w.name}
              </option>
            ))}
          </select>
        </label>
        {group.chooseConnection && (
          <label className={styles.connection}>
            <span>Check tickets using</span>
            <select
              data-testid="import-connection"
              value={group.connectionId ?? ''}
              onChange={(e) => e.target.value && apply({ op: 'connection', groupKey: key, workspaceId: e.target.value })}
            >
              {group.connectionId === null && (
                <option value="" disabled>
                  Choose a workspace…
                </option>
              )}
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {labels.get(w.id) ?? w.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {group.target.kind === 'new' && renaming === null && (
          <Button size="small" kind="tertiary" onClick={() => setRenaming(group.name ?? '')} data-testid="import-rename">
            Rename…
          </Button>
        )}
        {mergeTargets.length > 0 && (
          <label className={styles.connection}>
            <span className={styles.visuallyHidden}>Merge into another workspace</span>
            <select
              data-testid="import-merge"
              value=""
              onChange={(e) => e.target.value && apply({ op: 'merge', source: key, target: e.target.value })}
            >
              <option value="" disabled>
                Merge into…
              </option>
              {mergeTargets.map((o) => (
                <option key={o.groupKey} value={o.groupKey}>
                  {displayName(o)} (line {o.line})
                </option>
              ))}
            </select>
          </label>
        )}
        <Button size="small" kind="tertiary" onClick={() => apply({ op: 'skip', groupKey: key, skipped: true })} data-testid="import-skip">
          Skip
        </Button>
      </div>

      {destinationOf(group) && (
        <div className={styles.mode} role="radiogroup" aria-label="How this group goes to the Runway" data-testid="import-mode" data-mode={mode}>
          <label>
            <input type="radio" name={`import-mode-${key}`} checked={mode === 'add'} onChange={() => onMode('add')} data-testid="import-mode-add" />
            Add to existing Runway
          </label>
          <label>
            <input type="radio" name={`import-mode-${key}`} checked={mode === 'replace'} onChange={() => onMode('replace')} data-testid="import-mode-replace" />
            Replace existing Runway
          </label>
        </div>
      )}

      {projects && <ImportProjectsPanel view={projects} frozen={frozen} onToggle={onProjectsToggle} onSelect={onProjectSelect} />}

      {group.target.kind === 'new' && group.name === null && renaming === null && (
        <Text type="text2" className={styles.status} data-testid="import-needs-name">
          This new workspace needs a name: choose Rename…
        </Text>
      )}
      {(collisions.workspaces.length > 0 || collisions.groups.length > 0) && (
        <div className={styles.collision} data-testid="import-name-collision">
          <Text type="text2">This name is already used.</Text>
          {collisions.workspaces.map((w) => (
            <Button key={w.id} size="small" kind="tertiary" onClick={() => apply({ op: 'map', groupKey: key, workspaceId: w.id })} data-testid="import-collision-map">
              Map to {labels.get(w.id) ?? w.name}
            </Button>
          ))}
          {collisions.groups.map((o) => (
            <Button key={o.groupKey} size="small" kind="tertiary" onClick={() => apply({ op: 'merge', source: key, target: o.groupKey })} data-testid="import-collision-merge">
              Merge into {displayName(o)} (line {o.line})
            </Button>
          ))}
        </div>
      )}

      {problems.length > 0 && (
        <div className={styles.failure} data-testid="import-group-problem">
          {problems.map((m) => (
            <AttentionBox key={m} className={modalLayout.attention} type="warning" text={m} />
          ))}
        </div>
      )}
      {blockers
        .filter((b) => !SHOWN_ELSEWHERE.includes(b))
        .map((b) => (
          <Text key={b} type="text2" className={styles.tagWarn} data-testid="import-group-blocker" data-reason={b}>
            {BLOCKER_MESSAGE[b]}
            {b === 'unable-to-verify' && append && append.plan.unverified.length > 0 ? ` Not readable: ${append.plan.unverified.join(', ')}.` : ''}
            {b === 'replace-unable-to-verify' && replace && replace.plan.unverified.length > 0 ? ` Not readable: ${replace.plan.unverified.join(', ')}.` : ''}
            {b === 'replace-conflict' && replace ? ` Same ticket: ${replace.plan.conflicts.join(', ')}.` : ''}
          </Text>
        ))}
      {(blockers.includes('identity-failed') || blockers.includes('runway-failed') || blockers.includes('unable-to-verify') || blockers.includes('replace-unable-to-verify')) && (
        <Button size="small" kind="tertiary" onClick={onRetryRunway} data-testid="import-runway-retry">
          Retry
        </Button>
      )}
      {nothingNew && (
        <Text type="text2" className={styles.status} data-testid="import-group-nothing-new">
          {mode === 'replace'
            ? 'Nothing to change: this Runway already has exactly these tickets, sections and notes, in this order.'
            : 'Nothing new to add: every ticket, section and note here is already on this Runway.'}
        </Text>
      )}
      {hasTickets && waiting && (
        <Text type="text2" className={styles.status} data-testid="import-group-choose">
          Choose a workspace to check these tickets.
        </Text>
      )}
      {hasTickets && checking && (
        <Text type="text2" className={styles.status} data-testid="import-group-checking">
          Checking tickets…
        </Text>
      )}
      {failure && (
        <div className={styles.failure} data-testid="import-group-error">
          <AttentionBox className={modalLayout.attention} type="warning" title="The tickets could not be checked" text={`${failure.error} The outline below is unchanged.`} />
          {failure.retryable && (
            <Button size="small" kind="tertiary" onClick={onRetry} data-testid="import-group-retry">
              Retry
            </Button>
          )}
        </div>
      )}

      <ol className={styles.rows} data-testid="import-rows">
        {preview.rows.length === 0 && <li className={styles.muted}>No tickets, sections or notes under this heading.</li>}
        {preview.rows.map((row, i) => (
          <RowItem
            key={`${row.line}-${row.kind}-${row.kind === 'ticket' ? (row.refId ?? '') : ''}`}
            row={row}
            placement={append || replace ? (placement.get(i) ?? null) : null}
            numberOf={numberOf}
            onSplit={(segment, line) => apply({ op: 'split', groupKey: key, segment, line })}
          />
        ))}
      </ol>

      {replace && <ReplaceSummary plan={replace.plan} workspaceName={labels.get(workspaceValue) ?? workspaces.find((w) => w.id === workspaceValue)?.name ?? null} />}

      {append && append.plan.absent.length > 0 && (
        <div className={styles.references} data-testid="import-not-in-file">
          <h4 className={styles.referencesTitle}>Not in this file</h4>
          <Text type="text2" className={styles.muted}>
            These tickets are on this Runway but not in the file. They stay exactly where they are.
          </Text>
          <ul>
            {append.plan.absent.map((k) => (
              <li key={k} data-testid="import-not-in-file-key">
                {k}
              </li>
            ))}
          </ul>
        </div>
      )}

      {preview.references.length > 0 && (
        <div className={styles.references} data-testid="import-references">
          <h4 className={styles.referencesTitle}>References</h4>
          <ul>
            {preview.references.map((r, i) => (
              <ReferenceItem
                key={r.id ?? `dup-${r.line}-${i}`}
                reference={r}
                numberOf={numberOf}
                onTick={(ticked) => r.id && apply({ op: 'tick', groupKey: key, refId: r.id, ticked })}
              />
            ))}
          </ul>
        </div>
      )}
      </fieldset>
    </section>
  );
}

function targetText(group: WorkingGroup): string {
  switch (group.target.kind) {
    case 'existing':
      return 'Existing workspace';
    case 'active':
      return 'Active workspace';
    case 'new':
      return 'New workspace';
    case 'unassigned':
      return 'No active workspace';
    case 'ambiguous':
      return `Matches ${group.target.workspaceNames.length} workspaces (${group.target.workspaceNames.map((n) => n.trim()).join(', ')}); choose one`;
  }
}

function checkboxText(box: string | null): string | null {
  if (box === null) return null;
  return box === ' ' ? '[ ]' : `[${box}]`;
}

type Placement = { present: boolean; runwayNumber: number | null; uncertain?: true } | { kept: boolean } | null;

/** Where a row lands on an existing destination's Runway (VERM-105), or, replacing, whether it is kept (VERM-225). */
function PlacementTag({ placement }: { placement: Placement }) {
  if (!placement) return null;
  if ('kept' in placement) {
    return (
      <span className={placement.kept ? styles.tag : styles.tagNew} data-testid="import-row-placement" data-state={placement.kept ? 'kept' : 'added'}>
        {placement.kept ? 'Kept' : 'Added'}
      </span>
    );
  }
  if (placement.uncertain) {
    return (
      <span className={styles.tagWarn} data-testid="import-row-placement" data-state="uncertain">
        Unable to verify
      </span>
    );
  }
  return (
    <span className={placement.present ? styles.tag : styles.tagNew} data-testid="import-row-placement" data-state={placement.present ? 'present' : 'new'}>
      {placement.present ? 'Already on the Runway' : 'Added at the end'}
    </span>
  );
}

function RowItem({ row, placement, numberOf, onSplit }: { row: PreviewRow; placement: Placement; numberOf: NumberOf; onSplit(segment: number, line: number): void }) {
  const common = { 'data-testid': 'import-row', 'data-kind': row.kind, 'data-line': row.line } as const;
  switch (row.kind) {
    case 'ticket':
      return (
        <li {...common} className={styles.ticket} data-key={row.key} data-ticked={row.refId ? 'true' : undefined}>
          <span className={styles.number} data-testid="import-row-number">
            {numberOf(row.number)}
          </span>
          <PlacementTag placement={placement} />
          {row.checkbox !== null && <span className={styles.box}>{checkboxText(row.checkbox)}</span>}
          <span className={styles.key}>{row.key}</span>
          <span className={styles.summary}>{row.summary}</span>
          {row.titleHint && row.titleHint !== row.summary && <span className={styles.hint}>— {row.titleHint}</span>}
          {row.refId && <span className={styles.tag}>From a reference, line {row.line}</span>}
        </li>
      );
    case 'unchecked':
      return (
        <li {...common} className={styles.ticket}>
          <span className={styles.number}>#?</span>
          {row.checkbox !== null && <span className={styles.box}>{checkboxText(row.checkbox)}</span>}
          <span className={styles.key}>{row.text}</span>
          {row.titleHint && <span className={styles.hint}>— {row.titleHint}</span>}
          <span className={styles.tag}>Not checked</span>
        </li>
      );
    case 'unmatched':
      return (
        <li {...common} className={styles.note}>
          <span className={styles.noteText}>
            {row.text}
            {row.titleHint ? ` ${row.titleHint}` : ''}
          </span>
          <span className={styles.tagWarn} data-testid="import-row-unmatched">
            Unmatched, kept as a note: {row.message}
          </span>
          <PlacementTag placement={placement} />
        </li>
      );
    case 'duplicate':
      return (
        <li {...common} className={styles.note}>
          <span className={styles.noteText}>
            {row.text}
            {row.titleHint ? ` ${row.titleHint}` : ''}
          </span>
          <span className={styles.tag} data-testid="import-row-already">Already scheduled{row.ofNumber !== null ? ` as ${numberOf(row.ofNumber)}` : ''}</span>
          <PlacementTag placement={placement} />
        </li>
      );
    case 'section':
      return (
        <li {...common} className={styles.section} style={{ paddingLeft: row.depth * 16 }} data-join={row.join ? 'true' : undefined}>
          <span data-testid="import-section-text">{row.text}</span>
          {row.join && <span className={styles.tag}>Merged heading</span>}
          {row.splittable && (
            <Button size="xs" kind="tertiary" onClick={() => onSplit(row.segment, row.line)} data-testid="import-split">
              Make its own workspace
            </Button>
          )}
          <PlacementTag placement={placement} />
        </li>
      );
    case 'note':
      return (
        <li {...common} className={styles.note} style={{ paddingLeft: row.depth * 16 }}>
          <span className={styles.noteText}>{row.text}</span>
          <PlacementTag placement={placement} />
        </li>
      );
  }
}

/** How a preview ticket number is shown: its Runway # on an existing destination, `?` while withheld (VERM-105). */
type NumberOf = (previewNumber: number) => string;
const plainNumber: NumberOf = (n) => `#${n}`;

function ReferenceItem({ reference: r, numberOf, onTick }: { reference: PreviewReference; numberOf: NumberOf; onTick(ticked: boolean): void }) {
  const why = `${REASON[r.reason]}${r.cue ? `, ${CUE[r.cue]}` : ''}`;
  let result: string;
  switch (r.status) {
    case 'unchecked':
      result = 'Not checked';
      break;
    case 'matched':
      result =
        r.scheduledAs !== null
          ? `Scheduled as ${numberOf(r.scheduledAs)}: ${r.key} — ${r.summary}`
          : r.alreadyAs !== null
            ? `Already scheduled as ${numberOf(r.alreadyAs)}: ${r.key}`
            : `${r.key} — ${r.summary}`;
      break;
    case 'unmatched':
      result = `Unmatched: ${r.message}`;
      break;
    case 'duplicate':
      result = r.ofNumber !== null ? `Already scheduled as ${numberOf(r.ofNumber)}` : 'Already scheduled';
      break;
  }
  return (
    <li className={styles.reference} data-testid="import-reference" data-line={r.line} data-status={r.status} data-text={r.text}>
      <input
        type="checkbox"
        checked={r.ticked}
        disabled={!r.tickable}
        onChange={(e) => onTick(e.target.checked)}
        aria-label={`Schedule ${r.text} from line ${r.line}`}
        data-testid="import-reference-tick"
      />
      <span className={styles.key}>{r.text}</span>
      <span className={styles.muted}>line {r.line}</span>
      <span className={styles.muted}>{why}</span>
      <span className={r.status === 'unmatched' ? styles.tagWarn : styles.summary}>{result}</span>
    </li>
  );
}

/** What Replace existing Runway does to this Runway (VERM-225), shown before Apply. */
/** What Replace does, naming the workspace whose Runway it replaces (VERM-242). */
function ReplaceSummary({ plan, workspaceName }: { plan: RunwayReplacePlan; workspaceName: string | null }) {
  const showToast = useToastStore((t) => t.show);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  async function exportSnapshot() {
    setExporting(true);
    setExportError(null);
    try {
      const r = await window.vermilian.runwayExportSnapshot();
      if (!r.ok) setExportError(`Runway snapshot not exported: ${r.error}`);
      else if (!r.canceled) showToast('positive', `Exported Runway snapshot to ${r.snapshot.path}`);
    } finally {
      setExporting(false);
    }
  }
  const list = (testid: string, title: string, keys: readonly string[], empty: string) => (
    <div data-testid={testid}>
      <h5 className={styles.replaceTitle}>
        {title} ({keys.length})
      </h5>
      {keys.length === 0 ? (
        <Text type="text2" className={styles.muted}>
          {empty}
        </Text>
      ) : (
        <ul className={styles.replaceKeys}>
          {keys.map((k) => (
            <li key={k} data-testid={`${testid}-key`}>
              {k}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return (
    <div className={styles.references} data-testid="import-replace-summary">
      <h4 className={styles.referencesTitle} data-testid="import-replace-target">
        {workspaceName ? `Replace the Runway of workspace “${workspaceName}”` : 'Replace existing Runway'}
      </h4>
      <Text type="text2">
        Applying makes this Runway exactly the rows above, in this order. Only this workspace’s Runway changes. Before it does, a recovery copy of the Runway as it is now is written,
        and Restore is offered above the Runway afterwards. Nothing is written to the tracker, and no project is added or removed.
      </Text>
      <div className={styles.replaceLists}>
        {list('import-replace-retained', 'Retained', plan.retained, 'No ticket on this Runway is in the file.')}
        {list('import-replace-added', 'Added', plan.added, 'No new tickets.')}
        {list('import-replace-removed', 'Removed', plan.removed, 'No ticket is removed.')}
        {list('import-replace-reordered', 'Reordered', plan.reordered, 'The retained tickets keep their order.')}
      </div>
      <Text type="text2" data-testid="import-replace-structure">
        Afterwards: {plural(plan.sections, 'section', 'sections')} and {plural(plan.notes, 'note', 'notes')}, as in the file
        {plan.removedSections + plan.removedNotes > 0
          ? `; ${plural(plan.removedSections, 'section', 'sections')} and ${plural(plan.removedNotes, 'note', 'notes')} now on this Runway are removed`
          : ''}
        .
      </Text>
      {exportError && <AttentionBox className={modalLayout.attention} type="negative" text={exportError} data-testid="import-replace-export-error" />}
      <Button size="small" kind="secondary" loading={exporting} onClick={() => void exportSnapshot()} data-testid="import-replace-export">
        Export Runway snapshot…
      </Button>
    </div>
  );
}
