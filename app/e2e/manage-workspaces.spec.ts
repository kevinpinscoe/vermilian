/**
 * Manage workspaces is readable with many, long and similar names (VERM-165):
 * every name is shown in full, every action can be reached and clicked, the
 * list scrolls with a visible scroll bar while Done stays in view, and Delete's
 * confirmation opens beside the row it belongs to without manual scrolling.
 */

import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

const PREFIX = 'Personal knowledge management';
const NAMES = [
  ...Array.from({ length: 14 }, (_, i) => `${PREFIX} workspace number ${i + 1}`),
  "TOC across km's",
  'Remove LCC classification from the personal and context vaults, with no replacement, in every repository and on every site',
  `Unbroken${'x'.repeat(90)}`,
  'Work',
];

const doc = (name: string, order: number): WorkspaceDocument => ({
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: `ws-e2emw${order}`,
  name,
  order,
  backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
  ai: { credentialRef: null },
  folders: [{ id: `folder-${order}`, name: 'Projects', order: 0, parentId: null, projectIds: [] }],
  boards: {},
  dismissals: {},
});

const modal = (page: Page) => page.locator('#manage-workspaces-modal');
const list = (page: Page) => page.locator('[data-testid="manage-workspaces-list"]');
const rowOf = (page: Page, name: string) => page.locator('[data-testid="workspace-row"]').and(page.locator(`[data-ws-name=${JSON.stringify(name)}]`));

/** Whether `inner` lies wholly inside `outer` (1px tolerance for sub-pixel layout). */
async function inside(inner: Locator, outer: Locator): Promise<boolean> {
  const a = await inner.boundingBox();
  const b = await outer.boundingBox();
  if (!a || !b) return false;
  return a.x >= b.x - 1 && a.y >= b.y - 1 && a.x + a.width <= b.x + b.width + 1 && a.y + a.height <= b.y + b.height + 1;
}

/** What hides part of `el`'s text: its own or an ancestor's clipping, up to the list. */
const clippedBy = (el: Locator) =>
  el.evaluate((node) => {
    for (let e: Element | null = node; e && e.getAttribute('data-testid') !== 'workspace-row'; e = e.parentElement) {
      if (getComputedStyle(e).overflowX !== 'visible' && (e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1)) return e.className;
    }
    return null;
  });

for (const size of [{ label: 'narrow', width: 700, height: 640 }, { label: 'wide', width: 1500, height: 900 }]) {
  test.describe(`Manage workspaces, ${size.label} window`, () => {
    let app: ElectronApplication;
    let page: Page;

    test.beforeEach(async () => {
      app = await launchAppWithUserDataDir(freshUserDataDir(), { VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace' });
      page = await app.firstWindow();
      await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
      for (const [i, name] of NAMES.entries()) {
        const r = await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), doc(name, i));
        expect(r.ok).toBe(true);
      }
      await page.reload();
      await expect(page.locator('[data-testid="workspace-switcher"]')).toContainText(PREFIX, { timeout: 15_000 });
      await page.locator('[data-testid="workspace-switcher"]').click();
      await page.locator('[data-testid="manage-workspaces-btn"]').click();
      await app.evaluate(({ BrowserWindow }, s) => {
        const w = BrowserWindow.getAllWindows()[0];
        w.setMinimumSize(1, 1);
        w.setSize(s.width, s.height);
      }, size);
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(size.width);
      await expect(page.locator('[data-testid="workspace-row"]')).toHaveCount(NAMES.length);
    });

    test.afterEach(async () => { await app.close(); });

    test('every name is shown in full and every action can be reached', async () => {
      for (const name of NAMES) {
        const row = rowOf(page, name);
        const text = row.locator('[data-testid="workspace-name"]');
        await text.scrollIntoViewIfNeeded();
        await expect(text).toHaveText(name);
        await expect.poll(() => clippedBy(text), { message: `${name}: clipped by` }).toBeNull();
        await expect.poll(() => inside(text, list(page)), { message: `${name}: name inside the visible list` }).toBe(true);
        for (const b of await row.locator('button').all()) {
          await b.scrollIntoViewIfNeeded();
          const label = (await b.getAttribute('aria-label')) ?? (await b.textContent());
          await expect.poll(() => inside(b, list(page)), { message: `${name}: ${label} inside the visible list` }).toBe(true);
          // Playwright's trial click also checks that nothing covers the button.
          if (await b.isEnabled()) await b.click({ trial: true });
        }
      }
    });

    test('the list scrolls on its own and Done stays in view', async () => {
      const m = await list(page).evaluate((e) => ({ over: e.scrollHeight > e.clientHeight, bar: (e as HTMLElement).offsetWidth - e.clientWidth, sideways: e.scrollWidth - e.clientWidth }));
      expect(m.over, 'the list is taller than its visible part').toBe(true);
      expect(m.bar, 'a vertical scroll bar takes up width').toBeGreaterThan(0);
      expect(m.sideways, 'nothing is wider than the list').toBeLessThanOrEqual(1);
      const done = modal(page).locator('button').filter({ hasText: /^Done$/ });
      await expect.poll(() => inside(done, modal(page))).toBe(true);
      await list(page).evaluate((e) => { e.scrollTop = e.scrollHeight; });
      await expect.poll(() => inside(rowOf(page, 'Work'), list(page))).toBe(true);
      await expect.poll(() => inside(done, modal(page))).toBe(true);
      await done.click();
      await expect(modal(page)).toHaveCount(0);
    });

    test('Delete asks beside its own row, in view, and names the workspace', async () => {
      for (const name of [NAMES[0], "TOC across km's", NAMES[15], 'Work']) {
        await rowOf(page, name).locator('[data-testid="workspace-delete"]').click();
        const confirm = page.locator('[data-testid="ws-delete-panel"]');
        await expect(confirm).toContainText(`Type ${name} to confirm deletion`);
        await expect.poll(() => inside(confirm, list(page)), { message: `${name}: confirmation in view` }).toBe(true);
        const r = await rowOf(page, name).boundingBox();
        const c = await confirm.boundingBox();
        expect(Math.abs((c?.y ?? 0) - ((r?.y ?? 0) + (r?.height ?? 0))), `${name}: confirmation directly under its row`).toBeLessThan(24);
        // Confirming stays disabled until this exact name is typed.
        await expect(page.locator('[data-testid="ws-delete-confirm"]')).toBeDisabled();
        await page.locator('[data-testid="ws-delete-confirm-input"]').fill(name);
        await expect(page.locator('[data-testid="ws-delete-confirm"]')).toBeEnabled();
        await confirm.getByText('Cancel', { exact: true }).click();
        await expect(confirm).toHaveCount(0);
      }
      await expect(page.locator('[data-testid="workspace-row"]')).toHaveCount(NAMES.length);
    });

    test('rename and the active badge', async () => {
      await expect(rowOf(page, NAMES[0])).toContainText('active');
      await rowOf(page, "TOC across km's").locator('[data-testid="workspace-name"]').click();
      const input = page.locator('[data-testid="workspace-row"] input');
      await expect.poll(() => inside(input, list(page))).toBe(true);
      await input.fill('zz-empty');
      await input.press('Enter');
      await expect(rowOf(page, 'zz-empty')).toHaveCount(1);
    });
  });
}
