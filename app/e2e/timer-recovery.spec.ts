/**
 * Timer recovery never logs the same time twice (VERM-168).
 *
 * Runs against the fake YouTrack, which records every worklog it accepts
 * (e2e:getPostedWorklogs), so each case counts what was actually logged across
 * Stop, Settings and relaunch. The renderer's clock is driven by Playwright so a
 * timer can hold minutes of work without the test waiting for them.
 */

import fs from 'node:fs';
import path from 'node:path';
import { test, expect, Page } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';

type Worklog = { issueId: string; minutes: number; worklogType: string };

async function open(userDataDir: string, env: Record<string, string> = {}): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchAppWithUserDataDir(userDataDir, env);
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

/** Let the timer accumulate `ms` of work, and its 5-second checkpoint record it. */
async function work(page: Page, ms: number) {
  await test.step(`work ${ms} ms`, () => page.clock.runFor(ms));
}

/** End the app the way a crash does: no quit handlers, no clean shutdown. */
async function crash(app: ElectronApplication) {
  const closed = new Promise<void>((r) => app.process().once('exit', () => r()));
  app.process().kill('SIGKILL');
  await closed;
}

async function stopAndClose(app: ElectronApplication, page: Page) {
  const stop = page.locator('[data-testid="focus-stop-btn"], [data-testid="break-stop-btn"]').first();
  if (await stop.count()) {
    await stop.click();
    await expect(page.locator('[data-testid="focus-overlay"], [data-testid="break-banner"]')).toHaveCount(0);
    await page.evaluate(() => window.vermilian.timerSetQuitProtection(false));
  }
  await app.close();
}

/** A crashed run that leaves 2 minutes of work in its checkpoint. */
async function crashedRunWithTwoMinutes(dir: string) {
  const first = await open(dir);
  await first.page.clock.install();
  await navigateToProject(first.page);
  await startFirstRowTimer(first.page);
  await work(first.page, 125_000);
  await expect.poll(() => JSON.parse(fs.readFileSync(checkpointFile(dir), 'utf8')).checkpointWorkMs).toBeGreaterThanOrEqual(120_000);
  await crash(first.app);
}

test.describe('Timer recovery (VERM-168)', () => {
  test('opening and closing Settings with a timer running logs nothing and keeps the timer and its checkpoint', async () => {
    test.setTimeout(90_000);
    const dir = freshUserDataDir();
    const { app, page } = await open(dir);
    try {
      await page.clock.install();
      await navigateToProject(page);
      await startFirstRowTimer(page);
      await work(page, 125_000);
      await expect.poll(() => fs.existsSync(checkpointFile(dir))).toBe(true);

      // The focus overlay covers the board; during a break it is closed, so the
      // gear is reachable with the timer still running (the reported path).
      await page.locator('[data-testid="focus-skip-break-btn"]').click();
      await expect(page.locator('[data-testid="break-banner"]')).toBeVisible();
      await page.getByTestId('topbar-settings-btn').click();
      await page.getByRole('button', { name: 'Cancel' }).click();
      await expect(page.locator('[data-testid="break-banner"]')).toBeVisible();
      await work(page, 6_000);

      expect(await worklogs(page)).toEqual([]);
      await expect(page.getByText(/from your previous session/)).toHaveCount(0);
      expect(fs.existsSync(checkpointFile(dir))).toBe(true);

      // The one Stop logs the whole time, once.
      await page.locator('[data-testid="break-stop-btn"]').click();
      await expect(page.getByText(/Logged 2 min to 'TEST-1'/)).toBeVisible();
      expect(await worklogs(page)).toEqual([{ issueId: expect.any(String), minutes: 2, worklogType: expect.any(String) }]);
      await expect.poll(() => fs.existsSync(checkpointFile(dir))).toBe(false);
    } finally {
      await stopAndClose(app, page);
    }
  });

  test('a genuine crash is recovered once: logged at the next start, never at the one after', async () => {
    test.setTimeout(120_000);
    const dir = freshUserDataDir();
    const first = await open(dir);
    await first.page.clock.install();
    await navigateToProject(first.page);
    await startFirstRowTimer(first.page);
    await work(first.page, 185_000);
    await expect.poll(() => JSON.parse(fs.readFileSync(checkpointFile(dir), 'utf8')).checkpointWorkMs).toBeGreaterThanOrEqual(180_000);
    await crash(first.app);

    const second = await open(dir);
    try {
      await expect(second.page.getByText(/Logged 3 min for 'TEST-1' from your previous session/)).toBeVisible();
      expect(await worklogs(second.page)).toEqual([expect.objectContaining({ minutes: 3 })]);
      await expect.poll(() => fs.readdirSync(dir).filter((f) => f.startsWith('timer-')).length).toBe(0);
    } finally {
      await second.app.close();
    }

    const third = await open(dir);
    try {
      await third.page.waitForTimeout(1000);
      expect(await worklogs(third.page)).toEqual([]);
      await expect(third.page.getByText(/from your previous session/)).toHaveCount(0);
    } finally {
      await third.app.close();
    }
  });

  test("when YouTrack's answer is lost, the user is asked and nothing is re-posted silently", async () => {
    test.setTimeout(120_000);
    const dir = freshUserDataDir();
    const first = await open(dir, { VERMILIAN_E2E_WORKLOG_UNKNOWN: '1' });
    try {
      await first.page.clock.install();
      await navigateToProject(first.page);
      await startFirstRowTimer(first.page);
      await work(first.page, 125_000);
      await first.page.locator('[data-testid="focus-stop-btn"]').click();

      const dialog = first.page.getByTestId('uncertain-worklog-modal');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId('uncertain-worklog-text')).toContainText('2 min');
      await expect(dialog.getByTestId('uncertain-worklog-text')).toContainText('TEST-1');
      await expect(dialog).toContainText('the connection dropped before YouTrack answered');
      await expect(first.page.locator('[data-testid="focus-overlay"]')).toHaveCount(0);
      expect(await worklogs(first.page)).toHaveLength(1); // the one YouTrack accepted
      await expect(first.page.getByText(/Logged \d+ min/)).toHaveCount(0);

      await dialog.getByTestId('uncertain-worklog-later').click();
      await expect(dialog).toBeHidden();
      // Settings and back: not asked again in this run, nothing posted.
      await first.page.getByTestId('topbar-settings-btn').click();
      await first.page.getByRole('button', { name: 'Cancel' }).click();
      await expect(first.page.locator('[data-testid="nav-project"]').first()).toBeVisible();
      await expect(dialog).toHaveCount(0);
      expect(await worklogs(first.page)).toHaveLength(1);
    } finally {
      await first.app.close();
    }

    // Next start: asked again, still not posted; "already logged" settles it.
    const second = await open(dir);
    try {
      const dialog = second.page.getByTestId('uncertain-worklog-modal');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('the connection dropped before YouTrack answered');
      expect(await worklogs(second.page)).toEqual([]);
      await dialog.getByTestId('uncertain-worklog-discard').click();
      await expect(dialog).toBeHidden();
      expect(await worklogs(second.page)).toEqual([]);
    } finally {
      await second.app.close();
    }

    const third = await open(dir);
    try {
      await third.page.waitForTimeout(1000);
      await expect(third.page.getByTestId('uncertain-worklog-modal')).toHaveCount(0);
      expect(await worklogs(third.page)).toEqual([]);
      expect(fs.readdirSync(dir).filter((f) => f.startsWith('timer-'))).toEqual([]);
    } finally {
      await third.app.close();
    }
  });

  test('choosing "log" after a lost answer posts the time exactly once', async () => {
    test.setTimeout(90_000);
    const dir = freshUserDataDir();
    const { app, page } = await open(dir, { VERMILIAN_E2E_WORKLOG_UNKNOWN: '1' });
    try {
      await page.clock.install();
      await navigateToProject(page);
      await startFirstRowTimer(page);
      await work(page, 125_000);
      await page.locator('[data-testid="focus-stop-btn"]').click();
      const dialog = page.getByTestId('uncertain-worklog-modal');
      await dialog.getByTestId('uncertain-worklog-log').click();
      await expect(dialog).toBeHidden();
      expect(await worklogs(page)).toEqual([expect.objectContaining({ minutes: 2 }), expect.objectContaining({ minutes: 2 })]);
      expect(fs.readdirSync(dir).filter((f) => f.startsWith('timer-'))).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

// VERM-206 (VERM-205 part A): an uncertain outcome is never posted again on its
// own; only a proven non-submission is retried. The fake tracker records each
// worklog it creates apart from the answer it gives.
test.describe('Worklog outcome classification (VERM-206)', () => {
  test('recovery: the tracker logs the time then answers HTTP 500; asked, never re-posted at the next start', async () => {
    test.setTimeout(150_000);
    const dir = freshUserDataDir();
    await crashedRunWithTwoMinutes(dir);

    const second = await open(dir, { VERMILIAN_E2E_WORKLOG_SERVER_ERROR: '1' });
    try {
      const dialog = second.page.getByTestId('uncertain-worklog-modal');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId('uncertain-worklog-text')).toContainText('2 min');
      await expect(dialog).toContainText('YouTrack reported an error after receiving it');
      expect(await worklogs(second.page)).toHaveLength(1); // created once
      await expect(second.page.getByText(/Could not log .* Vermilian will try again/)).toHaveCount(0);
      await dialog.getByTestId('uncertain-worklog-later').click();
      await expect(dialog).toBeHidden();
    } finally {
      await second.app.close();
    }

    // The next start asks again and posts nothing; "already logged" settles it.
    const third = await open(dir);
    try {
      const dialog = third.page.getByTestId('uncertain-worklog-modal');
      await expect(dialog).toBeVisible();
      expect(await worklogs(third.page)).toEqual([]);
      await dialog.getByTestId('uncertain-worklog-discard').click();
      await expect(dialog).toBeHidden();
      expect(await worklogs(third.page)).toEqual([]);
      expect(fs.readdirSync(dir).filter((f) => f.startsWith('timer-'))).toEqual([]);
    } finally {
      await third.app.close();
    }
  });

  test('live Stop: the tracker logs the time then answers HTTP 500; the timer ends and the user is asked', async () => {
    test.setTimeout(90_000);
    const dir = freshUserDataDir();
    const { app, page } = await open(dir, { VERMILIAN_E2E_WORKLOG_SERVER_ERROR: '1' });
    try {
      await page.clock.install();
      await navigateToProject(page);
      await startFirstRowTimer(page);
      await work(page, 125_000);
      await page.locator('[data-testid="focus-stop-btn"]').click();
      const dialog = page.getByTestId('uncertain-worklog-modal');
      await expect(dialog).toBeVisible();
      await expect(page.locator('[data-testid="focus-overlay"]')).toHaveCount(0);
      expect(await worklogs(page)).toHaveLength(1);
      await dialog.getByTestId('uncertain-worklog-discard').click();
      await expect(dialog).toBeHidden();
      expect(await worklogs(page)).toHaveLength(1);
      expect(fs.readdirSync(dir).filter((f) => f.startsWith('timer-'))).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('recovery: a failure before sending is retried at the next start and logged once', async () => {
    test.setTimeout(150_000);
    const dir = freshUserDataDir();
    await crashedRunWithTwoMinutes(dir);

    const second = await open(dir, { VERMILIAN_E2E_WORKLOG_NOT_SENT: '1' });
    try {
      await expect(second.page.getByText(/Could not log 2 min for 'TEST-1' from your previous session/)).toBeVisible();
      await expect(second.page.getByTestId('uncertain-worklog-modal')).toHaveCount(0);
      expect(await worklogs(second.page)).toEqual([]);
    } finally {
      await second.app.close();
    }

    const third = await open(dir);
    try {
      await expect(third.page.getByText(/Logged 2 min for 'TEST-1' from your previous session/)).toBeVisible();
      expect(await worklogs(third.page)).toEqual([expect.objectContaining({ minutes: 2 })]);
      await expect.poll(() => fs.readdirSync(dir).filter((f) => f.startsWith('timer-')).length).toBe(0);
    } finally {
      await third.app.close();
    }
  });
});

test.describe('Held time (VERM-207)', () => {
  const timerFiles = (dir: string) => fs.readdirSync(dir).filter((f) => f.startsWith('timer-'));
  const heldRecords = (dir: string) =>
    timerFiles(dir)
      .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as { phase?: string; minutes?: number })
      .filter((r) => r.phase === 'held');

  test('a deleted ticket (404) at recovery: held, never re-posted; kept, then discarded only after confirmation', async () => {
    test.setTimeout(180_000);
    const dir = freshUserDataDir();
    await crashedRunWithTwoMinutes(dir);

    const second = await open(dir, { VERMILIAN_E2E_WORKLOG_GONE: '1' });
    try {
      const dialog = second.page.getByTestId('held-worklog-modal');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId('held-worklog-text')).toContainText('2 min');
      await expect(dialog.getByTestId('held-worklog-why')).toHaveAttribute('data-cause', 'rejected');
      await expect(dialog.getByTestId('held-worklog-why')).toContainText('Issue not found');
      await expect(second.page.getByText(/Vermilian will try again next time it starts/)).toHaveCount(0);
      expect(await worklogs(second.page)).toEqual([]);
      expect(heldRecords(dir)).toEqual([expect.objectContaining({ minutes: 2 })]);
      await dialog.getByTestId('held-worklog-keep').click();
      await expect(dialog).toBeHidden();
    } finally {
      await second.app.close();
    }

    // Two more starts: asked again each time, nothing sent.
    const third = await open(dir);
    try {
      const dialog = third.page.getByTestId('held-worklog-modal');
      await expect(dialog).toBeVisible();
      expect(await worklogs(third.page)).toEqual([]);
      await dialog.getByTestId('held-worklog-keep').click();
      await expect(dialog).toBeHidden();
    } finally {
      await third.app.close();
    }

    const fourth = await open(dir);
    try {
      const dialog = fourth.page.getByTestId('held-worklog-modal');
      await expect(dialog).toBeVisible();
      expect(await worklogs(fourth.page)).toEqual([]);
      // Discard asks first; cancelling keeps the time.
      await dialog.getByTestId('held-worklog-discard').click();
      await expect(dialog.getByTestId('held-worklog-discard-warning')).toContainText('cannot get it back');
      await dialog.getByTestId('held-worklog-discard-cancel').click();
      await expect(dialog.getByTestId('held-worklog-discard-warning')).toHaveCount(0);
      expect(heldRecords(dir)).toHaveLength(1);
      await dialog.getByTestId('held-worklog-discard').click();
      await dialog.getByTestId('held-worklog-discard-confirm').click();
      await expect(dialog).toBeHidden();
      expect(await worklogs(fourth.page)).toEqual([]);
      expect(timerFiles(dir)).toEqual([]);
    } finally {
      await fourth.app.close();
    }

    const fifth = await open(dir);
    try {
      await navigateToProject(fifth.page);
      await expect(fifth.page.getByTestId('held-worklog-modal')).toHaveCount(0);
      expect(await worklogs(fifth.page)).toEqual([]);
    } finally {
      await fifth.app.close();
    }
  });

  test('held time logged to another ticket: created once, on that ticket', async () => {
    test.setTimeout(150_000);
    const dir = freshUserDataDir();
    await crashedRunWithTwoMinutes(dir);

    const second = await open(dir, { VERMILIAN_E2E_WORKLOG_GONE: '1' });
    try {
      const dialog = second.page.getByTestId('held-worklog-modal');
      await expect(dialog).toBeVisible();
      await dialog.locator('input[data-testid="held-worklog-target"], [data-testid="held-worklog-target"] input').first().fill('test-2');
      await expect(dialog.getByTestId('held-worklog-log')).toHaveText('Log 2 min to TEST-2');
      await dialog.getByTestId('held-worklog-log').click();
      await expect(dialog).toBeHidden();
      expect(await worklogs(second.page)).toEqual([expect.objectContaining({ issueId: 'TEST-2', minutes: 2 })]);
      expect(timerFiles(dir)).toEqual([]);
    } finally {
      await second.app.close();
    }
  });

  test('an authentication failure (401): held; sent only once the credential check passes', async () => {
    test.setTimeout(150_000);
    const dir = freshUserDataDir();
    await crashedRunWithTwoMinutes(dir);

    const second = await open(dir, { VERMILIAN_E2E_WORKLOG_UNAUTHORIZED: '1', VERMILIAN_E2E_YT_ME_401: '1' });
    try {
      const dialog = second.page.getByTestId('held-worklog-modal');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId('held-worklog-why')).toHaveAttribute('data-cause', 'unauthorized');
      expect(await worklogs(second.page)).toEqual([]);
      // The credential still fails: nothing is sent.
      await dialog.getByTestId('held-worklog-log').click();
      await expect(dialog.getByTestId('held-worklog-error')).toContainText('does not accept the credential');
      expect(await worklogs(second.page)).toEqual([]);
      expect(heldRecords(dir)).toHaveLength(1);
      // Fixed: the check passes and the time is sent once.
      await dialog.getByTestId('held-worklog-log').click();
      await expect(dialog).toBeHidden();
      expect(await worklogs(second.page)).toEqual([expect.objectContaining({ minutes: 2 })]);
      expect(timerFiles(dir)).toEqual([]);
    } finally {
      await second.app.close();
    }
  });
});
