// Applying the Markdown import preview (VERM-104, VERM-105): which groups are
// ready, what each adds, and the plan sent to runwayMarkdownApply. Pure,
// unit-tested. The main process checks everything again
// (main/services/runwayMarkdownApply.ts).
//
// A group is applied when it is included (not skipped). Apply is offered only
// when every included group:
//   - has a destination: not ambiguous, and a new workspace has a name that
//     no existing workspace or other included group uses (trimmed,
//     case-folded);
//   - is not one of two groups going to the same existing workspace;
//   - going to an existing workspace, has its Runway read and the tickets
//     already on it read on that workspace's connection, with no saved
//     ticket leaving a new one's identity uncertain (Unable to verify);
//   - has been checked successfully on its current connection, nothing
//     pending, waiting or failed;
// and at least one included group adds something: a new workspace, a row
// its existing Runway does not have, or a selected project the workspace
// lacks (VERM-147, a projects-only repeat import). Otherwise it is Nothing new
// to add.
//
// What a group adds is shared/runwayImportAppend.ts: append-only, so every
// row already on the Runway keeps its place and Runway #.
//
// The plan's rows are the preview's, in preview order: numbered tickets
// (scheduled or ticked) by stored ID with the text they were written as;
// sections (a merged heading too); notes; and each unmatched or duplicate
// scheduled ticket as a note with its text. Untouched References are left
// out. A note deeper than the store's limit is kept at that limit. An
// existing destination's plan also carries the rows it was compared with and
// which rows it appends, so Apply can refuse when either has changed.
//
// Replace existing Runway (VERM-225) is a per-group mode for an existing
// destination; Add to existing Runway stays the default. A replaced group's
// plan is shared/runwayImportReplace.ts: the Runway becomes exactly its rows.
// It is blocked while a saved ticket cannot be read (Unable to verify), and it
// changes nothing when the Runway already has exactly those rows.

import type { RunwayImportApplyArgs, RunwayImportApplyGroup, RunwayImportApplyRow } from '../../../shared/runwayImport';
import { planRunwayAppend, type RunwayAppendPlan, type RunwayDestinationRow, type RunwaySavedIdentity } from '../../../shared/runwayImportAppend';
import { planRunwayReplace, type RunwayReplacePlan } from '../../../shared/runwayImportReplace';
import { groupPreview, type WorkingGroup } from './importCorrections';
import type { GroupCheck, ImportWorkspaceOption } from './importPreview';

/** The store's deepest indent (runwayItemStore RUNWAY_MAX_DEPTH). */
const MAX_DEPTH = 4;

const fold = (name: string) => name.trim().toLowerCase();

export type ApplyBlocker =
  | 'choose-workspace'
  | 'needs-name'
  | 'name-taken'
  | 'same-destination'
  | 'runway-unknown'
  | 'runway-failed'
  | 'identity-checking'
  | 'identity-failed'
  | 'unable-to-verify'
  | 'replace-unable-to-verify'
  | 'replace-conflict'
  | 'waiting'
  | 'checking'
  | 'check-failed';

export const BLOCKER_MESSAGE: Record<ApplyBlocker, string> = {
  'choose-workspace': 'Choose a workspace for this group.',
  'needs-name': 'Name this new workspace.',
  'name-taken': 'This name is already used. Rename it, map it, or merge it.',
  'same-destination': 'Another group also goes to this workspace. Merge them, or skip one.',
  'runway-unknown': 'Reading this workspace’s Runway…',
  'runway-failed': 'This workspace’s Runway could not be read.',
  'identity-checking': 'Checking the tickets already on this Runway…',
  'identity-failed': 'The tickets already on this Runway could not be checked. Retry, or check this workspace’s connection.',
  'unable-to-verify': 'Unable to verify: some tickets already on this Runway could not be read, so a new ticket might be one of them. Nothing can be added until they can be read.',
  'replace-unable-to-verify':
    'Unable to verify: some tickets on this Runway could not be read, so they might be tickets in this file under another key. Nothing can be replaced until they can be read.',
  'replace-conflict': 'Two rows in this file are the same ticket on this Runway. Remove one from the file, then import it again.',
  waiting: 'Choose a workspace to check these tickets.',
  checking: 'Waiting for the tickets to be checked.',
  'check-failed': 'The tickets could not be checked. Retry, or choose another connection.',
};

/** How a group goes to an existing workspace's Runway (VERM-225). */
export type ImportMode = 'add' | 'replace';

/** Each group's chosen mode, by group key; absent is Add to existing Runway. */
export type ImportModes = Readonly<Record<string, ImportMode | undefined>>;

/**
 * Add referenced projects to workspace (VERM-147): by group key, the
 * membership IDs selected that the destination does not hold yet. Only an
 * existing destination carries them; Apply checks them again. The selection
 * itself (defaults, per-project choice, warnings) is the preview's (VERM-148).
 */
export type ImportProjects = Readonly<Record<string, readonly string[] | undefined>>;

const projectsOf = (g: WorkingGroup, projects: ImportProjects): string[] => (destinationOf(g) ? [...(projects[g.groupKey] ?? [])] : []);

/** Whether a group replaces its destination's Runway: chosen, and going to an existing workspace. */
export function replaces(g: WorkingGroup, modes: ImportModes): boolean {
  return modes[g.groupKey] === 'replace' && destinationOf(g) !== null;
}

/** The existing workspace a group goes to, if any. */
export function destinationOf(g: WorkingGroup): string | null {
  return g.target.kind === 'existing' || g.target.kind === 'active' ? g.target.workspaceId : null;
}

/** An existing destination as the preview knows it: its rows, then its saved tickets' identities. */
export type DestinationView =
  | { state: 'loading' }
  | { state: 'failed'; error: string }
  | {
      state: 'ready';
      rows: RunwayDestinationRow[];
      identity:
        | { state: 'loading' }
        | { state: 'failed'; error: string }
        | { state: 'ready'; connectionKey: string; items: Record<string, RunwaySavedIdentity> };
    };

/** The plan's rows for a group, each with the index of the preview row it came from; null when not ready. */
export function planRows(g: WorkingGroup, check: GroupCheck | undefined): { rows: RunwayImportApplyRow[]; aliases: (string[] | undefined)[]; previewIndex: number[] } | null {
  if (!check || check.state !== 'done' || !check.match.ok) return null;
  const preview = groupPreview(g, check.match.candidates);
  const aliasOf = new Map<string, string[]>();
  for (const c of check.match.candidates) if (c.status === 'matched' && c.ticket.aliases) aliasOf.set(c.ticket.issueId, c.ticket.aliases);
  const rows: RunwayImportApplyRow[] = [];
  const aliases: (string[] | undefined)[] = [];
  const previewIndex: number[] = [];
  const push = (r: RunwayImportApplyRow, i: number) => {
    rows.push(r);
    aliases.push(r.kind === 'ticket' ? aliasOf.get(r.issueId) : undefined);
    previewIndex.push(i);
  };
  for (const [i, r] of preview.rows.entries()) {
    switch (r.kind) {
      case 'ticket':
        push({ kind: 'ticket', issueId: r.issueId, text: r.text, line: r.line }, i);
        break;
      case 'unmatched':
      case 'duplicate':
        push({ kind: 'note', text: ticketNote(r.text, r.titleHint), depth: 0, line: r.line }, i);
        break;
      case 'unchecked':
        return null;
      case 'section':
        push({ kind: 'section', text: r.text, depth: Math.min(r.depth, MAX_DEPTH), line: r.line }, i);
        break;
      case 'note':
        if (r.text.trim() !== '') push({ kind: 'note', text: r.text, depth: Math.min(r.depth, MAX_DEPTH), line: r.line }, i);
        break;
    }
  }
  return { rows, aliases, previewIndex };
}

/** What a group adds: its plan rows and the append plan against its destination; null until that can be known. */
export function groupAppend(
  g: WorkingGroup,
  check: GroupCheck | undefined,
  destinations: Readonly<Record<string, DestinationView | undefined>>,
): { rows: RunwayImportApplyRow[]; previewIndex: number[]; plan: RunwayAppendPlan; destination: RunwayDestinationRow[] | null } | null {
  const built = planRows(g, check);
  if (!built) return null;
  const d = destinationOf(g);
  if (!d) return { ...built, plan: planRunwayAppend(built.rows, built.aliases, [], {}), destination: null };
  const view = destinations[d];
  if (view?.state !== 'ready' || view.identity.state !== 'ready') return null;
  return { ...built, plan: planRunwayAppend(built.rows, built.aliases, view.rows, view.identity.items), destination: view.rows };
}

/** What replacing a group's destination does (VERM-225); null until it can be known or for a new workspace. */
export function groupReplace(
  g: WorkingGroup,
  check: GroupCheck | undefined,
  destinations: Readonly<Record<string, DestinationView | undefined>>,
): { rows: RunwayImportApplyRow[]; previewIndex: number[]; plan: RunwayReplacePlan; destination: RunwayDestinationRow[] } | null {
  const d = destinationOf(g);
  if (!d) return null;
  const built = planRows(g, check);
  if (!built) return null;
  const view = destinations[d];
  if (view?.state !== 'ready' || view.identity.state !== 'ready') return null;
  return { ...built, plan: planRunwayReplace(built.rows, built.aliases, view.rows, view.identity.items), destination: view.rows };
}

/**
 * For an existing destination, the Runway # each of the preview's ticket
 * numbers stands for there: the ticket's existing number, or the one it will
 * get at the end; null when it is withheld (Unable to verify). Every label
 * that names a ticket by number — the row, "Already scheduled as" on a
 * duplicate or a reference — uses it. Null for a new workspace (the preview's
 * numbers are its Runway numbers) or until the destination is known.
 */
export function runwayNumbers(
  g: WorkingGroup,
  check: GroupCheck | undefined,
  destinations: Readonly<Record<string, DestinationView | undefined>>,
): ((previewNumber: number) => number | null) | null {
  if (!destinationOf(g) || !check || check.state !== 'done' || !check.match.ok) return null;
  const a = groupAppend(g, check, destinations);
  if (!a) return null;
  const preview = groupPreview(g, check.match.candidates);
  const byNumber = new Map<number, number | null>();
  a.previewIndex.forEach((p, i) => {
    const row = preview.rows[p];
    if (row?.kind === 'ticket') byNumber.set(row.number, a.plan.rows[i].runwayNumber);
  });
  return (n) => (byNumber.has(n) ? (byNumber.get(n) as number | null) : null);
}

/**
 * Why each included group cannot be applied yet. `destinations` holds each
 * existing destination's rows and saved-ticket identities as read so far.
 */
export function applyBlockers(
  groups: readonly WorkingGroup[],
  checks: Readonly<Record<string, GroupCheck | undefined>>,
  workspaces: readonly ImportWorkspaceOption[],
  destinations: Readonly<Record<string, DestinationView | undefined>>,
  modes: ImportModes = {},
): Record<string, ApplyBlocker[]> {
  const included = groups.filter((g) => !g.skipped);
  const shared = new Map<string, number>();
  for (const g of included) {
    const d = destinationOf(g);
    if (d) shared.set(d, (shared.get(d) ?? 0) + 1);
  }
  const names = new Map<string, number>();
  for (const g of included) if (g.target.kind === 'new' && g.name !== null) names.set(fold(g.name), (names.get(fold(g.name)) ?? 0) + 1);

  return Object.fromEntries(
    included.map((g) => {
      const out: ApplyBlocker[] = [];
      const d = destinationOf(g);
      if (g.target.kind === 'ambiguous' || g.target.kind === 'unassigned') out.push('choose-workspace');
      if (g.target.kind === 'new') {
        if (g.name === null) out.push('needs-name');
        else if (workspaces.some((w) => fold(w.name) === fold(g.name as string)) || (names.get(fold(g.name)) ?? 0) > 1) out.push('name-taken');
      }
      if (d && (shared.get(d) ?? 0) > 1) out.push('same-destination');
      const check = checks[g.groupKey];
      if (d) {
        const view = destinations[d];
        if (!view || view.state === 'loading') out.push('runway-unknown');
        else if (view.state === 'failed') out.push('runway-failed');
        else if (view.identity.state === 'loading') out.push('identity-checking');
        else if (view.identity.state === 'failed') out.push('identity-failed');
        // Read on another connection than the preview's (it is read again): not yet comparable.
        else if (check?.state === 'done' && check.match.ok && view.identity.connectionKey !== check.match.connectionKey) out.push('identity-checking');
        else if (replaces(g, modes)) {
          const r = groupReplace(g, check, destinations)?.plan;
          if (r?.unableToVerify) out.push('replace-unable-to-verify');
          else if (r && r.conflicts.length > 0) out.push('replace-conflict');
        } else if (groupAppend(g, check, destinations)?.plan.unableToVerify) out.push('unable-to-verify');
      }
      if (g.connectionId === null) out.push('waiting');
      else if (!check || check.state === 'pending') out.push('checking');
      else if (check.state === 'failed' || !check.match.ok || !check.match.connectionKey) out.push('check-failed');
      return [g.groupKey, out];
    }),
  );
}

/**
 * Whether a ready group changes nothing: an existing destination that already
 * has every row, or, replacing, already has exactly these rows.
 */
export function addsNothing(
  g: WorkingGroup,
  check: GroupCheck | undefined,
  destinations: Readonly<Record<string, DestinationView | undefined>>,
  modes: ImportModes = {},
  projects: ImportProjects = {},
): boolean {
  if (!destinationOf(g)) return false;
  // A projects-only repeat import still adds something (VERM-147).
  if (projectsOf(g, projects).length > 0) return false;
  if (replaces(g, modes)) return groupReplace(g, check, destinations)?.plan.unchanged === true;
  const a = groupAppend(g, check, destinations);
  return a !== null && a.plan.append.length === 0;
}

/**
 * Whether Apply can be offered: at least one included group, none blocked,
 * and at least one that adds something (otherwise it is Nothing new to add).
 */
export function canApply(
  groups: readonly WorkingGroup[],
  blockers: Readonly<Record<string, ApplyBlocker[]>>,
  checks: Readonly<Record<string, GroupCheck | undefined>> = {},
  destinations: Readonly<Record<string, DestinationView | undefined>> = {},
  modes: ImportModes = {},
  projects: ImportProjects = {},
): boolean {
  const included = groups.filter((g) => !g.skipped);
  if (included.length === 0 || !included.every((g) => (blockers[g.groupKey] ?? []).length === 0)) return false;
  return included.some((g) => !addsNothing(g, checks[g.groupKey], destinations, modes, projects));
}

const ticketNote = (text: string, hint: string | null) => (hint ? `${text} ${hint}` : text);

/** The plan for every included group, from its preview; null for a group not ready. */
export function applyPlan(
  groups: readonly WorkingGroup[],
  checks: Readonly<Record<string, GroupCheck | undefined>>,
  destinations: Readonly<Record<string, DestinationView | undefined>> = {},
  modes: ImportModes = {},
  projects: ImportProjects = {},
): RunwayImportApplyArgs | null {
  const out: RunwayImportApplyGroup[] = [];
  const withProjects = (g: WorkingGroup) => {
    const p = projectsOf(g, projects);
    return p.length > 0 ? { projects: p } : {};
  };
  for (const g of groups) {
    if (g.skipped) continue;
    const check = checks[g.groupKey];
    if (!check || check.state !== 'done' || !check.match.ok || g.connectionId === null || !check.match.connectionKey) return null;
    // The connection the preview checked travels with the plan; Apply requires the same one.
    const connectionKey = check.match.connectionKey;
    const d = destinationOf(g);
    if (d && replaces(g, modes)) {
      const r = groupReplace(g, check, destinations);
      if (!r) return null;
      out.push({ groupKey: g.groupKey, target: { kind: 'existing', workspaceId: d }, connectionKey, rows: r.rows, mode: 'replace', destination: { rows: r.destination, append: [], keep: r.plan.keep }, ...withProjects(g) });
    } else if (d) {
      const a = groupAppend(g, check, destinations);
      if (!a || !a.destination) return null;
      out.push({ groupKey: g.groupKey, target: { kind: 'existing', workspaceId: d }, connectionKey, rows: a.rows, destination: { rows: a.destination, append: a.plan.append }, ...withProjects(g) });
    } else if (g.target.kind === 'new' && g.name !== null) {
      const built = planRows(g, check);
      if (!built) return null;
      out.push({ groupKey: g.groupKey, target: { kind: 'new', name: g.name, connectionWorkspaceId: g.connectionId }, connectionKey, rows: built.rows });
    } else return null;
  }
  return out.length > 0 ? { groups: out } : null;
}

/** A short line for the confirmation after Apply. */
export function appliedSummary(workspaces: readonly { name: string; created: boolean; replaced?: boolean; rows?: number; projectsAdded?: readonly string[] }[]): string {
  const projectsOnly = (w: (typeof workspaces)[number]) => w.rows === 0 && (w.projectsAdded?.length ?? 0) > 0;
  const created = workspaces.filter((w) => w.created).map((w) => w.name);
  const filled = workspaces.filter((w) => !w.created && !w.replaced && !projectsOnly(w)).map((w) => w.name);
  const replaced = workspaces.filter((w) => !w.created && w.replaced).map((w) => w.name);
  const parts = [];
  if (created.length > 0) parts.push(`created ${created.join(', ')}`);
  if (filled.length > 0) parts.push(`added to the Runway of ${filled.join(', ')}`);
  if (replaced.length > 0) parts.push(`replaced the Runway of ${replaced.join(', ')}`);
  for (const w of workspaces) {
    const n = w.projectsAdded?.length ?? 0;
    if (n > 0) parts.push(`added ${n} project${n === 1 ? '' : 's'} to ${w.name}`);
  }
  return parts.length > 0 ? `Import applied: ${parts.join('; ')}.` : 'Import applied.';
}

