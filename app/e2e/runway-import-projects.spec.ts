/**
 * Verified project identity in Markdown import matching (VERM-145, VERM-133),
 * through the packaged app's real IPC against the fake trackers: each matched
 * ticket carries the project the tracker reports it is in now — a moved key
 * its current project — and a ticket that does not verify names none. The
 * shared referencedProjects lists each project once with its ticket count and
 * whether the workspace already has it, and reports what cannot be verified.
 * YouTrack and Jira. Read-only: no tracker or workspace write.
 *
 * Synthetic keys, names and hosts only.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';
import { referencedProjects, workspaceHasProject } from '../src/shared/runwayImportProjects';
import type { RunwayImportCandidate, RunwayImportGroupMatch } from '../src/shared/runwayImport';

const YT: WorkspaceDocument = {
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: 'ws-e2e145yt',
  name: 'Import Projects YT',
  order: 0,
  backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
  ai: { credentialRef: null },
  // SYNC (0-e6) is already in the workspace; READ (0-e5) is not.
  folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['0-e6'] }],
  boards: {},
  dismissals: {},
};
const JIRA: WorkspaceDocument = {
  ...YT,
  workspaceId: 'ws-e2e145jr',
  name: 'Import Projects Jira',
  order: 1,
  backend: { kind: 'jira', siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '', credentialRef: 'jira-1' },
  folders: [{ id: 'folder-j', name: 'Projects', order: 0, parentId: null, projectIds: ['OPS'] }],
};

const sched = (text: string, line: number): RunwayImportCandidate => ({ text, line, role: 'scheduled', reason: null });

async function match(page: Page, workspaceId: string, candidates: RunwayImportCandidate[]): Promise<RunwayImportGroupMatch> {
  const r = await page.evaluate(
    ([w, cs]) => window.vermilian.runwayImportMatch({ groups: [{ groupKey: 'g', workspaceId: w, candidates: cs }] }),
    [workspaceId, candidates] as const,
  );
  if (!r.ok) throw new Error(`match failed: ${JSON.stringify(r)}`);
  return r.groups[0];
}

test.describe('Verified project identity in import matching (VERM-145)', () => {
  let app: ElectronApplication | undefined;
  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('YouTrack and Jira: projects from the tracker, a moved key counts for its current project, unverified ones reported', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
      VERMILIAN_E2E_YT_RUNWAY_FIXTURES: '1',
      VERMILIAN_E2E_JIRA_RUNWAY_FIXTURES: '1',
      VERMILIAN_E2E_YT_MOVED_KEYS: JSON.stringify({ 'READ-101': 'READ-12' }),
    });
    const page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 20_000 });
    for (const doc of [YT, JIRA]) {
      const r = await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), doc);
      expect(r.ok, JSON.stringify(r)).toBe(true);
    }
    const writesBefore = await page.evaluate(() => window.vermilian.debugGetIssueWrites!());

    // YouTrack: READ-14, READ-101 (moved, now READ-12), SYNC-7, GONE-1 (does not exist).
    const yt = await match(page, YT.workspaceId, [sched('READ-14', 1), sched('READ-101', 2), sched('SYNC-7', 3), sched('GONE-1', 4)]);
    if (!yt.ok) throw new Error(yt.error);
    expect(yt.candidates.map((c) => (c.status === 'unmatched' ? c.code : c.ticket.project))).toEqual([
      { id: '0-e5', key: 'READ', name: 'Reader App' },
      { id: '0-e5', key: 'READ', name: 'Reader App' },
      { id: '0-e6', key: 'SYNC', name: 'Sync Engine' },
      'missing-or-unreadable',
    ]);
    const ytProjects = referencedProjects(yt.candidates, (p) => workspaceHasProject(YT.folders, 'youtrack', p));
    expect(ytProjects.projects).toEqual([
      { id: '0-e5', key: 'READ', name: 'Reader App', tickets: 2, inWorkspace: false },
      { id: '0-e6', key: 'SYNC', name: 'Sync Engine', tickets: 1, inWorkspace: true },
    ]);
    expect(ytProjects.unverified.map((u) => [u.line, u.reason])).toEqual([[4, 'unmatched']]);

    // Jira: OPS-956 (OPS), DEMO-101 (DEMO), DEMO-999 (does not exist).
    const jr = await match(page, JIRA.workspaceId, [sched('OPS-956', 1), sched('DEMO-101', 2), sched('DEMO-999', 3)]);
    if (!jr.ok) throw new Error(jr.error);
    const jrProjects = referencedProjects(jr.candidates, (p) => workspaceHasProject(JIRA.folders, 'jira', p));
    expect(jrProjects.projects).toEqual([
      { id: '10010', key: 'OPS', name: 'Operations', tickets: 1, inWorkspace: true },
      { id: '10000', key: 'DEMO', name: 'Demo', tickets: 1, inWorkspace: false },
    ]);
    expect(jrProjects.unverified.map((u) => [u.line, u.reason])).toEqual([[3, 'unmatched']]);

    // Read-only: no issue written, and both workspaces' projects as they were.
    expect(await page.evaluate(() => window.vermilian.debugGetIssueWrites!())).toBe(writesBefore);
    for (const doc of [YT, JIRA]) {
      const r = await page.evaluate((id) => window.vermilian.readWorkspaceArticle(id), doc.workspaceId);
      if (!r.ok || r.entry.status !== 'ok') throw new Error(JSON.stringify(r));
      expect(r.entry.document.folders.flatMap((f) => f.projectIds)).toEqual(doc.folders.flatMap((f) => f.projectIds));
    }
  });
});
