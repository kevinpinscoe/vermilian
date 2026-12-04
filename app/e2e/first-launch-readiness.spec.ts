/**
 * First-launch workspace readiness (VERM-191).
 *
 * On first launch the rail renders a default layout at once (VERM-151,
 * VERM-161) and saves it to the main process in the background. Until that
 * save lands, the main process holds no layout and no active workspace:
 * getWorkspaceConfig() is null and getActiveWorkspace() answers ''. Two e2e
 * tests read the main process as soon as `nav-project` appeared and failed
 * intermittently in CI:
 *
 *   - runway-markdown-import.spec.ts:117: the workspace read too early ('')
 *     did not match the import dialog's default (workspace-default);
 *   - quit-unsaved.spec.ts:131: getWorkspaceConfig() was null.
 *
 * Here the first layout save is held in the main process
 * (VERMILIAN_E2E_FIRST_LAYOUT_SAVE_HOLD_MS), so the window is open every time:
 * each test first proves the old signal is not readiness, then repeats the
 * failed steps after waitForWorkspaceReady().
 */

import { test, expect, type Page } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { waitForWorkspaceReady } from './helpers/workspaceReady';

const HOLD = { VERMILIAN_E2E_FIRST_LAYOUT_SAVE_HOLD_MS: '2500' };
// The fake YouTrack's Runway projects READ, SYNC and PLAT (VERM-94).
const RUNWAY_ENV = { VERMILIAN_E2E_YT_RUNWAY_FIXTURES: '1' };

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

/** The race itself: the rail is up, the main process has nothing yet. */
async function expectRailBeforeMainProcess(page: Page): Promise<void> {
  await page.waitForSelector('[data-testid="nav-project"]', { timeout: 15_000 });
  await expect(tid(page, 'workspace-rail')).toHaveAttribute('data-workspace-ready', 'false');
  expect(await page.evaluate(() => window.vermilian.getWorkspaceConfig())).toBeNull();
  expect((await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId).toBe('');
}

test.describe('First-launch workspace readiness (VERM-191)', () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    await app?.evaluate(({ app: electronApp }) => electronApp.exit(0)).catch(() => undefined);
    app = undefined;
  });

  test('the import dialog defaults to the workspace the main process settled on (runway-markdown-import:117)', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), { ...RUNWAY_ENV, ...HOLD });
    const page = await app.firstWindow();
    await expectRailBeforeMainProcess(page);

    await waitForWorkspaceReady(page);
    const workspaceId = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    expect(workspaceId).toBe('workspace-default');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm191-'));
    const file = path.join(dir, 'plan.md');
    fs.writeFileSync(file, ['## Ship the offline reader', '', '- [ ] READ-12 - Cache articles locally', ''].join('\n'));
    await app.evaluate(({ dialog }, target) => {
      const stub = async () => ({ canceled: false, filePaths: [target] });
      (dialog as unknown as { showOpenDialog: typeof stub }).showOpenDialog = stub;
    }, file);

    await tid(page, 'nav-runway').click();
    await expect(tid(page, 'runway-view')).toBeVisible();
    await tid(page, 'runway-import-markdown').click();
    const group = tid(page, 'runway-markdown-import').locator('[data-testid="import-group"]').first();
    await expect(group.locator('[data-testid="import-connection"]')).toHaveValue(workspaceId);
  });

  test('the stored layout is readable before config writes are made to fail (quit-unsaved:131)', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), HOLD);
    let exited = false;
    app.on('close', () => { exited = true; });
    const page = await app.firstWindow();
    await expectRailBeforeMainProcess(page);

    await waitForWorkspaceReady(page);
    await page.evaluate(() => window.vermilian.debugFailConfigWrites!(1_000));
    const config = await page.evaluate(() => window.vermilian.getWorkspaceConfig());
    expect(config).not.toBeNull();
    const ws = config!.workspaces[0];
    const renamed = { ...config!, workspaces: [{ ...ws, name: `${ws.name} renamed` }, ...config!.workspaces.slice(1)] };
    await page.evaluate(([c, b]) => window.vermilian.saveWorkspaceConfig(c, b), [renamed, config!] as const);

    void app.evaluate(({ app: electronApp }) => { setTimeout(() => electronApp.quit(), 0); }).catch(() => undefined);
    await expect(tid(page, 'unsaved-quit-dialog')).toBeVisible({ timeout: 15_000 });
    await expect(tid(page, 'unsaved-quit-message')).toContainText('could not be saved to YouTrack');
    expect(exited).toBe(false);
  });
});
