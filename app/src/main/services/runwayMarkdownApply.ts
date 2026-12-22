// Applying the Markdown import preview (VERM-104): the main-process side of
// runwayMarkdownApply. Electron-free, so the rules run under vitest; main/ipc.ts
// registers it and supplies the dependencies for the storage mode in use.
//
// The renderer sends the plan it shows. In order:
//   1. The plan is checked field by field.
//   2. The group's connection must be the one the preview checked: the
//      workspace supplying it (the existing destination, or the chosen one for
//      a new workspace) must still have the same tracker, server or site,
//      email and credential reference (its connectionKey). Every numbered
//      ticket is then read again on it, through the same matcher as the
//      preview (VERM-101), and the read must report the same connection. A
//      changed connection, a ticket that no longer reads as the same ticket,
//      or a connection that is gone, sends the group back to the preview.
//      Nothing is written. Two Jira sites can both have OPS-7, so a matching
//      stored ID alone proves nothing.
//      For an existing destination, the tickets already on its Runway are
//      read on that same connection too (identify), each answering with every
//      ID it goes by, and the read must report the same connection (VERM-105).
//   3. Under the Runway write gate: each group's connection is compared
//      again, and destinations are checked — an existing workspace must still
//      exist, two groups may not share one, and a new workspace's name
//      (trimmed, case-folded, as in the preview) may not match an existing
//      workspace or another new group. An existing destination's rows must be
//      exactly the ones the preview compared (ID, kind, stored text and depth,
//      in order); what to append is then worked out again
//      (shared/runwayImportAppend.ts) and must be what the preview showed, and
//      no saved ticket may leave a new one's identity uncertain. When every
//      group would add nothing, Apply is refused before the backup. Any
//      problem sends the group back; nothing is written.
//   4. The Runway database is backed up (verified). If that fails, nothing
//      changes.
//   5. The new workspaces are created, each copying only its connection
//      workspace's tracker connection and credential reference — and only if
//      that connection is still the one checked (create is given its key). If
//      one fails, the ones this Apply created are removed (including one whose
//      ID was allocated before it failed) and no rows are written.
//   6. Every destination's new rows are appended in one transaction, which
//      first checks again that each destination's rows are still the ones
//      compared — a new workspace's still none. If any is not, that edit is
//      kept, nothing is written, and the group goes back to the preview. No
//      existing row moves, so no Runway # changes. On any failure here, the
//      workspaces this Apply created are removed.
// Cleanup removes only the workspaces this attempt created, by ID. When some
// cannot be removed, the result names them with the backup path.
//
// Replace existing Runway (VERM-225), per existing destination: the same
// steps, with the replace plan (shared/runwayImportReplace.ts) in place of the
// append plan. Under the gate it is worked out again and must be what the
// preview showed (the rows retained and added); a saved ticket that cannot be
// read refuses it (Unable to verify). After the backup, and before any row is
// written, each replaced workspace's recovery record (Clear Runway's,
// runwayClear.ts) names that backup, so Restore can put the Runway back as it
// was; the replacement itself is written in step 6's single transaction, and
// if that fails the previous records are put back. Nothing else changes: no
// other workspace's rows, no projects, nothing on the tracker.
//
// Add referenced projects to workspace (VERM-147, VERM-133, ADR-0015 D13): a
// group going to an existing workspace may carry the projects selected in the
// preview (membership IDs). Only where workspaces are stored on this computer
// (machine-local, D4a); elsewhere a selection is refused before anything is
// read, and an import without one is exactly as above. In step 2 each
// selected project must still be the project of a ticket just verified on the
// group's connection (the tracker's own answer, never a key prefix), or the
// group goes back. Under the gate the projects the workspace already holds are
// left out: nothing is duplicated, and nothing is ever removed. A group that
// still adds a project does not go through appendImport: its rows (the same
// rows, computed by runwayImportItemWrites.ts) and its projects are ONE
// coordinated `local.import-association` operation (importAssociation.ts,
// VERM-146), with its own journal record, workspace lock and recovery. A
// projects-only repeat import (no new row, a project to add) applies. The
// groups without projects are written first, in step 6's one transaction; then
// each group with projects in turn. If one does not complete, nothing further
// is written and the result says what was applied, which group stopped, and
// its operation's ID and status, which waits for Kevin's choice. It is never
// reported as complete. No atomicity across stores is claimed.

import {
  RUNWAY_IMPORT_MAX_APPLY_ROWS,
  RUNWAY_IMPORT_MAX_COMPARED_ROWS,
  RUNWAY_IMPORT_MAX_GROUPS,
  RUNWAY_IMPORT_MAX_TEXT,
  type RunwayImportApplyArgs,
  type RunwayImportApplyGroup,
  type RunwayImportApplyProblem,
  type RunwayImportApplyRemaining,
  type RunwayImportApplyResult,
  type RunwayImportApplyRow,
  type RunwayImportCandidateMatch,
  type RunwayImportIdentifyArgs,
  type RunwayImportIdentifyResult,
  type RunwayImportMatchArgs,
  type RunwayImportMatchResult,
} from '../../shared/runwayImport';
import { destinationRows, planRunwayAppend, sameDestinationRows, type RunwayDestinationRow, type RunwaySavedIdentity } from '../../shared/runwayImportAppend';
import { planRunwayReplace, type RunwayReplacePlan } from '../../shared/runwayImportReplace';
import { RUNWAY_MAX_DEPTH, RunwayItemStoreError, type RunwayAppend, type RunwayItemStore } from './runwayItemStore';
import { runwayCounts, type RunwayClearRecoveryStore } from './runwayClear';
import { RUNWAY_IMPORT_MAX_PROJECTS, type RunwayImportAppliedWorkspace, type RunwayImportApplyAssociation } from '../../shared/runwayImport';
import { membershipIdOf } from '../../shared/runwayImportProjects';
import { decodeIssueId } from '../../shared/tracker';
import type { ImportAssociationInput, ImportAssociationResult } from './importAssociation';
import { runwayImportItemWrites } from './runwayImportItemWrites';

export interface ApplyWorkspace {
  id: string;
  name: string;
}

/** The workspace configuration, for the storage mode in use. */
export interface ApplyWorkspaceStore {
  list(): Promise<ApplyWorkspace[]>;
  /**
   * Creates a workspace copying `connectionWorkspaceId`'s tracker connection
   * and credential reference, refusing when that connection's key is no
   * longer `expectedKey`. A failure that had already allocated the new
   * workspace's ID returns it, with any article it is known to have written
   * (per-workspace storage), so it can be cleaned up exactly.
   */
  create(
    name: string,
    connectionWorkspaceId: string,
    expectedKey: string,
  ): Promise<{ ok: true; workspaceId: string; articleIds?: string[] } | { ok: false; error: string; workspaceId?: string; articleIds?: string[] }>;
  /**
   * Removes a workspace this Apply created, including exactly the articles
   * given; a failure names the articles it could not confirm removed.
   */
  remove(workspaceId: string, articleIds: string[]): Promise<{ ok: true } | { ok: false; error: string; articleIds?: string[]; inspectArticleIds?: string[] }>;
}

export interface RunwayMarkdownApplyDeps {
  workspaces: ApplyWorkspaceStore;
  /** The preview's matcher (createRunwayImportMatch, given connectionKey), read-only. */
  match: (args: RunwayImportMatchArgs) => Promise<RunwayImportMatchResult>;
  /** A workspace's tracker connection as a key (trackerConnectionKey); null when it is gone. */
  connectionKey: (workspaceId: string) => Promise<string | null>;
  /** The destination's saved tickets read on its own connection (createRunwayImportIdentify), read-only. */
  identify: (args: RunwayImportIdentifyArgs) => Promise<RunwayImportIdentifyResult>;
  /** e2e only: runs before the tickets are verified. */
  beforeVerify?: () => Promise<void>;
  /** The application write gate; Apply names no single workspace, so every workspace is checked. */
  gate: { run<T>(operation: () => T | Promise<T>): Promise<T> };
  store: () => Pick<RunwayItemStore, 'list' | 'appendImport'>;
  /** Writes a verified backup of the Runway database and returns its path. */
  backup: () => Promise<string>;
  /** Clear Runway's recovery records (VERM-224); Replace existing Runway needs them (VERM-225). */
  recovery?: Pick<RunwayClearRecoveryStore, 'read' | 'write'>;
  /** The import's project association (VERM-147); absent, a selection is refused as unavailable. */
  projects?: ApplyProjectAssociation;
  now?: () => Date;
}

/** Add referenced projects to workspace, for the storage mode in use (VERM-147). */
export interface ApplyProjectAssociation {
  /** Why adding projects is not available on this computer, or null when it is (machine-local only, D4a). */
  unavailable(): string | null;
  /** The membership IDs the workspace holds now, in any folder; null when it cannot be read. */
  members(workspaceId: string): Promise<string[] | null>;
  /** One group's rows and projects as one coordinated operation (importAssociation.ts), inside the caller's gate. */
  apply(input: ImportAssociationInput): Promise<ImportAssociationResult>;
}

export const PROJECTS_UNAVAILABLE = 'Adding projects to a workspace is available only where workspaces are stored on this computer. Nothing was written.';

const fold = (name: string) => name.trim().toLowerCase();
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const messageOf = (err: unknown, fallback: string) => {
  const m = (err as { message?: unknown } | null)?.message;
  return typeof m === 'string' && m ? m : fallback;
};

/** The plan, checked field by field; a string says why it was refused. */
export function validateApplyArgs(args: unknown): RunwayImportApplyArgs | string {
  if (!isRecord(args) || !Array.isArray(args.groups)) return 'Import apply arguments are missing';
  if (args.groups.length === 0) return 'Nothing to apply';
  if (args.groups.length > RUNWAY_IMPORT_MAX_GROUPS) return `At most ${RUNWAY_IMPORT_MAX_GROUPS} groups can be applied at once`;
  const keys = new Set<string>();
  // Imported rows and the rows they are compared with are counted apart, so the order of the groups never matters.
  let total = 0;
  let compared = 0;
  const groups: RunwayImportApplyGroup[] = [];
  for (const g of args.groups) {
    if (!isRecord(g) || typeof g.groupKey !== 'string' || g.groupKey === '' || g.groupKey.length > 200) return 'Each group needs a groupKey';
    if (keys.has(g.groupKey)) return 'Each group must appear once';
    keys.add(g.groupKey);
    const t = g.target;
    if (!isRecord(t)) return 'Each group needs a target';
    let target: RunwayImportApplyGroup['target'];
    if (t.kind === 'existing' && typeof t.workspaceId === 'string' && t.workspaceId !== '') target = { kind: 'existing', workspaceId: t.workspaceId };
    else if (t.kind === 'new' && typeof t.name === 'string' && typeof t.connectionWorkspaceId === 'string' && t.connectionWorkspaceId !== '') {
      const name = t.name.trim();
      if (name === '' || name.length > 200) return 'A new workspace needs a name of 1 to 200 characters';
      target = { kind: 'new', name, connectionWorkspaceId: t.connectionWorkspaceId };
    } else return 'Each group needs an existing workspace or a new workspace with a name and a connection';
    if (typeof g.connectionKey !== 'string' || g.connectionKey === '') return 'Each group needs the connection it was checked on';
    if (!Array.isArray(g.rows)) return 'Each group needs its rows';
    total += g.rows.length;
    if (total > RUNWAY_IMPORT_MAX_APPLY_ROWS) return `At most ${RUNWAY_IMPORT_MAX_APPLY_ROWS} rows can be applied at once`;
    const rows: RunwayImportApplyRow[] = [];
    for (const r of g.rows) {
      if (!isRecord(r) || typeof r.text !== 'string' || r.text.length > RUNWAY_IMPORT_MAX_TEXT * 8) return 'Each row needs its text';
      if (!Number.isInteger(r.line) || (r.line as number) < 1) return 'Each row needs its line';
      const line = r.line as number;
      if (r.kind === 'ticket') {
        if (typeof r.issueId !== 'string' || r.issueId === '' || r.text.trim() === '') return 'Each ticket row needs its ID and the text it was written as';
        rows.push({ kind: 'ticket', issueId: r.issueId, text: r.text, line });
      } else if (r.kind === 'section' || r.kind === 'note') {
        if (r.text.trim() === '' || !Number.isInteger(r.depth) || (r.depth as number) < 0 || (r.depth as number) > RUNWAY_MAX_DEPTH) {
          return `Each section and note needs text and a depth of 0 to ${RUNWAY_MAX_DEPTH}`;
        }
        rows.push({ kind: r.kind, text: r.text, depth: r.depth as number, line });
      } else return 'Each row must be a ticket, a section or a note';
    }
    if (g.mode !== undefined && g.mode !== 'add' && g.mode !== 'replace') return 'A group is added to or replaces its Runway';
    const mode = g.mode === 'replace' ? 'replace' : undefined;
    if (mode && target.kind !== 'existing') return 'Only an existing workspace’s Runway can be replaced';
    let destination: RunwayImportApplyGroup['destination'];
    if (target.kind === 'existing') {
      const d = g.destination;
      if (!isRecord(d) || !Array.isArray(d.rows) || !Array.isArray(d.append)) return 'An existing destination needs the rows the preview compared and what it appends';
      compared += d.rows.length;
      if (compared > RUNWAY_IMPORT_MAX_COMPARED_ROWS) return `At most ${RUNWAY_IMPORT_MAX_COMPARED_ROWS} existing Runway rows can be compared at once`;
      const saved: RunwayDestinationRow[] = [];
      for (const r of d.rows) {
        if (!isRecord(r) || typeof r.itemId !== 'string' || r.itemId === '' || (r.kind !== 'issue' && r.kind !== 'section' && r.kind !== 'note')) return 'Each compared row needs its ID and kind';
        if (!(r.text === null || typeof r.text === 'string') || !Number.isInteger(r.depth)) return 'Each compared row needs its text and depth';
        saved.push({ itemId: r.itemId, kind: r.kind, text: r.text as string | null, depth: r.depth as number });
      }
      const append = d.append as unknown[];
      if (!append.every((i, n) => Number.isInteger(i) && (i as number) >= 0 && (i as number) < rows.length && (n === 0 || (i as number) > (append[n - 1] as number)))) {
        return 'What the preview appends must be rows of the group, in order';
      }
      destination = { rows: saved, append: append as number[] };
      if (mode) {
        const keep = d.keep;
        if (append.length > 0) return 'A replaced Runway appends nothing';
        if (!Array.isArray(keep) || keep.length !== rows.length || !keep.every((k) => k === null || (typeof k === 'string' && k !== ''))) {
          return 'A replaced Runway needs, per row, the row the preview showed it keeping';
        }
        destination.keep = keep as (string | null)[];
      } else if (d.keep !== undefined) return 'Only a replaced Runway keeps rows';
    } else if (g.destination !== undefined) return 'A new workspace has no destination rows to compare';
    let projects: string[] | undefined;
    if (g.projects !== undefined) {
      const p = g.projects;
      if (!Array.isArray(p) || p.length > RUNWAY_IMPORT_MAX_PROJECTS || !p.every((id) => typeof id === 'string' && id !== '' && id.length <= 200)) {
        return 'Each selected project needs its ID';
      }
      if (new Set(p).size !== p.length) return 'Each selected project must appear once';
      if (p.length > 0 && target.kind !== 'existing') return 'Projects can be added only to an existing workspace';
      if (p.length > 0) projects = [...(p as string[])];
    }
    groups.push({ groupKey: g.groupKey, target, connectionKey: g.connectionKey, rows, ...(mode ? { mode } : {}), ...(destination ? { destination } : {}), ...(projects ? { projects } : {}) });
  }
  return { groups };
}

const NOTHING_NEW = 'Nothing new to add: every ticket, section and note in this import is already on its Runway.';
const NOTHING_TO_CHANGE = 'Nothing to change: each Runway already has exactly what this import would give it.';
const sameList = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const replacing = (g: RunwayImportApplyGroup) => g.mode === 'replace';
const selected = (g: RunwayImportApplyGroup) => g.projects ?? [];

const connectionOf = (g: RunwayImportApplyGroup) => (g.target.kind === 'existing' ? g.target.workspaceId : g.target.connectionWorkspaceId);

const problem = (groupKey: string, reason: RunwayImportApplyProblem['reason'], message: string): RunwayImportApplyProblem => ({ groupKey, reason, message });

const CONNECTION_CHANGED =
  'The tracker connection that checked these tickets has changed since the preview (its site, server, email or credential). The preview has been checked again; review it, then Apply.';

/**
 * A workspace's tracker connection as a comparable key: tracker, server or
 * site, email and credential reference. Two workspaces with the same key
 * read tickets the same way.
 */
export function trackerConnectionKey(backend: { kind: string; serverUrl?: string; siteUrl?: string; email?: string; credentialRef?: string | null }): string {
  const url = (backend.kind === 'jira' ? backend.siteUrl : backend.serverUrl) ?? '';
  return JSON.stringify([backend.kind, url.trim().replace(/\/+$/, '').toLowerCase(), (backend.email ?? '').trim().toLowerCase(), backend.credentialRef ?? null]);
}

/** Each group's connection compared with the one previewed. */
async function checkConnections(deps: RunwayMarkdownApplyDeps, groups: readonly RunwayImportApplyGroup[]): Promise<RunwayImportApplyProblem[]> {
  const problems: RunwayImportApplyProblem[] = [];
  for (const g of groups) {
    const now = await deps.connectionKey(connectionOf(g));
    if (now === null) {
      problems.push(
        g.target.kind === 'existing'
          ? problem(g.groupKey, 'workspace-missing', 'This workspace no longer exists. Choose another destination.')
          : problem(g.groupKey, 'connection-missing', 'The workspace whose connection checked these tickets no longer exists. Choose another in Check tickets using.'),
      );
    } else if (now !== g.connectionKey) {
      problems.push(problem(g.groupKey, 'connection-changed', CONNECTION_CHANGED));
    }
  }
  return problems;
}

function refused(
  code: Exclude<RunwayImportApplyResult, { ok: true }>['code'],
  error: string,
  extra: { problems?: RunwayImportApplyProblem[]; backupPath?: string | null; remaining?: RunwayImportApplyRemaining[] } = {},
): RunwayImportApplyResult {
  return { ok: false, code, error, problems: extra.problems ?? [], backupPath: extra.backupPath ?? null, remaining: extra.remaining ?? [] };
}

/**
 * The membership IDs of the projects verified tickets are in now, by the rules
 * of shared/runwayImportProjects.ts: the tracker's answer only (a project with
 * its ID and key), never a key prefix; YouTrack's project ID, Jira's key.
 */
function verifiedMembershipIds(candidates: readonly RunwayImportCandidateMatch[]): Set<string> {
  const ids = new Set<string>();
  for (const c of candidates) {
    if (c.status !== 'matched' || !c.ticket.project?.id || !c.ticket.project.key) continue;
    const kind = decodeIssueId(c.ticket.issueId)?.kind;
    if (kind === 'jira' || kind === 'youtrack') ids.add(membershipIdOf(kind, c.ticket.project));
  }
  return ids;
}

/** Step 2: each numbered ticket read again on its group's connection, through the preview's matcher. */
type Aliases = Map<string, (string[] | undefined)[]>;

async function verifyTickets(
  deps: RunwayMarkdownApplyDeps,
  groups: readonly RunwayImportApplyGroup[],
  known: ReadonlySet<string>,
): Promise<{ problems: RunwayImportApplyProblem[]; aliases: Aliases }> {
  const problems: RunwayImportApplyProblem[] = [];
  // Per group, per row: every ID the row's ticket answered to now (VERM-105).
  const aliases: Aliases = new Map();
  const projectProblem = (g: RunwayImportApplyGroup, missing: string[]) =>
    problem(
      g.groupKey,
      'projects-changed',
      `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} no longer the project of a ticket in this file, as the tracker reads it now. The preview has been checked again; review the projects, then Apply.`,
    );
  for (const g of groups) {
    const conn = connectionOf(g);
    if (!known.has(conn)) {
      problems.push(
        g.target.kind === 'existing'
          ? problem(g.groupKey, 'workspace-missing', 'This workspace no longer exists. Choose another destination.')
          : problem(g.groupKey, 'connection-missing', 'The workspace whose connection checked these tickets no longer exists. Choose another in Check tickets using.'),
      );
      continue;
    }
    const tickets = g.rows.filter((r): r is Extract<RunwayImportApplyRow, { kind: 'ticket' }> => r.kind === 'ticket');
    if (tickets.length === 0) {
      if (selected(g).length > 0) problems.push(projectProblem(g, selected(g)));
      continue;
    }
    let result: RunwayImportMatchResult;
    try {
      result = await deps.match({
        groups: [{ groupKey: g.groupKey, workspaceId: conn, candidates: tickets.map((t, i) => ({ text: t.text, line: i + 1, role: 'scheduled', reason: null })) }],
      });
    } catch (err) {
      problems.push(problem(g.groupKey, 'check-failed', `The tickets could not be checked again: ${messageOf(err, 'no answer')}.`));
      continue;
    }
    const answer = result.ok ? result.groups[0] : undefined;
    if (!result.ok || !answer || !answer.ok) {
      const why = !result.ok ? result.error : answer && !answer.ok ? answer.error : 'no answer';
      problems.push(problem(g.groupKey, 'check-failed', `The tickets could not be checked again: ${why}`));
      continue;
    }
    if (answer.connectionKey !== g.connectionKey) {
      problems.push(problem(g.groupKey, 'connection-changed', CONNECTION_CHANGED));
      continue;
    }
    const changed = tickets.filter((t, i) => {
      const r = answer.candidates[i];
      return !r || r.status !== 'matched' || r.ticket.issueId !== t.issueId;
    });
    let n = 0;
    aliases.set(
      g.groupKey,
      g.rows.map((r) => {
        if (r.kind !== 'ticket') return undefined;
        const c = answer.candidates[n++];
        return c && c.status === 'matched' ? (c.ticket.aliases ?? [c.ticket.issueId]) : undefined;
      }),
    );
    // The selected projects, checked against the tracker's answer just read: each must be the project of a verified ticket.
    if (selected(g).length > 0 && changed.length === 0) {
      const verified = verifiedMembershipIds(answer.candidates);
      const missing = selected(g).filter((id) => !verified.has(id));
      if (missing.length > 0) problems.push(projectProblem(g, missing));
    }
    if (changed.length > 0) {
      problems.push(
        problem(
          g.groupKey,
          'tickets-changed',
          `${changed.map((t) => t.text).join(', ')} no longer ${changed.length === 1 ? 'reads' : 'read'} as previewed on this connection. The preview has been checked again; review the order, then Apply.`,
        ),
      );
    }
  }
  return { problems, aliases };
}

/** Step 2, existing destinations: the tickets already on each Runway, read on its own connection. */
async function identifySaved(
  deps: RunwayMarkdownApplyDeps,
  groups: readonly RunwayImportApplyGroup[],
): Promise<{ problems: RunwayImportApplyProblem[]; identities: Map<string, Record<string, RunwaySavedIdentity>> }> {
  const problems: RunwayImportApplyProblem[] = [];
  const identities = new Map<string, Record<string, RunwaySavedIdentity>>();
  for (const g of groups) {
    if (g.target.kind !== 'existing' || !g.destination) continue;
    const itemIds = g.destination.rows.filter((r) => r.kind === 'issue').map((r) => r.itemId);
    let r: RunwayImportIdentifyResult;
    try {
      r = await deps.identify({ workspaceId: g.target.workspaceId, itemIds });
    } catch (err) {
      r = { ok: false, code: 'refresh-failed', error: messageOf(err, 'no answer'), retryable: true };
    }
    if (!r.ok) {
      problems.push(problem(g.groupKey, 'check-failed', `The tickets already on this Runway could not be checked again: ${r.error}`));
    } else if (r.connectionKey !== g.connectionKey) {
      problems.push(problem(g.groupKey, 'connection-changed', CONNECTION_CHANGED));
    } else {
      identities.set(g.groupKey, Object.fromEntries(r.items.map((i) => [i.itemId, i])));
    }
  }
  return { problems, identities };
}

/** Step 3: destinations, under the write gate. */
function checkDestinations(groups: readonly RunwayImportApplyGroup[], workspaces: readonly ApplyWorkspace[]): RunwayImportApplyProblem[] {
  const problems: RunwayImportApplyProblem[] = [];
  const byId = new Map(workspaces.map((w) => [w.id, w]));
  const destinations = new Map<string, string[]>();
  for (const g of groups) {
    if (g.target.kind !== 'existing') continue;
    destinations.set(g.target.workspaceId, [...(destinations.get(g.target.workspaceId) ?? []), g.groupKey]);
  }
  const newNames = new Map<string, string[]>();
  for (const g of groups) {
    if (g.target.kind === 'new') newNames.set(fold(g.target.name), [...(newNames.get(fold(g.target.name)) ?? []), g.groupKey]);
  }
  for (const g of groups) {
    if (g.target.kind === 'existing') {
      const w = byId.get(g.target.workspaceId);
      if (!w) {
        problems.push(problem(g.groupKey, 'workspace-missing', 'This workspace no longer exists. Choose another destination.'));
        continue;
      }
      if ((destinations.get(w.id)?.length ?? 0) > 1) {
        problems.push(problem(g.groupKey, 'same-destination', `Another group also goes to ${w.name.trim()}. Merge them, or skip one.`));
        continue;
      }
    } else {
      const wanted = fold(g.target.name);
      const taken = workspaces.find((w) => fold(w.name) === wanted);
      if (taken) problems.push(problem(g.groupKey, 'name-taken', `A workspace called ${taken.name.trim()} already exists. Rename this one, or map it to that workspace.`));
      else if ((newNames.get(wanted)?.length ?? 0) > 1) problems.push(problem(g.groupKey, 'name-taken', `Another new workspace is also called ${g.target.name}. Rename one, or merge them.`));
    }
  }
  return problems;
}

type Created = { groupKey: string; workspaceId: string; name: string; articleIds: string[] };

/** Removes the workspaces this Apply created; returns the ones that remain, with their articles. */
async function cleanup(deps: RunwayMarkdownApplyDeps, created: readonly Created[]): Promise<RunwayImportApplyRemaining[]> {
  const remaining: RunwayImportApplyRemaining[] = [];
  for (const c of created) {
    const left = (articleIds: string[] = c.articleIds, inspectArticleIds: string[] = []) =>
      remaining.push({ workspaceId: c.workspaceId, name: c.name, articleIds, inspectArticleIds });
    try {
      const r = await deps.workspaces.remove(c.workspaceId, c.articleIds);
      if (!r.ok) left(r.articleIds, r.inspectArticleIds);
    } catch {
      left();
    }
  }
  return remaining;
}

export function createRunwayMarkdownApply(deps: RunwayMarkdownApplyDeps) {
  return async function apply(args: unknown): Promise<RunwayImportApplyResult> {
    const plan = validateApplyArgs(args);
    if (typeof plan === 'string') return refused('invalid-args', plan);
    // Projects selected where association is not available: refused before anything is read (D4a).
    if (plan.groups.some((g) => selected(g).length > 0)) {
      const why = deps.projects ? deps.projects.unavailable() : PROJECTS_UNAVAILABLE;
      if (why) return refused('projects-unavailable', why);
    }
    // Nothing new: refused before anything is read, backed up or created (checked again under the gate).
    if (plan.groups.every((g) => !replacing(g) && g.destination && g.destination.append.length === 0 && selected(g).length === 0)) return refused('nothing-new', NOTHING_NEW);
    if (plan.groups.some(replacing) && !deps.recovery) return refused('invalid-args', 'Replace existing Runway is not available.');

    let before: ApplyWorkspace[];
    try {
      before = await deps.workspaces.list();
    } catch (err) {
      return refused('workspace-unavailable', `The workspace configuration could not be read: ${messageOf(err, 'unknown error')}`);
    }

    // 2. The connection and the tickets as previewed, on each group's own connection,
    //    and the tickets already on each existing destination.
    await deps.beforeVerify?.();
    const connections = await checkConnections(deps, plan.groups);
    if (connections.length > 0) return refused('review', 'Some groups changed since the preview. Nothing was written.', { problems: connections });
    const verify = await verifyTickets(deps, plan.groups, new Set(before.map((w) => w.id)));
    if (verify.problems.length > 0) return refused('review', 'Some groups changed since the preview. Nothing was written.', { problems: verify.problems });
    const saved = await identifySaved(deps, plan.groups);
    if (saved.problems.length > 0) return refused('review', 'Some groups changed since the preview. Nothing was written.', { problems: saved.problems });

    return deps.gate.run(async (): Promise<RunwayImportApplyResult> => {
      let workspaces: ApplyWorkspace[];
      try {
        workspaces = await deps.workspaces.list();
      } catch (err) {
        return refused('workspace-unavailable', `The workspace configuration could not be read: ${messageOf(err, 'unknown error')}`);
      }
      const store = deps.store();

      // 3. The connections again, now that nothing else can write, then the destinations.
      const changed = await checkConnections(deps, plan.groups);
      if (changed.length > 0) return refused('review', 'Some groups changed since the preview. Nothing was written.', { problems: changed });
      const destinations = checkDestinations(plan.groups, workspaces);
      if (destinations.length > 0) return refused('review', 'Some groups need correcting. Nothing was written.', { problems: destinations });

      // What each group appends, worked out again against its destination as it is now.
      const problems: RunwayImportApplyProblem[] = [];
      const work = plan.groups.map((g): { g: RunwayImportApplyGroup; expected: RunwayDestinationRow[]; append: number[]; replace?: RunwayReplacePlan } => {
        const aliases = verify.aliases.get(g.groupKey) ?? [];
        if (g.target.kind !== 'existing' || !g.destination) {
          return { g, expected: [] as RunwayDestinationRow[], append: planRunwayAppend(g.rows, aliases, [], {}).append };
        }
        const name = workspaces.find((w) => w.id === connectionOf(g))?.name.trim() ?? connectionOf(g);
        const current = destinationRows(store.list(g.target.workspaceId));
        if (!sameDestinationRows(current, g.destination.rows)) {
          problems.push(problem(g.groupKey, 'runway-changed', `${name}’s Runway changed since the preview (a row was added, removed, moved or edited); it was kept. Review the preview again, then Apply.`));
          return { g, expected: current, append: [] };
        }
        if (replacing(g)) {
          const r = planRunwayReplace(g.rows, aliases, current, saved.identities.get(g.groupKey) ?? {});
          if (r.unableToVerify) {
            problems.push(problem(g.groupKey, 'unable-to-verify', `Unable to verify: ${r.unverified.join(', ')} on ${name}’s Runway could not be read, so it might be a ticket in this file under another key. Nothing was replaced.`));
          } else if (r.conflicts.length > 0 || !sameList(r.keep, g.destination.keep ?? [])) {
            problems.push(problem(g.groupKey, 'replace-changed', `What would be kept, added or removed on ${name}’s Runway is not what the preview showed. Review the preview again, then Apply.`));
          }
          return { g, expected: current, append: [], replace: r };
        }
        const p = planRunwayAppend(g.rows, aliases, current, saved.identities.get(g.groupKey) ?? {});
        if (p.unableToVerify) {
          problems.push(problem(g.groupKey, 'unable-to-verify', `Unable to verify: ${p.unverified.join(', ')} on ${name}’s Runway could not be read, so a new ticket might be one of them. Nothing was added.`));
        } else if (!sameList(p.append, g.destination.append)) {
          problems.push(problem(g.groupKey, 'append-changed', `What would be added to ${name}’s Runway is not what the preview showed. Review the preview again, then Apply.`));
        }
        return { g, expected: current, append: p.append };
      });
      if (problems.length > 0) return refused('review', 'Some groups changed since the preview. Nothing was written.', { problems });

      // The selected projects the workspace lacks now; the ones it holds are left out (never duplicated, never removed).
      const toAdd = new Map<string, string[]>();
      for (const w of work) {
        if (selected(w.g).length === 0 || w.g.target.kind !== 'existing') continue;
        const held = deps.projects ? await deps.projects.members(w.g.target.workspaceId) : null;
        if (!held) {
          problems.push(problem(w.g.groupKey, 'workspace-missing', 'This workspace’s projects could not be read on this computer. Nothing was written.'));
          continue;
        }
        toAdd.set(w.g.groupKey, selected(w.g).filter((id) => !held.includes(id)));
      }
      if (problems.length > 0) return refused('review', 'Some groups changed since the preview. Nothing was written.', { problems });
      const adds = (w: (typeof work)[number]) => (toAdd.get(w.g.groupKey) ?? []).length > 0;
      const idle = (w: (typeof work)[number]) => w.g.target.kind === 'existing' && (w.replace ? w.replace.unchanged : w.append.length === 0) && !adds(w);
      if (work.every(idle)) return refused('nothing-new', plan.groups.some(replacing) ? NOTHING_TO_CHANGE : NOTHING_NEW);

      // 4. The backup.
      let backupPath: string;
      try {
        backupPath = await deps.backup();
      } catch (err) {
        return refused('backup-failed', `The Runway database could not be backed up, so nothing was changed: ${messageOf(err, 'unknown error')}`);
      }

      // 5. The new workspaces.
      const created: Created[] = [];
      for (const g of plan.groups) {
        if (g.target.kind !== 'new') continue;
        let r: Awaited<ReturnType<ApplyWorkspaceStore['create']>>;
        try {
          r = await deps.workspaces.create(g.target.name, g.target.connectionWorkspaceId, g.connectionKey);
        } catch (err) {
          r = { ok: false, error: messageOf(err, 'unknown error') };
        }
        if (!r.ok) {
          // An ID allocated before the failure is this Apply's to remove too.
          const allocated = r.workspaceId ? [{ groupKey: g.groupKey, workspaceId: r.workspaceId, name: g.target.name, articleIds: r.articleIds ?? [] }] : [];
          const remaining = await cleanup(deps, [...created, ...allocated]);
          return refused('create-failed', `The workspace ${g.target.name} could not be created, so no rows were written: ${r.error}`, { backupPath, remaining });
        }
        created.push({ groupKey: g.groupKey, workspaceId: r.workspaceId, name: g.target.name, articleIds: r.articleIds ?? [] });
      }

      // 6. The new rows, appended in one transaction that first checks every destination is as compared.
      const idOf = (g: RunwayImportApplyGroup) => (g.target.kind === 'existing' ? g.target.workspaceId : (created.find((c) => c.groupKey === g.groupKey)?.workspaceId as string));
      const fill = (r: RunwayImportApplyRow) => (r.kind === 'ticket' ? { kind: 'issue' as const, issueId: r.issueId } : { kind: r.kind, text: r.text, depth: r.depth });
      const toAppend = (w: (typeof work)[number]): RunwayAppend => {
          const r = w.replace;
          if (r) {
            return {
              workspaceId: idOf(w.g),
              expected: w.expected,
              replace: true,
              rows: w.g.rows.map((row, i) => {
                const kept = r.keep[i];
                return kept ? { kind: 'keep' as const, itemId: kept, depth: row.kind === 'ticket' ? 0 : row.depth } : fill(row);
              }),
            };
          }
          return { workspaceId: idOf(w.g), expected: w.expected, rows: w.append.map((i) => fill(w.g.rows[i])) };
        };
      // Groups adding projects go through their coordinated operation below; the rest through appendImport.
      const changing = work.filter((w) => !(w.replace && w.replace.unchanged) || adds(w));
      const associated = changing.filter(adds);
      const appends: RunwayAppend[] = changing.filter((w) => !adds(w)).map(toAppend);
      // Each replaced Runway's recovery record names this backup before any row is written (VERM-225).
      const replaced = changing.filter((w) => w.replace && !w.replace.unchanged).map((w) => idOf(w.g));
      const previous = new Map<string, ReturnType<RunwayClearRecoveryStore['read']>>();
      const restoreRecords = () => {
        for (const [id, rec] of previous) {
          try {
            deps.recovery?.write(id, rec);
          } catch {
            // The record that failed to go back is reported by the write error below.
          }
        }
      };
      try {
        const at = (deps.now ?? (() => new Date()))().toISOString();
        const name = backupPath.slice(Math.max(backupPath.lastIndexOf('/'), backupPath.lastIndexOf('\\')) + 1);
        for (const id of replaced) {
          const w = work.find((x) => idOf(x.g) === id) as (typeof work)[number];
          previous.set(id, deps.recovery?.read(id) ?? null);
          deps.recovery?.write(id, { backup: name, clearedAt: at, cause: 'replace', ...runwayCounts(w.expected) });
        }
      } catch (err) {
        restoreRecords();
        const remaining = await cleanup(deps, created);
        return refused('write-failed', `The recovery record could not be written, so no rows were: ${messageOf(err, 'unknown error')}`, { backupPath, remaining });
      }
      try {
        if (appends.length > 0) store.appendImport(appends);
      } catch (err) {
        restoreRecords();
        const remaining = await cleanup(deps, created);
        if (err instanceof RunwayItemStoreError && err.code === 'runway-changed') {
          const changedProblems = plan.groups
            .filter((g) => g.target.kind === 'existing' && err.workspaceIds.includes(g.target.workspaceId))
            .map((g) => {
              const name = workspaces.find((w) => w.id === idOf(g))?.name.trim() ?? idOf(g);
              return problem(g.groupKey, 'runway-changed', `${name}’s Runway changed just now; the change was kept. Review the preview again, then Apply.`);
            });
          return refused('review', 'A destination Runway changed. Nothing was written.', { problems: changedProblems, backupPath, remaining });
        }
        return refused('write-failed', `The Runway rows could not be written, so none were: ${messageOf(err, 'unknown error')}`, { backupPath, remaining });
      }

      const applied = (w: (typeof work)[number], extra: Partial<RunwayImportAppliedWorkspace> = {}): RunwayImportAppliedWorkspace => {
        const made = created.find((c) => c.groupKey === w.g.groupKey);
        const id = idOf(w.g);
        return {
          groupKey: w.g.groupKey,
          workspaceId: id,
          name: made ? made.name : (workspaces.find((x) => x.id === id)?.name ?? id),
          created: Boolean(made),
          ...(w.replace ? { replaced: true, rows: w.g.rows.length } : { rows: w.append.length }),
          ...(selected(w.g).length > 0 ? { projectsAdded: [] } : {}),
          ...extra,
        };
      };

      // 7. Each group adding projects: its rows and projects as one coordinated operation (VERM-147).
      const outcome = new Map<string, Partial<RunwayImportAppliedWorkspace>>();
      for (const w of associated) {
        const id = idOf(w.g);
        const name = workspaces.find((x) => x.id === id)?.name.trim() ?? id;
        const done = work.filter((x) => !associated.includes(x) || outcome.has(x.g.groupKey)).map((x) => applied(x, outcome.get(x.g.groupKey)));
        const stop = (message: string, operationId: string | null = null, status: string | null = null): RunwayImportApplyResult => {
          // Nothing of this group was recorded: its Replace recovery record goes back.
          if (operationId === null && previous.has(id)) {
            try {
              deps.recovery?.write(id, previous.get(id) ?? null);
            } catch {
              // Reported with the rest below.
            }
          }
          const association: RunwayImportApplyAssociation = { groupKey: w.g.groupKey, workspaceId: id, name, operationId, status, message };
          const before = done.length > 0 ? `Applied: ${done.map((d) => d.name).join(', ')}. ` : '';
          const state = operationId
            ? `Its operation ${operationId} is ${status ?? 'unfinished'}; it is not complete. Choose Complete, Discard or Leave unresolved.`
            : 'Nothing was written for it.';
          return { ...(refused('association-incomplete', `${before}${name}: the rows and projects were not applied: ${message} ${state}`, { backupPath }) as Extract<RunwayImportApplyResult, { ok: false }>), applied: done, association };
        };
        let writes: ReturnType<typeof runwayImportItemWrites>;
        try {
          const current = store.list(id);
          if (!sameDestinationRows(destinationRows(current), w.expected)) return stop(`${name}’s Runway changed just now; the change was kept.`);
          const a = toAppend(w);
          writes = runwayImportItemWrites(id, current, a.replace ? { replace: true, rows: a.rows } : { rows: a.rows }, (deps.now ?? (() => new Date()))().toISOString());
        } catch (err) {
          return stop(messageOf(err, 'the Runway rows could not be worked out'));
        }
        let r: ImportAssociationResult;
        try {
          r = await (deps.projects as ApplyProjectAssociation).apply({
            workspaceId: id,
            projectIds: selected(w.g),
            ...(writes.length > 0 ? { runway: { description: `import ${writes.length} Runway row change(s)`, writes } } : {}),
            change: { groupKey: w.g.groupKey, mode: w.replace ? 'replace' : 'add', rows: w.replace ? w.g.rows.length : w.append.length, projectsOnly: writes.length === 0 },
          });
        } catch (err) {
          r = { ok: false, message: messageOf(err, 'the operation stopped') };
        }
        if (!r.ok) return stop(r.message, r.operationId ?? null, r.status ?? null);
        outcome.set(w.g.groupKey, { projectsAdded: r.added, ...(r.operationId ? { operationId: r.operationId } : {}) });
      }

      return {
        ok: true,
        backupPath,
        workspaces: work.map((w) => applied(w, outcome.get(w.g.groupKey))),
      };
    });
  };
}
