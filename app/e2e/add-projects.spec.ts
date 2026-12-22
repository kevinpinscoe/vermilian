/**
 * Adding projects to a workspace via the rail picker.
 *
 * A workspace holding no projects has no rail row to right-click, so the
 * "Move to workspace" context menu cannot reach it. The picker is the only
 * route in — this guards that route and the exclusive-membership rule.
 */

import { test, expect, Page } from '@playwright/test';
import { freshUserDataDir, launchApp, launchAppWithUserDataDir } from './helpers/launch';
import type { ElectronApplication } from '@playwright/test';
import { holdIpc, releaseIpc } from './helpers/ipcHold';
import { waitForWorkspaceReady } from './helpers/workspaceReady';
import type { ActiveWorkspaceContext } from '../src/shared/activeWorkspace';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

async function newWorkspace(page: Page, name: string) {
  await page.locator('[data-testid="workspace-switcher"]').click();
  await page.locator('[data-testid="new-workspace-btn"]').click();
  await page.locator('[data-testid="new-workspace-input"]').fill(name);
  await page.locator('[data-testid="new-workspace-backend-youtrack"]').click();
  await page.locator('[data-testid="new-workspace-submit"]').click();
  await expect(page.locator('[data-testid="workspace-switcher"]')).toContainText(name);
}

async function switchTo(page: Page, name: string) {
  await page.locator('[data-testid="workspace-switcher"]').click();
  await page.locator(`[data-testid="workspace-menu-item"][data-ws-name="${name}"]`).click();
  await expect(page.locator('[data-testid="workspace-switcher"]')).toContainText(name);
}

test.describe('Add projects to a workspace', () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeEach(async () => {
    app = await launchApp();
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="nav-project"]', { timeout: 15_000 });
  });
  test.afterEach(async () => { await app.close(); });

  test('an empty workspace offers the picker and lists every project with its origin', async () => {
    await newWorkspace(page, 'Kevin');

    await expect(page.locator('[data-testid="nav-project"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="add-projects-btn"]')).toBeVisible();

    await page.locator('[data-testid="add-projects-btn"]').click();
    // All four fake-YouTrack projects are offered, each showing where it lives now.
    await expect(page.locator('[data-testid="add-projects-row"]')).toHaveCount(4);
    await expect(page.locator('[data-testid="add-projects-row"]').first()).toContainText('Workspace');
  });

  test('checking projects moves them into the workspace and out of the old one', async () => {
    await newWorkspace(page, 'Kevin');
    await page.locator('[data-testid="add-projects-btn"]').click();

    const rows = page.locator('[data-testid="add-projects-row"]');
    const firstName = await rows.first().getAttribute('data-project-name');
    const secondName = await rows.nth(1).getAttribute('data-project-name');
    await rows.first().locator('input').check();
    await rows.nth(1).locator('input').check();

    // Moving out of another workspace is called out before saving.
    await expect(page.locator('[data-testid="add-projects-move-notice"]')).toBeVisible();
    // Legacy storage cannot share projects, so the Settings hint is not offered.
    await expect(page.locator('[data-testid="add-projects-shared-hint"]')).toHaveCount(0);
    await page.locator('[data-testid="add-projects-save"]').click();

    // They now appear in "Kevin"...
    await expect(page.locator('[data-testid="nav-project"]')).toHaveCount(2);
    await expect(page.locator(`[data-nav-project-name="${firstName}"]`)).toBeVisible();

    // ...and are gone from the workspace they came from.
    await switchTo(page, 'Workspace');
    await expect(page.locator('[data-testid="nav-project"]')).toHaveCount(2);
    await expect(page.locator(`[data-nav-project-name="${secondName}"]`)).toHaveCount(0);
  });

  test('unchecking removes a project from the workspace without deleting it', async () => {
    await newWorkspace(page, 'Kevin');
    await page.locator('[data-testid="add-projects-btn"]').click();
    const rows = page.locator('[data-testid="add-projects-row"]');
    const moved = await rows.first().getAttribute('data-project-name');
    await rows.first().locator('input').check();
    await page.locator('[data-testid="add-projects-save"]').click();
    await expect(page.locator('[data-testid="nav-project"]')).toHaveCount(1);

    // Uncheck it again — it leaves the workspace but survives as unassigned.
    await page.locator('[data-testid="add-projects-btn"]').click();
    await page.locator(`[data-testid="add-projects-row"][data-project-name="${moved}"] input`).uncheck();
    await page.locator('[data-testid="add-projects-save"]').click();

    await expect(page.locator('nav').getByText('Unassigned', { exact: true })).toBeVisible();
    // Unassigned starts collapsed (VERM-266); expand it to see the projects.
    await page.locator('[data-testid="rail-unassigned-toggle"]').click();
    await expect(page.locator(`[data-nav-project-name="${moved}"]`)).toBeVisible();
  });

  test('the search box filters by name or short name and keeps hidden ticks (VERM-13)', async () => {
    await newWorkspace(page, 'Kevin');
    await page.locator('[data-testid="add-projects-btn"]').click();

    const search = page.locator('[data-testid="add-projects-search"]');
    const rows = page.locator('[data-testid="add-projects-row"]');
    await expect(search).toBeFocused();
    await expect(rows).toHaveCount(4);

    // By name, ignoring case.
    await search.fill('INBOX');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute('data-project-name', 'Team Inbox');

    // By short name only: "tst2" appears in no project name.
    await search.fill('tst2');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute('data-project-name', 'Test Project Two');

    // Nothing matches.
    await search.fill('zzz');
    await expect(rows).toHaveCount(0);
    await expect(page.locator('[data-testid="add-projects-no-match"]')).toContainText('zzz');

    // Tick one project, filter it out of view, tick another.
    await search.fill('inbox');
    await rows.first().locator('input').check();
    await search.fill('empty');
    await expect(rows).toHaveCount(1);
    await rows.first().locator('input').check();

    // Clearing the filter shows both ticks survived.
    await search.fill('');
    await expect(rows).toHaveCount(4);
    await expect(page.locator('[data-testid="add-projects-row"][data-project-name="Team Inbox"] input')).toBeChecked();
    await expect(page.locator('[data-testid="add-projects-row"][data-project-name="Empty Project"] input')).toBeChecked();

    // A tick hidden by the filter at save time is still saved.
    await search.fill('empty');
    await page.locator('[data-testid="add-projects-save"]').click();
    await expect(page.locator('[data-testid="nav-project"]')).toHaveCount(2);
    await expect(page.locator('[data-nav-project-name="Team Inbox"]')).toBeVisible();
    await expect(page.locator('[data-nav-project-name="Empty Project"]')).toBeVisible();
  });

  test('emptying a workspace leaves nothing to rehome when deleting it', async () => {
    await newWorkspace(page, 'Kevin');

    // Pull every project out of the default workspace into "Kevin".
    await page.locator('[data-testid="add-projects-btn"]').click();
    const boxes = page.locator('[data-testid="add-projects-row"] input');
    for (let i = 0; i < await boxes.count(); i++) await boxes.nth(i).check();
    await page.locator('[data-testid="add-projects-save"]').click();
    await expect(page.locator('[data-testid="nav-project"]')).toHaveCount(4);

    // "Workspace" is now empty, so the confirm step has no projects to rehome.
    await page.locator('[data-testid="workspace-switcher"]').click();
    await page.locator('[data-testid="manage-workspaces-btn"]').click();
    await expect(
      page.locator('[data-testid="workspace-row"][data-ws-name="Workspace"]'),
    ).toContainText('0 projects');
    await page.locator('[data-testid="workspace-row"][data-ws-name="Workspace"] [data-testid="workspace-delete"]').click();
    await expect(page.locator('[data-testid="ws-delete-move"]')).toHaveCount(0);

    await page.locator('[data-testid="ws-delete-confirm-input"]').fill('Workspace');
    await page.locator('[data-testid="ws-delete-confirm"]').click();
    await expect(page.locator('[data-testid="workspace-row"]')).toHaveCount(1);
  });
});

/**
 * The rail can show one workspace and then another without a click: at start-up
 * the main process's answer arrives after the layout, and a tentative answer is
 * asked again until it settles (VERM-123). Add projects belongs to the
 * workspace it was opened for throughout (VERM-268). Each order is forced by
 * holding or replacing the main process's answers.
 */
test.describe('Add projects while the active workspace is still settling (VERM-268)', () => {
  let app: ElectronApplication;
  let page: Page;
  const tid = (id: string) => page.locator(`[data-testid="${id}"]`);
  const row = (name: string) => page.locator(`[data-testid="add-projects-row"][data-project-name="${name}"] input`);

  test.afterEach(async () => { await app.close(); });

  /** workspace:getActive answers `context` until it is given null. */
  async function answerActiveWith(context: ActiveWorkspaceContext | null) {
    await app.evaluate(({ ipcMain }, { key, context: c }) => {
      type Handler = (...a: unknown[]) => Promise<unknown>;
      const state = globalThis as never as Record<string, { context: unknown } | undefined>;
      if (state[key]) { state[key].context = c; return; }
      const held = (state[key] = { context: c as unknown });
      const handlers = (ipcMain as never as { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
      const next = handlers.get('workspace:getActive')!;
      handlers.set('workspace:getActive', async (...a: unknown[]) => held.context ?? next(...a));
    }, { key: '__verm268active', context });
  }
  /** The workspace now active, as a fallback the main process has not settled on: the app asks again every 5 s. */
  const asFallback = async (): Promise<ActiveWorkspaceContext> =>
    ({ ...(await page.evaluate(() => window.vermilian.getActiveWorkspace())), tentative: true });
  /** Longer than the app's own 5 s re-check (ACTIVE_WORKSPACE_RECHECK_MS). */
  const RECHECKED = { timeout: 15_000 };

  test('a new workspace is named only once it is shown, so its first projects go into it', async () => {
    app = await launchApp();
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    // Start-up again, with the active workspace not answered yet: a slow start.
    await holdIpc(app, 'workspace:getActive');
    await holdIpc(app, 'workspace:saveConfig');
    await page.reload();
    await expect(tid('nav-project')).toHaveCount(4);

    await tid('workspace-switcher').click();
    await tid('new-workspace-btn').click();
    await tid('new-workspace-input').fill('Kevin');
    await tid('new-workspace-backend-youtrack').click();
    await tid('new-workspace-submit').click();
    // Listed at once, but neither stored nor switched to yet: the name and the
    // projects are still the old workspace's. Named "Kevin" here, over the old
    // projects, Add projects opened for "Workspace" (CI runs 50843760267 and 49403203808).
    await tid('workspace-switcher').click();
    await expect(tid('workspace-menu-item')).toHaveText([/Workspace/, /Kevin/]);
    await tid('workspace-switcher').click();
    await expect(tid('nav-project')).toHaveCount(4);
    await expect(tid('workspace-switcher')).toHaveText('Workspace');

    await releaseIpc(app, 'workspace:saveConfig');
    await releaseIpc(app, 'workspace:getActive');
    await expect(tid('workspace-switcher')).toHaveText('Kevin');
    await expect(tid('nav-project')).toHaveCount(0);
    await tid('add-projects-btn').click();
    await row('Team Inbox').check();
    await row('Empty Project').check();
    await tid('add-projects-save').click();
    await expect(tid('nav-project')).toHaveCount(2);
  });

  test('ticks are saved to the workspace the dialog was opened for, not the one shown since', async () => {
    app = await launchApp();
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    await newWorkspace(page, 'Kevin');
    await expect(tid('nav-project')).toHaveCount(0);
    await tid('add-projects-btn').click();
    await row('Test Project').check();
    await tid('add-projects-save').click();
    await expect(tid('nav-project')).toHaveCount(1);
    await switchTo(page, 'Workspace');
    const fallback = await asFallback();
    await switchTo(page, 'Kevin');

    // Started on a fallback, as when the stored choice could not be read yet.
    await answerActiveWith(fallback);
    await page.reload();
    await expect(tid('workspace-switcher')).toHaveText('Workspace');
    await expect(tid('nav-project')).toHaveCount(3);
    await tid('add-projects-btn').click();
    await row('Team Inbox').uncheck();

    // It settles on the stored choice with the dialog open.
    await answerActiveWith(null);
    await expect(tid('workspace-switcher')).toHaveText('Kevin', RECHECKED);
    await expect(page.locator('#add-projects-modal')).toContainText('Add projects to “Workspace”');
    await expect(row('Team Inbox')).not.toBeChecked();
    await tid('add-projects-save').click();
    await expect(tid('add-projects-save')).toHaveCount(0);

    // Kevin still holds its one project; only Team Inbox left Workspace.
    await expect.poll(async () => {
      const config = await page.evaluate(() => window.vermilian.getWorkspaceConfig());
      const projects = await page.evaluate(() => window.vermilian.getProjects());
      const name = (id: string) => projects.find((p) => p.id === id)?.name;
      return Object.fromEntries(config!.workspaces.map((w) => [w.name, w.folders.flatMap((f) => f.projectIds).map(name)]));
    }).toEqual({ Workspace: ['Test Project Two', 'Empty Project'], Kevin: ['Test Project'] });
  });

  test('per-workspace storage: nothing is saved once the project list is another workspace\'s', async () => {
    const doc = (workspaceId: string, name: string, order: number, projectIds: string[]): WorkspaceDocument => ({
      schema: WORKSPACE_SCHEMA_VERSION, workspaceId, name, order,
      // A tracker each: the same project ids mean different projects.
      backend: { kind: 'youtrack', serverUrl: `http://${workspaceId}.local`, credentialRef: `youtrack-${workspaceId}` },
      ai: { credentialRef: null },
      folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds }],
      boards: {}, dismissals: {},
    });
    const docs = [doc('ws-settle-a', 'Settle Alpha', 0, ['0-e1']), doc('ws-settle-b', 'Settle Bravo', 1, ['0-e2'])];
    app = await launchAppWithUserDataDir(freshUserDataDir(), { VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace' });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    for (const d of docs) expect((await page.evaluate((x) => window.vermilian.createWorkspaceArticle(x), d)).ok).toBe(true);
    const activate = async (id: string) => expect((await page.evaluate((x) => window.vermilian.setActiveWorkspace(x), id)).ok).toBe(true);
    const members = () => page.evaluate(async () => {
      const l = await window.vermilian.listWorkspaceArticles();
      return l.ok ? Object.fromEntries(l.workspaces.flatMap((e) => (e.status === 'ok' ? [[e.document.name, e.document.folders.flatMap((f) => f.projectIds)]] : []))) : null;
    });
    await activate('ws-settle-a');
    const fallback = await asFallback();
    await activate('ws-settle-b');

    await answerActiveWith(fallback);
    await page.reload();
    await expect(tid('workspace-switcher')).toHaveText('Settle Alpha');
    await tid('add-projects-btn').click();
    await row('Team Inbox').check();

    await answerActiveWith(null);
    await expect(tid('workspace-switcher')).toHaveText('Settle Bravo', RECHECKED);
    await expect(page.locator('#add-projects-modal')).toContainText('Add projects to “Settle Alpha”');
    await expect(tid('add-projects-not-shown')).toContainText('Settle Bravo');
    await expect(tid('add-projects-save')).toBeDisabled();
    await expect(row('Team Inbox')).toBeChecked();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#add-projects-modal')).toHaveCount(0);
    expect(await members()).toEqual({ 'Settle Alpha': ['0-e1'], 'Settle Bravo': ['0-e2'] });
  });
});
