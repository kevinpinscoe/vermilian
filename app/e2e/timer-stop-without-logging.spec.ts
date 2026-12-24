/**
 * Stop a timer without logging (VERM-290).
 *
 * A project with time tracking off refuses every worklog with HTTP 403, so
 * Stop & log alone could never end its timer. These cases run against the fake
 * YouTrack: VERMILIAN_E2E_TIME_TRACKING_OFF=1 turns time tracking off on every
 * project (posts refused with 403, the project setting reads as off), and
 * VERMILIAN_E2E_WORKLOG_FORBIDDEN=<n> refuses the next n posts with 403 while
 * time tracking is on (a permission problem, not time tracking). The fake
 * records every worklog it creates (e2e:getPostedWorklogs), so each case proves
 * nothing was sent. The renderer's clock is driven by Playwright.
 */

import fs from 'node:fs';
import path from 'node:path';
import { test, expect, Page } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { checkpointWorkMs } from './helpers/profileFiles';

type Worklog = { issueId: string; minutes: number; worklogType: string };

async function open(dir: string, env: Record<string, string> = {}): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchAppWithUserDataDir(dir, env);
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="nav-project"]', { timeout: 15_000 });
  return { app, page };
}

async function navigateToProject(page: Page) {
  await page.locator('[data-testid="nav-project"]').first().click();
  await page.waitForSelector('[data-testid="main-table"]', { timeout: 15_000 });
}

async function startFirstRowTimer(page: Page) {
  const row = page.locator('[data-testid="task-row"]').first();
  await row.hover();
  await page.locator('[data-testid="row-start-timer"]').first().click();
  await expect(page.locator('[data-testid="focus-overlay"]')).toBeVisible();
}

const worklogs = (page: Page): Promise<Worklog[]> =>
  page.evaluate(() => window.vermilian.debugGetPostedWorklogs!());
const checkpointFile = (dir: string) => path.join(dir, 'timer-state.json');
const recoveryFiles = (dir: string) => fs.readdirSync(dir).filter((f) => f.startsWith('timer-recovery-'));

/**
 * Two minutes of work on the timer's own clock. What these cases check is that
 * the checkpoint exists before the stop and is gone after it; how far its last
 * 5-second save got under load is not their subject (timer-recovery.spec.ts
 * covers the checkpoint's content), so only a saved checkpoint is required.
 */
async function workTwoMinutes(page: Page, dir: string) {
  await page.clock.runFor(125_000);
  await expect.poll(() => checkpointWorkMs(dir)).toBeGreaterThan(0);
}

async function closeWithoutTimer(app: ElectronApplication, page: Page) {
  await page.evaluate(() => window.vermilian.timerSetQuitProtection(false));
  await app.close();
}

test.describe('Stop without logging (VERM-290)', () => {
  test('time tracking off: Stop & log says so, keeps the time on screen, and stopping without logging ends the timer, sends nothing and leaves no recovery state', async () => {
    test.setTimeout(90_000);
    const dir = freshUserDataDir();
    const { app, page } = await open(dir, { VERMILIAN_E2E_TIME_TRACKING_OFF: '1' });
    await page.clock.install();
    await navigateToProject(page);
    await startFirstRowTimer(page);
    await workTwoMinutes(page, dir);

    await page.locator('[data-testid="focus-stop-btn"]').click();
    const dialog = page.locator('[data-testid="stop-without-logging-modal"]');
    await expect(dialog).toBeVisible();
    await expect(page.locator('[data-testid="stop-without-logging-why"]')).toHaveAttribute('data-reason', 'time-tracking-off');
    await expect(page.locator('[data-testid="stop-without-logging-why"]')).toContainText("Time tracking is turned off for this ticket's YouTrack project");
    await expect(page.locator('[data-testid="stop-without-logging-why"]')).toContainText('Nothing was logged');
    await expect(page.locator('[data-testid="stop-without-logging-elapsed"]')).toContainText('02:0');
    await expect(page.locator('[data-testid="stop-without-logging-elapsed"]')).toContainText('TEST-1');
    await expect(page.getByText(/HTTP 403 Forbidden/)).toHaveCount(0);
    await expect(page.getByText(/Logged \d+ min/)).toHaveCount(0);
    // Until the user decides, the timer and its checkpoint are kept.
    await expect(page.locator('[data-testid="focus-overlay"]')).toBeVisible();
    expect(fs.existsSync(checkpointFile(dir))).toBe(true);

    await page.locator('[data-testid="stop-without-logging-confirm"]').click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('[data-testid="focus-overlay"]')).toBeHidden();
    await expect(page.getByText(/Timer stopped without logging\. .*about 2 min.* on 'TEST-1' was not sent to YouTrack/)).toBeVisible();
    expect(await worklogs(page)).toEqual([]);
    await expect.poll(() => fs.existsSync(checkpointFile(dir))).toBe(false);
    expect(recoveryFiles(dir)).toEqual([]);
    await closeWithoutTimer(app, page);

    // The next start finds nothing to recover, log or ask about.
    const again = await open(dir, { VERMILIAN_E2E_TIME_TRACKING_OFF: '1' });
    await navigateToProject(again.page);
    await expect(again.page.locator('[data-testid="held-worklog-modal"], [data-testid="uncertain-worklog-modal"]')).toHaveCount(0);
    expect(await worklogs(again.page)).toEqual([]);
    expect(fs.existsSync(checkpointFile(dir))).toBe(false);
    await again.app.close();
  });

  test('a 403 while time tracking is on is reported as a permission refusal, and keeping the timer lets a later Stop & log succeed', async () => {
    const dir = freshUserDataDir();
    const { app, page } = await open(dir, { VERMILIAN_E2E_WORKLOG_FORBIDDEN: '1' });
    await navigateToProject(page);
    await startFirstRowTimer(page);

    await page.locator('[data-testid="focus-stop-btn"]').click();
    const why = page.locator('[data-testid="stop-without-logging-why"]');
    await expect(why).toHaveAttribute('data-reason', 'forbidden');
    await expect(why).toContainText('may not be allowed to add work items');
    await expect(why).not.toContainText('Time tracking is turned off');

    await page.locator('[data-testid="stop-without-logging-keep"]').click();
    await expect(page.locator('[data-testid="stop-without-logging-modal"]')).toBeHidden();
    await expect(page.locator('[data-testid="focus-overlay"]')).toBeVisible();
    expect(await worklogs(page)).toEqual([]);

    await page.locator('[data-testid="focus-stop-btn"]').click();
    await expect(page.getByText(/Logged \d+ min to 'TEST-1'/)).toBeVisible();
    await expect(page.locator('[data-testid="focus-overlay"]')).toBeHidden();
    expect(await worklogs(page)).toHaveLength(1);
    await closeWithoutTimer(app, page);
  });

  test('asked for directly: the confirmation shows the elapsed time, Keep changes nothing, and confirming stops without sending anything', async () => {
    const dir = freshUserDataDir();
    const { app, page } = await open(dir);
    await page.clock.install();
    await navigateToProject(page);
    await startFirstRowTimer(page);
    await workTwoMinutes(page, dir);

    await page.locator('[data-testid="focus-stop-no-log-btn"]').click();
    const dialog = page.locator('[data-testid="stop-without-logging-modal"]');
    await expect(dialog).toBeVisible();
    await expect(page.locator('[data-testid="stop-without-logging-why"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="stop-without-logging-elapsed"]')).toContainText('02:0');

    await page.locator('[data-testid="stop-without-logging-keep"]').click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('[data-testid="focus-overlay"]')).toBeVisible();
    expect(fs.existsSync(checkpointFile(dir))).toBe(true);

    // From the break banner too.
    await page.locator('[data-testid="focus-skip-break-btn"]').click();
    await expect(page.locator('[data-testid="break-banner"]')).toBeVisible();
    await page.locator('[data-testid="break-stop-no-log-btn"]').click();
    await page.locator('[data-testid="stop-without-logging-confirm"]').click();
    await expect(page.locator('[data-testid="break-banner"]')).toBeHidden();
    await expect(page.getByText(/Timer stopped without logging/)).toBeVisible();
    expect(await worklogs(page)).toEqual([]);
    await expect.poll(() => fs.existsSync(checkpointFile(dir))).toBe(false);
    await closeWithoutTimer(app, page);
  });
});
