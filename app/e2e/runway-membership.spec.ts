/**
 * VERM-280: clearing or replacing a Runway never changes the workspace's
 * project associations, and a ticket left out of the new Runway stays in All
 * tasks through its project.
 *
 * The report (2026-12-17): the ConTower workspace's Runway was cleared and a
 * replacement imported; a ticket left out of it (CT-84) vanished from All
 * tasks and the workspace showed no projects until CT was added back. Here
 * READ-20 plays CT-84 and READ (0-e5) plays CT.
 *
 * The operations are bisected: after each step (Clear, Replace import,
 * refresh, restart) the persisted workspace record is read and its project
 * set compared with the one before, and the fake YouTrack's write log is
 * checked: no workspace article, configuration article or issue is written.
 * Under per-workspace storage (the mode Kevin's computers use) and on a
 * machine-local computer; single-project and multi-project workspaces.
 *
 * Fake YouTrack, isolated profile, synthetic keys and names only.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, parseWorkspaceDocument, type WorkspaceDocument } from '../src/shared/workspaceSchema';

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const WS = 'ws-e2e280a';
const NAME = 'Contower Fixture';

function doc(projectIds: string[]): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION,
    workspaceId: WS,
    name: NAME,
    order: 0,
    backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null },
    folders: [{ id: 'folder-280', name: 'Projects', order: 0, parentId: null, projectIds }],
    boards: {},
    dismissals: {},
  };
}

type Mode = 'per-workspace' | 'machine-local' | 'legacy';

// The workspace under test: the fixture's, or legacy storage's own first workspace.
let wsId = WS;

interface Profile {
  mode: Mode;
  userDataDir: string;
  storeFile: string;
  projectIds: string[];
}

function envFor(p: Profile): Record<string, string> {
  const env: Record<string, string> = { VERMILIAN_E2E_YT_RUNWAY_FIXTURES: '1' };
  if (p.mode === 'legacy') return env;
  env.VERMILIAN_E2E_WORKSPACE_STORAGE = p.mode;
  if (p.mode === 'per-workspace') env.VERMILIAN_E2E_WS_STORE_FILE = p.storeFile;
  else env.VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES = JSON.stringify([{ document: doc(p.projectIds) }]);
  return env;
}

async function launch(p: Profile, first: boolean): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchAppWithUserDataDir(p.userDataDir, envFor(p));
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 20_000 });
  if (first && p.mode === 'per-workspace') {
    const r = await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), doc(p.projectIds));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    await page.reload();
  }
  if (p.mode === 'legacy') {
    // Legacy storage makes and saves its first layout itself: every project, one workspace.
    await expect(tid(page, 'workspace-rail')).toHaveAttribute('data-workspace-ready', 'true', { timeout: 20_000 });
    await expect.poll(async () => (await page.evaluate(() => window.vermilian.getWorkspaceConfig()))?.workspaces.length ?? 0).toBe(1);
    wsId = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    return { app, page };
  }
  wsId = WS;
  await expect(tid(page, 'workspace-switcher')).toContainText(NAME, { timeout: 20_000 });
  await expect(tid(page, 'workspace-rail')).toHaveAttribute('data-workspace-ready', 'true');
  return { app, page };
}

/** The workspace's project set as persisted: the fake's stored article, or the local store. */
async function persistedProjects(page: Page, p: Profile): Promise<string[]> {
  if (p.mode === 'legacy') {
    const cfg = await page.evaluate(() => window.vermilian.getWorkspaceConfig());
    const ws = cfg?.workspaces.find((w) => w.id === wsId);
    if (!ws) throw new Error(`legacy workspace ${wsId} is not in the layout: ${JSON.stringify(cfg)}`);
    return ws.folders.flatMap((f) => f.projectIds).sort();
  }
  if (p.mode === 'per-workspace') {
    const articles = await page.evaluate(() => window.vermilian.debugGetWorkspaceArticles!());
    const mine = articles.filter((a) => a.summary === `_vermilian-ws-${WS}`);
    expect(mine).toHaveLength(1);
    const parsed = parseWorkspaceDocument(mine[0].content);
    if (!parsed.ok) throw new Error(`workspace article does not parse: ${JSON.stringify(parsed)}`);
    return parsed.document.folders.flatMap((f) => f.projectIds).sort();
  }
  const r = await page.evaluate((id) => window.vermilian.readWorkspaceArticle(id), WS);
  if (!r.ok || r.entry.status !== 'ok') throw new Error(`workspace read failed: ${JSON.stringify(r)}`);
  return r.entry.document.folders.flatMap((f) => f.projectIds).sort();
}

/** Every write the fake YouTrack recorded: configuration/workspace articles and issues. */
async function trackerWrites(page: Page): Promise<{ articles: string[]; issues: number }> {
  const reads = await page.evaluate(() => window.vermilian.debugGetConfigArticleReads!());
  const issues = await page.evaluate(() => window.vermilian.debugGetIssueWrites!());
  return { articles: reads.filter((r) => r.startsWith('write')), issues };
}

async function seed(page: Page, ids: string[]) {
  for (const issueId of ids) {
    const r = await page.evaluate(([ws, id]) => window.vermilian.runwayItemsAddIssue({ workspaceId: ws, issueId: id }), [wsId, issueId] as const);
    expect(r.ok, JSON.stringify(r)).toBe(true);
  }
}

async function runwayIds(page: Page): Promise<string[]> {
  const r = await page.evaluate((ws) => window.vermilian.runwayItemsList({ workspaceId: ws }), wsId);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.ok ? r.items.filter((i) => i.kind === 'issue').map((i) => i.itemId) : [];
}

const allTaskRows = (page: Page) =>
  page.locator('[data-testid="ws-issue-row"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-issue-id')));

async function openAllTasks(page: Page) {
  await tid(page, 'nav-all-tasks').click();
  await expect(tid(page, 'ws-issue-count')).toBeVisible({ timeout: 15_000 });
}

async function openRunway(page: Page) {
  await tid(page, 'nav-runway').click();
  await expect(tid(page, 'runway-view')).toBeVisible();
}

async function importMarkdown(app: ElectronApplication, page: Page, content: string, mode: 'add' | 'replace') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm280-'));
  const file = path.join(dir, 'replacement.md');
  fs.writeFileSync(file, content);
  await app.evaluate(({ dialog }, target) => {
    const stub = async () => ({ canceled: false, filePaths: [target] });
    (dialog as unknown as { showOpenDialog: typeof stub }).showOpenDialog = stub;
  }, file);
  await tid(page, 'runway-import-markdown').click();
  const group = tid(page, 'runway-markdown-import').locator('[data-testid="import-group"]').first();
  await group.locator(`[data-testid="import-mode-${mode}"]`).check();
  await expect(tid(page, 'import-apply')).toBeEnabled({ timeout: 15_000 });
  await tid(page, 'import-apply').click();
  await expect(tid(page, 'runway-markdown-import')).toHaveCount(0, { timeout: 15_000 });
}

// Added to the Runway with Add to existing Runway: a ticket from the second project.
const ADDITION = ['### Later', '', '- [ ] PLAT-40 - Device token service', ''].join('\n');

// A replacement that leaves READ-20 (the CT-84 analogue) and READ-12 out.
const REPLACEMENT = ['### Next', '', '- [ ] READ-14 - Sync read state between devices', '- [ ] SYNC-7 - Background sync worker', ''].join('\n');

const CASES: Array<{ mode: Mode; projects: string[]; label: string }> = [
  { mode: 'per-workspace', projects: ['0-e5'], label: 'per-workspace, single project' },
  { mode: 'per-workspace', projects: ['0-e5', '0-e6'], label: 'per-workspace, two projects' },
  { mode: 'machine-local', projects: ['0-e5'], label: 'machine-local, single project' },
  { mode: 'machine-local', projects: ['0-e5', '0-e6'], label: 'machine-local, two projects' },
  // Legacy shared configuration: its first layout holds every fake project.
  { mode: 'legacy', projects: [], label: 'legacy shared configuration, every project' },
];

test.describe('Clearing or replacing a Runway keeps the workspace projects (VERM-280)', () => {
  let app: ElectronApplication | undefined;
  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  // The reported symptoms without any loss: a workspace with no project
  // associated (one a Markdown import created, VERM-104, which adds no
  // projects) lists its Runway tickets in All tasks only because they are on
  // its Runway (VERM-89). Replacing the Runway takes the omitted ticket out of
  // All tasks, and the rail shows no projects, exactly as reported; nothing
  // was removed. Associating its project brings the ticket back. VERM-133
  // adds the import option that associates the projects.
  test('per-workspace, no project associated: the omitted ticket leaves All tasks with the Runway; nothing is removed', async () => {
    const userDataDir = freshUserDataDir();
    const p: Profile = { mode: 'per-workspace', userDataDir, storeFile: path.join(userDataDir, 'e2e-ws-articles.json'), projectIds: [] };
    let page: Page;
    ({ app, page } = await launch(p, true));
    const baseline = await trackerWrites(page);
    await seed(page, ['yt:READ-20', 'yt:READ-14']);
    await page.reload();
    await openAllTasks(page);
    await expect.poll(async () => (await allTaskRows(page)).sort()).toEqual(['READ-14', 'READ-20']);

    await openRunway(page);
    await importMarkdown(app, page, REPLACEMENT, 'replace');
    await openAllTasks(page);
    await expect.poll(async () => (await allTaskRows(page)).sort()).toEqual(['READ-14', 'SYNC-7']);
    expect(await persistedProjects(page, p)).toEqual([]);
    expect(await trackerWrites(page)).toEqual(baseline);
  });

  for (const c of CASES) {
    test(`${c.label}: Clear, Replace, Add, refresh and restart leave the projects; the omitted ticket stays in All tasks`, async () => {
      const userDataDir = freshUserDataDir();
      const p: Profile = { mode: c.mode, userDataDir, storeFile: path.join(userDataDir, 'e2e-ws-articles.json'), projectIds: c.projects };
      let page: Page;
      ({ app, page } = await launch(p, true));

      const expected = c.mode === 'legacy' ? await persistedProjects(page, p) : [...c.projects].sort();
      if (c.mode === 'legacy') expect(expected).toEqual(expect.arrayContaining(['0-e5', '0-e6']));
      // The fake's write log lives in the app process: the fixture's own
      // article create is the baseline, and a restart starts a new log.
      let baseline = await trackerWrites(page);
      const check = async (step: string) => {
        expect(await persistedProjects(page, p), `projects after ${step}`).toEqual(expected);
        expect(await trackerWrites(page), `tracker writes after ${step}`).toEqual(baseline);
      };

      await seed(page, ['yt:READ-20', 'yt:READ-12', 'yt:READ-14']);
      await check('seeding the Runway');
      await page.reload();
      await openAllTasks(page);
      await expect.poll(async () => (await allTaskRows(page)).includes('READ-20')).toBe(true);
      await check('opening All tasks');

      // 1. Clear Runway.
      await openRunway(page);
      await tid(page, 'runway-clear').click();
      await tid(page, 'runway-clear-confirm').click();
      await expect(tid(page, 'runway-empty')).toBeVisible();
      expect(await runwayIds(page)).toEqual([]);
      await check('Clear');

      // 2. Replace import, leaving READ-20 out.
      await importMarkdown(app, page, REPLACEMENT, 'replace');
      expect(await runwayIds(page)).toEqual(['yt:READ-14', 'yt:SYNC-7']);
      await check('Replace import');

      // 3. Add to existing Runway.
      await importMarkdown(app, page, ADDITION, 'add');
      expect(await runwayIds(page)).toEqual(['yt:READ-14', 'yt:SYNC-7', 'yt:PLAT-40']);
      await check('Add import');

      // 4. Refresh.
      await openAllTasks(page);
      await tid(page, 'ws-refresh').click();
      await expect.poll(async () => (await allTaskRows(page)).includes('READ-20')).toBe(true);
      await check('refresh');

      // 5. Restart.
      await app.close();
      ({ app, page } = await launch(p, false));
      baseline = { articles: [], issues: 0 };
      await check('restart');
      await openAllTasks(page);
      await expect.poll(async () => (await allTaskRows(page)).includes('READ-20')).toBe(true);
      await expect(page.locator('[data-testid="rail-tree"] [data-testid="nav-project"]')).toHaveCount(expected.length);
    });
  }
});
