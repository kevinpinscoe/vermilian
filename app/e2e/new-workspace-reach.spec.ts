/**
 * The new-workspace form can always be scrolled into view (VERM-214).
 *
 * The workspace menu drops down from the rail. With every field the Jira
 * backend shows, in a short window, its Create button used to sit below the
 * window's bottom edge with no way to scroll to it. The test scrolls the way a
 * person does, with the mouse wheel over the menu, never programmatically:
 * scrollIntoView can move an overflow:hidden box and so would false-pass.
 */

import { test, expect, type Page, type Locator } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

// Several workspaces, as on a real machine, so the menu is tall before the form opens.
const seed = (name: string, i: number): WorkspaceDocument => ({
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: `ws-e2ereach${i}`,
  name,
  order: i,
  backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
  ai: { credentialRef: null },
  folders: [{ id: `folder-${i}`, name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
  boards: {},
  dismissals: {},
});
const SEEDS = ['Reader-Oksskolten', 'Reader all-read button', 'Home', 'Work'];

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

async function resize(app: ElectronApplication, page: Page, width: number, height: number) {
  await app.evaluate(({ BrowserWindow }, s) => {
    const w = BrowserWindow.getAllWindows()[0];
    w.setMinimumSize(1, 1);
    w.setSize(s.width, s.height);
  }, { width, height });
  await expect.poll(() => page.evaluate(() => window.innerHeight)).toBeLessThan(height + 1);
}

/** True when the element's centre is inside the window and hit-testing there finds it. */
async function reachable(el: Locator): Promise<boolean> {
  return el.evaluate((node) => {
    const r = node.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return false;
    const hit = document.elementFromPoint(x, y);
    return !!hit && (hit === node || node.contains(hit));
  });
}

async function wheelOver(page: Page, area: Locator, dy: number) {
  const box = await area.boundingBox();
  if (!box) throw new Error('menu has no box');
  const y = Math.min(box.y + box.height / 2, (await page.evaluate(() => window.innerHeight)) - 10);
  await page.mouse.move(box.x + box.width / 2, Math.max(box.y + 10, y));
  await page.mouse.wheel(0, dy);
}

test.describe('New workspace form reachable in a short window (VERM-214)', () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeEach(async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), { VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace' });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    for (const [i, name] of SEEDS.entries()) {
      const r = await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), seed(name, i));
      expect(r.ok).toBe(true);
    }
    await page.reload();
    await expect(tid(page, 'workspace-switcher')).toContainText(SEEDS[0], { timeout: 15_000 });
  });

  test.afterEach(async () => { await app.close(); });

  for (const height of [420, 560]) {
    test(`Jira form at ${height}px high: the wheel brings Create into view`, async () => {
      await resize(app, page, 1000, height);
      await tid(page, 'workspace-switcher').click();
      await tid(page, 'new-workspace-btn').click();
      await tid(page, 'new-workspace-input').fill('Vermilian');
      await tid(page, 'new-workspace-backend-jira').click();
      await tid(page, 'new-workspace-site-url').fill('https://example.atlassian.net');
      await tid(page, 'new-workspace-email').fill('someone@example.com');

      const form = tid(page, 'new-workspace-form');
      const submit = tid(page, 'new-workspace-submit');
      await expect(submit).toBeEnabled();
      for (let i = 0; i < 10 && !(await reachable(submit)); i++) await wheelOver(page, form, 200);
      await expect.poll(() => reachable(submit), { message: 'Create button reachable' }).toBe(true);
      // The menu's last action stays reachable too.
      for (let i = 0; i < 10 && !(await reachable(tid(page, 'manage-workspaces-btn'))); i++) await wheelOver(page, form, 200);
      await expect.poll(() => reachable(tid(page, 'manage-workspaces-btn'))).toBe(true);
    });
  }

  test('YouTrack form at 420px high: Create is reached and creates the workspace', async () => {
    await resize(app, page, 1000, 420);
    await tid(page, 'workspace-switcher').click();
    await tid(page, 'new-workspace-btn').click();
    await tid(page, 'new-workspace-input').fill('Vermilian');
    await tid(page, 'new-workspace-backend-youtrack').click();
    const form = tid(page, 'new-workspace-form');
    const submit = tid(page, 'new-workspace-submit');
    for (let i = 0; i < 10 && !(await reachable(submit)); i++) await wheelOver(page, form, 200);
    await expect.poll(() => reachable(submit)).toBe(true);
    const box = await submit.boundingBox();
    if (!box) throw new Error('no box');
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(tid(page, 'workspace-switcher')).toContainText('Vermilian', { timeout: 15_000 });
  });
});
