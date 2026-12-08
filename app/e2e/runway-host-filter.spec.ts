/**
 * Runway Affected host filter (VERM-228), in the packaged app on an isolated
 * display: a searchable multi-select of All hosts, No affected host and the
 * hosts the pinned Affected host field offers (read from the projects, not a
 * fixed list). It hides non-matching ticket rows only — headings, notes,
 * order and Runway # stay as they are — and reordering waits until All hosts
 * is shown. A ticket whose Affected host is unavailable is never counted as
 * No affected host. An empty result offers Reset filter. Each workspace keeps
 * its own selection, through a switch and a relaunch. A field update moves a
 * row in or out. Filtering writes nothing to the tracker and leaves the
 * stored Runway exactly as it was.
 *
 * Synthetic host names only (host-a…); the fake's field identities are synthetic.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { PROJECT_FIELD_ENV } from './helpers/projectFieldEnv';
import { waitForWorkspaceReady } from './helpers/workspaceReady';

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const rows = (page: Page) => tid(page, 'runway-list').locator('[data-testid="runway-row"]');
const row = (page: Page, itemId: string) => tid(page, 'runway-list').locator(`[data-testid="runway-row"][data-item-id="${itemId}"]`);
const option = (page: Page, name: string) => page.locator(`[data-testid="runway-host-filter-option"][data-name="${name}"]`);
const detailField = (page: Page, key: string) => page.locator(`[data-testid="task-detail-panel"] [data-field="${key}"]`);

type Step = { issue: string } | { section: string } | { note: string };

async function seed(page: Page, workspaceId: string, steps: Step[]): Promise<void> {
  for (const step of steps) {
    const r = await page.evaluate(
      ([ws, s]) =>
        'issue' in s
          ? window.vermilian.runwayItemsAddIssue({ workspaceId: ws, issueId: s.issue })
          : 'section' in s
            ? window.vermilian.runwayItemsAddSection({ workspaceId: ws, text: s.section })
            : window.vermilian.runwayItemsAddNote({ workspaceId: ws, text: s.note }),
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

const patchCount = (page: Page) => page.evaluate(async () => (await window.vermilian.debugGetPatchRequests!()).length);
const shownIds = (page: Page) => rows(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-item-id') ?? ''));
/** Each shown ticket's Runway #, by item ID. */
const numbers = (page: Page) =>
  rows(page).evaluateAll((els) =>
    Object.fromEntries(els.flatMap((e) => {
      const n = e.querySelector('[data-testid="runway-number"]');
      return n ? [[e.getAttribute('data-item-id') ?? '', n.textContent ?? '']] : [];
    })));

async function openRunway(page: Page) {
  await tid(page, 'nav-runway').click();
  await expect(tid(page, 'runway-view')).toBeVisible();
}

async function openFilter(page: Page) {
  if ((await tid(page, 'runway-host-filter-panel').count()) === 0) await tid(page, 'runway-host-filter-button').click();
  await expect(tid(page, 'runway-host-filter-panel')).toBeVisible();
}

async function closeFilter(page: Page) {
  await page.keyboard.press('Escape');
  await expect(tid(page, 'runway-host-filter-panel')).toHaveCount(0);
}

async function newWorkspace(page: Page, name: string) {
  await tid(page, 'workspace-switcher').click();
  await tid(page, 'new-workspace-btn').click();
  await tid(page, 'new-workspace-input').fill(name);
  await tid(page, 'new-workspace-backend-youtrack').click();
  await tid(page, 'new-workspace-submit').click();
  await expect(tid(page, 'workspace-switcher')).toContainText(name);
}

async function switchTo(page: Page, name: string) {
  await tid(page, 'workspace-switcher').click();
  await page.locator(`[data-testid="workspace-menu-item"][data-ws-name="${name}"]`).click();
  await expect(tid(page, 'workspace-switcher')).toContainText(name);
}

async function activeOtherThan(page: Page, previous: string): Promise<string> {
  await expect(tid(page, 'workspace-rail')).toHaveAttribute('data-workspace-ready', 'true');
  let id = '';
  await expect
    .poll(async () => (id = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId))
    .not.toMatch(new RegExp(`^(|${previous})$`));
  return id;
}

test.describe('Runway Affected host filter (VERM-228)', () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('filters by host and No affected host, keeps the Runway intact, and is remembered per workspace', async () => {
    const userDataDir = freshUserDataDir();
    app = await launchAppWithUserDataDir(userDataDir, PROJECT_FIELD_ENV);
    let page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;

    // TEST-1 and TEST-4 on host-a, TEST-3 on host-b, TEST-2 empty (Edit host
    // set, which must not count); INB's project has no Affected host field.
    await patch(page, 'TEST-1', 'affectedHost', 'host-a');
    await patch(page, 'TEST-2', 'affectedHost', null);
    await patch(page, 'TEST-2', 'editHost', 'host-c');
    await patch(page, 'TEST-3', 'affectedHost', 'host-b');
    await patch(page, 'TEST-4', 'affectedHost', 'host-a');
    await page.evaluate(() => window.vermilian.debugSetProjectField!('INB', 'Affected host', null));
    await seed(page, first, [
      { section: 'This week' },
      { issue: 'yt:TEST-1' },
      { issue: 'yt:TEST-2' },
      { note: 'Check the backups first.' },
      { issue: 'yt:TEST-3' },
      { section: 'Later' },
      { issue: 'yt:INB-1' },
      { issue: 'yt:TEST-4' },
    ]);
    const firstStored = await stored(page, first);
    const patchesBefore = await patchCount(page);

    await openRunway(page);
    await expect(rows(page)).toHaveCount(8);
    await expect(row(page, 'yt:TEST-4').getByTestId('runway-affected-host')).toHaveText('host-a');
    const allIds = await shownIds(page);
    const allNumbers = await numbers(page);
    await expect(tid(page, 'runway-host-filter-label')).toHaveText('All hosts');

    // The options are the pinned field's values on the projects: TEST's own
    // (host-a, host-b, archived retired-vm) — never Edit host's host-c.
    await openFilter(page);
    await expect(option(page, 'host-a')).toBeVisible();
    await expect(option(page, 'host-b')).toBeVisible();
    await expect(option(page, 'retired-vm')).toBeVisible();
    await expect(tid(page, 'runway-host-filter-all')).toBeChecked();
    await expect(tid(page, 'runway-host-filter-none')).toBeVisible();
    // Search.
    await tid(page, 'runway-host-filter-search').fill('B');
    await expect(option(page, 'host-b')).toBeVisible();
    await expect(option(page, 'host-a')).toHaveCount(0);
    await expect(tid(page, 'runway-host-filter-none')).toHaveCount(0);
    await tid(page, 'runway-host-filter-search').fill('');

    // One host: its tickets only, every heading and note kept, numbers and order unchanged.
    await option(page, 'host-a').check();
    await expect(tid(page, 'runway-host-filter-label')).toHaveText('host-a');
    await expect.poll(() => shownIds(page)).toEqual(allIds.filter((id) => !['yt:TEST-2', 'yt:TEST-3', 'yt:INB-1'].includes(id)));
    expect(await numbers(page)).toEqual({ 'yt:TEST-1': allNumbers['yt:TEST-1'], 'yt:TEST-4': allNumbers['yt:TEST-4'] });
    await expect(tid(page, 'runway-host-filter-count')).toHaveText('Showing 2 of 5 tickets');
    // INB-1 is unavailable: hidden, said so, and never taken for No affected host.
    await expect(tid(page, 'runway-host-filter-unknown')).toContainText('1 ticket is hidden because its Affected host is unavailable');
    // Reordering waits for All hosts; removing does not.
    await expect(row(page, 'yt:TEST-1').getByTestId('runway-move-down')).toBeDisabled();
    await expect(row(page, 'yt:TEST-1').getByTestId('runway-drag-handle')).toBeDisabled();
    await expect(row(page, 'yt:TEST-1').getByTestId('runway-number')).toBeDisabled();
    await expect(row(page, 'yt:TEST-1').getByTestId('runway-remove')).toBeEnabled();
    const heading = rows(page).and(page.locator('[data-row-kind="section"]')).last();
    await expect(heading.getByTestId('runway-move-up')).toBeDisabled();
    await expect(heading.getByTestId('runway-drag-handle')).toBeDisabled();

    // Several hosts.
    await option(page, 'host-b').check();
    await expect(tid(page, 'runway-host-filter-label')).toHaveText('host-a, host-b');
    await expect.poll(() => shownIds(page)).toEqual(allIds.filter((id) => !['yt:TEST-2', 'yt:INB-1'].includes(id)));

    // No affected host only: the empty ticket, not the unavailable one.
    await option(page, 'host-a').uncheck();
    await option(page, 'host-b').uncheck();
    await expect(tid(page, 'runway-host-filter-all')).toBeChecked();
    await tid(page, 'runway-host-filter-none').check();
    await expect(tid(page, 'runway-host-filter-label')).toHaveText('No affected host');
    await expect.poll(() => shownIds(page)).toEqual(allIds.filter((id) => !id.startsWith('yt:') || id === 'yt:TEST-2'));
    await expect(tid(page, 'runway-host-filter-unknown')).toBeVisible();

    // An empty result, and Reset filter.
    await tid(page, 'runway-host-filter-none').uncheck();
    await option(page, 'retired-vm').check();
    await closeFilter(page);
    await expect(tid(page, 'runway-host-filter-empty')).toContainText('No tickets on this Runway match the Affected host filter.');
    await tid(page, 'runway-host-filter-empty-reset').click();
    await expect(tid(page, 'runway-host-filter-label')).toHaveText('All hosts');
    await expect.poll(() => shownIds(page)).toEqual(allIds);
    expect(await numbers(page)).toEqual(allNumbers);
    await expect(row(page, 'yt:TEST-1').getByTestId('runway-move-down')).toBeEnabled();

    // Filtering wrote nothing to the tracker and nothing to the Runway.
    expect(await patchCount(page)).toBe(patchesBefore);
    expect(await stored(page, first)).toEqual(firstStored);

    // A field update moves a row out of the filter (edited in the detail
    // panel) and another into it (changed on the tracker, then Refresh).
    await openFilter(page);
    await option(page, 'host-a').check();
    await closeFilter(page);
    await expect.poll(() => shownIds(page)).toContain('yt:TEST-1');
    const shot = process.env.VERM228_SCREENSHOT_DIR;
    await page.screenshot({ path: shot ? `${shot}/runway-host-filter.png` : test.info().outputPath('runway-host-filter.png') });
    await row(page, 'yt:TEST-1').click();
    await expect(tid(page, 'task-detail-panel')).toContainText('TEST-1');
    const select = detailField(page, 'affectedHost').locator('[data-testid="detail-select"]');
    if ((await select.count()) === 0) await detailField(page, 'affectedHost').locator('[data-testid="detail-select-button"]').click();
    await select.selectOption('host-b');
    await tid(page, 'task-detail-panel').getByRole('button', { name: 'Close panel' }).click();
    await expect(row(page, 'yt:TEST-1')).toHaveCount(0);
    await patch(page, 'TEST-2', 'affectedHost', 'host-a');
    await tid(page, 'runway-refresh').click();
    await expect.poll(() => shownIds(page)).toEqual(allIds.filter((id) => !['yt:TEST-1', 'yt:TEST-3', 'yt:INB-1'].includes(id)));
    expect(await stored(page, first)).toEqual(firstStored);

    // Each workspace has its own selection.
    await newWorkspace(page, 'Second');
    const second = await activeOtherThan(page, first);
    await seed(page, second, [{ issue: 'yt:TEST-3' }, { issue: 'yt:TEST-5' }]);
    await patch(page, 'TEST-5', 'affectedHost', null);
    // Seeded through IPC behind the open view: read the Runway again.
    await page.reload();
    await expect(tid(page, 'workspace-rail')).toHaveAttribute('data-workspace-ready', 'true');
    await openRunway(page);
    await expect(rows(page)).toHaveCount(2);
    await expect(tid(page, 'runway-host-filter-label')).toHaveText('All hosts');
    await openFilter(page);
    await tid(page, 'runway-host-filter-none').check();
    await closeFilter(page);
    await expect.poll(() => shownIds(page)).toEqual(['yt:TEST-5']);

    await switchTo(page, 'Workspace');
    await waitForWorkspaceReady(page);
    await openRunway(page);
    await expect(tid(page, 'runway-host-filter-label')).toHaveText('host-a');
    await expect.poll(() => shownIds(page)).toEqual(allIds.filter((id) => !['yt:TEST-1', 'yt:TEST-3', 'yt:INB-1'].includes(id)));

    // And through a relaunch.
    await app.close();
    app = await launchAppWithUserDataDir(userDataDir, PROJECT_FIELD_ENV);
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    // The fake tracker lives in the app process: put its values back as they
    // were. The Runway and the filter selections are the app's own, from disk.
    for (const [issue, value] of [['TEST-1', 'host-b'], ['TEST-2', 'host-a'], ['TEST-3', 'host-b'], ['TEST-4', 'host-a'], ['TEST-5', null]] as const) {
      await patch(page, issue, 'affectedHost', value);
    }
    await page.evaluate(() => window.vermilian.debugSetProjectField!('INB', 'Affected host', null));
    await openRunway(page);
    await expect(tid(page, 'runway-host-filter-label')).toHaveText('host-a');
    // Its tickets may have been read before the values were put back.
    await tid(page, 'runway-refresh').click();
    await expect.poll(() => shownIds(page)).toEqual(allIds.filter((id) => !['yt:TEST-1', 'yt:TEST-3', 'yt:INB-1'].includes(id)));
    expect(await stored(page, first)).toEqual(firstStored);
    await switchTo(page, 'Second');
    await openRunway(page);
    await expect(tid(page, 'runway-host-filter-label')).toHaveText('No affected host');
    await expect.poll(() => shownIds(page)).toEqual(['yt:TEST-5']);
  });

  // A renamed *value* keeps its ID on the server; the fake derives IDs from
  // names, so that rule is covered by the unit tests (affectedHostFilter.test.ts).
  test('the selection survives a rename of the field, and a new field with its old name is not offered', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), PROJECT_FIELD_ENV);
    let page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const ws = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    await patch(page, 'TEST-1', 'affectedHost', 'host-a');
    await patch(page, 'TEST-3', 'affectedHost', 'host-b');
    await seed(page, ws, [{ issue: 'yt:TEST-1' }, { issue: 'yt:TEST-3' }]);
    await openRunway(page);
    await openFilter(page);
    await option(page, 'host-b').check();
    await closeFilter(page);
    await expect.poll(() => shownIds(page)).toEqual(['yt:TEST-3']);

    // The field is renamed on the server and another field takes its old name.
    await page.evaluate(() => window.vermilian.debugRenameField!('Affected host', 'Impacted host'));
    await page.evaluate(() => window.vermilian.debugAffectedHostDecoy!('host-z'));
    await page.reload();
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    await openRunway(page);
    await expect(tid(page, 'runway-host-filter-label')).toHaveText('host-b');
    await expect.poll(() => shownIds(page)).toEqual(['yt:TEST-3']);
    await openFilter(page);
    await expect(option(page, 'host-a')).toBeVisible();
    await expect(option(page, 'host-z')).toHaveCount(0);
  });
});
