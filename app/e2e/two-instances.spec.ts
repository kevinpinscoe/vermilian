/**
 * Two computers saving configuration to one YouTrack (VERM-151): a save made
 * from stale data must not revert what the other computer changed.
 *
 * Not covered, because it cannot be prevented: an article write that lands
 * between another write's last check and its write. YouTrack's updates are
 * unconditional.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { launchAgainstServer } from './helpers/launch';
import { GENERATION, startSharedYouTrack, WS1, WS2, type SharedYouTrack } from './helpers/sharedYouTrack';
import { defaultBoardConfig } from '../src/shared/boardConfig';

test.describe('Two instances, one server', () => {
  let server: SharedYouTrack;
  let apps: ElectronApplication[] = [];
  let a: Page;
  let b: Page;

  test.beforeEach(async () => {
    server = await startSharedYouTrack();
    apps = [await launchAgainstServer(server.url, GENERATION), await launchAgainstServer(server.url, GENERATION)];
    [a, b] = await Promise.all(apps.map(async (app) => {
      const page = await app.firstWindow();
      await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 20_000 });
      await expect(page.locator('nav').getByText('Alpha', { exact: true })).toBeVisible({ timeout: 20_000 });
      return page;
    }));
  });
  test.afterEach(async () => {
    for (const app of apps) await app.close();
    await server.close();
  });

  const projects = (w: string) => server.doc(w).folders[0].projectIds as string[];
  const addProject = (page: Page, w: string, project: string) => page.evaluate(async ([ws, pid]) => {
    const base = (await window.vermilian.getWorkspaceConfig())!;
    const config = structuredClone(base);
    config.workspaces.find((x) => x.id === ws)!.folders[0].projectIds.push(pid);
    return window.vermilian.saveWorkspaceConfig(config, base);
  }, [w, project] as const);

  test('a later save from a stale list keeps the project added elsewhere', async () => {
    const stale = (await b.evaluate(() => window.vermilian.getWorkspaceConfig()))!;
    expect(await addProject(a, WS1, '0-3')).toEqual({ ok: true });
    const edited = structuredClone(stale);
    edited.workspaces[1].name = 'Two renamed';
    expect(await b.evaluate(([c, f]) => window.vermilian.saveWorkspaceConfig(c, f), [edited, stale] as const)).toEqual({ ok: true });
    expect(projects(WS1)).toEqual(['0-1', '0-3']);
    expect(server.doc(WS2).name).toBe('Two renamed');
  });

  test("the rail's own stale list does not undo it either", async () => {
    expect(await addProject(a, WS1, '0-3')).toEqual({ ok: true });
    await b.getByTestId('folder-name').first().dblclick();
    await b.getByTestId('folder-rename-input').fill('Renamed folder');
    await b.getByTestId('folder-rename-input').press('Enter');
    await expect.poll(() => server.doc(WS1).folders[0].name).toBe('Renamed folder');
    expect(projects(WS1)).toEqual(['0-1', '0-3']);
  });

  test('both additions to one folder survive', async () => {
    const stale = (await b.evaluate(() => window.vermilian.getWorkspaceConfig()))!;
    expect(await addProject(a, WS1, '0-3')).toEqual({ ok: true });
    const edited = structuredClone(stale);
    edited.workspaces[0].folders[0].projectIds.push('0-9');
    expect(await b.evaluate(([c, f]) => window.vermilian.saveWorkspaceConfig(c, f), [edited, stale] as const)).toEqual({ ok: true });
    expect([...projects(WS1)].sort()).toEqual(['0-1', '0-3', '0-9']);
  });

  test('the same name changed on both is reported and not saved', async () => {
    const stale = (await b.evaluate(() => window.vermilian.getWorkspaceConfig()))!;
    const rename = (name: string) => { const c = structuredClone(stale); c.workspaces[0].name = name; return c; };
    expect(await a.evaluate(([c, f]) => window.vermilian.saveWorkspaceConfig(c, f), [rename('From A'), stale] as const)).toEqual({ ok: true });
    const r = await b.evaluate(([c, f]) => window.vermilian.saveWorkspaceConfig(c, f), [rename('From B'), stale] as const);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('another computer');
    expect(server.doc(WS1).name).toBe('From A');
  });

  test('stale board settings keep what the other computer changed', async () => {
    const base = defaultBoardConfig('0-1');
    const colors = { status: { Open: '#00aa00' } };
    expect(await a.evaluate(([c, f]) => window.vermilian.saveBoardConfig(c, f), [{ ...base, colors }, base] as const)).toEqual({ ok: true });
    expect(await b.evaluate(([c, f]) => window.vermilian.saveBoardConfig(c, f), [{ ...base, activeViewId: 'kanban' }, base] as const)).toEqual({ ok: true });
    expect(server.doc(WS1).boards['0-1']).toMatchObject({ colors, activeViewId: 'kanban' });
  });

  test('an overlapping save that the last look sees is merged', async () => {
    // Hold B's re-read of the article until A's change has landed.
    let release = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    let held = false;
    const id = server.articleId(WS1);
    server.hooks.push(async (r) => {
      if (!held && r.method === 'GET' && r.path === `/api/articles/${id}`) { held = true; await gate; }
    });
    const base = defaultBoardConfig('0-1');
    const saving = b.evaluate(([c, f]) => window.vermilian.saveBoardConfig(c, f), [{ ...base, activeViewId: 'kanban' }, base] as const);
    await expect.poll(() => held).toBe(true);
    expect(await addProject(a, WS1, '0-3')).toEqual({ ok: true });
    release();
    expect(await saving).toEqual({ ok: true });
    expect(projects(WS1)).toEqual(['0-1', '0-3']);
    expect(server.doc(WS1).boards['0-1'].activeViewId).toBe('kanban');
  });

  test('two quick changes on one computer do not conflict with each other', async () => {
    const rename = async (name: string) => {
      await b.getByTestId('folder-name').first().dblclick();
      await b.getByTestId('folder-rename-input').fill(name);
      await b.getByTestId('folder-rename-input').press('Enter');
    };
    // Every article read is slow, so the second change starts before the first is saved.
    server.hooks.push(async (r) => { if (r.path.startsWith('/api/articles/')) await new Promise((x) => setTimeout(x, 400)); });
    await rename('First');
    await expect(b.getByTestId('folder-name').first()).toHaveText('First');
    await rename('Second');
    await expect.poll(() => server.doc(WS1).folders[0].name, { timeout: 15_000 }).toBe('Second');
    await expect(b.getByTestId('folder-name').first()).toHaveText('Second');
  });

  test('a save without its base is refused', async () => {
    const r = await b.evaluate(async () => {
      const c = (await window.vermilian.getWorkspaceConfig())!;
      c.workspaces[0].name = 'X';
      return window.vermilian.saveWorkspaceConfig(c, null);
    });
    expect(r.ok).toBe(false);
    expect(server.writes).toEqual([]);
  });

  test('a board change made while the window is offline is not held and sent later', async () => {
    await b.locator('nav').getByText('Alpha', { exact: true }).click();
    const tab = b.getByText('Kanban', { exact: true }).first();
    await tab.waitFor();
    await b.waitForTimeout(1500); // any save made by opening the board
    server.writes.length = 0;
    // Only the renderer is offline; the main process decides whether a save
    // works. A held save would show as no write now and one on reconnection.
    await apps[1].context().setOffline(true);
    await tab.click();
    await expect.poll(() => server.writes.length).toBe(1);
    await apps[1].context().setOffline(false);
    await b.waitForTimeout(2500);
    expect(server.writes.length).toBe(1);
  });
});
