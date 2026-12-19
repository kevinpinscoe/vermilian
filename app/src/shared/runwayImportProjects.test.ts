import { describe, expect, it } from 'vitest';
import type { RunwayImportCandidateMatch, RunwayImportTicket } from './runwayImport';
import { NO_PROJECT_MESSAGE, membershipIdOf, referencedProjects, workspaceHasProject } from './runwayImportProjects';
import type { TrackerProjectRef } from './workspace';

// Synthetic keys and names only (VERM-145).
const READ: TrackerProjectRef = { id: '0-5', key: 'READ', name: 'Reader App' };
const SYNC: TrackerProjectRef = { id: '0-6', key: 'SYNC', name: 'Sync Engine' };

const ticket = (key: string, project?: TrackerProjectRef, issueId = `yt:${key}`): RunwayImportTicket => ({ issueId, key, summary: key, ...(project ? { project } : {}) });
const matched = (line: number, t: RunwayImportTicket, role: 'scheduled' | 'reference' = 'scheduled'): RunwayImportCandidateMatch =>
  ({ text: t.key, line, role, reason: role === 'reference' ? 'prose' : null, status: 'matched', ticket: t });
const duplicate = (line: number, t: RunwayImportTicket, of: number): RunwayImportCandidateMatch =>
  ({ text: t.key, line, role: 'scheduled', reason: null, status: 'duplicate', ticket: t, duplicateOfLine: of });
const unmatched = (line: number, text: string, message = 'Unavailable'): RunwayImportCandidateMatch =>
  ({ text, line, role: 'scheduled', reason: null, status: 'unmatched', code: 'missing-or-unreadable', message });

describe('referencedProjects', () => {
  it('lists each verified project once, in first-named order, counting distinct tickets, with whether the workspace has it', () => {
    const r = referencedProjects(
      [
        matched(1, ticket('SYNC-7', SYNC)),
        matched(2, ticket('READ-12', READ)),
        matched(3, ticket('READ-14', READ)),
        duplicate(4, ticket('READ-12', READ), 2),
      ],
      (p) => p.id === SYNC.id,
    );
    expect(r.projects).toEqual([
      { ...SYNC, tickets: 1, inWorkspace: true },
      { ...READ, tickets: 2, inWorkspace: false },
    ]);
    expect(r.unverified).toEqual([]);
  });

  it('never takes a project from a key: a moved ticket counts for the project the tracker says, and one with no project is reported', () => {
    // READ-101 answered as SYNC-30 in SYNC; PLAT-40 verified but its project was not reported.
    const r = referencedProjects([matched(1, ticket('SYNC-30', SYNC)), matched(2, ticket('PLAT-40'))], () => false);
    expect(r.projects.map((p) => p.key)).toEqual(['SYNC']);
    expect(r.unverified).toEqual([{ line: 2, text: 'PLAT-40', reason: 'no-project', key: 'PLAT-40', message: NO_PROJECT_MESSAGE }]);
  });

  it('reports an unverified ticket with the matcher’s reason and lists no project for it', () => {
    const r = referencedProjects([unmatched(5, 'GONE-1', 'Ticket missing: the tracker says it is gone.')], () => false);
    expect(r.projects).toEqual([]);
    expect(r.unverified).toEqual([{ line: 5, text: 'GONE-1', reason: 'unmatched', key: null, message: 'Ticket missing: the tracker says it is gone.' }]);
  });

  it('counts scheduled tickets by default; the caller can include ticked references', () => {
    const cs = [matched(1, ticket('READ-12', READ)), matched(2, ticket('SYNC-7', SYNC), 'reference')];
    expect(referencedProjects(cs, () => false).projects.map((p) => p.key)).toEqual(['READ']);
    expect(referencedProjects(cs, () => false, () => true).projects.map((p) => p.key)).toEqual(['READ', 'SYNC']);
  });

  it('a project with an empty ID or key is not verified', () => {
    const r = referencedProjects([matched(1, ticket('READ-12', { id: '', key: 'READ', name: 'x' }))], () => false);
    expect(r.projects).toEqual([]);
    expect(r.unverified.map((u) => u.reason)).toEqual(['no-project']);
  });
});

describe('workspace membership of a project', () => {
  it('YouTrack folders hold project IDs, Jira folders project keys', () => {
    expect(membershipIdOf('youtrack', READ)).toBe('0-5');
    expect(membershipIdOf('jira', { id: '10010', key: 'OPS', name: 'Operations' })).toBe('OPS');
    const folders = [{ projectIds: ['0-6'] }, { projectIds: ['0-5', 'OPS'] }];
    expect(workspaceHasProject(folders, 'youtrack', READ)).toBe(true);
    expect(workspaceHasProject(folders, 'youtrack', { id: '0-7', key: 'READ', name: 'Same key, other project' })).toBe(false);
    expect(workspaceHasProject(folders, 'jira', { id: '10010', key: 'OPS', name: 'Operations' })).toBe(true);
    expect(workspaceHasProject([], 'jira', { id: '10010', key: 'OPS', name: 'Operations' })).toBe(false);
  });
});
