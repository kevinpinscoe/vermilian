import { expect, type Page } from '@playwright/test';

/**
 * Waits until the app is ready to be asked about its workspace (VERM-191).
 *
 * The project rail (`nav-project`) is not that signal. On first launch the
 * rail renders a default layout before the main process has stored it, and
 * until then getWorkspaceConfig() answers null and getActiveWorkspace() an
 * empty ID. The rail's `data-workspace-ready` turns "true" only once the main
 * process holds the layout shown and has settled on a workspace in it
 * (src/renderer/features/workspace-nav/readiness.ts).
 *
 * Do not use it where a test means to keep the first layout from being
 * stored (VERM-161): that layout is never ready, by design.
 */
export async function waitForWorkspaceReady(page: Page, timeout = 15_000): Promise<void> {
  await page.waitForSelector('[data-testid="nav-project"]', { timeout });
  await expect(page.locator('[data-testid="workspace-rail"]')).toHaveAttribute('data-workspace-ready', 'true', { timeout });
}
