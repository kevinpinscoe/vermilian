/**
 * Find on Runways (VERM-281), in the packaged app on an isolated display:
 * the top bar command (and Ctrl+Shift+F) finds every Runway holding a ticket
 * by key or pasted link, with its workspace, tracker, Runway # and section;
 * says when none holds it; notes a row the Affected host filter hides there;
 * jumps to a row (switching workspace, opening the Runway, scrolling to and
 * highlighting it); and the task detail panel shows the same On Runways list.
 * No lookup or jump changes a Runway, a filter or a sort, or reads a ticket
 * from the tracker. Synthetic keys, names and hosts only.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { PROJECT_FIELD_ENV } from './helpers/projectFieldEnv';
import { waitForWorkspaceReady } from './helpers/workspaceReady';

const ENV = { VERMILIAN_E2E_YT_RUNWAY_FIXTURES: '1', ...PROJECT_FIELD_ENV };
const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const row = (page: Page, itemId: string) => page.locator(`[data-testid="runway-row"][data-item-id="${itemId}"]`);

type Step = { issue: string } | { section: string; depth?: number };

async function seed(page: Page, workspaceId: string, steps: Step[]): Promise<void> {
  for (const step of steps) {
    const r = await page.evaluate(
      ([ws, s]) =>
        'issue' in s
          ? window.vermilian.runwayItemsAddIssue({ workspaceId: ws, issueId: s.issue })
          : window.vermilian.runwayItemsAddSection({ workspaceId: ws, text: s.section, depth: s.depth }),
      [workspaceId, step] as const,
    );
    expect(r.ok, JSON.stringify(r)).toBe(true);
  }
}

async function stored(page: Page, workspaceId: string) {
  const r = await page.evaluate((ws) => window.vermilian.runwayItemsList({ workspaceId: ws }), workspaceId);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.ok ? r.items : [];
}

async function patch(page: Page, issueId: string, field: string, value: string | null) {
  const r = await page.evaluate((a) => window.vermilian.patchIssue(a), { issueId, field, value });
  expect(r.ok).toBe(true);
}

async function newWorkspace(page: Page, name: string) {
  await tid(page, 'workspace-switcher').click();
  await tid(page, 'new-workspace-btn').click();
  await tid(page, 'new-workspace-input').fill(name);
  await tid(page, 'new-workspace-backend-youtrack').click();
  await tid(page, 'new-workspace-submit').click();
  await expect(tid(page, 'workspace-switcher')).toContainText(name);
  await expect(tid(page, 'workspace-rail')).toHaveAttribute('data-workspace-ready', 'true');
}

async function find(page: Page, text: string) {
  await tid(page, 'find-on-runways-input').fill(text);
  await tid(page, 'find-on-runways-submit').click();
}

const active = (page: Page) => page.evaluate(async () => (await window.vermilian.getActiveWorkspace()).workspaceId);

test.describe('Find on Runways (VERM-281)', () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('find by key or link, the hidden-row note, the jump, and the detail panel; nothing changes', async () => {
    test.setTimeout(120_000);
    app = await launchAppWithUserDataDir(freshUserDataDir(), ENV);
    const page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = await active(page);
    await patch(page, 'TEST-1', 'affectedHost', 'host-a');
    await patch(page, 'TEST-2', 'affectedHost', 'host-b');
    await seed(page, first, [{ section: 'Now' }, { issue: 'yt:TEST-1' }, { section: 'Later' }, { section: 'Soon', depth: 1 }, { issue: 'yt:TEST-2' }]);
    await newWorkspace(page, 'Second');
    const second = await active(page);
    await seed(page, second, [{ issue: 'yt:TEST-3' }, { issue: 'yt:TEST-2' }]);

    // In the first workspace, show host-a only: TEST-2 is hidden there.
    await tid(page, 'workspace-switcher').click();
    await page.locator('[data-testid="workspace-menu-item"]').filter({ hasText: 'Workspace' }).filter({ hasNotText: 'Second' }).click();
    await expect.poll(() => active(page)).toBe(first);
    await tid(page, 'nav-runway').click();
    await expect(row(page, 'yt:TEST-2')).toBeVisible();
    await tid(page, 'runway-host-filter-button').click();
    await page.locator('[data-testid="runway-host-filter-option"][data-name="host-a"]').check();
    await page.keyboard.press('Escape');
    await expect(tid(page, 'runway-host-filter-count')).toHaveText('Showing 1 of 2 tickets');

    const before = { first: await stored(page, first), second: await stored(page, second) };
    const filtersBefore = await page.evaluate(async () => (await window.vermilian.getConfig()).runwayHostFilters);
    const readsBefore = (await page.evaluate(() => window.vermilian.debugGetTicketReads!())).length;

    // The keyboard shortcut opens the command; a key, any case.
    await page.keyboard.press('Control+Shift+F');
    await expect(tid(page, 'find-on-runways')).toBeVisible();
    await expect(tid(page, 'find-on-runways-input')).toBeFocused();
    await find(page, 'test-2');
    const results = tid(page, 'find-on-runways-result');
    await expect(results).toHaveCount(2);
    await expect(results.nth(0)).toHaveAttribute('data-workspace-id', first);
    await expect(results.nth(0).getByTestId('find-on-runways-where')).toHaveText('Runway #2 · Later › Soon');
    await expect(results.nth(0).getByTestId('find-on-runways-tracker')).toHaveText('YouTrack');
    await expect(results.nth(0).getByTestId('find-on-runways-filtered')).toHaveText('Hidden there by the Affected host filter.');
    await expect(results.nth(1)).toHaveAttribute('data-workspace-id', second);
    await expect(results.nth(1).getByTestId('find-on-runways-where')).toHaveText('Runway #2');
    await expect(results.nth(1).getByTestId('find-on-runways-filtered')).toHaveCount(0);

    // Not on any Runway; not a ticket.
    await find(page, 'TEST-9');
    await expect(tid(page, 'find-on-runways-none')).toHaveText('TEST-9 is not on any Runway on this computer.');
    await find(page, 'cache articles');
    await expect(tid(page, 'find-on-runways-error')).toContainText('is not a ticket key or link');

    // A pasted link; then jump to the other workspace's row.
    await find(page, 'http://e2e.local/issue/TEST-3');
    await expect(results).toHaveCount(1);
    await find(page, 'TEST-2');
    await expect(results).toHaveCount(2);
    // No lookup read anything from the tracker.
    expect((await page.evaluate(() => window.vermilian.debugGetTicketReads!())).slice(readsBefore)).toEqual([]);
    await results.nth(1).getByTestId('find-on-runways-jump').click();
    await expect(tid(page, 'find-on-runways')).toHaveCount(0);
    await expect.poll(() => active(page)).toBe(second);
    await expect(tid(page, 'runway-view')).toBeVisible();
    await expect(row(page, 'yt:TEST-2')).toHaveAttribute('data-runway-focus', 'true');
    await expect(row(page, 'yt:TEST-2')).toBeInViewport();

    // Back to the first: the row is hidden there, and the filter stays as it was.
    await tid(page, 'topbar-find-on-runways').click();
    await find(page, 'TEST-2');
    await results.nth(0).getByTestId('find-on-runways-jump').click();
    await expect.poll(() => active(page)).toBe(first);
    await expect(tid(page, 'runway-focus-notice')).toContainText('TEST-2 is on this Runway but hidden by the Affected host filter. The filter was not changed.');
    await expect(tid(page, 'runway-host-filter-count')).toHaveText('Showing 1 of 2 tickets');

    // The task detail panel: On Runways for the ticket shown.
    await row(page, 'yt:TEST-1').getByRole('button', { name: 'Open TEST-1' }).click();
    const panel = tid(page, 'task-detail-panel');
    await expect(panel.getByTestId('detail-issue-id')).toHaveText('TEST-1');
    const onRunways = panel.getByTestId('detail-on-runways-result');
    await expect(onRunways).toHaveCount(1);
    await expect(onRunways.getByTestId('detail-on-runways-where')).toHaveText('Runway #1 · Now');

    // Nothing changed: the Runways and the filter are as they were.
    expect({ first: await stored(page, first), second: await stored(page, second) }).toEqual(before);
    expect(await page.evaluate(async () => (await window.vermilian.getConfig()).runwayHostFilters)).toEqual(filtersBefore);
  });
});
