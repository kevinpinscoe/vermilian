/**
 * VERM-266: the Runway was unreachable for a workspace whose rail listed a
 * long Unassigned section — Desk, Runway and All tasks scrolled away with it.
 * They are now pinned above the scrolling tree, and Unassigned is collapsible
 * (collapsed by default, remembered per workspace on this computer).
 *
 * Unassigned lists projects in no workspace: deleting the default workspace
 * (keeping a new one) leaves all 4 fake projects there.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';

async function newWorkspace(page: Page, name: string) {
  await page.locator('[data-testid="workspace-switcher"]').click();
  await page.locator('[data-testid="new-workspace-btn"]').click();
  await page.locator('[data-testid="new-workspace-input"]').fill(name);
  await page.locator('[data-testid="new-workspace-backend-youtrack"]').click();
  await page.locator('[data-testid="new-workspace-submit"]').click();
  await expect(page.locator('[data-testid="workspace-switcher"]')).toContainText(name);
}

/** A workspace `name` as the only one, with all 4 projects unassigned. */
async function unassignAll(page: Page, name: string) {
  await newWorkspace(page, name);
  await page.locator('[data-testid="workspace-switcher"]').click();
  await page.locator('[data-testid="manage-workspaces-btn"]').click();
  await page.locator('[data-testid="workspace-row"][data-ws-name="Workspace"] [data-testid="workspace-delete"]').click();
  await page.locator('[data-testid="ws-delete-confirm-input"]').fill('Workspace');
  await page.locator('[data-testid="ws-delete-confirm"]').click();
  await expect(page.locator('[data-testid="workspace-row"]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Done' }).click();
}

async function switchTo(page: Page, name: string) {
  await page.locator('[data-testid="workspace-switcher"]').click();
  await page.locator(`[data-testid="workspace-menu-item"][data-ws-name="${name}"]`).click();
  await expect(page.locator('[data-testid="workspace-switcher"]')).toContainText(name);
}

test.describe('Rail: pinned entries and a collapsible Unassigned section (VERM-266)', () => {
  let app: ElectronApplication | undefined;
  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('Unassigned starts collapsed, toggles, and is remembered per workspace across a restart', async () => {
    const dir = freshUserDataDir();
    app = await launchAppWithUserDataDir(dir);
    let page = await app.firstWindow();
    await page.waitForSelector('[data-testid="nav-project"]', { timeout: 15_000 });
    await unassignAll(page, 'Bug');

    const toggle = page.locator('[data-testid="rail-unassigned-toggle"]');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('[data-testid="rail-unassigned-count"]')).toHaveText('4');
    await expect(page.locator('[data-testid="rail-unassigned"] [data-testid="nav-project"]')).toHaveCount(0);

    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('[data-testid="rail-unassigned"] [data-testid="nav-project"]')).toHaveCount(4);

    await app.close();
    app = await launchAppWithUserDataDir(dir);
    page = await app.firstWindow();
    await expect(page.locator('[data-testid="workspace-switcher"]')).toContainText('Bug', { timeout: 15_000 });
    await expect(page.locator('[data-testid="rail-unassigned-toggle"]')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('[data-testid="rail-unassigned"] [data-testid="nav-project"]')).toHaveCount(4);

    // Per workspace: a second new workspace starts collapsed.
    await newWorkspace(page, 'Other');
    await expect(page.locator('[data-testid="rail-unassigned-toggle"]')).toHaveAttribute('aria-expanded', 'false');
    await switchTo(page, 'Bug');
    await expect(page.locator('[data-testid="rail-unassigned-toggle"]')).toHaveAttribute('aria-expanded', 'true');
  });

  test('Runway and Priority Desk stay visible and open with the tree scrolled to its end', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir());
    const page = await app.firstWindow();
    await page.waitForSelector('[data-testid="nav-project"]', { timeout: 15_000 });
    await unassignAll(page, 'Bug');
    await page.locator('[data-testid="rail-unassigned-toggle"]').click();
    await expect(page.locator('[data-testid="rail-unassigned"] [data-testid="nav-project"]')).toHaveCount(4);

    // A short window, so the tree overflows and scrolls.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1100, 360));
    const tree = page.locator('[data-testid="rail-tree"]');
    await expect.poll(() => tree.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await tree.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect.poll(() => tree.evaluate((el) => el.scrollTop > 0)).toBe(true);

    // The entries are outside the scrolling tree, and still in view.
    const pinned = page.locator('[data-testid="rail-pinned-nav"]');
    expect(await tree.locator('[data-testid="nav-runway"]').count()).toBe(0);
    await expect(pinned.locator('[data-testid="nav-runway"]')).toBeInViewport();
    await expect(pinned.locator('[data-testid="nav-priority-desk"]')).toBeInViewport();
    await expect(pinned.locator('[data-testid="nav-all-tasks"]')).toBeInViewport();

    await pinned.locator('[data-testid="nav-runway"]').click();
    await expect(pinned.locator('[data-testid="nav-runway"]')).toHaveAttribute('aria-current', 'true');
  });
});
