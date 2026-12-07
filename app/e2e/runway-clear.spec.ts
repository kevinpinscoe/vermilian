/**
 * Clear Runway and Restore (VERM-224), in the packaged app on an isolated
 * display: the confirmation names the workspace and what it removes, Cancel
 * changes nothing, Clear empties only the selected workspace's Runway, the
 * cleared state and the Restore offer survive a relaunch, and Restore puts the
 * same rows back in the same order, which also survives a relaunch. A second
 * workspace's Runway is untouched throughout.
 *
 * The Runways are seeded through the real IPC channels (runwayItems*,
 * VERM-82); tickets come from the fake YouTrack. Synthetic IDs only.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { waitForWorkspaceReady } from './helpers/workspaceReady';

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const rows = (page: Page) => tid(page, 'runway-list').locator('[data-testid="runway-row"]');

type Step = { issue: string } | { section: string } | { note: string };

async function seed(page: Page, workspaceId: string, steps: Step[]): Promise<void> {
  for (const step of steps) {
    const r = await page.evaluate(
      ([ws, s]) =>
        'issue' in s
          ? window.vermilian.runwayItemsAddIssue({ workspaceId: ws, issueId: s.issue })
          : 'section' in s
            ? window.vermilian.runwayItemsAddSection({ workspaceId: ws, text: s.section })
            : window.vermilian.runwayItemsAddNote({ workspaceId: ws, text: s.note }),
      [workspaceId, step] as const,
    );
    expect(r.ok, JSON.stringify(r)).toBe(true);
  }
}

/** The stored rows exactly as the store has them (IDs, kinds, positions, depth, text, timestamps). */
async function stored(page: Page, workspaceId: string) {
  const r = await page.evaluate((ws) => window.vermilian.runwayItemsList({ workspaceId: ws }), workspaceId);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.ok ? r.items : [];
}

async function newWorkspace(page: Page, name: string) {
  await tid(page, 'workspace-switcher').click();
  await tid(page, 'new-workspace-btn').click();
  await tid(page, 'new-workspace-input').fill(name);
  await tid(page, 'new-workspace-backend-youtrack').click();
  await tid(page, 'new-workspace-submit').click();
  await expect(tid(page, 'workspace-switcher')).toContainText(name);
}

async function switchTo(page: Page, name: string) {
  await tid(page, 'workspace-switcher').click();
  await page.locator(`[data-testid="workspace-menu-item"][data-ws-name="${name}"]`).click();
  await expect(tid(page, 'workspace-switcher')).toContainText(name);
}

/** A new workspace has no projects, so the rail never shows nav-project: wait for readiness and the switch. */
async function activeOtherThan(page: Page, previous: string): Promise<string> {
  await expect(tid(page, 'workspace-rail')).toHaveAttribute('data-workspace-ready', 'true');
  let id = '';
  await expect
    .poll(async () => (id = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId))
    .not.toMatch(new RegExp(`^(|${previous})$`));
  return id;
}

async function openRunway(page: Page) {
  await tid(page, 'nav-runway').click();
  await expect(tid(page, 'runway-view')).toBeVisible();
}

test.describe('Clear Runway (VERM-224)', () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('confirm and cancel, clear one workspace only, restart, restore exactly, restart', async () => {
    const userDataDir = freshUserDataDir();
    app = await launchAppWithUserDataDir(userDataDir);
    let page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    await seed(page, first, [{ section: 'This week' }, { issue: 'yt:TEST-2' }, { note: 'Ship the reader first.' }, { issue: 'yt:TEST-1' }]);

    await newWorkspace(page, 'Second');
    const second = await activeOtherThan(page, first);
    await seed(page, second, [{ issue: 'yt:TEST-4' }, { note: 'Second workspace note' }]);
    const secondBefore = await stored(page, second);

    await switchTo(page, 'Workspace');
    await waitForWorkspaceReady(page);
    await openRunway(page);
    await expect(rows(page)).toHaveCount(4);
    const firstBefore = await stored(page, first);

    // The confirmation names the workspace and what it removes; Cancel changes nothing.
    await tid(page, 'runway-clear').click();
    await expect(tid(page, 'runway-clear-modal')).toBeVisible();
    await expect(tid(page, 'runway-clear-modal')).toContainText('Clear the Runway of Workspace?');
    await expect(tid(page, 'runway-clear-summary')).toHaveText('This removes 2 tickets, 1 section and 1 note from the Runway of Workspace.');
    await expect(tid(page, 'runway-clear-export')).toBeVisible();
    await tid(page, 'runway-clear-cancel').click();
    await expect(tid(page, 'runway-clear-modal')).toHaveCount(0);
    await expect(rows(page)).toHaveCount(4);
    expect(await stored(page, first)).toEqual(firstBefore);
    await expect(tid(page, 'runway-restore-notice')).toHaveCount(0);

    // Clear.
    await tid(page, 'runway-clear').click();
    await tid(page, 'runway-clear-confirm').click();
    await expect(tid(page, 'runway-clear-modal')).toHaveCount(0);
    await expect(tid(page, 'runway-empty')).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    await expect(tid(page, 'runway-clear')).toBeDisabled();
    await expect(tid(page, 'runway-restore-notice')).toContainText('2 tickets, 1 section and 1 note');
    expect(await stored(page, first)).toEqual([]);
    expect(await stored(page, second)).toEqual(secondBefore);

    // The cleared Runway stays cleared after a relaunch, and Restore is still offered.
    await app.close();
    app = await launchAppWithUserDataDir(userDataDir);
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    await openRunway(page);
    await expect(tid(page, 'runway-empty')).toBeVisible();
    expect(await stored(page, first)).toEqual([]);
    await expect(tid(page, 'runway-restore')).toBeEnabled();

    // Restore: the same rows, order, sections and notes, timestamps included.
    await tid(page, 'runway-restore').click();
    await expect(rows(page)).toHaveCount(4);
    await expect(tid(page, 'runway-restore-notice')).toHaveCount(0);
    expect(await stored(page, first)).toEqual(firstBefore);
    expect(await stored(page, second)).toEqual(secondBefore);

    // And it stays restored after a relaunch.
    await app.close();
    app = await launchAppWithUserDataDir(userDataDir);
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    await openRunway(page);
    await expect(rows(page)).toHaveCount(4);
    expect(await stored(page, first)).toEqual(firstBefore);
    await expect(tid(page, 'runway-restore-notice')).toHaveCount(0);
  });

  test('clearing the second workspace leaves the first one alone', async () => {
    const userDataDir = freshUserDataDir();
    app = await launchAppWithUserDataDir(userDataDir);
    const page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    await seed(page, first, [{ issue: 'yt:TEST-1' }, { section: 'Later' }]);
    const firstBefore = await stored(page, first);

    await newWorkspace(page, 'Second');
    const second = await activeOtherThan(page, first);
    await seed(page, second, [{ issue: 'yt:TEST-4' }]);
    await openRunway(page);
    await expect(rows(page)).toHaveCount(1);
    await tid(page, 'runway-clear').click();
    await expect(tid(page, 'runway-clear-summary')).toHaveText('This removes 1 ticket, 0 sections and 0 notes from the Runway of Second.');
    await tid(page, 'runway-clear-confirm').click();
    await expect(tid(page, 'runway-empty')).toBeVisible();
    expect(await stored(page, second)).toEqual([]);
    expect(await stored(page, first)).toEqual(firstBefore);

    // The first workspace offers no Restore: its Runway was never cleared.
    await switchTo(page, 'Workspace');
    await waitForWorkspaceReady(page);
    await openRunway(page);
    await expect(rows(page)).toHaveCount(2);
    await expect(tid(page, 'runway-restore-notice')).toHaveCount(0);
  });
});
