/**
 * The detail panes in a narrow window (VERM-164): when the header does not fit,
 * the pane scrolls sideways with a bar at its bottom, so X and every other
 * header button can be reached without resizing the window.
 *
 * Synthetic keys, names and hosts only.
 */

import fs from 'fs';
import path from 'path';
import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

const YT: WorkspaceDocument = {
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: 'ws-e2eyt164',
  name: 'Scroll YT',
  order: 0,
  backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
  ai: { credentialRef: null },
  folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
  boards: {},
  dismissals: {},
};
const JIRA: WorkspaceDocument = {
  ...YT,
  workspaceId: 'ws-e2ejr164',
  name: 'Scroll Jira',
  order: 1,
  backend: { kind: 'jira', siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '', credentialRef: 'jira-1' },
  folders: [{ id: 'folder-j', name: 'Projects', order: 0, parentId: null, projectIds: ['DEMO'] }],
};

let app: ElectronApplication;
let page: Page;

/** ConTower on shows its button; nothing is ever sent to it here. */
test.beforeEach(async () => {
  const userData = freshUserDataDir();
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'app-config.json'), JSON.stringify({ contower: { enabled: true, socketPath: path.join(userData, 'none.sock') } }));
  app = await launchAppWithUserDataDir(userData, { VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace' });
  page = await app.firstWindow();
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
  for (const doc of [YT, JIRA]) expect((await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), doc)).ok).toBe(true);
  await page.reload();
  await expect(tid(page, 'workspace-switcher')).toContainText('Scroll YT', { timeout: 15_000 });
});
test.afterEach(async () => { await app.close(); });

async function openYouTrack(): Promise<Locator> {
  await tid(page, 'nav-all-tasks').click();
  await page.locator('[data-testid="ws-issue-row"][data-issue-id="TEST-1"]').click();
  await expect(tid(page, 'detail-project')).toBeVisible();
  await expect(tid(page, 'work-in-contower-btn')).toBeVisible();
  return tid(page, 'task-detail-panel');
}
async function openJira(): Promise<Locator> {
  await tid(page, 'workspace-switcher').click();
  await page.locator('[data-testid="workspace-menu-item"]').filter({ hasText: 'Scroll Jira' }).click();
  await page.locator('[data-testid="jira-card"][data-issue-key="DEMO-101"]').click();
  await expect(tid(page, 'jira-detail-summary')).toBeVisible();
  await expect(tid(page, 'work-in-contower-btn')).toBeVisible();
  return tid(page, 'jira-issue-detail-panel');
}

async function resize(width: number) {
  await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setContentSize(w, 700), width);
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
}

const metrics = (panel: Locator) => panel.evaluate((p) => {
  const r = p.getBoundingClientRect();
  return {
    overflow: p.scrollWidth - p.clientWidth,
    bar: (p as HTMLElement).offsetHeight - p.clientHeight,
    left: r.left, right: r.right, bottom: r.bottom,
    innerWidth: window.innerWidth, innerHeight: window.innerHeight,
  };
});

/** Wholly inside the pane and window, and not covered. */
async function reachable(button: Locator, panel: Locator): Promise<boolean> {
  const handle = await button.elementHandle();
  return panel.evaluate((p, b) => {
    if (!b) return false;
    const r = b.getBoundingClientRect();
    const pr = p.getBoundingClientRect();
    const inside = r.left >= Math.max(0, pr.left) - 0.5 && r.right <= Math.min(window.innerWidth, pr.right) + 0.5;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return inside && !!hit && b.contains(hit);
  }, handle);
}

const scrollTo = (panel: Locator, where: 'start' | 'end') =>
  panel.evaluate((p, w) => { p.scrollLeft = w === 'end' ? p.scrollWidth : 0; }, where);

/** The pane fits the window; if its content does not fit the pane, a bar is at its bottom; X is reachable. */
async function expectCloseReachable(panel: Locator, close: Locator) {
  await expect.poll(async () => (await metrics(panel)).right).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
  const m = await metrics(panel);
  expect(m.left).toBeGreaterThanOrEqual(0);
  expect(m.bottom).toBeLessThanOrEqual(m.innerHeight);
  if (m.overflow > 0) expect(m.bar).toBeGreaterThan(0);
  await scrollTo(panel, 'end');
  await expect.poll(async () => reachable(close, panel)).toBe(true);
  // Every header button is reachable at one end or the other.
  for (const b of await panel.getByRole('button').filter({ hasText: /Work in ConTower|timer|Stop/ }).all()) {
    await scrollTo(panel, 'end');
    const atEnd = await reachable(b, panel);
    await scrollTo(panel, 'start');
    expect(atEnd || await reachable(b, panel), `${await b.textContent()} is reachable`).toBe(true);
  }
  return m;
}

for (const width of [320, 500, 700, 900]) {
  test(`YouTrack: X is reachable and closes the pane at ${width} px`, async () => {
    const panel = await openYouTrack();
    await resize(width);
    const m = await expectCloseReachable(panel, page.getByLabel('Close panel'));
    if (width === 320) expect(m.overflow).toBeGreaterThan(0);
    await scrollTo(panel, 'end');
    await page.getByLabel('Close panel').click();
    await expect(panel).toBeHidden();
  });

  test(`Jira: X is reachable and closes the pane at ${width} px`, async () => {
    const panel = await openJira();
    await resize(width);
    const m = await expectCloseReachable(panel, tid(page, 'jira-detail-close'));
    if (width === 320) expect(m.overflow).toBeGreaterThan(0);
    await scrollTo(panel, 'end');
    await tid(page, 'jira-detail-close').click();
    await expect(panel).toBeHidden();
  });
}

test('YouTrack: X is reachable while the timer runs', async () => {
  const panel = await openYouTrack();
  await tid(page, 'detail-start-timer').click();
  // The focus overlay covers the app during a work block; a break uncovers the pane.
  await tid(page, 'focus-skip-break-btn').click();
  await expect(panel.getByRole('button', { name: /Stop/ })).toBeVisible();
  await resize(700);
  await expectCloseReachable(panel, page.getByLabel('Close panel'));
  // A running timer would hold the app open when the test ends.
  await panel.getByRole('button', { name: /Stop/ }).click();
  await expect(tid(page, 'detail-start-timer')).toBeVisible();
});

test('no sideways scroll when everything fits; the body still scrolls up and down', async () => {
  const panel = await openYouTrack();
  await resize(1800);
  const m = await metrics(panel);
  expect(m.overflow).toBe(0);
  expect(m.bar).toBe(0);
  // The fields are taller than a 700 px window, inside the pane's own body.
  expect(await panel.evaluate((p) => [...p.querySelectorAll('*')].some((e) => e.scrollHeight > e.clientHeight + 1 && getComputedStyle(e).overflowY === 'auto'))).toBe(true);
  expect(await panel.evaluate((p) => p.scrollHeight - p.clientHeight)).toBe(0);
});

test('with a sideways bar showing, the body still scrolls up and down inside the pane', async () => {
  const panel = await openYouTrack();
  await resize(320);
  expect((await metrics(panel)).bar).toBeGreaterThan(0);
  expect(await panel.evaluate((p) => p.scrollHeight - p.clientHeight)).toBe(0);
  expect(await panel.evaluate((p) => {
    const body = [...p.querySelectorAll('*')].find((e) => e.scrollHeight > e.clientHeight + 1 && getComputedStyle(e).overflowY === 'auto');
    if (!body) return false;
    body.scrollTop = body.scrollHeight;
    return body.scrollTop > 0;
  })).toBe(true);
});
