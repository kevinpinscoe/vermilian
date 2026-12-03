/**
 * The Refresh buttons (VERM-163): All tasks, the YouTrack detail panel, the
 * Jira board and the Jira detail panel. Each test changes the fake tracker
 * behind the app, proves the view still shows the old state, then refreshes.
 * Failures are made by replacing one IPC handler in the main process.
 *
 * Synthetic keys, names and hosts only.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';
import type { FakeJiraChange } from '../src/main/api/fakeJira';

const YT: WorkspaceDocument = {
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: 'ws-e2eyt163',
  name: 'Refresh YT',
  order: 0,
  backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
  ai: { credentialRef: null },
  folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
  boards: {},
  dismissals: {},
};
const JIRA: WorkspaceDocument = {
  ...YT,
  workspaceId: 'ws-e2ejr163',
  name: 'Refresh Jira',
  order: 1,
  backend: { kind: 'jira', siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '', credentialRef: 'jira-1' },
  folders: [{ id: 'folder-j', name: 'Projects', order: 0, parentId: null, projectIds: ['DEMO'] }],
};

let app: ElectronApplication;
let page: Page;

const tid = (id: string) => page.locator(`[data-testid="${id}"]`);
const row = (key: string) => page.locator(`[data-testid="ws-issue-row"][data-issue-id="${key}"]`);
const card = (key: string) => page.locator(`[data-testid="jira-card"][data-issue-key="${key}"]`);

/** Edits an issue in the fake YouTrack without telling the renderer. */
const editYouTrack = (issueId: string, field: string, value: string) =>
  page.evaluate((a) => window.vermilian.patchIssue(a), { issueId, field, value });
const changeJira = async (c: FakeJiraChange) =>
  expect(await page.evaluate((x) => window.vermilian.debugJiraChange!(x), c)).toBe(true);

type Handlers = Map<string, (...a: unknown[]) => unknown>;
/** Makes one channel fail: throwing, or answering `answer`. 'hold' never answers. */
async function breakChannel(channel: string, answer: Record<string, unknown> | 'throw' | 'hold') {
  await app.evaluate(({ ipcMain }, a) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Handlers })._invokeHandlers;
    const g = globalThis as unknown as { __saved?: Handlers };
    g.__saved ??= new Map();
    const original = handlers.get(a.channel);
    if (!original) throw new Error(`no handler for ${a.channel}`);
    if (!g.__saved.has(a.channel)) g.__saved.set(a.channel, original);
    handlers.set(a.channel, async () => {
      if (a.answer === 'hold') return new Promise(() => undefined);
      if (a.answer === 'throw') throw new Error('Synthetic read failure');
      return a.answer;
    });
  }, { channel, answer });
}
async function mendChannel(channel: string) {
  await app.evaluate(({ ipcMain }, c) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Handlers })._invokeHandlers;
    handlers.set(c, (globalThis as unknown as { __saved: Handlers }).__saved.get(c)!);
  }, channel);
}
const FAILED = { ok: false, reason: 'network', message: 'Synthetic Jira failure' };

async function openWorkspace(name: string) {
  await tid('workspace-switcher').click();
  await page.locator('[data-testid="workspace-menu-item"]').filter({ hasText: name }).click();
}

test.beforeEach(async () => {
  app = await launchAppWithUserDataDir(freshUserDataDir(), { VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace' });
  page = await app.firstWindow();
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
  for (const doc of [YT, JIRA]) {
    const r = await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), doc);
    expect(r.ok).toBe(true);
  }
  await page.reload();
  await expect(tid('workspace-switcher')).toContainText('Refresh YT', { timeout: 15_000 });
});
test.afterEach(async () => { await app.close(); });

test.describe('All tasks (YouTrack)', () => {
  test.beforeEach(async () => {
    await openWorkspace('Refresh YT');
    await tid('nav-all-tasks').click();
    await expect(row('TEST-1')).toBeVisible();
  });

  test('re-reads the issues and keeps the search', async () => {
    const search = tid('workspace-board').getByPlaceholder(/Search/);
    await editYouTrack('TEST-1', 'summary', 'Renamed behind the app');
    await search.fill('TEST-1');
    await expect(row('TEST-1')).not.toContainText('Renamed behind the app');
    await tid('ws-refresh').click();
    await expect(row('TEST-1')).toContainText('Renamed behind the app');
    await expect(search).toHaveValue('TEST-1');
    await expect(row('TEST-2')).toHaveCount(0);
  });

  test('re-reads the list with closed issues shown, and the other list when it is next shown', async () => {
    await page.getByRole('button', { name: 'Show closed' }).click();
    await expect(tid('ws-issue-count')).toContainText('issues');
    await expect(row('TEST-1')).toBeVisible();
    await editYouTrack('TEST-1', 'summary', 'Renamed behind the app');
    await tid('ws-refresh').click();
    await expect(row('TEST-1')).toContainText('Renamed behind the app');
    await page.getByRole('button', { name: 'Hide closed' }).click();
    await expect(row('TEST-1')).toContainText('Renamed behind the app');
  });

  test('re-reads a Runway ticket from outside the projects', async () => {
    const r = await page.evaluate((ws) => window.vermilian.runwayItemsAddIssue({ workspaceId: ws, issueId: 'yt:TST2-1' }), YT.workspaceId);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    await page.reload();
    await tid('nav-all-tasks').click();
    await expect(row('TST2-1')).toBeVisible();
    await editYouTrack('TST2-1', 'summary', 'Renamed Runway ticket');
    await expect(row('TST2-1')).not.toContainText('Renamed Runway ticket');
    await tid('ws-refresh').click();
    await expect(row('TST2-1')).toContainText('Renamed Runway ticket');
  });

  test('a failed refresh names the project and keeps the rows; the next one clears it', async () => {
    await breakChannel('youtrack:getIssues', 'throw');
    await tid('ws-refresh').click();
    await expect(tid('ws-refresh-error')).toContainText('TEST: ');
    await expect(row('TEST-1')).toBeVisible();
    await mendChannel('youtrack:getIssues');
    await tid('ws-refresh').click();
    await expect(tid('ws-refresh-error')).toHaveCount(0);
  });

  test('shows progress and is disabled while reading', async () => {
    await breakChannel('youtrack:getIssues', 'hold');
    await tid('ws-refresh').click();
    await expect(tid('ws-refresh')).toHaveText('Refreshing…');
    await expect(tid('ws-refresh')).toBeDisabled();
    await expect(row('TEST-1')).toBeVisible();
  });
});

test.describe('YouTrack detail panel', () => {
  test.beforeEach(async () => {
    await openWorkspace('Refresh YT');
    await tid('nav-all-tasks').click();
    await row('TEST-1').click();
    await expect(tid('detail-issue-id')).toHaveText('TEST-1');
  });

  test('re-reads the issue and its row in All tasks', async () => {
    await editYouTrack('TEST-1', 'summary', 'Renamed behind the app');
    await expect(tid('task-detail-panel')).not.toContainText('Renamed behind the app');
    await tid('detail-refresh').click();
    await expect(tid('task-detail-panel')).toContainText('Renamed behind the app');
    await expect(row('TEST-1')).toContainText('Renamed behind the app');
  });

  test('keeps an edit in progress', async () => {
    const notes = page.locator('[data-testid="task-detail-panel"] [data-field="notes"]');
    await notes.locator('button').click();
    await notes.locator('textarea').fill('Half-typed note');
    await editYouTrack('TEST-1', 'summary', 'Renamed behind the app');
    // Not a click: that would blur, and so commit, the field.
    await tid('detail-refresh').evaluate((b) => (b as HTMLElement).click());
    await expect(tid('task-detail-panel')).toContainText('Renamed behind the app');
    await expect(notes.locator('textarea')).toHaveValue('Half-typed note');
  });

  test('an edit saved during a refresh is kept', async () => {
    await expect(page.locator('[data-testid="task-detail-panel"] [data-field="notes"] button')).toBeVisible();
    await breakChannel('youtrack:getIssueDetail', 'hold');
    await tid('detail-refresh').click();
    await expect(tid('detail-refresh')).toBeDisabled();
    await mendChannel('youtrack:getIssueDetail');
    const notes = page.locator('[data-testid="task-detail-panel"] [data-field="notes"]');
    await notes.locator('button').click();
    await notes.locator('textarea').fill('Saved during refresh');
    await notes.locator('textarea').blur();
    await expect(notes).toContainText('Saved during refresh');
    await expect(tid('detail-refresh')).toBeEnabled();
    await expect(notes).toContainText('Saved during refresh');
  });

  test('a failed refresh shows the error and keeps the issue', async () => {
    await breakChannel('youtrack:getIssueDetail', 'throw');
    await tid('detail-refresh').click();
    await expect(tid('task-detail-panel')).toContainText('Failed to load issue');
    await expect(tid('detail-issue-id')).toHaveText('TEST-1');
    await expect(tid('detail-refresh')).toBeEnabled();
    await mendChannel('youtrack:getIssueDetail');
    await tid('detail-refresh').click();
    await expect(tid('task-detail-panel')).not.toContainText('Failed to load issue');
  });
});

test.describe('Jira', () => {
  test.beforeEach(async () => {
    await openWorkspace('Refresh Jira');
    await expect(card('DEMO-101')).toBeVisible();
  });

  test('board: the full read shows the new state, and a removed issue leaves', async () => {
    const fullReads = async () =>
      (await page.evaluate(() => window.vermilian.debugGetJiraCalls!())).filter((c) => c.fn === 'searchProjectIssues').length;
    const before = await fullReads();
    await changeJira({ op: 'edit', key: 'DEMO-101', summary: 'Renamed in Jira' });
    await changeJira({ op: 'delete', key: 'DEMO-102' });
    await expect(card('DEMO-101')).not.toContainText('Renamed in Jira');
    await tid('jira-refresh').click();
    await expect(card('DEMO-101')).toContainText('Renamed in Jira');
    await expect(card('DEMO-102')).toHaveCount(0);
    expect(await fullReads()).toBe(before + 1);
  });

  test('board: a failed refresh shows the error and keeps the cards', async () => {
    await breakChannel('workspaceJira:getIssues', FAILED);
    await tid('jira-refresh').click();
    await expect(tid('jira-refresh-error')).toContainText('Synthetic Jira failure');
    await expect(card('DEMO-101')).toBeVisible();
    await mendChannel('workspaceJira:getIssues');
    await tid('jira-refresh').click();
    await expect(tid('jira-refresh-error')).toHaveCount(0);
  });

  test('board: a rejected credential still shows the reconnect state, with Refresh available', async () => {
    await breakChannel('workspaceJira:getIssues', { ok: false, reason: 'unauthorized', message: 'Rejected' });
    await tid('jira-refresh').click();
    await expect(card('DEMO-101')).toHaveCount(0);
    await mendChannel('workspaceJira:getIssues');
    await tid('jira-refresh').click();
    await expect(card('DEMO-101')).toBeVisible();
  });

  test('detail: re-reads the issue and its card', async () => {
    await card('DEMO-101').click();
    await expect(tid('jira-detail-summary')).toBeVisible();
    await changeJira({ op: 'edit', key: 'DEMO-101', summary: 'Renamed in Jira' });
    await expect(tid('jira-detail-summary')).not.toHaveText('Renamed in Jira');
    await tid('jira-detail-refresh').click();
    await expect(tid('jira-detail-summary')).toHaveText('Renamed in Jira');
    await expect(card('DEMO-101')).toContainText('Renamed in Jira');
  });

  test('detail: a failed refresh shows the error and keeps the issue', async () => {
    await card('DEMO-101').click();
    const summary = await tid('jira-detail-summary').textContent();
    await breakChannel('workspaceJira:getIssueDetail', FAILED);
    await tid('jira-detail-refresh').click();
    await expect(tid('jira-detail-refresh-error')).toContainText('Synthetic Jira failure');
    await expect(tid('jira-detail-summary')).toHaveText(summary!);
  });
});
