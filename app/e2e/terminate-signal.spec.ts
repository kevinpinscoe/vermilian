/**
 * A termination signal ends Vermilian without asking (VERM-204).
 *
 * SIGTERM, SIGINT and SIGHUP come from the system or a terminal (logout,
 * `kill`, a closed terminal), not from someone looking at the window, so they
 * must never wait on a question asked there. Before this, Electron turned the
 * signal into an ordinary quit, which asks about a running timer or unsaved
 * changes and waits for an answer: with the window out of sight the process
 * could only be killed.
 *
 * Recorded time is kept: the timer's checkpoint stays on disk, no worklog is
 * sent at exit, and the next start logs it exactly once, as after a crash.
 */

import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page, type ElectronApplication } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { waitForWorkspaceReady } from './helpers/workspaceReady';

type Worklog = { issueId: string; minutes: number; worklogType: string };

async function open(dir: string): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchAppWithUserDataDir(dir);
  const page = await app.firstWindow();
  await waitForWorkspaceReady(page);
  return { app, page };
}

const worklogs = (page: Page): Promise<Worklog[]> => page.evaluate(() => window.vermilian.debugGetPostedWorklogs!());
const checkpointFile = (dir: string) => path.join(dir, 'timer-state.json');

/** Send `signal` to the main process; resolve with whether it exited within `ms`. */
async function signalAndWait(app: ElectronApplication, signal: NodeJS.Signals, ms = 15_000): Promise<boolean> {
  const proc = app.process();
  if (proc.exitCode !== null) return true;
  const exited = new Promise<boolean>((r) => proc.once('exit', () => r(true)));
  proc.kill(signal);
  return Promise.race([exited, new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);
}

async function cleanup(app: ElectronApplication) {
  if (app.process().exitCode === null && app.process().signalCode === null) app.process().kill('SIGKILL');
}

test.describe('Termination signals (VERM-204)', () => {
  test('SIGTERM with a timer running exits, logs nothing, and the next start logs the time once', async () => {
    test.setTimeout(120_000);
    const dir = freshUserDataDir();
    const first = await open(dir);
    try {
      await first.page.clock.install();
      await first.page.locator('[data-testid="nav-project"]').first().click();
      await first.page.waitForSelector('[data-testid="main-table"]', { timeout: 15_000 });
      await first.page.locator('[data-testid="task-row"]').first().hover();
      await first.page.locator('[data-testid="row-start-timer"]').first().click();
      await expect(first.page.locator('[data-testid="focus-overlay"]')).toBeVisible();
      await first.page.clock.runFor(185_000);
      await expect.poll(() => fs.existsSync(checkpointFile(dir)) && JSON.parse(fs.readFileSync(checkpointFile(dir), 'utf8')).checkpointWorkMs)
        .toBeGreaterThanOrEqual(180_000);
      expect(await worklogs(first.page)).toEqual([]);

      expect(await signalAndWait(first.app, 'SIGTERM')).toBe(true);
    } finally {
      await cleanup(first.app);
    }
    // The checkpoint is what carries the time to the next start.
    expect(fs.existsSync(checkpointFile(dir))).toBe(true);

    const second = await open(dir);
    try {
      await expect(second.page.getByText(/Logged 3 min for 'TEST-1' from your previous session/)).toBeVisible();
      expect(await worklogs(second.page)).toEqual([expect.objectContaining({ minutes: 3 })]);
    } finally {
      await second.app.close();
    }
  });

  test('SIGTERM while the unsaved-changes question is waiting exits without an answer', async () => {
    const dir = freshUserDataDir();
    const { app, page } = await open(dir);
    try {
      await page.locator('[data-testid="topbar-settings-btn"]').click();
      await page.getByPlaceholder('your.login').fill('typed-not-saved');
      // An ordinary quit asks, and waits.
      void app.evaluate(({ app: a }) => { setTimeout(() => a.quit(), 0); }).catch(() => undefined);
      await expect(page.locator('[data-testid="unsaved-quit-dialog"]')).toBeVisible();
      expect(await signalAndWait(app, 'SIGTERM')).toBe(true);
    } finally {
      await cleanup(app);
    }
  });

  test('SIGHUP and SIGINT exit too', async () => {
    for (const signal of ['SIGHUP', 'SIGINT'] as const) {
      const { app } = await open(freshUserDataDir());
      try {
        expect(await signalAndWait(app, signal), signal).toBe(true);
      } finally {
        await cleanup(app);
      }
    }
  });
});
