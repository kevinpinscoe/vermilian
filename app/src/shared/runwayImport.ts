// Matching a Markdown schedule's tickets to a workspace (VERM-101): the shapes
// that cross the IPC boundary for runwayImportMatch. Pure — no Electron, no
// React. The rules live in main/services/runwayImportMatch.ts.
//
// The renderer parses the file (shared/runwaySchedule.ts) and sends, for each
// `##` group, the existing workspace the user chose to supply its connection
// and the group's candidate tickets as written. The main process validates
// every candidate again, reads it on that workspace's own connection only,
// and returns a result per candidate. Nothing is written: no Runway row, no
// workspace, no project. A proposed new workspace is matched through the
// workspace chosen for it; copying that connection at Apply is VERM-104.

import type { ScheduleGroup, ScheduleReferenceReason } from './runwaySchedule';
import type { RunwayDestinationRow, RunwaySavedIdentity } from './runwayImportAppend';
import type { TrackerProjectRef } from './workspace';

export type RunwayImportRole = 'scheduled' | 'reference';

export interface RunwayImportCandidate {
  /** The ticket as written in the file: a key or a link. */
  text: string;
  /** Its line in the file, 1-based. */
  line: number;
  role: RunwayImportRole;
  /** For a reference, why the parser did not schedule it; null for a scheduled ticket. */
  reason: ScheduleReferenceReason | null;
}

export interface RunwayImportGroupArgs {
  /** The renderer's own handle for the group, echoed back. */
  groupKey: string;
  /** The existing workspace whose connection the group is matched through. */
  workspaceId: string;
  candidates: RunwayImportCandidate[];
}

export interface RunwayImportMatchArgs {
  groups: RunwayImportGroupArgs[];
}

/** Why a candidate is unmatched: a reference refusal or a ticket read state. */
export type RunwayImportUnmatchedCode =
  | 'empty'
  | 'not-a-reference'
  | 'foreign-host'
  | 'not-a-ticket-url'
  | 'not-readable'
  | 'missing-or-unreadable'
  | 'missing';

export interface RunwayImportTicket {
  /** The namespaced ticket ID a Runway row would store (`yt:…`, `jira:…`). */
  issueId: string;
  /** The key the tracker answered with (a moved Jira issue answers with its new key). */
  key: string;
  summary: string;
  /**
   * Every tracker-qualified ID the ticket answered to on this connection: its
   * stored ID, the key asked for and, for YouTrack, its entity ID (VERM-105).
   * A repeat import matches saved rows by these.
   */
  aliases?: string[];
  /**
   * The project the ticket is in now, from the tracker's own answer on this
   * connection (VERM-145): YouTrack project ID and short name, Jira project ID
   * and key. Absent when the tracker did not say: the project is then
   * unverified, never guessed from the key.
   */
  project?: TrackerProjectRef;
}

interface CandidateBase {
  text: string;
  line: number;
  role: RunwayImportRole;
  reason: ScheduleReferenceReason | null;
}

export type RunwayImportCandidateMatch =
  | (CandidateBase & { status: 'matched'; ticket: RunwayImportTicket })
  // A later scheduled occurrence of a ticket an earlier scheduled one already matched.
  | (CandidateBase & { status: 'duplicate'; ticket: RunwayImportTicket; duplicateOfLine: number })
  | (CandidateBase & { status: 'unmatched'; code: RunwayImportUnmatchedCode; message: string });

/**
 * One group's whole match failed and no candidate was classified:
 *   refresh-failed     the tracker did not answer, or answered with a server
 *                      error. `retryable` is true: Retry can be offered at once.
 *   unauthorized       the tracker refused the workspace's credential (401).
 *   credential         the workspace's credential could not be resolved.
 *   unknown-workspace  the chosen workspace is not configured.
 * The last three need something corrected first; `error` says what.
 */
export type RunwayImportGroupErrorCode = 'refresh-failed' | 'unauthorized' | 'credential' | 'unknown-workspace';

export type RunwayImportGroupMatch =
  | {
      groupKey: string;
      workspaceId: string;
      ok: true;
      candidates: RunwayImportCandidateMatch[];
      /**
       * The tracker connection the group was read on: its tracker, server or
       * site, email and credential reference (VERM-104). Apply requires the
       * same connection; absent when the matcher was given no way to tell.
       */
      connectionKey?: string;
    }
  | { groupKey: string; workspaceId: string; ok: false; code: RunwayImportGroupErrorCode; error: string; retryable: boolean };

export type RunwayImportMatchResult =
  | { ok: true; groups: RunwayImportGroupMatch[] }
  | { ok: false; code: 'invalid-args' | 'workspace-unavailable'; error: string };

/** Request bounds, checked in the main process. */
export const RUNWAY_IMPORT_MAX_GROUPS = 200;
export const RUNWAY_IMPORT_MAX_CANDIDATES = 5000;
export const RUNWAY_IMPORT_MAX_TEXT = 2048;

/**
 * A parsed group's candidates, in file order: every scheduled ticket and
 * every reference, each as written (its original link when it had one).
 *
 * A line the parser set aside as a duplicate was written as a scheduled
 * item, so it is sent as scheduled: the parser compares host and key only,
 * and the earlier link it deferred to may yet be refused (a path outside the
 * workspace's tracker). The matcher decides duplicates after validating each
 * link.
 */
export function scheduleCandidates(group: ScheduleGroup): RunwayImportCandidate[] {
  const scheduled = group.rows.flatMap((r): RunwayImportCandidate[] =>
    r.kind === 'ticket' ? [{ text: r.ticket.url ?? r.ticket.key, line: r.line, role: 'scheduled', reason: null }] : [],
  );
  const references = group.references.map(
    (r): RunwayImportCandidate =>
      r.reason === 'duplicate'
        ? { text: r.ticket.url ?? r.ticket.key, line: r.line, role: 'scheduled', reason: null }
        : { text: r.ticket.url ?? r.ticket.key, line: r.line, role: 'reference', reason: r.reason },
  );
  return [...scheduled, ...references].sort((a, b) => a.line - b.line);
}

// ---------------------------------------------------------------------------
// Choosing the Markdown file (VERM-102): runwayMarkdownOpen. The main process
// shows the native picker, reads the chosen file and returns its name and
// text. It writes nothing.

/** The largest schedule file accepted: exactly 1 MiB. */
export const RUNWAY_MARKDOWN_MAX_BYTES = 1024 * 1024;

/** The file types the picker offers. */
export const RUNWAY_MARKDOWN_EXTENSIONS = ['md', 'markdown', 'txt'] as const;

export type RunwayMarkdownOpenErrorCode = 'too-large' | 'not-utf8' | 'read-failed';

export type RunwayMarkdownOpenResult =
  | { ok: true; canceled: true }
  | { ok: true; canceled: false; fileName: string; text: string }
  | { ok: false; code: RunwayMarkdownOpenErrorCode; error: string };

// ---------------------------------------------------------------------------
// Applying the preview (VERM-104): runwayMarkdownApply. The renderer sends the
// plan it shows; the main process verifies it, backs up the Runway database,
// creates the new workspaces and fills their (empty) Runways.

export type RunwayImportApplyRow =
  /** A numbered ticket: its stored ID and the text it was written as (key or link). */
  | { kind: 'ticket'; issueId: string; text: string; line: number }
  | { kind: 'section'; text: string; depth: number; line: number }
  | { kind: 'note'; text: string; depth: number; line: number };

export type RunwayImportApplyTarget =
  | { kind: 'existing'; workspaceId: string }
  /** A new workspace copying `connectionWorkspaceId`'s tracker connection and credential reference. */
  | { kind: 'new'; name: string; connectionWorkspaceId: string };

export interface RunwayImportApplyGroup {
  groupKey: string;
  target: RunwayImportApplyTarget;
  /** The connection the preview checked the group on (the match's connectionKey). */
  connectionKey: string;
  /** Every row the file gives the group, in preview order. */
  rows: RunwayImportApplyRow[];
  /**
   * An existing destination only: Add to existing Runway (the default,
   * append-only, VERM-105) or Replace existing Runway (VERM-225), which makes
   * the Runway exactly `rows`.
   */
  mode?: 'add' | 'replace';
  /**
   * An existing destination only (VERM-105): its rows as the preview compared
   * them, and which of `rows` the preview showed being appended (indices, in
   * order). Apply refuses when either differs from what it finds. In Replace
   * mode `append` is empty and `keep` is, per row, the stored row the preview
   * showed it retaining, or null for a row it adds (shared/runwayImportReplace.ts).
   */
  destination?: { rows: RunwayDestinationRow[]; append: number[]; keep?: (string | null)[] };
  /**
   * An existing destination only (VERM-147, VERM-133): **Add referenced
   * projects to workspace**, the membership IDs selected (YouTrack project ID,
   * Jira project key), each the project of a verified ticket in `rows`. Apply
   * checks that again, adds only the ones the workspace lacks, and never
   * removes one. Absent or empty: the import adds no project, as before.
   * Available only where workspaces are stored on this computer
   * (machine-local, ADR-0015 D13, D4a).
   */
  projects?: string[];
}

export interface RunwayImportApplyArgs {
  groups: RunwayImportApplyGroup[];
}

/** The saved tickets of a destination Runway, read on its own connection (VERM-105). */
export interface RunwayImportIdentifyArgs {
  workspaceId: string;
  itemIds: string[];
}

export type RunwayImportIdentifyResult =
  | { ok: true; connectionKey: string; items: RunwaySavedIdentity[] }
  | { ok: false; code: 'invalid-args' | RunwayImportGroupErrorCode; error: string; retryable: boolean };

/**
 * Why a group goes back to the preview. Nothing was written.
 *   tickets-changed     a numbered ticket no longer reads as the same ticket
 *                       on the group's connection: check it again and review
 *   check-failed        the tickets could not be read to verify them
 *   connection-missing  the workspace supplying the connection is gone
 *   connection-changed  that workspace's tracker connection (site, server,
 *                       email or credential reference) is not the one the
 *                       preview checked: check again and review
 *   workspace-missing   the existing destination workspace is gone
 *   name-taken          a new workspace's name is already used
 *   same-destination    two groups go to one existing workspace: merge or skip
 *   runway-changed      the destination's Runway changed since the preview
 *                       (a row added, removed, moved or edited): preview again
 *   unable-to-verify    a ticket already on the Runway could not be read, so a
 *                       new ticket might be the same one
 *   append-changed      the rows to append are not the ones the preview showed
 *   replace-changed     Replace: the rows retained, added or removed are not
 *                       the ones the preview showed (VERM-225)
 *   projects-changed    a selected project is no longer the project of a
 *                       verified ticket in the group (VERM-147)
 */
export type RunwayImportApplyReason =
  | 'tickets-changed'
  | 'check-failed'
  | 'connection-missing'
  | 'connection-changed'
  | 'workspace-missing'
  | 'name-taken'
  | 'same-destination'
  | 'runway-changed'
  | 'unable-to-verify'
  | 'append-changed'
  | 'replace-changed'
  | 'projects-changed';

export interface RunwayImportApplyProblem {
  groupKey: string;
  reason: RunwayImportApplyReason;
  message: string;
}

export interface RunwayImportAppliedWorkspace {
  groupKey: string;
  workspaceId: string;
  name: string;
  created: boolean;
  /** Its Runway was replaced (VERM-225): `rows` is then how many it has now. */
  replaced?: boolean;
  rows: number;
  /** Projects this Apply added to the workspace (VERM-147); absent when none was selected. */
  projectsAdded?: string[];
  /** The coordinated operation that added them, when there was one. */
  operationId?: string;
}

/**
 * The group whose rows and projects did not complete (VERM-147). Its
 * operation, when one was recorded, waits for Kevin's choice: Complete,
 * Discard or Leave unresolved.
 */
export interface RunwayImportApplyAssociation {
  groupKey: string;
  workspaceId: string;
  name: string;
  operationId: string | null;
  status: string | null;
  message: string;
}

export type RunwayImportApplyErrorCode =
  | 'invalid-args'
  | 'workspace-unavailable'
  | 'nothing-new' // every group would add nothing; nothing was backed up or written
  | 'review' // groups need correcting; nothing was written
  | 'backup-failed' // the backup could not be written; nothing was changed
  | 'create-failed' // a workspace could not be created; no rows were written
  | 'write-failed' // the rows could not be written; none were
  | 'projects-unavailable' // projects were selected where association is not available; nothing was written
  | 'association-incomplete'; // VERM-147: an Apply with projects did not complete; `applied` and `association` say how far it got

export type RunwayImportApplyResult =
  | { ok: true; workspaces: RunwayImportAppliedWorkspace[]; backupPath: string }
  | {
      ok: false;
      code: RunwayImportApplyErrorCode;
      error: string;
      problems: RunwayImportApplyProblem[];
      /** The pre-Apply backup, when one was written. */
      backupPath: string | null;
      /** Workspaces this Apply created that it could not confirm removed, with any article left under their title for inspection. */
      remaining: RunwayImportApplyRemaining[];
      /** association-incomplete: the groups that were applied before it stopped. */
      applied?: RunwayImportAppliedWorkspace[];
      /** association-incomplete: the group that did not complete, and its operation. */
      association?: RunwayImportApplyAssociation;
    };

/**
 * A workspace an Apply created whose cleanup it could not confirm: its ID and
 * name; the articles this import created that may still be there
 * (articleIds, to remove by hand); and articles under its title this import
 * did not create, or cannot confirm creating, which were deliberately left in
 * place (inspectArticleIds, to inspect, never to remove blindly).
 */
export interface RunwayImportApplyRemaining {
  workspaceId: string;
  name: string;
  articleIds: string[];
  inspectArticleIds: string[];
}

/** The recovery message for one remaining workspace, as the dialog shows it. */
export function applyRecoveryLines(r: RunwayImportApplyRemaining): { workspace: string; remove: string | null; inspect: string | null } {
  const ids = (list: string[]) => `article ${list.join(', ')}`;
  return {
    workspace: `${r.name} (${r.workspaceId})`,
    remove:
      r.articleIds.length > 0
        ? `Created by this import and not confirmed removed; remove by hand: ${ids(r.articleIds)}`
        : r.inspectArticleIds.length === 0
          ? 'Created by this import and not confirmed removed; remove it by hand.'
          : null,
    inspect: r.inspectArticleIds.length > 0 ? `Left in place for inspection: ${ids(r.inspectArticleIds)}` : null,
  };
}

/** At most this many rows imported by one Apply, across its groups. */
export const RUNWAY_IMPORT_MAX_APPLY_ROWS = 20000;
/** At most this many existing destination rows compared by one Apply, across its groups; counted apart from imported rows. */
export const RUNWAY_IMPORT_MAX_COMPARED_ROWS = 200000;
/** At most this many projects selected for one group (VERM-147); a ticket has one project, so never more than its tickets. */
export const RUNWAY_IMPORT_MAX_PROJECTS = 5000;
