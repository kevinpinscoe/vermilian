/**
 * First launch, before the default layout is saved (VERM-161).
 *
 * The main process answers workspace:getConfig with null until a save has been
 * stored. These tests hold the save and any read sent during it, so the order
 * of the answers is fixed and no timing is involved: the handlers behave as a
 * fresh profile does, and the test lets each answer through.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

interface Gates {
  reads: string[];
  saves: number;
  savedOk: boolean;
  refuse: number;
  releaseReads: () => void;
  releaseSave: () => void;
}
const G = '__verm161';

/** Puts the app back at its first launch, with the save and later reads held. */
async function holdFirstLaunch(app: ElectronApplication, page: Page, refuse = 0): Promise<void> {
  await page.waitForSelector('[data-testid="nav-all-tasks"]', { timeout: 15_000 });
  await app.evaluate(({ ipcMain, webContents }, { key, refuse: refusals }) => {
    type Handler = (...a: unknown[]) => Promise<unknown>;
    const handlers = (ipcMain as never as { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((r) => { open = r; });
      return { opened, open };
    };
    const reads = gate();
    const save = gate();
    const g = { reads: [] as string[], saves: 0, savedOk: false, refuse: refusals, releaseReads: reads.open, releaseSave: save.open };
    (globalThis as never as Record<string, unknown>)[key] = g;
    // Only the reloaded page is held. The page being left is still finishing its
    // own first launch, and its save's end reads the layout again: counted here,
    // that read took the one answer let through, and the reloaded page's first
    // read was then held for good, with an empty rail (VERM-268).
    let reloaded = false;
    webContents.getAllWebContents()[0].once('did-navigate', () => { reloaded = true; });
    const wrap = (name: string, fn: (next: Handler, a: unknown[]) => Promise<unknown>) => {
      const next = handlers.get(name)!;
      handlers.set(name, (...a: unknown[]) => (reloaded ? fn(next, a) : next(...a)));
    };
    wrap('workspace:getConfig', async (next, a) => {
      const answer = g.savedOk ? await next(...a) : null;
      const first = g.reads.length === 0;
      g.reads.push(answer === null ? 'null' : 'layout');
      if (!first && answer === null) await reads.opened;
      return answer;
    });
    wrap('workspace:getActive', async (next, a) => {
      const real = (await next(...a)) as Record<string, unknown>;
      return g.savedOk ? real : { ...real, workspaceId: '', workspaceName: '', backend: null };
    });
    wrap('workspace:saveConfig', async (next, a) => {
      g.saves += 1;
      await save.opened;
      if (g.refuse > 0) {
        g.refuse -= 1;
        return { ok: false, error: 'E2E: the layout was refused.' };
      }
      const r = await next(...a);
      g.savedOk = true;
      return r;
    });
  }, { key: G, refuse });
  // The read the page being left can send at any moment until it is gone.
  await page.evaluate(() => window.vermilian.getWorkspaceConfig());
  await page.reload();
}

const state = (app: ElectronApplication) =>
  app.evaluate((_e, key) => {
    const { reads, saves, savedOk } = (globalThis as never as Record<string, Gates>)[key];
    return { reads, saves, savedOk };
  }, G);
const release = (app: ElectronApplication, what: 'releaseReads' | 'releaseSave') =>
  app.evaluate((_e, [key, w]) => (globalThis as never as Record<string, Gates>)[key][w as 'releaseReads'](), [G, what]);

/** Types into the board search and marks the box, so a replaced one shows. */
async function typeInSearch(page: Page): Promise<void> {
  await tid(page, 'nav-all-tasks').click();
  await expect(tid(page, 'ws-issue-row')).not.toHaveCount(0, { timeout: 15_000 });
  await tid(page, 'board-search-input').evaluate((el) => { el.setAttribute('data-verm161', 'same'); });
  await tid(page, 'board-search-input').fill('test-5');
  // Counts every time the board leaves the page, however briefly.
  await page.evaluate(() => {
    const w = window as never as { __boardGone: number };
    w.__boardGone = 0;
    new MutationObserver(() => {
      if (!document.querySelector('[data-testid="board-search-input"]')) w.__boardGone += 1;
    }).observe(document.body, { childList: true, subtree: true });
  });
}
async function expectSearchKept(page: Page): Promise<void> {
  await expect(tid(page, 'board-search-input')).toHaveValue('test-5');
  await expect(tid(page, 'board-search-input')).toHaveAttribute('data-verm161', 'same');
  expect(await page.evaluate(() => (window as never as { __boardGone: number }).__boardGone)).toBe(0);
}

test('an empty layout read during the first save keeps the board and the typed search', async () => {
  const app = await launchAppWithUserDataDir(freshUserDataDir());
  try {
    const page = await app.firstWindow();
    await holdFirstLaunch(app, page);
    await typeInSearch(page);
    expect((await state(app)).saves).toBe(1);

    // The empty answer lands while the save is still pending.
    await release(app, 'releaseReads');
    // A read sent now is answered null as well; any read counts, then settle.
    await page.evaluate(() => window.vermilian.getWorkspaceConfig());
    await page.evaluate(() => new Promise<void>((r) => { requestAnimationFrame(() => requestAnimationFrame(() => r())); }));
    await expectSearchKept(page);

    await release(app, 'releaseSave');
    await expect.poll(async () => (await state(app)).reads.at(-1)).toBe('layout');
    await expect(tid(page, 'workspace-switcher')).toContainText('Workspace');
    await expectSearchKept(page);
    await expect(tid(page, 'ws-issue-row')).toHaveCount(1);
    // The default layout is saved once, not once per empty answer.
    expect((await state(app)).saves).toBe(1);
  } finally {
    await app.close();
  }
});

test('a refused first save keeps the layout, says so, and Retry stores it', async () => {
  const app = await launchAppWithUserDataDir(freshUserDataDir());
  try {
    const page = await app.firstWindow();
    await holdFirstLaunch(app, page, 1);
    await typeInSearch(page);
    await release(app, 'releaseReads');
    await release(app, 'releaseSave');

    await expect(page.getByText('E2E: the layout was refused.')).toBeVisible();
    await expect(tid(page, 'unsaved-layout')).toBeVisible();
    await expectSearchKept(page);
    // One save: the refusal is not retried behind the user's back.
    expect(await state(app)).toMatchObject({ saves: 1, savedOk: false });

    await tid(page, 'unsaved-layout-retry').click();
    await expect(tid(page, 'unsaved-layout')).toHaveCount(0);
    await expect.poll(async () => (await state(app)).reads.at(-1)).toBe('layout');
    await expectSearchKept(page);
    expect(await state(app)).toMatchObject({ saves: 2, savedOk: true });
  } finally {
    await app.close();
  }
});

test('the first active-workspace answer keeps a ticket already open', async () => {
  const app = await launchAppWithUserDataDir(freshUserDataDir());
  try {
    const page = await app.firstWindow();
    await holdFirstLaunch(app, page);
    await tid(page, 'nav-all-tasks').click();
    await tid(page, 'ws-issue-row').first().click({ timeout: 15_000 });
    await expect(tid(page, 'task-detail-panel')).toBeVisible();
    await release(app, 'releaseReads');
    await release(app, 'releaseSave');
    // The backend label shows once the active workspace is known.
    await expect(page.locator('[data-backend-kind]')).toBeVisible();
    await expect(tid(page, 'task-detail-panel')).toBeVisible();
  } finally {
    await app.close();
  }
});

test('the first active-workspace answer keeps a project already chosen', async () => {
  const app = await launchAppWithUserDataDir(freshUserDataDir());
  try {
    const page = await app.firstWindow();
    await holdFirstLaunch(app, page);
    await tid(page, 'nav-project').first().click({ timeout: 15_000 });
    const current = page.locator('[data-testid="nav-project"][aria-current="true"]');
    await expect(current).toHaveCount(1);
    await release(app, 'releaseReads');
    await release(app, 'releaseSave');
    await expect(page.locator('[data-backend-kind]')).toBeVisible();
    await expect(current).toHaveCount(1);
    await expect(tid(page, 'board-title')).toBeVisible();
  } finally {
    await app.close();
  }
});
