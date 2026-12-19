// The projects a Markdown import's tickets belong to (VERM-145, VERM-133).
// Pure, so the rules run under vitest; the preview (VERM-148) and the
// coordinated Apply (VERM-147) both use it.
//
// A project is listed only from the tracker metadata of a verified ticket:
// the project the tracker said the ticket is in now, read on the group's own
// connection by the import matcher (RunwayImportTicket.project). A key's
// prefix is never used: a moved ticket (`READ-101` now `READ-12`) counts for
// the project it is in now, and a key that did not verify names no project.
//
// What cannot be verified is reported, never dropped silently:
//   unmatched    the ticket itself did not verify (unknown, unreadable, the
//                other tracker, an invalid key); the matcher's message says why;
//   no-project   the ticket verified, but the tracker's answer did not say
//                which project it is in.
//
// Each project counts each ticket once, however many times or under however
// many keys the file names it. Projects keep the order the file first names
// them in. Membership is compared by what a workspace's folders hold: the
// YouTrack project ID, or the Jira project key.

import type { RunwayImportCandidateMatch } from './runwayImport';
import type { TrackerKind } from './tracker';
import type { TrackerProjectRef } from './workspace';

export interface ReferencedProject extends TrackerProjectRef {
  /** Distinct verified tickets of the group in this project. */
  tickets: number;
  /** Whether the destination workspace already has it. */
  inWorkspace: boolean;
}

export interface UnverifiedProjectTicket {
  line: number;
  text: string;
  reason: 'unmatched' | 'no-project';
  /** The ticket's key when it verified; null when it did not. */
  key: string | null;
  message: string;
}

export interface ReferencedProjects {
  projects: ReferencedProject[];
  unverified: UnverifiedProjectTicket[];
}

export const NO_PROJECT_MESSAGE = 'The tracker did not say which project this ticket is in, so its project cannot be added.';

/** The ID a workspace's folders hold for a project: YouTrack's project ID, Jira's project key. */
export function membershipIdOf(tracker: TrackerKind, project: TrackerProjectRef): string {
  return tracker === 'jira' ? project.key : project.id;
}

/** Whether a workspace's folders already hold the project. */
export function workspaceHasProject(
  folders: readonly { projectIds: readonly string[] }[],
  tracker: TrackerKind,
  project: TrackerProjectRef,
): boolean {
  const id = membershipIdOf(tracker, project);
  return folders.some((f) => f.projectIds.includes(id));
}

/**
 * The projects of a group's verified tickets, and the tickets whose project
 * cannot be verified. `include` chooses the candidates that go to the Runway:
 * by default the scheduled ones; the preview passes the ticked references too.
 */
export function referencedProjects(
  candidates: readonly RunwayImportCandidateMatch[],
  inWorkspace: (project: TrackerProjectRef) => boolean,
  include: (c: RunwayImportCandidateMatch) => boolean = (c) => c.role === 'scheduled',
): ReferencedProjects {
  const byId = new Map<string, { project: TrackerProjectRef; tickets: Set<string> }>();
  const unverified: UnverifiedProjectTicket[] = [];
  const seenTickets = new Set<string>();
  for (const c of candidates) {
    if (!include(c)) continue;
    if (c.status === 'unmatched') {
      unverified.push({ line: c.line, text: c.text, reason: 'unmatched', key: null, message: c.message });
      continue;
    }
    const t = c.ticket;
    const project = t.project;
    if (!project || !project.id || !project.key) {
      if (!seenTickets.has(t.issueId)) unverified.push({ line: c.line, text: c.text, reason: 'no-project', key: t.key, message: NO_PROJECT_MESSAGE });
      seenTickets.add(t.issueId);
      continue;
    }
    seenTickets.add(t.issueId);
    const entry = byId.get(project.id) ?? { project: { id: project.id, key: project.key, name: project.name || project.key }, tickets: new Set<string>() };
    entry.tickets.add(t.issueId);
    byId.set(project.id, entry);
  }
  return {
    projects: [...byId.values()].map(({ project, tickets }) => ({ ...project, tickets: tickets.size, inWorkspace: inWorkspace(project) })),
    unverified,
  };
}
