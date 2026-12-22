/**
 * Renaming a workspace (VERM-283): from Manage workspaces, the new name shows
 * at once wherever the workspace is named, survives a relaunch, and changes
 * nothing else — not the workspace ID, its projects, its Runway order or its
 * connection. Empty, whitespace-only and duplicate names are refused and
 * nothing is written.
 *
 * Per-workspace storage (Kevin's computers) and machine-local storage, each
 * with a relaunch, and legacy shared configuration.
 */

import { test, expect, type Page } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import path from 'path';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, serialiseNewWorkspaceDocument, type WorkspaceDocument } from '../src/shared/workspaceSchema';
import { workspaceArticleTitle } from '../src/shared/workspaceArticle';

const youtrack: WorkspaceDocument['backend'] = { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' };

function wsDoc(workspaceId: string, name: string, order: number, projectIds: string[]): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION,
    workspaceId,
    name,
    order,
    backend: youtrack,
    ai: { credentialRef: null },
    folders: [{ id: `folder-${order}`, name: 'Projects', order: 0, parentId: null, projectIds }],
    boards: {},
    dismissals: {},
  };
}

const SEED = [wsDoc('ws-e2ealpha', 'Alpha', 0, ['0-e1']), wsDoc('ws-e2ebeta', 'Beta', 1, [])];

const switcher = (page: Page) => page.locator('[data-testid="workspace-switcher"]');
const row = (page: Page, name: string) => page.locator(`[data-testid="workspace-row"][data-ws-name="${name}"]`);
const menuItem = (page: Page, name: string) => page.locator(`[data-testid="workspace-menu-item"][data-ws-name="${name}"]`);
const renameError = (page: Page) => page.locator('[data-testid="workspace-rename-error"]');

async function openManage(page: Page) {
  await switcher(page).click();
  await page.locator('[data-testid="manage-workspaces-btn"]').click();
  await expect(page.locator('[data-testid="manage-workspaces-list"]')).toBeVisible();
}

async function closeManage(page: Page) {
  await page.locator('#manage-workspaces-modal').getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.locator('[data-testid="manage-workspaces-list"]')).toHaveCount(0);
}

async function rename(page: Page, from: string, to: string) {
  await row(page, from).locator('[data-testid="workspace-rename-btn"]').click();
  await row(page, from).locator('[data-testid="workspace-rename-input"]').fill(to);
  await row(page, from).locator('[data-testid="workspace-rename-save"]').click();
}

/** The active workspace (Alpha) carries `name` in the list, switcher, menu and Runway heading. */
async function expectNamedEverywhere(page: Page, name: string, old: string) {
  await expect(row(page, name)).toHaveCount(1);
  await expect(row(page, old)).toHaveCount(0);
  await closeManage(page);
  await expect(switcher(page)).toContainText(name);
  await switcher(page).click();
  await expect(menuItem(page, name)).toBeVisible();
  await expect(menuItem(page, old)).toHaveCount(0);
  await switcher(page).click();
  await expect(menuItem(page, name)).toHaveCount(0);
  await page.locator('[data-testid="nav-runway"]').click();
  await expect(page.locator('[data-testid="runway-view"]')).toContainText(name);
}

async function addRunway(page: Page, workspaceId: string) {
  for (const text of ['First section', 'Second section', 'Third section']) {
    const r = await page.evaluate(([w, t]) => window.vermilian.runwayItemsAddSection({ workspaceId: w, text: t }), [workspaceId, text] as const);
    expect(r.ok).toBe(true);
  }
}

const runwayOrder = (page: Page, workspaceId: string) =>
  page.evaluate(async (w) => {
    const r = await window.vermilian.runwayItemsList({ workspaceId: w });
    return r.ok ? r.items.map((i) => `${i.position}:${i.itemId}:${i.text}`) : [`error ${JSON.stringify(r)}`];
  }, workspaceId);

test.describe('Renaming a workspace — per-workspace storage (VERM-283)', () => {
  let app: ElectronApplication | undefined;
  let page: Page;
  let userDataDir: string;
  let env: Record<string, string>;

  async function launch() {
    app = await launchAppWithUserDataDir(userDataDir, env);
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    await expect(switcher(page)).not.toHaveText('', { timeout: 15_000 });
  }

  const article = (workspaceId: string) =>
    page.evaluate(async (title) => (await window.vermilian.debugGetWorkspaceArticles!()).find((a) => a.summary === title) ?? null, workspaceArticleTitle(workspaceId));
  const stored = async (workspaceId: string) => JSON.parse((await article(workspaceId))!.content.replace(/```json|```/g, '')) as WorkspaceDocument;

  test.beforeEach(async () => {
    userDataDir = freshUserDataDir();
    env = {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
      VERMILIAN_E2E_WS_ARTICLES: JSON.stringify(SEED.map((d) => ({ summary: workspaceArticleTitle(d.workspaceId), content: serialiseNewWorkspaceDocument(d) }))),
      VERMILIAN_E2E_WS_STORE_FILE: path.join(userDataDir, 'e2e-ws-store.json'),
    };
    await launch();
    await expect(switcher(page)).toContainText('Alpha', { timeout: 15_000 });
  });

  test.afterEach(async () => { await app?.close(); });

  test('the new name shows everywhere at once, survives a relaunch, and nothing else changes', async () => {
    await addRunway(page, 'ws-e2ealpha');
    const runwayBefore = await runwayOrder(page, 'ws-e2ealpha');
    const before = await stored('ws-e2ealpha');
    const articleIdBefore = (await article('ws-e2ealpha'))!.id;

    await openManage(page);
    await rename(page, 'Alpha', 'Alpha Renamed');
    await expect(renameError(page)).toHaveCount(0);
    await expectNamedEverywhere(page, 'Alpha Renamed', 'Alpha');

    await expect.poll(async () => (await stored('ws-e2ealpha')).name).toBe('Alpha Renamed');
    expect(await stored('ws-e2ealpha')).toEqual({ ...before, name: 'Alpha Renamed' });
    expect((await article('ws-e2ealpha'))!.id).toBe(articleIdBefore);

    await app!.close();
    app = undefined;
    await launch();
    await expect(switcher(page)).toContainText('Alpha Renamed');
    expect(await page.evaluate(() => window.vermilian.getActiveWorkspace())).toMatchObject({ workspaceId: 'ws-e2ealpha', workspaceName: 'Alpha Renamed' });
    expect(await stored('ws-e2ealpha')).toEqual({ ...before, name: 'Alpha Renamed' });
    expect(await runwayOrder(page, 'ws-e2ealpha')).toEqual(runwayBefore);
    await openManage(page);
    await expectNamedEverywhere(page, 'Alpha Renamed', 'Alpha');
  });

  test('empty, whitespace-only and duplicate names are refused and nothing is written', async () => {
    const before = await article('ws-e2ealpha');
    await openManage(page);
    for (const [name, message] of [['', /cannot be empty/], ['    ', /cannot be empty/], ['beta', /already named "Beta"/], [' BETA ', /already named "Beta"/]] as const) {
      await rename(page, 'Alpha', name);
      await expect(renameError(page)).toContainText(message);
      await expect(row(page, 'Alpha').locator('[data-testid="workspace-rename-input"]')).toBeVisible();
      await row(page, 'Alpha').locator('[data-testid="workspace-rename-cancel"]').click();
      await expect(renameError(page)).toHaveCount(0);
    }
    await expect(row(page, 'Alpha')).toHaveCount(1);
    expect(await article('ws-e2ealpha')).toEqual(before);
  });

  test('a duplicate name sent past the dialog is refused by the main process and nothing is written', async () => {
    const before = await article('ws-e2ealpha');
    const result = await page.evaluate(async () => {
      const base = await window.vermilian.getWorkspaceConfig();
      const edited = { ...base!, workspaces: base!.workspaces.map((w) => (w.id === 'ws-e2ealpha' ? { ...w, name: 'Beta' } : w)) };
      return window.vermilian.saveWorkspaceConfig(edited, base);
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('already named "Beta"') });
    expect(await article('ws-e2ealpha')).toEqual(before);
  });
});

test.describe('Renaming a workspace — machine-local storage (VERM-283)', () => {
  let app: ElectronApplication | undefined;
  let page: Page;
  let userDataDir: string;
  const env = {
    VERMILIAN_E2E_WORKSPACE_STORAGE: 'machine-local',
    VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES: JSON.stringify(SEED.map((document) => ({ document }))),
  };

  async function launch() {
    app = await launchAppWithUserDataDir(userDataDir, env);
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
  }

  const local = (workspaceId: string) =>
    page.evaluate(async (w) => {
      const r = await window.vermilian.readWorkspaceArticle(w);
      return r.ok && r.entry.status === 'ok' ? r.entry.document : null;
    }, workspaceId);

  test.beforeEach(async () => {
    userDataDir = freshUserDataDir();
    await launch();
    await expect(switcher(page)).toContainText('Alpha', { timeout: 15_000 });
  });

  test.afterEach(async () => { await app?.close(); });

  test('the rename is saved on this computer, survives a relaunch, and nothing else changes', async () => {
    await addRunway(page, 'ws-e2ealpha');
    const runwayBefore = await runwayOrder(page, 'ws-e2ealpha');
    const before = await local('ws-e2ealpha');
    expect(before).not.toBeNull();

    await openManage(page);
    await rename(page, 'Alpha', 'Alpha Local');
    await expect(renameError(page)).toHaveCount(0);
    await expectNamedEverywhere(page, 'Alpha Local', 'Alpha');
    await expect.poll(async () => (await local('ws-e2ealpha'))?.name).toBe('Alpha Local');

    await app!.close();
    app = undefined;
    await launch();
    await expect(switcher(page)).toContainText('Alpha Local', { timeout: 15_000 });
    expect(await local('ws-e2ealpha')).toEqual({ ...before, name: 'Alpha Local' });
    expect(await runwayOrder(page, 'ws-e2ealpha')).toEqual(runwayBefore);
  });

  test('a duplicate name is refused and nothing is written', async () => {
    const before = await local('ws-e2ealpha');
    await openManage(page);
    await rename(page, 'Alpha', 'Beta');
    await expect(renameError(page)).toContainText('already named "Beta"');
    expect(await local('ws-e2ealpha')).toEqual(before);
  });
});

test.describe('Renaming a workspace — legacy shared configuration (VERM-283)', () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeEach(async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir());
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    await expect(switcher(page)).not.toHaveText('', { timeout: 15_000 });
  });

  test.afterEach(async () => { await app.close(); });

  test('the active workspace can be renamed and keeps its ID; a duplicate is refused', async () => {
    // A fresh profile shows its default workspace before the first layout save
    // lands, so wait for the saved layout rather than read it once.
    await expect.poll(() => page.evaluate(() => window.vermilian.getWorkspaceConfig()), { timeout: 15_000 }).not.toBeNull();
    const config = await page.evaluate(() => window.vermilian.getWorkspaceConfig());
    const active = config!.workspaces.find((w) => w.id === config!.activeWorkspaceId) ?? config!.workspaces[0];

    await switcher(page).click();
    await page.locator('[data-testid="new-workspace-btn"]').click();
    await page.locator('[data-testid="new-workspace-input"]').fill('Second');
    await page.locator('[data-testid="new-workspace-backend-youtrack"]').click();
    await page.locator('[data-testid="new-workspace-submit"]').click();
    await expect(switcher(page)).toContainText('Second');

    await openManage(page);
    await rename(page, active.name, 'second');
    await expect(renameError(page)).toContainText('already named "Second"');
    await row(page, active.name).locator('[data-testid="workspace-rename-cancel"]').click();

    await rename(page, active.name, 'Legacy Renamed');
    await expect(row(page, 'Legacy Renamed')).toHaveCount(1);
    await expect.poll(async () => {
      const c = await page.evaluate(() => window.vermilian.getWorkspaceConfig());
      return c!.workspaces.find((w) => w.id === active.id)?.name;
      // The legacy save can take several seconds under parallel e2e load.
    }, { timeout: 15_000 }).toBe('Legacy Renamed');
    const after = await page.evaluate(() => window.vermilian.getWorkspaceConfig());
    expect(after!.workspaces.find((w) => w.id === active.id)).toEqual({ ...active, name: 'Legacy Renamed' });
  });
});
