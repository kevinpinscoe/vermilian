/**
 * Shared project membership (VERM-134), through the packaged app against a
 * fake YouTrack over HTTP that outlives each app instance, so a restart reads
 * what the previous instance wrote.
 *
 * Covered: turning it on in Settings raises the storage marker to schema 2 and
 * rewrites no workspace; adding a project to a second workspace keeps it in the
 * first; the membership survives a restart; removing it from one workspace
 * keeps it in the other; each workspace keeps its own board settings for the
 * shared project; Runway data is untouched. That older clients refuse to write
 * under the schema-2 marker is shown by the unit tests, which run the marker
 * code exactly as shipped from v1.3.0 to v1.9.0.
 *
 * Fictional values only.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAgainstServer } from './helpers/launch';
import { GENERATION, startSharedYouTrack, WS1, WS2, type SharedYouTrack } from './helpers/sharedYouTrack';
import { defaultBoardConfig } from '../src/shared/boardConfig';

const projects = (server: SharedYouTrack, w: string) => (server.doc(w).folders as Array<{ projectIds: string[] }>).flatMap((f) => f.projectIds);

async function ready(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 20_000 });
  return page;
}

async function switchTo(page: Page, name: string) {
  const switcher = page.locator('[data-testid="workspace-switcher"]');
  await switcher.click();
  await page.locator(`[data-testid="workspace-menu-item"][data-ws-name="${name}"]`).click();
  await expect(switcher).toContainText(name);
}

const rail = (page: Page) => page.locator('nav');

test.describe('Shared project membership', () => {
  let server: SharedYouTrack;
  let app: ElectronApplication | undefined;

  test.beforeEach(async () => {
    server = await startSharedYouTrack();
  });
  test.afterEach(async () => {
    await app?.close();
    app = undefined;
    await server.close();
  });

  test('a project added to a second workspace stays in the first, survives a restart, and leaves one workspace only', async () => {
    const dir = freshUserDataDir();
    app = await launchAgainstServer(server.url, GENERATION, dir);
    let page = await ready(app);
    await expect(rail(page).getByText('Alpha', { exact: true })).toBeVisible({ timeout: 20_000 });

    // Runway data in this computer's own store, per workspace, set before
    // anything changes. (YouTrack Runway fields live on the ticket itself.)
    const why = (w: string) => ({ workspaceId: w, issueId: 'jira:DEMO-1', patch: { whyNow: `kept in ${w}` } });
    for (const w of [WS1, WS2]) expect((await page.evaluate((a) => window.vermilian.runwayUpdate(a), why(w))).ok).toBe(true);

    // Off by default: the rail offers a move.
    expect(server.marker().schema).toBe(1);
    const before = { [WS1]: server.updated(WS1), [WS2]: server.updated(WS2) };

    // While it is off, Add projects offers a move and points to the setting.
    await switchTo(page, 'Two');
    await page.locator('[data-testid="add-projects-btn"]').click();
    await page.locator('[data-testid="add-projects-row"][data-project-key="ALP"] input[type="checkbox"]').check();
    await expect(page.getByTestId('add-projects-move-notice')).toBeVisible();
    await expect(page.getByTestId('add-projects-shared-hint')).toContainText('Settings → Workspace storage');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.locator('#add-projects-modal')).toHaveCount(0);
    expect(server.writes).toEqual([]);
    await switchTo(page, 'One');

    // Turn it on in Settings, with confirmation.
    await page.locator('[data-testid="topbar-settings-btn"]').click();
    const section = page.getByTestId('storage-section');
    await expect(section.getByTestId('shared-membership-state')).toContainText('off');
    await section.getByTestId('shared-membership-on-btn').click();
    await page.getByTestId('storage-confirm-btn').click();
    await expect(section.getByTestId('storage-outcome')).toContainText('Shared project membership is on');
    await expect(section.getByTestId('shared-membership-state')).toContainText('on:');
    expect(server.marker()).toMatchObject({ schema: 2, state: 'active', generation: GENERATION, sequence: 2 });
    // No workspace was rewritten, and nothing but the marker was written.
    expect({ [WS1]: server.updated(WS1), [WS2]: server.updated(WS2) }).toEqual(before);
    expect(server.writes).toEqual(['_vermilian-storage-activation']);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    // Add Alpha (0-1, in "One") to "Two" through Add projects.
    await switchTo(page, 'Two');
    await page.locator('[data-testid="add-projects-btn"]').click();
    await expect(page.getByTestId('add-projects-intro')).toContainText('A project can be in several workspaces');
    const alpha = page.locator('[data-testid="add-projects-row"][data-project-key="ALP"]');
    await expect(alpha.getByTestId('add-projects-origin')).toHaveText('in “One”');
    await alpha.locator('input[type="checkbox"]').check();
    await expect(page.getByTestId('add-projects-move-notice')).toHaveCount(0);
    await page.getByTestId('add-projects-save').click();
    await expect(page.locator('#add-projects-modal')).toHaveCount(0);
    await expect.poll(() => projects(server, WS2)).toEqual(['0-2', '0-1']);
    expect(projects(server, WS1)).toEqual(['0-1']);
    await expect(rail(page).getByText('Alpha', { exact: true })).toBeVisible();

    // Each workspace keeps its own board settings for the shared project.
    const base = defaultBoardConfig('0-1');
    const save = (w: string, color: string) =>
      page.evaluate(([c, f, ws]) => window.vermilian.saveBoardConfig(c, f, ws), [{ ...base, colors: { status: { Open: color } } }, base, w] as const);
    expect(await save(WS1, '#00aa00')).toEqual({ ok: true });
    expect(await save(WS2, '#0000aa')).toEqual({ ok: true });
    expect(server.doc(WS1).boards['0-1'].colors.status.Open).toBe('#00aa00');
    expect(server.doc(WS2).boards['0-1'].colors.status.Open).toBe('#0000aa');
    const read = (w: string) => page.evaluate(([p, ws]) => window.vermilian.getBoardConfig(p, ws), ['0-1', w] as const);
    expect((await read(WS1)).colors.status?.Open).toBe('#00aa00');
    expect((await read(WS2)).colors.status?.Open).toBe('#0000aa');

    // Restart on the same profile.
    await app.close();
    app = await launchAgainstServer(server.url, GENERATION, dir);
    page = await ready(app);
    await expect(page.locator('[data-testid="workspace-switcher"]')).toContainText('Two', { timeout: 20_000 });
    await expect(rail(page).getByText('Alpha', { exact: true })).toBeVisible({ timeout: 20_000 });
    await switchTo(page, 'One');
    await expect(rail(page).getByText('Alpha', { exact: true })).toBeVisible();
    expect(projects(server, WS1)).toEqual(['0-1']);
    expect(projects(server, WS2)).toEqual(['0-2', '0-1']);
    for (const w of [WS1, WS2]) {
      const r = await page.evaluate((a) => window.vermilian.runwayGet(a), { workspaceId: w, issueId: 'jira:DEMO-1' });
      expect(r).toMatchObject({ ok: true, entry: { whyNow: `kept in ${w}` } });
    }

    // Remove Alpha from "One" only, from the rail's menu.
    await rail(page).getByText('Alpha', { exact: true }).click({ button: 'right' });
    const toggles = page.getByTestId('project-workspace-toggle');
    await expect(toggles).toHaveCount(2);
    await expect(toggles.and(page.locator('[data-ws-name="One"]'))).toHaveAttribute('aria-checked', 'true');
    await expect(toggles.and(page.locator('[data-ws-name="Two"]'))).toHaveAttribute('aria-checked', 'true');
    await toggles.and(page.locator('[data-ws-name="One"]')).click();
    await expect.poll(() => projects(server, WS1)).toEqual([]);
    expect(projects(server, WS2)).toEqual(['0-2', '0-1']);
    // Its board settings in "Two" are untouched.
    expect(server.doc(WS2).boards['0-1'].colors.status.Open).toBe('#0000aa');
    await expect(rail(page).getByText('Alpha', { exact: true })).toHaveCount(0);
    await switchTo(page, 'Two');
    await expect(rail(page).getByText('Alpha', { exact: true })).toBeVisible();

    // Its last workspace cannot be taken away from the menu.
    await rail(page).getByText('Alpha', { exact: true }).click({ button: 'right' });
    await expect(page.getByTestId('project-workspace-toggle').and(page.locator('[data-ws-name="Two"]'))).toBeDisabled();
  });

  test('with shared membership on, a write made from a layout without it is not lost and nothing moves by accident', async () => {
    app = await launchAgainstServer(server.url, GENERATION);
    const page = await ready(app);
    expect((await page.evaluate(() => window.vermilian.enableSharedMembership({ confirmed: true }))).ok).toBe(true);
    // A rail save that adds 0-1 to Two directly, as the picker does.
    const r = await page.evaluate(async ([ws]) => {
      const base = (await window.vermilian.getWorkspaceConfig())!;
      const config = structuredClone(base);
      config.workspaces.find((x) => x.id === ws)!.folders[0].projectIds.push('0-1');
      return window.vermilian.saveWorkspaceConfig(config, base);
    }, [WS2] as const);
    expect(r).toEqual({ ok: true });
    expect(projects(server, WS1)).toEqual(['0-1']);
    expect(projects(server, WS2)).toEqual(['0-2', '0-1']);
    // Turning it off is refused while 0-1 is shared, and changes nothing.
    const off = await page.evaluate(() => window.vermilian.disableSharedMembership({ confirmed: true }));
    expect(off).toMatchObject({ ok: false, reason: 'shared-projects' });
    expect(server.marker().schema).toBe(2);
  });

  test('without shared membership, adding a project already in another workspace is still refused by the save', async () => {
    app = await launchAgainstServer(server.url, GENERATION);
    const page = await ready(app);
    const r = await page.evaluate(async ([ws]) => {
      const base = (await window.vermilian.getWorkspaceConfig())!;
      const config = structuredClone(base);
      config.workspaces.find((x) => x.id === ws)!.folders[0].projectIds.push('0-1');
      return window.vermilian.saveWorkspaceConfig(config, base);
    }, [WS2] as const);
    expect(r.ok).toBe(false);
    expect(projects(server, WS2)).toEqual(['0-2']);
  });
});
