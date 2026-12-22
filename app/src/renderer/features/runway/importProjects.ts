// Add referenced projects to workspace, in the Markdown import preview
// (VERM-148, VERM-133; spec/features/workspace-runway.md, Project
// association). Pure, unit-tested; the dialog renders it and the Apply plan
// carries its result (importApply.ts, VERM-147).
//
// For each group the preview lists the projects of its verified tickets
// (shared/runwayImportProjects.ts: the tracker's answer, never a key prefix),
// with each project's name, key, ticket count and whether the destination
// already has it. A project already there is shown and never added again.
// Tickets whose project cannot be verified are listed as warnings and cannot
// be selected.
//
// Availability (D4a, ADR-0015 D13): only where workspaces are stored on this
// computer (machine-local). Under legacy or per-workspace storage the option
// is shown disabled with the reason, and the import is exactly as before. A
// new workspace is refused with its reason too: a workspace cannot be created
// on a machine-local computer in this build, so projects are added only to an
// existing workspace (Kevin is deciding on that limitation, 2026-12-22).
//
// Defaults: a new workspace has the option on with every verified project
// selected (moot while it is refused); an existing workspace has it off.
// Turned on, every verified project the workspace lacks is selected; each can
// be deselected on its own. The summary counts the projects to add. Nothing
// here writes; Apply checks every project again (VERM-147).

import type { RunwayImportCandidateMatch } from '../../../shared/runwayImport';
import { membershipIdOf, referencedProjects, type ReferencedProject, type UnverifiedProjectTicket } from '../../../shared/runwayImportProjects';
import type { WorkspaceStorageMode } from '../../../shared/storageActivation';
import { decodeIssueId } from '../../../shared/tracker';
import type { RunwayImportAssociationAwaiting } from '../../../shared/ipc';
import { destinationOf, planRows } from './importApply';
import type { WorkingGroup } from './importCorrections';
import type { GroupCheck, ImportWorkspaceOption } from './importPreview';

export const STORAGE_REASON =
  'Adding projects is available only where workspaces are stored on this computer. This import adds tickets only, as before.';
export const NEW_WORKSPACE_REASON =
  'Projects can be added only to an existing workspace: a new workspace cannot be created on this computer yet. Map this group to an existing workspace to add its projects.';
export const CHOOSE_REASON = 'Choose an existing workspace for this group to add its projects.';

/** Per group: the option turned on or off (absent: the default), and the projects deselected. */
export type ProjectChoices = Readonly<Record<string, { on?: boolean; deselected?: readonly string[] } | undefined>>;

export type ProjectsAvailability = { available: true } | { available: false; reason: string };

export interface PreviewProject extends ReferencedProject {
  /** What a workspace's folders hold for it: YouTrack's project ID, Jira's key. */
  membershipId: string;
  /** Selected to be added (only ever a project the workspace lacks). */
  selected: boolean;
  /** Can be selected: the option is available and on, and the workspace lacks it. */
  selectable: boolean;
}

export interface GroupProjectsView {
  availability: ProjectsAvailability;
  on: boolean;
  projects: PreviewProject[];
  unverified: UnverifiedProjectTicket[];
  /** The destination's projects are still being read. */
  membershipPending: boolean;
  /** Membership IDs Apply will add. */
  toAdd: string[];
}

function availability(g: WorkingGroup, storage: WorkspaceStorageMode): ProjectsAvailability {
  if (storage !== 'machine-local') return { available: false, reason: STORAGE_REASON };
  if (g.target.kind === 'new') return { available: false, reason: NEW_WORKSPACE_REASON };
  if (!destinationOf(g)) return { available: false, reason: CHOOSE_REASON };
  return { available: true };
}

/**
 * A group's project controls; null until its tickets are checked. `members`
 * is what the destination holds now (null while it is read, or for a new
 * workspace).
 */
export function groupProjects(
  g: WorkingGroup,
  check: GroupCheck | undefined,
  members: readonly string[] | null,
  storage: WorkspaceStorageMode,
  choices: ProjectChoices,
): GroupProjectsView | null {
  if (g.skipped || !check || check.state !== 'done' || !check.match.ok) return null;
  const built = planRows(g, check);
  if (!built) return null;
  // The tickets that go to the Runway: scheduled ones and ticked references.
  const going = new Set(built.rows.flatMap((r) => (r.kind === 'ticket' ? [r.issueId] : [])));
  const candidates: readonly RunwayImportCandidateMatch[] = check.match.candidates;
  const include = (c: RunwayImportCandidateMatch) => (c.status === 'unmatched' ? c.role === 'scheduled' : going.has(c.ticket.issueId));
  const tracker = (() => {
    for (const c of candidates) {
      if (c.status !== 'matched') continue;
      const kind = decodeIssueId(c.ticket.issueId)?.kind;
      if (kind === 'jira' || kind === 'youtrack') return kind;
    }
    return 'youtrack' as const;
  })();
  const held = new Set(members ?? []);
  const found = referencedProjects(candidates, (p) => held.has(membershipIdOf(tracker, p)), include);
  const avail = availability(g, storage);
  const choice = choices[g.groupKey];
  const on = avail.available && (choice?.on ?? g.target.kind === 'new');
  const pending = avail.available && members === null;
  const deselected = new Set(choice?.deselected ?? []);
  const projects = found.projects.map((p): PreviewProject => {
    const membershipId = membershipIdOf(tracker, p);
    const selectable = on && !pending && !p.inWorkspace;
    return { ...p, membershipId, selectable, selected: selectable && !deselected.has(membershipId) };
  });
  return {
    availability: avail,
    on,
    projects,
    unverified: found.unverified,
    membershipPending: on && pending,
    toAdd: projects.filter((p) => p.selected).map((p) => p.membershipId),
  };
}

/** The footer's count of projects to add, or null when there are none. */
export function projectsSummary(views: Readonly<Record<string, GroupProjectsView | null | undefined>>): string | null {
  const n = Object.values(views).reduce((sum, v) => sum + (v?.toAdd.length ?? 0), 0);
  return n === 0 ? null : `${n} project${n === 1 ? '' : 's'} to add`;
}

/** Each group's projects to add, for applyPlan (importApply.ts ImportProjects). */
export function planProjects(views: Readonly<Record<string, GroupProjectsView | null | undefined>>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [key, v] of Object.entries(views)) if (v && v.toAdd.length > 0) out[key] = v.toAdd;
  return out;
}

/** What the recovery display says about one unfinished import with projects. */
export function recoveryLine(item: RunwayImportAssociationAwaiting, workspaces: readonly ImportWorkspaceOption[]): string {
  const names = item.workspaces.map((id) => workspaces.find((w) => w.id === id)?.name ?? id).join(', ');
  const head = `An import with projects into ${names} did not finish (operation ${item.operationId}, ${item.status}). It is not complete.`;
  if (item.conflicts > 0) return `${head} ${item.conflicts} item${item.conflicts === 1 ? ' was' : 's were'} changed since; they are never overwritten.`;
  if (item.discard) return `${head} Discard removes only what it added.`;
  return head;
}
