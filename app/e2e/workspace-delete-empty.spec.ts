/**
 * Deleting an EMPTY workspace (VERM-282): once the delete is confirmed it
 * leaves the workspace list, the switcher and the rail at once, stays gone
 * after a relaunch, and a refused delete says so and keeps the workspace.
 *
 * Covered in each storage mode the app offers: per-workspace (Kevin's
 * computers), legacy shared configuration and machine-local.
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

const switcher = (page: Page) => page.locator('[data-testid="workspace-switcher"]');
const row = (page: Page, name: string) => page.locator(`[data-testid="workspace-row"][data-ws-name="${name}"]`);
const menuItem = (page: Page, name: string) => page.locator(`[data-testid="workspace-menu-item"][data-ws-name="${name}"]`);

async function newWorkspace(page: Page, name: string) {
  await switcher(page).click();
  await page.locator('[data-testid="new-workspace-btn"]').click();
  await page.locator('[data-testid="new-workspace-input"]').fill(name);
  await page.locator('[data-testid="new-workspace-backend-youtrack"]').click();
  await page.locator('[data-testid="new-workspace-submit"]').click();
  await expect(switcher(page)).toContainText(name);
}

async function openManage(page: Page) {
  await switcher(page).click();
  await page.locator('[data-testid="manage-workspaces-btn"]').click();
  await expect(page.locator('[data-testid="manage-workspaces-list"]')).toBeVisible();
}

async function confirmDelete(page: Page, name: string) {
  await row(page, name).locator('[data-testid="workspace-delete"]').click();
  await page.locator('[data-testid="ws-delete-confirm-input"]').fill(name);
  await page.locator('[data-testid="ws-delete-confirm"]').click();
}

async function closeManage(page: Page) {
  await page.locator('#manage-workspaces-modal').getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.locator('[data-testid="manage-workspaces-list"]')).toHaveCount(0);
}

/** The workspace is in none of the places that list workspaces. */
async function expectGone(page: Page, name: string) {
  await expect(row(page, name)).toHaveCount(0);
  await closeManage(page);
  await expect(switcher(page)).not.toContainText(name);
  await switcher(page).click();
  await expect(menuItem(page, 'Alpha')).toBeVisible();
  await expect(menuItem(page, name)).toHaveCount(0);
  await page.keyboard.press('Escape');
}

test.describe('Deleting an empty workspace — per-workspace storage (VERM-282)', () => {
  let app: ElectronApplication | undefined;
  let page: Page;
  let userDataDir: string;
  let env: Record<string, string>;

  async function launch() {
    app = await launchAppWithUserDataDir(userDataDir, env);
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    await expect(switcher(page)).toContainText(/Alpha|Empty/, { timeout: 15_000 });
  }

  const articleTitles = () =>
    page.evaluate(async () => (await window.vermilian.debugGetWorkspaceArticles!()).map((a) => a.summary));

  test.beforeEach(async () => {
    userDataDir = freshUserDataDir();
    const seed = [wsDoc('ws-e2ealpha', 'Alpha', 0, ['0-e1']), wsDoc('ws-e2eempty', 'Empty Seeded', 1, [])].map((d) => ({
      summary: workspaceArticleTitle(d.workspaceId),
      content: serialiseNewWorkspaceDocument(d),
    }));
    env = {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
      VERMILIAN_E2E_WS_ARTICLES: JSON.stringify(seed),
      VERMILIAN_E2E_WS_STORE_FILE: path.join(userDataDir, 'e2e-ws-store.json'),
    };
    await launch();
  });

  test.afterEach(async () => { await app?.close(); });

  test('a newly created empty workspace, deleted while active, leaves the list at once and after a relaunch', async () => {
    await newWorkspace(page, 'Empty New');
    await openManage(page);
    await expect(row(page, 'Empty New')).toContainText('0 projects');
    await confirmDelete(page, 'Empty New');

    await expect(page.locator('[data-testid="ws-delete-error"]')).toHaveCount(0);
    await expectGone(page, 'Empty New');
    // Only the two seeded workspaces keep an article: the new one's is gone.
    await expect.poll(async () => (await articleTitles()).filter((t) => t.startsWith('_vermilian-ws-')).sort())
      .toEqual(['_vermilian-ws-ws-e2ealpha', '_vermilian-ws-ws-e2eempty']);

    await app!.close();
    app = undefined;
    await launch();
    await openManage(page);
    await expectGone(page, 'Empty New');
  });

  test('an empty workspace that is not active leaves the list at once and after a relaunch', async () => {
    await openManage(page);
    await confirmDelete(page, 'Empty Seeded');

    await expect(page.locator('[data-testid="ws-delete-error"]')).toHaveCount(0);
    await expectGone(page, 'Empty Seeded');
    await expect(switcher(page)).toContainText('Alpha');
    await expect.poll(articleTitles).not.toContain('_vermilian-ws-ws-e2eempty');

    await app!.close();
    app = undefined;
    await launch();
    await openManage(page);
    await expectGone(page, 'Empty Seeded');
  });

  test('a refused delete of an empty workspace says so and keeps it listed', async () => {
    await openManage(page);
    // The workspace's article changes on another computer after this list was
    // read: the delete must refuse rather than remove an article it did not see.
    await page.evaluate(async () => {
      const articles = await window.vermilian.debugGetWorkspaceArticles!();
      const empty = articles.find((a) => a.summary === '_vermilian-ws-ws-e2eempty');
      await window.vermilian.debugWriteWorkspaceArticle!(empty!.id, '{ not json');
    });
    await confirmDelete(page, 'Empty Seeded');

    await expect(page.locator('[data-testid="ws-delete-error"]')).toBeVisible();
    await expect(row(page, 'Empty Seeded')).toHaveCount(1);
    expect(await articleTitles()).toContain('_vermilian-ws-ws-e2eempty');
  });
});

test.describe('Deleting an empty workspace — legacy shared configuration (VERM-282)', () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeEach(async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir());
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
  });

  test.afterEach(async () => { await app.close(); });

  test('a newly created empty workspace, deleted while active, leaves the list at once', async () => {
    const first = (await switcher(page).textContent())?.trim() ?? '';
    await newWorkspace(page, 'Empty New');
    await openManage(page);
    await confirmDelete(page, 'Empty New');
    await expect(row(page, 'Empty New')).toHaveCount(0);
    await closeManage(page);
    await expect(switcher(page)).not.toContainText('Empty New');
    if (first) await expect(switcher(page)).toContainText(first);
  });
});

test.describe('Deleting an empty workspace — machine-local storage (VERM-282)', () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeEach(async () => {
    const seed = [wsDoc('ws-e2ealpha', 'Alpha', 0, ['0-e1']), wsDoc('ws-e2eempty', 'Empty Seeded', 1, [])].map((document) => ({ document }));
    app = await launchAppWithUserDataDir(freshUserDataDir(), {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'machine-local',
      VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES: JSON.stringify(seed),
    });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    await expect(switcher(page)).toContainText(/Alpha|Empty Seeded/, { timeout: 15_000 });
  });

  test.afterEach(async () => { await app.close(); });

  test('a delete this build cannot do yet is refused visibly and the workspace stays listed', async () => {
    await openManage(page);
    await confirmDelete(page, 'Empty Seeded');
    await expect(page.locator('[data-testid="ws-delete-error"]')).toContainText('Nothing was deleted');
    await expect(row(page, 'Empty Seeded')).toHaveCount(1);
  });
});
