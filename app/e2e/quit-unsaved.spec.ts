/**
 * Quitting with unsaved changes (VERM-123, shared/quitGuard.ts).
 *
 *   - nothing unsaved: quitting is immediate and asks nothing;
 *   - an editor with unsubmitted changes (here Settings) asks first:
 *     Cancel keeps the app and the edit, Save and quit saves then quits,
 *     Quit without saving quits and the edit is gone;
 *   - closing the window asks the same way (Linux/Windows: a close is a quit);
 *   - a pending automatic write that cannot be saved asks instead of quitting.
 */

import { test, expect, type Page } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import path from 'path';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, serialiseNewWorkspaceDocument, type WorkspaceDocument } from '../src/shared/workspaceSchema';
import { workspaceArticleTitle } from '../src/shared/workspaceArticle';
import { waitForWorkspaceReady } from './helpers/workspaceReady';

const LOGIN = 'your.login';

async function openSettings(page: Page) {
  await page.locator('[data-testid="topbar-settings-btn"]').click();
  await expect(page.getByPlaceholder(LOGIN)).toBeVisible();
}

// Not awaited past the call itself: when nothing stops the quit, the process
// exits before the evaluate can answer.
async function requestQuit(app: ElectronApplication) {
  void app.evaluate(({ app: electronApp }) => { setTimeout(() => electronApp.quit(), 0); }).catch(() => undefined);
}

async function closeWindow(app: ElectronApplication) {
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]?.close(); });
}

const dialog = (page: Page) => page.locator('[data-testid="unsaved-quit-dialog"]');

// A ticket's summary being edited in the ticket panel, not yet committed
// (VERM-157): the inline editors save on blur or Enter, and a quit or a
// window close never blurs them.
const SUMMARY_INPUT = '[data-testid="detail-body"] [data-field="summary"] input';
async function editTicketSummary(page: Page, text: string) {
  await page.locator('[data-testid="nav-project"]').first().click();
  await page.locator('[data-task-id="0-e1-2"] [data-testid="issue-id"]').click();
  await expect(page.locator('[data-testid="detail-body"]')).toHaveAttribute('data-stale', 'false');
  await page.locator('[data-testid="detail-body"] [data-field="summary"] button').click();
  await page.locator(SUMMARY_INPUT).fill(text);
}

// Clicks a button that quits the app and waits for it to exit. The process can
// be gone before the click is acknowledged, so the click itself may reject;
// the exit is what the test checks.
// Notes (a multi-line text field) and Repo URL (a link field) in the ticket
// panel, the edits VERM-232 reported quitting without a prompt on the Mac.
const DETAIL_EDITS = [
  {
    name: 'Notes',
    field: 'notes',
    input: '[data-testid="detail-body"] [data-field="notes"] textarea',
    text: 'typed in Notes',
  },
  {
    name: 'Repo URL',
    field: 'repoUrl',
    input: '[data-testid="detail-body"] [data-field="repoUrl"] input',
    text: 'https://example.com/typed-in-repo-url',
  },
] as const;
type DetailEdit = (typeof DETAIL_EDITS)[number];

async function editDetailField(page: Page, edit: DetailEdit) {
  await page.locator('[data-testid="nav-project"]').first().click();
  await page.locator('[data-task-id="0-e1-2"] [data-testid="issue-id"]').click();
  await expect(page.locator('[data-testid="detail-body"]')).toHaveAttribute('data-stale', 'false');
  // An empty link field offers "Add link"; a set one offers Edit as its last button.
  await page.locator(`[data-testid="detail-body"] [data-field="${edit.field}"] button`).last().click();
  await page.locator(edit.input).fill(edit.text);
}

/**
 * Exits without asking and waits until the process has closed, so it cannot
 * overlap the next test's app (VERM-230): evaluate() returns before 'close'.
 */
async function exitAndWait(app: ElectronApplication) {
  const closed = app.waitForEvent('close').catch(() => undefined);
  await app.evaluate(({ app: electronApp }) => electronApp.exit(0)).catch(() => undefined);
  await closed;
}

// Holds each renderer report of unsaved state for `ms` before main stores it,
// so a close or quit reaches main before the report does: the race CI hit
// under load (VERM-230). Test-only: replaces the registered handler through
// Electron's handler table, and fails if that table is not there.
async function delayUnsavedReports(app: ElectronApplication, ms: number) {
  const wrapped = await app.evaluate(({ ipcMain }, d) => {
    const table = (ipcMain as unknown as { _invokeHandlers?: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers;
    const original = table?.get('quit:setUnsavedState');
    if (!table || !original) return false;
    table.set('quit:setUnsavedState', async (...a: unknown[]) => {
      await new Promise((r) => setTimeout(r, d));
      return original(...a);
    });
    return true;
  }, ms);
  expect(wrapped).toBe(true);
}

// Drops main's questions to the page about unsaved state, as a page reload or
// a hung renderer would: nothing ever answers them (VERM-230).
async function dropUnsavedQuestions(app: ElectronApplication) {
  await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    const send = wc.send.bind(wc);
    wc.send = (channel: string, ...args: unknown[]) => {
      if (channel !== 'quit:unsaved-query') send(channel, ...args);
    };
  });
}

// The window's hang monitor reporting the page unresponsive (VERM-230).
async function reportUnresponsive(app: ElectronApplication) {
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].emit('unresponsive'); });
}

async function clickAndExit(app: ElectronApplication, page: Page, testId: string) {
  const closed = app.waitForEvent('close');
  await page.locator(`[data-testid="${testId}"]`).click().catch(() => undefined);
  await closed;
}

test.describe('Quitting with unsaved changes (VERM-123)', () => {
  let app: ElectronApplication;
  let page: Page;
  let userDataDir: string;
  let exited: boolean;

  // Only the app this test launched sets `exited` (VERM-230). A previous
  // test's app can still be exiting when the next one starts: its late
  // 'close' must not read as this app quitting.
  function watchExit(launched: ElectronApplication) {
    launched.on('close', () => {
      if (app === launched) exited = true;
    });
  }

  async function launch() {
    app = await launchAppWithUserDataDir(userDataDir);
    exited = false;
    watchExit(app);
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
  }

  test.beforeEach(async () => {
    userDataDir = freshUserDataDir();
    await launch();
  });

  test.afterEach(async () => {
    if (exited) return;
    // Whatever a test left open, leave without asking.
    await exitAndWait(app);
  });

  test('with nothing unsaved, quitting asks nothing', async () => {
    const closed = app.waitForEvent('close');
    await requestQuit(app);
    await closed;
  });

  test('a quit that reaches main before the renderer reports the edit still asks (VERM-230)', async () => {
    await openSettings(page);
    await delayUnsavedReports(app, 1500);
    await page.getByPlaceholder(LOGIN).fill('typed-not-saved');
    await requestQuit(app);
    await expect(dialog(page)).toBeVisible();
    await expect(page.locator('[data-testid="unsaved-quit-message"]')).toHaveText('You have unsaved changes in Settings.');
    await page.locator('[data-testid="unsaved-quit-cancel"]').click();
    await expect(dialog(page)).toBeHidden();
    await expect(page.getByPlaceholder(LOGIN)).toHaveValue('typed-not-saved');
    expect(exited).toBe(false);
  });

  test('a quit whose question is lost in a page reload still finishes (VERM-230)', async () => {
    await dropUnsavedQuestions(app);
    await requestQuit(app);
    // The quit waits on an answer that will not come; the app is still here.
    await expect(page.locator('[data-testid="topbar-settings-btn"]')).toBeVisible();
    expect(exited).toBe(false);
    const closed = app.waitForEvent('close');
    await page.reload().catch(() => undefined);
    await closed;
  });

  test('a quit while the page is unresponsive does not wait on it (VERM-230)', async () => {
    await dropUnsavedQuestions(app);
    await reportUnresponsive(app);
    const closed = app.waitForEvent('close');
    await requestQuit(app);
    await closed;
  });

  test('an edit already reported still asks while the page is unresponsive (VERM-230)', async () => {
    await openSettings(page);
    await page.getByPlaceholder(LOGIN).fill('typed-not-saved');
    // The first quit asks, so main now holds the edit.
    await requestQuit(app);
    await expect(dialog(page)).toBeVisible();
    await page.locator('[data-testid="unsaved-quit-cancel"]').click();
    await expect(dialog(page)).toBeHidden();
    await dropUnsavedQuestions(app);
    await reportUnresponsive(app);
    await requestQuit(app);
    await expect(dialog(page)).toBeVisible();
    await expect(page.locator('[data-testid="unsaved-quit-message"]')).toHaveText('You have unsaved changes in Settings.');
    await page.locator('[data-testid="unsaved-quit-cancel"]').click();
    expect(exited).toBe(false);
  });

  test('unsaved Settings: Cancel keeps the app and the edit', async () => {
    await openSettings(page);
    await page.getByPlaceholder(LOGIN).fill('typed-not-saved');
    await requestQuit(app);
    await expect(dialog(page)).toBeVisible();
    await expect(page.locator('[data-testid="unsaved-quit-message"]')).toHaveText('You have unsaved changes in Settings.');
    await page.locator('[data-testid="unsaved-quit-cancel"]').click();
    await expect(dialog(page)).toBeHidden();
    await expect(page.getByPlaceholder(LOGIN)).toHaveValue('typed-not-saved');
    expect(exited).toBe(false);
  });

  test('unsaved Settings: Save and quit saves, then quits', async () => {
    await openSettings(page);
    await page.getByPlaceholder(LOGIN).fill('saved-on-quit');
    await requestQuit(app);
    await expect(dialog(page)).toBeVisible();
    await clickAndExit(app, page, 'unsaved-quit-save');

    await launch();
    await openSettings(page);
    await expect(page.getByPlaceholder(LOGIN)).toHaveValue('saved-on-quit');
  });

  test('unsaved Settings: Quit without saving quits and drops the edit', async () => {
    await openSettings(page);
    const before = await page.getByPlaceholder(LOGIN).inputValue();
    await page.getByPlaceholder(LOGIN).fill('dropped-on-quit');
    await requestQuit(app);
    await expect(dialog(page)).toBeVisible();
    await clickAndExit(app, page, 'unsaved-quit-discard');

    await launch();
    await openSettings(page);
    await expect(page.getByPlaceholder(LOGIN)).toHaveValue(before);
  });

  for (const edit of DETAIL_EDITS) {
    test(`an unsaved ticket ${edit.name} edit asks before quitting; Cancel keeps it (VERM-232)`, async () => {
      await editDetailField(page, edit);
      await requestQuit(app);
      await expect(dialog(page)).toBeVisible();
      await expect(page.locator('[data-testid="unsaved-quit-message"]')).toHaveText(`You have unsaved changes in ${edit.name} of TEST-2.`);
      await page.locator('[data-testid="unsaved-quit-cancel"]').click();
      await expect(dialog(page)).toBeHidden();
      await expect(page.locator(edit.input)).toHaveValue(edit.text);
      expect(exited).toBe(false);
    });

    test(`a quit that reaches main before the renderer reports a ${edit.name} edit still asks (VERM-232)`, async () => {
      await delayUnsavedReports(app, 1500);
      await editDetailField(page, edit);
      await requestQuit(app);
      await expect(dialog(page)).toBeVisible();
      await expect(page.locator('[data-testid="unsaved-quit-message"]')).toHaveText(`You have unsaved changes in ${edit.name} of TEST-2.`);
      await page.locator('[data-testid="unsaved-quit-cancel"]').click();
      await expect(dialog(page)).toBeHidden();
      await expect(page.locator(edit.input)).toHaveValue(edit.text);
      expect(exited).toBe(false);
    });
  }

  test('an unsaved ticket summary edit asks before quitting (VERM-157)', async () => {
    await editTicketSummary(page, 'typed in the ticket panel');
    await requestQuit(app);
    await expect(dialog(page)).toBeVisible();
    await expect(page.locator('[data-testid="unsaved-quit-message"]')).toHaveText('You have unsaved changes in Summary of TEST-2.');
    await page.locator('[data-testid="unsaved-quit-cancel"]').click();
    await expect(dialog(page)).toBeHidden();
    await expect(page.locator(SUMMARY_INPUT)).toHaveValue('typed in the ticket panel');
    expect(exited).toBe(false);
  });

  test('closing the window with unsaved Settings asks too', async () => {
    test.skip(process.platform === 'darwin', 'On macOS a window close is not a quit');
    await openSettings(page);
    await page.getByPlaceholder(LOGIN).fill('typed-not-saved');
    await closeWindow(app);
    await expect(dialog(page)).toBeVisible();
    await page.locator('[data-testid="unsaved-quit-cancel"]').click();
    await expect(dialog(page)).toBeHidden();
    expect(exited).toBe(false);
  });

  test('a pending write that cannot be saved asks instead of quitting', async () => {
    // Every _vermilian-config write fails from here on.
    await page.evaluate(() => window.vermilian.debugFailConfigWrites!(1_000));
    // A layout change: renaming a folder is a legacy-storage config write.
    const config = await page.evaluate(() => window.vermilian.getWorkspaceConfig());
    expect(config).not.toBeNull();
    const ws = config!.workspaces[0];
    const renamed = { ...config!, workspaces: [{ ...ws, name: `${ws.name} renamed` }, ...config!.workspaces.slice(1)] };
    await page.evaluate(([c, b]) => window.vermilian.saveWorkspaceConfig(c, b), [renamed, config!] as const);

    await requestQuit(app);
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="unsaved-quit-message"]')).toContainText('could not be saved to YouTrack');
    expect(exited).toBe(false);

    await clickAndExit(app, page, 'unsaved-quit-discard');
  });
});

// Per-workspace storage, with the workspace articles kept in a store file so a
// relaunch reads what the first launch saved (VERMILIAN_E2E_WS_STORE_FILE).
test.describe('Save and quit from Add projects (VERM-123 review)', () => {
  let app: ElectronApplication;
  let page: Page;
  let userDataDir: string;
  let env: Record<string, string>;
  let exited: boolean;

  // Only the app this test launched sets `exited` (VERM-230). A previous
  // test's app can still be exiting when the next one starts: its late
  // 'close' must not read as this app quitting.
  function watchExit(launched: ElectronApplication) {
    launched.on('close', () => {
      if (app === launched) exited = true;
    });
  }

  const doc: WorkspaceDocument = {
    schema: WORKSPACE_SCHEMA_VERSION,
    workspaceId: 'ws-e2equit',
    name: 'Quit Space',
    order: 0,
    backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null },
    folders: [{ id: 'folder-quit', name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
    boards: {},
    dismissals: {},
  };

  async function launch() {
    app = await launchAppWithUserDataDir(userDataDir, env);
    exited = false;
    watchExit(app);
    page = await app.firstWindow();
    await expect(page.locator('[data-testid="workspace-switcher"]')).toContainText('Quit Space', { timeout: 15_000 });
  }

  test.beforeEach(async () => {
    userDataDir = freshUserDataDir();
    env = {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
      VERMILIAN_E2E_WS_ARTICLES: JSON.stringify([{ summary: workspaceArticleTitle(doc.workspaceId), content: serialiseNewWorkspaceDocument(doc) }]),
      VERMILIAN_E2E_WS_STORE_FILE: path.join(userDataDir, 'e2e-ws-store.json'),
    };
    await launch();
  });

  test.afterEach(async () => {
    if (exited) return;
    await exitAndWait(app);
  });

  test('a refused save keeps the picker and its ticks; a retry saves them and quits', async () => {
    await page.locator('[data-testid="add-projects-btn"]').click();
    const tst2 = page.locator('[data-testid="add-projects-row"][data-project-key="TST2"] input');
    await tst2.check();

    await requestQuit(app);
    await expect(dialog(page)).toBeVisible();
    await expect(page.locator('[data-testid="unsaved-quit-message"]')).toContainText('Add projects to “Quit Space”');

    // The next workspace-article write is refused.
    await page.evaluate(() => window.vermilian.debugFailWorkspaceWrites!(1));
    await page.locator('[data-testid="unsaved-quit-save"]').click();
    await expect(page.locator('[data-testid="unsaved-quit-error"]')).toContainText('Add projects to “Quit Space” could not be saved');
    expect(exited).toBe(false);
    // The picker is still open with the tick.
    await expect(page.locator('[data-testid="add-projects-save-error"]')).toBeVisible();
    await expect(tst2).toBeChecked();

    // The retry saves, and only then quits.
    await clickAndExit(app, page, 'unsaved-quit-save');

    await launch();
    const config = await page.evaluate(() => window.vermilian.getWorkspaceConfig());
    expect(config!.workspaces[0].folders.flatMap((f) => f.projectIds)).toEqual(expect.arrayContaining(['0-e1', '0-e2']));
  });
});

// macOS keeps the app running when its last window closes. The suite runs on
// Linux, so VERMILIAN_E2E_WINDOW_CLOSE=keep-running gives the app that
// behaviour (main/windowClose.ts).
test.describe('Closing the window without quitting, as on macOS (VERM-123 review)', () => {
  let app: ElectronApplication;
  let page: Page;
  let exited: boolean;

  // Only the app this test launched sets `exited` (VERM-230). A previous
  // test's app can still be exiting when the next one starts: its late
  // 'close' must not read as this app quitting.
  function watchExit(launched: ElectronApplication) {
    launched.on('close', () => {
      if (app === launched) exited = true;
    });
  }

  const windowCount = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

  // Replaces the native dialog a windowless quit uses; records each call.
  async function stubNativeDialog(response: number) {
    await app.evaluate(({ dialog }, r) => {
      const g = globalThis as unknown as { __dialogCalls?: unknown[] };
      g.__dialogCalls = g.__dialogCalls ?? [];
      dialog.showMessageBox = (async (...args: unknown[]) => {
        g.__dialogCalls!.push(args);
        return { response: r, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    }, response);
  }
  const nativeDialogCalls = () =>
    app.evaluate(() => JSON.stringify((globalThis as unknown as { __dialogCalls?: unknown[] }).__dialogCalls ?? []));

  test.beforeEach(async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), { VERMILIAN_E2E_WINDOW_CLOSE: 'keep-running' });
    exited = false;
    watchExit(app);
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
  });

  test.afterEach(async () => {
    if (exited) return;
    await exitAndWait(app);
  });

  for (const edit of DETAIL_EDITS) {
    test(`an unsaved ticket ${edit.name} edit asks about closing the window, even before the renderer reports it (VERM-232)`, async () => {
      await delayUnsavedReports(app, 1500);
      await editDetailField(page, edit);
      await closeWindow(app);
      await expect(dialog(page)).toBeVisible();
      await expect(page.getByText('Save changes before closing?')).toBeVisible();
      await expect(page.locator('[data-testid="unsaved-quit-message"]')).toHaveText(`You have unsaved changes in ${edit.name} of TEST-2.`);
      await page.locator('[data-testid="unsaved-quit-cancel"]').click();
      await expect(dialog(page)).toBeHidden();
      await expect(page.locator(edit.input)).toHaveValue(edit.text);
      expect(await windowCount()).toBe(1);
      expect(exited).toBe(false);
    });
  }

  test('a dirty editor asks about closing the window, and the answer never quits the app', async () => {
    await openSettings(page);
    await page.getByPlaceholder(LOGIN).fill('typed-not-saved');

    await closeWindow(app);
    await expect(dialog(page)).toBeVisible();
    await expect(page.getByText('Save changes before closing?')).toBeVisible();
    await expect(page.locator('[data-testid="unsaved-quit-discard"]')).toHaveText('Close without saving');
    await expect(page.locator('[data-testid="unsaved-quit-save"]')).toHaveText('Save and close');
    await page.locator('[data-testid="unsaved-quit-cancel"]').click();
    await expect(dialog(page)).toBeHidden();
    expect(await windowCount()).toBe(1);

    await closeWindow(app);
    await expect(dialog(page)).toBeVisible();
    await page.locator('[data-testid="unsaved-quit-discard"]').click().catch(() => undefined);
    await expect.poll(windowCount).toBe(0);
    // The window closed; the app did not quit.
    await new Promise((r) => setTimeout(r, 500)); // the page is gone with its window
    expect(exited).toBe(false);

    // With nothing left unsaved, quitting now is immediate.
    const closed = app.waitForEvent('close');
    await requestQuit(app);
    await closed;
  });

  test('a window close that reaches main before the renderer reports the edit still asks (VERM-230)', async () => {
    await openSettings(page);
    await delayUnsavedReports(app, 1500);
    await page.getByPlaceholder(LOGIN).fill('typed-not-saved');
    await closeWindow(app);
    await expect(dialog(page)).toBeVisible();
    await expect(page.getByText('Save changes before closing?')).toBeVisible();
    await page.locator('[data-testid="unsaved-quit-cancel"]').click();
    await expect(dialog(page)).toBeHidden();
    expect(await windowCount()).toBe(1);
    expect(exited).toBe(false);
  });

  test('an unsaved ticket summary edit asks about closing the window; Save and close saves it (VERM-157)', async () => {
    await editTicketSummary(page, 'saved on window close');
    await closeWindow(app);
    await expect(dialog(page)).toBeVisible();
    await expect(page.getByText('Save changes before closing?')).toBeVisible();
    await expect(page.locator('[data-testid="unsaved-quit-message"]')).toHaveText('You have unsaved changes in Summary of TEST-2.');
    await page.locator('[data-testid="unsaved-quit-save"]').click().catch(() => undefined);
    await expect.poll(windowCount).toBe(0);
    expect(exited).toBe(false);

    // Reopen the window (the Dock icon on macOS): the edit reached the tracker.
    const reopened = app.waitForEvent('window');
    await app.evaluate(({ app: electronApp }) => { electronApp.emit('activate'); });
    page = await reopened;
    await waitForWorkspaceReady(page);
    await page.locator('[data-testid="nav-project"]').first().click();
    await expect(page.locator('[data-task-id="0-e1-2"]')).toContainText('saved on window close');
  });

  test('Close without saving drops an unsaved ticket summary edit, though the prompt took the focus (VERM-157)', async () => {
    await editTicketSummary(page, 'dropped on window close');
    await closeWindow(app);
    await expect(dialog(page)).toBeVisible();
    await page.locator('[data-testid="unsaved-quit-discard"]').click().catch(() => undefined);
    await expect.poll(windowCount).toBe(0);
    expect(exited).toBe(false);

    const reopened = app.waitForEvent('window');
    await app.evaluate(({ app: electronApp }) => { electronApp.emit('activate'); });
    page = await reopened;
    await waitForWorkspaceReady(page);
    await page.locator('[data-testid="nav-project"]').first().click();
    await expect(page.locator('[data-task-id="0-e1-2"]')).toBeVisible();
    await expect(page.locator('[data-task-id="0-e1-2"]')).not.toContainText('dropped on window close');
  });

  test('a write that cannot be saved asks at the window close, and again when quitting with no window', async () => {
    await page.evaluate(() => window.vermilian.debugFailConfigWrites!(1_000));
    const config = await page.evaluate(() => window.vermilian.getWorkspaceConfig());
    await page.evaluate(
      ([c, b]) => window.vermilian.saveWorkspaceConfig(c, b),
      [{ ...config!, workspaces: config!.workspaces.map((w, i) => (i === 0 ? { ...w, name: `${w.name} renamed` } : w)) }, config!] as const,
    );

    // Closing the window flushes first, while it can still ask.
    await closeWindow(app);
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="unsaved-quit-message"]')).toContainText('could not be saved to YouTrack');
    await page.locator('[data-testid="unsaved-quit-discard"]').click().catch(() => undefined);
    await expect.poll(windowCount).toBe(0);
    expect(exited).toBe(false);

    // Quitting with no window: the failed flush asks through a native dialog.
    // Cancel keeps the app running.
    await stubNativeDialog(2);
    await requestQuit(app);
    await expect.poll(nativeDialogCalls, { timeout: 15_000 }).toContain('could not be saved to YouTrack');
    await new Promise((r) => setTimeout(r, 500));
    expect(exited).toBe(false);

    // "Quit without saving" quits.
    await stubNativeDialog(1);
    const closed = app.waitForEvent('close');
    await requestQuit(app);
    await closed;
  });
});
