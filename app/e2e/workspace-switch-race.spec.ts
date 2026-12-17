/**
 * Quick workspace switches (VERM-160): the last choice wins, and the rail, the
 * renderer's active context and the stored choice agree.
 *
 * workspace:setActive is wrapped in the main process so a chosen workspace's
 * call can be held, refused or made to throw. `started` and `done` record the
 * order of the calls, so nothing depends on timing.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

// Fictional values only (ADR-0011 §10).
const doc = (id: string, name: string, order: number): WorkspaceDocument => ({
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: id,
  name,
  order,
  // A different server per workspace, so workspace-backend shows the context in use,
  // each with its own reference: one credential is never bound to several servers (VERM-233 review).
  backend: { kind: 'youtrack', serverUrl: `http://${id}.local`, credentialRef: `youtrack-${id}` },
  ai: { credentialRef: null },
  folders: [{ id: `folder-${order}`, name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
  boards: {},
  dismissals: {},
});
const A = 'ws-race-a';
const B = 'ws-race-b';
const C = 'ws-race-c';
const NAMES: Record<string, string> = { [A]: 'Race Alpha', [B]: 'Race Bravo', [C]: 'Race Charlie' };

let app: ElectronApplication;
let page: Page;
let userDataDir: string;
const tid = (id: string) => page.locator(`[data-testid="${id}"]`);

interface Race {
  started: string[];
  done: string[];
  held: string[];
  fail: Record<string, 'refuse' | 'throw'>;
  open: Record<string, () => void>;
}
const G = '__verm160';

/** `held`: the first call for each waits for release(). `fail`: its calls fail, writing nothing. */
async function control(held: string[], fail: Race['fail'] = {}) {
  await app.evaluate(({ ipcMain }, o) => {
    type Handler = (...a: unknown[]) => Promise<unknown>;
    const handlers = (ipcMain as never as { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
    const next = handlers.get('workspace:setActive')!;
    const race: Race = { started: [], done: [], held: o.held, fail: o.fail, open: {} };
    (globalThis as never as Record<string, unknown>)[o.key] = race;
    handlers.set('workspace:setActive', async (...a: unknown[]) => {
      const id = a[1] as string;
      race.started.push(id);
      if (race.held.includes(id)) {
        race.held = race.held.filter((h) => h !== id);
        await new Promise<void>((r) => { race.open[id] = r; });
      }
      try {
        if (race.fail[id] === 'throw') throw new Error('E2E: the switch threw.');
        if (race.fail[id] === 'refuse') return { ok: false, message: 'E2E: the switch was refused.' };
        return await next(...a);
      } finally {
        race.done.push(id);
      }
    });
  }, { key: G, held, fail });
}
const calls = (list: 'started' | 'done') =>
  app.evaluate((_e, o) => (globalThis as never as Record<string, Race>)[o.key][o.list], { key: G, list });
const release = (id: string) =>
  app.evaluate((_e, o) => (globalThis as never as Record<string, Race>)[o.key].open[o.id](), { key: G, id });

async function choose(id: string) {
  await tid('workspace-switcher').click();
  await page.locator(`[data-testid="workspace-menu-item"][data-ws-name="${NAMES[id]}"]`).click();
}

const storedId = () => {
  try {
    const raw = fs.readFileSync(path.join(userDataDir, 'active-workspace.json'), 'utf8');
    return (JSON.parse(raw) as { activeWorkspaceId: string }).activeWorkspaceId;
  } catch {
    return '';
  }
};

/** The rail, the renderer's context, the main process and the file all say `id`. */
async function expectActive(id: string) {
  await expect(tid('workspace-switcher')).toContainText(NAMES[id]);
  await expect(tid('workspace-backend')).toHaveText(`YouTrack · ${id}.local`);
  await expect.poll(storedId).toBe(id);
  expect((await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId).toBe(id);
}

test.beforeEach(async () => {
  userDataDir = freshUserDataDir();
  app = await launchAppWithUserDataDir(userDataDir, { VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace' });
  page = await app.firstWindow();
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
  for (const [i, id] of [A, B, C].entries()) {
    const r = await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), doc(id, NAMES[id], i));
    expect(r.ok).toBe(true);
  }
  // Stored, so the start-up answer is settled and nothing re-checks it.
  expect((await page.evaluate((id) => window.vermilian.setActiveWorkspace(id), A)).ok).toBe(true);
  await page.reload();
  await expect(tid('workspace-switcher')).toContainText(NAMES[A], { timeout: 15_000 });
  await expectActive(A);
});
test.afterEach(async () => {
  // A running timer blocks close() through quit protection.
  await page.evaluate(() => window.vermilian.timerSetQuitProtection(false));
  await app.close();
});

test('A to B to A while B is held ends on A', async () => {
  await control([B]);
  await choose(B);
  await expect.poll(() => calls('started')).toEqual([B]);
  await choose(A);
  await release(B);
  await expect.poll(() => calls('done')).toEqual([B, A]);
  await expectActive(A);
});

test('B then C while B is held ends on C', async () => {
  await control([B]);
  await choose(B);
  await expect.poll(() => calls('started')).toEqual([B]);
  await choose(C);
  // A call for C sent before B has answered would be done by now.
  await page.waitForTimeout(500);
  await release(B);
  await expect.poll(() => calls('done')).toEqual([B, C]);
  await expectActive(C);
});

test('only the newest of several waiting choices is sent', async () => {
  await control([B]);
  await choose(B);
  await expect.poll(() => calls('started')).toEqual([B]);
  await choose(C);
  await choose(A);
  await choose(C);
  await release(B);
  await expect.poll(() => calls('done')).toEqual([B, C]);
  await expectActive(C);
});

test('a refused switch shows its message and changes nothing', async () => {
  await control([], { [B]: 'refuse' });
  await choose(B);
  await expect(page.getByText('Could not switch workspace: E2E: the switch was refused.')).toBeVisible();
  await expectActive(A);
});

test('a switch that throws shows a message, and the next one works', async () => {
  await control([], { [B]: 'throw' });
  await choose(B);
  await expect(page.getByText(/Could not switch workspace: .*E2E: the switch threw\./)).toBeVisible();
  await expectActive(A);
  await choose(C);
  await expectActive(C);
});

test('B fails with A chosen again: the message is shown and A stays', async () => {
  await control([B], { [B]: 'refuse' });
  await choose(B);
  await expect.poll(() => calls('started')).toEqual([B]);
  await choose(A);
  await release(B);
  await expect(page.getByText('Could not switch workspace: E2E: the switch was refused.')).toBeVisible();
  await expect.poll(() => calls('done')).toEqual([B, A]);
  await expectActive(A);
});

test('B lands and the newer choice fails: the message is shown and B is in use', async () => {
  await control([B], { [C]: 'refuse' });
  await choose(B);
  await expect.poll(() => calls('started')).toEqual([B]);
  await choose(C);
  await release(B);
  await expect(page.getByText('Could not switch workspace: E2E: the switch was refused.')).toBeVisible();
  await expect.poll(() => calls('done')).toEqual([B, C]);
  await expectActive(B);
});

test('with a timer running, a choice during a switch still asks; Cancel changes nothing', async () => {
  await tid('nav-project').first().click();
  await page.waitForSelector('[data-testid="task-row"]', { timeout: 15_000 });
  await control([B]);
  await choose(B);
  await expect.poll(() => calls('started')).toEqual([B]);

  await tid('task-row').first().hover();
  await tid('row-start-timer').first().click();
  // The focus overlay covers the rail during work; a break uncovers it.
  await tid('focus-skip-break-btn').click();
  await expect(tid('break-banner')).toBeVisible();

  await choose(C);
  await expect(tid('workspace-switch-dialog')).toContainText(NAMES[C]);
  await tid('workspace-switch-cancel').click();
  await expect(tid('workspace-switch-dialog')).toHaveCount(0);

  await release(B);
  await expect.poll(() => calls('done')).toEqual([B]);
  await expectActive(B);
  await expect(tid('break-banner')).toBeVisible();
});
