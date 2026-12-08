/**
 * Runway Affected host column (VERM-227): a read-only column on a YouTrack
 * workspace's Runway showing each ticket's Affected host — the value, No
 * affected host, or Unavailable (a ticket whose project has no such field, or
 * a ticket that could not be read) — and no column at all on a Jira workspace.
 *
 * The field is pinned by the prototype ID the tracker reports, so Edit host
 * is never shown in its place, a rename of the field keeps the column, and a
 * later field given the same name is ignored. An edit made in the detail
 * panel shows in the column without a relaunch, and the Runway order is
 * unchanged throughout.
 *
 * Synthetic host names only (host-a…); the fake's field identities are synthetic.
 */

import { test, expect, type Page } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { PROJECT_FIELD_ENV } from './helpers/projectFieldEnv';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';
import { waitForWorkspaceReady } from './helpers/workspaceReady';

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const rows = (page: Page) => tid(page, 'runway-list').locator('[data-testid="runway-row"]');
const row = (page: Page, itemId: string) => tid(page, 'runway-list').locator(`[data-testid="runway-row"][data-item-id="${itemId}"]`);
const host = (page: Page, itemId: string) => row(page, itemId).getByTestId('runway-affected-host');
const detailField = (page: Page, key: string) => page.locator(`[data-testid="task-detail-panel"] [data-field="${key}"]`);

type Step = { issue: string } | { section: string };

async function seed(page: Page, workspaceId: string, steps: Step[]): Promise<void> {
  for (const step of steps) {
    const r = await page.evaluate(
      ([ws, s]) =>
        'issue' in s
          ? window.vermilian.runwayItemsAddIssue({ workspaceId: ws, issueId: s.issue })
          : window.vermilian.runwayItemsAddSection({ workspaceId: ws, text: s.section }),
      [workspaceId, step] as const,
    );
    expect(r.ok, JSON.stringify(r)).toBe(true);
  }
}

async function patch(page: Page, issueId: string, field: string, value: string | null) {
  const r = await page.evaluate((a) => window.vermilian.patchIssue(a), { issueId, field, value });
  expect(r.ok).toBe(true);
}

const itemOrder = (page: Page) => rows(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-item-id') ?? ''));

async function openRunway(page: Page) {
  await tid(page, 'nav-runway').click();
  await expect(tid(page, 'runway-view')).toBeVisible();
}

test.describe('Runway Affected host column (VERM-227)', () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('a YouTrack Runway shows each ticket\'s Affected host, follows edits, and survives a rename', async () => {
    const testInfo = test.info();
    app = await launchAppWithUserDataDir(freshUserDataDir(), PROJECT_FIELD_ENV);
    let page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const workspaceId = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;

    // TEST-1 holds a value; TEST-2 is empty but has Edit host set (the decoy);
    // INB's project has no Affected host field; GONE-1 cannot be read.
    await patch(page, 'TEST-1', 'affectedHost', 'host-a');
    await patch(page, 'TEST-2', 'affectedHost', null);
    await patch(page, 'TEST-2', 'editHost', 'host-c');
    await page.evaluate(() => window.vermilian.debugSetProjectField!('INB', 'Affected host', null));
    await seed(page, workspaceId, [
      { issue: 'yt:TEST-1' },
      { issue: 'yt:TEST-2' },
      { section: 'Later' },
      { issue: 'yt:INB-1' },
      { issue: 'yt:GONE-1' },
    ]);

    await openRunway(page);
    await expect(rows(page)).toHaveCount(5);
    const order = await itemOrder(page);
    await expect(tid(page, 'runway-affected-host-header')).toHaveText('Affected host');

    await expect(host(page, 'yt:TEST-1')).toHaveText('host-a');
    await expect(host(page, 'yt:TEST-1')).toHaveAttribute('data-host-state', 'value');
    // Edit host (host-c) is never shown in its place.
    await expect(host(page, 'yt:TEST-2')).toHaveText('No affected host');
    await expect(host(page, 'yt:TEST-2')).toHaveAttribute('data-host-state', 'empty');
    await expect(host(page, 'yt:INB-1')).toHaveText('Unavailable');
    await expect(host(page, 'yt:INB-1')).toHaveAttribute('title', /does not have the pinned Affected host field/);
    await expect(host(page, 'yt:GONE-1')).toHaveText('Unavailable');
    await expect(rows(page).filter({ has: page.getByTestId('runway-row-text') }).getByTestId('runway-affected-host')).toHaveCount(0);
    // For the pull request: kept where VERM227_SCREENSHOT_DIR says, else in the test's output.
    const shotDir = process.env.VERM227_SCREENSHOT_DIR;
    await page.screenshot({ path: shotDir ? `${shotDir}/runway-affected-host.png` : testInfo.outputPath('runway-affected-host.png') });

    // An edit in the detail panel opened from the Runway shows without a relaunch.
    await row(page, 'yt:TEST-2').click();
    await expect(tid(page, 'task-detail-panel')).toContainText('TEST-2');
    const select = detailField(page, 'affectedHost').locator('[data-testid="detail-select"]');
    if ((await select.count()) === 0) await detailField(page, 'affectedHost').locator('[data-testid="detail-select-button"]').click();
    await select.selectOption('host-b');
    await expect(host(page, 'yt:TEST-2')).toHaveText('host-b');
    await tid(page, 'task-detail-panel').getByRole('button', { name: 'Close panel' }).click();
    await expect(tid(page, 'task-detail-panel')).toHaveCount(0);
    expect(await itemOrder(page)).toEqual(order);

    // The field is renamed on the server, and a new field takes its old name:
    // the column keeps reading the pinned field, by its prototype ID.
    await page.evaluate(() => window.vermilian.debugRenameField!('Affected host', 'Impacted host'));
    await page.evaluate(() => window.vermilian.debugAffectedHostDecoy!('host-z'));
    await page.reload();
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    await openRunway(page);
    await expect(host(page, 'yt:TEST-1')).toHaveText('host-a');
    await expect(host(page, 'yt:TEST-2')).toHaveText('host-b');
    await expect(rows(page).getByText('host-z')).toHaveCount(0);
    expect(await itemOrder(page)).toEqual(order);
  });

  test('a Jira workspace\'s Runway has no Affected host column', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), { VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace' });
    const page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });

    // Fictional values only (ADR-0011 §10).
    const base: WorkspaceDocument = {
      schema: WORKSPACE_SCHEMA_VERSION,
      workspaceId: 'ws-e2eyt227',
      name: 'Workspace A',
      order: 0,
      backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
      ai: { credentialRef: null },
      folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
      boards: {},
      dismissals: {},
    };
    const jira: WorkspaceDocument = {
      ...base,
      workspaceId: 'ws-e2ejr227',
      name: 'Jira Runway',
      order: 1,
      backend: { kind: 'jira', siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '', credentialRef: 'jira-1' },
      folders: [],
    };
    for (const doc of [base, jira]) {
      const r = await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), doc);
      expect(r.ok).toBe(true);
    }
    await page.reload();
    await tid(page, 'workspace-switcher').click();
    await page.locator('[data-testid="workspace-menu-item"]').filter({ hasText: 'Jira Runway' }).click();
    await expect(tid(page, 'jira-workspace-projects')).toBeVisible();
    await seed(page, 'ws-e2ejr227', [{ issue: 'jira:DEMO-101' }, { section: 'Later' }, { issue: 'jira:OPS-7' }]);

    await openRunway(page);
    await expect(rows(page)).toHaveCount(3);
    await expect(row(page, 'jira:DEMO-101')).toHaveAttribute('data-state', 'resolved');
    await expect(row(page, 'jira:OPS-7')).toHaveAttribute('data-state', 'resolved');
    await expect(tid(page, 'runway-column-header')).toHaveCount(0);
    await expect(tid(page, 'runway-list').getByTestId('runway-affected-host')).toHaveCount(0);
  });
});
