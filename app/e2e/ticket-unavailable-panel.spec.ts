/**
 * VERM-204: what the detail panels, the Runway, All tasks and the Jira board
 * show when the tracker cannot read a ticket or a project, and the tracker
 * context that keeps those reads from being reused across workspaces,
 * connections and credentials.
 *
 * The fakes fail chosen tickets (VERMILIAN_E2E_TICKET_FAULTS,
 * src/main/api/fakeTicketFaults.ts); "hold" keeps a read in flight until the
 * spec releases it, so a workspace or credential can change while it is in
 * flight without relying on a sleep, and debugSetTicketFaults
 * changes the faults while the app runs (the tracker recovering before Retry).
 * debugGetIssueWrites counts every ticket write that reached the fake YouTrack.
 *
 * Open in tracker is checked for presence only: clicking it would hand a URL
 * to the desktop. Synthetic keys, names and hosts only (ADR-0011 §10).
 */

import { test, expect, type Page, type ElectronApplication } from '@playwright/test';
import { freshUserDataDir, launchAppWithEnv, launchAppWithUserDataDir } from './helpers/launch';
import { waitForWorkspaceReady } from './helpers/workspaceReady';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const UNAVAILABLE = 'Unavailable — deleted, moved, or not visible to this account.';
const SQLITE = "This changes only this computer's local SQLite database.";

async function seed(page: Page, workspaceId: string, issueIds: string[]): Promise<void> {
  for (const issueId of issueIds) {
    const r = await page.evaluate(([ws, id]) => window.vermilian.runwayItemsAddIssue({ workspaceId: ws, issueId: id }), [workspaceId, issueId] as const);
    expect(r.ok, JSON.stringify(r)).toBe(true);
  }
}

async function storedOrder(page: Page, workspaceId: string): Promise<string[]> {
  const r = await page.evaluate((ws) => window.vermilian.runwayItemsList({ workspaceId: ws }), workspaceId);
  if (!r.ok) throw new Error(r.error);
  return r.items.map((i) => i.itemId);
}

const writes = (page: Page) => page.evaluate(async () => (await window.vermilian.debugGetIssueWrites?.()) ?? -1);
const failureIn = (text: string): Record<string, unknown> | null => {
  const m = /⟦vermilian-tracker-failure:(.*)⟧/.exec(text);
  return m ? (JSON.parse(m[1]) as Record<string, unknown>) : null;
};

// ─── YouTrack detail panel: every class, and its actions ─────────────────────

test.describe('YouTrack detail panel: unavailable states and actions (VERM-204)', () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeEach(async () => {
    app = await launchAppWithEnv({
      VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({ 'TEST-2': 404, 'TEST-3': 403, 'TEST-4': 410, 'TEST-5': 401, 'TEST-6': 503 }),
    });
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
  });
  test.afterEach(async () => { await app.close(); });

  const openFromBoard = async (taskId: string) => {
    await page.locator('[data-testid="nav-project"]').first().click();
    await page.waitForSelector('[data-testid="main-table"]', { timeout: 15_000 });
    await page.locator(`[data-task-id="${taskId}"] [data-testid="issue-id"]`).click();
    await expect(tid(page, 'task-detail-panel')).toBeVisible();
  };

  for (const [taskId, state, title] of [
    ['0-e1-2', 'missing-or-unreadable', UNAVAILABLE],
    ['0-e1-3', 'not-readable', 'Permission denied.'],
    ['0-e1-4', 'missing', 'The tracker reports that this resource is gone.'],
    ['0-e1-5', 'unauthorized', 'Authentication required.'],
    ['0-e1-6', 'server', 'Tracker returned a server error.'],
  ] as const) {
    test(`${taskId}: the panel shows ${state} with its own wording and the actions`, async () => {
      await openFromBoard(taskId);
      const box = tid(page, 'ticket-unavailable');
      await expect(box).toHaveAttribute('data-state', state);
      await expect(tid(page, 'ticket-unavailable-title')).toHaveText(title);
      await expect(box).not.toContainText(/\bwas deleted\b|\bhas been deleted\b|\[object Object\]/i);
      await expect(tid(page, 'ticket-unavailable-retry')).toBeVisible();
      await expect(tid(page, 'ticket-unavailable-open')).toHaveText('Open in YouTrack');
      await expect(tid(page, 'ticket-unavailable-keep')).toBeVisible();
      // Not on the Runway: no local reference to remove. No delete either.
      await expect(tid(page, 'ticket-unavailable-remove')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Delete task' })).toBeDisabled();
    });
  }

  test('Retry is a fresh request: once the tracker recovers, the ticket loads', async () => {
    await openFromBoard('0-e1-6');
    await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'server');
    await page.evaluate(() => window.vermilian.debugSetTicketFaults!({}));
    await tid(page, 'ticket-unavailable-retry').click();
    await expect(tid(page, 'ticket-unavailable')).toHaveCount(0);
    await expect(tid(page, 'detail-issue-id')).toHaveText('TEST-6');
    await expect(page.locator('[data-field="summary"]')).toBeVisible();
  });

  test('Keep closes the panel and changes nothing', async () => {
    const before = await writes(page);
    await openFromBoard('0-e1-2');
    await tid(page, 'ticket-unavailable-keep').click();
    await expect(tid(page, 'task-detail-panel')).toHaveCount(0);
    expect(await writes(page)).toBe(before);
  });
});

// ─── The Runway: unreadable rows open the panel; Remove local reference ──────

test.describe('YouTrack Runway: unreadable references keep their place; Remove local reference (VERM-204)', () => {
  test('an unreadable row opens the panel; Cancel and Keep change nothing; Remove changes only the local Runway, with no tracker write', async () => {
    const app = await launchAppWithEnv({ VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({ 'TEST-2': 404, 'TEST-3': 403 }) });
    try {
      const page = await app.firstWindow();
      await waitForWorkspaceReady(page);
      const ws = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
      await seed(page, ws, ['yt:TEST-1', 'yt:TEST-2', 'yt:TEST-3', 'yt:TEST-4']);
      const writesBefore = await writes(page);

      await tid(page, 'nav-runway').click();
      const row = (id: string) => page.locator(`[data-testid="runway-row"][data-item-id="${id}"]`);
      await expect(row('yt:TEST-2')).toHaveAttribute('data-state', 'missing-or-unreadable');
      await expect(row('yt:TEST-3')).toHaveAttribute('data-state', 'not-readable');

      await row('yt:TEST-2').locator('[data-testid="runway-open-unreadable"]').click();
      await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'missing-or-unreadable');
      await expect(tid(page, 'ticket-unavailable-title')).toHaveText(UNAVAILABLE);

      // Cancel: nothing removed.
      await tid(page, 'ticket-unavailable-remove').click();
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toContainText(SQLITE);
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toContainText('The ticket in YouTrack is not changed or deleted.');
      await tid(page, 'ticket-unavailable-remove-cancel').click();
      expect(await storedOrder(page, ws)).toEqual(['yt:TEST-1', 'yt:TEST-2', 'yt:TEST-3', 'yt:TEST-4']);

      // Keep: nothing removed, the panel closes.
      await tid(page, 'ticket-unavailable-keep').click();
      await expect(tid(page, 'task-detail-panel')).toHaveCount(0);
      expect(await storedOrder(page, ws)).toEqual(['yt:TEST-1', 'yt:TEST-2', 'yt:TEST-3', 'yt:TEST-4']);

      // Remove local reference: only the local row goes; the order of the rest holds.
      await row('yt:TEST-3').locator('[data-testid="runway-open-unreadable"]').click();
      await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'not-readable');
      await tid(page, 'ticket-unavailable-remove').click();
      await tid(page, 'ticket-unavailable-remove-confirm').click();
      await expect(tid(page, 'task-detail-panel')).toHaveCount(0);
      await expect.poll(() => storedOrder(page, ws)).toEqual(['yt:TEST-1', 'yt:TEST-2', 'yt:TEST-4']);
      expect(await writes(page)).toBe(writesBefore);
    } finally {
      await app.close();
    }
  });

  test('order and references survive an unavailable read, a retry and a restart', async () => {
    const dir = freshUserDataDir();
    const env = { VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({ 'TEST-2': 404 }) };
    let app = await launchAppWithUserDataDir(dir, env);
    let page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const ws = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    await seed(page, ws, ['yt:TEST-3', 'yt:TEST-2', 'yt:TEST-1']);
    await tid(page, 'nav-runway').click();
    await expect(page.locator('[data-testid="runway-row"][data-item-id="yt:TEST-2"]')).toHaveAttribute('data-state', 'missing-or-unreadable');
    await tid(page, 'runway-refresh').click();
    await expect(page.locator('[data-testid="runway-row"][data-item-id="yt:TEST-2"]')).toHaveAttribute('data-state', 'missing-or-unreadable');
    expect(await storedOrder(page, ws)).toEqual(['yt:TEST-3', 'yt:TEST-2', 'yt:TEST-1']);
    await app.close();

    app = await launchAppWithUserDataDir(dir, env);
    try {
      page = await app.firstWindow();
      await waitForWorkspaceReady(page);
      expect(await storedOrder(page, ws)).toEqual(['yt:TEST-3', 'yt:TEST-2', 'yt:TEST-1']);
      await tid(page, 'nav-runway').click();
      await expect(page.locator('[data-testid="runway-row"][data-item-id="yt:TEST-2"]')).toHaveAttribute('data-state', 'missing-or-unreadable');
    } finally {
      await app.close();
    }
  });
});

// ─── All tasks: failed project reads and unreadable references ───────────────

test.describe('All tasks: a failed project read is a failure, and unreadable references are named (VERM-204)', () => {
  test('a project that cannot be read is shown as a failure, not as an empty project; Runway references are named', async () => {
    const app = await launchAppWithEnv({ VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({ 'TEST-2': 404, 'project:TEST': 503 }) });
    try {
      const page = await app.firstWindow();
      await waitForWorkspaceReady(page);
      const ws = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
      await seed(page, ws, ['yt:TEST-2']);
      // Seeded behind the views' backs: read the Runway again.
      await page.reload();
      await waitForWorkspaceReady(page);
      await tid(page, 'nav-all-tasks').click();
      const failures = tid(page, 'ws-project-failures');
      await expect(failures).toBeVisible();
      await expect(failures.locator('[data-testid="ws-project-failures-item"][data-project="TEST"]')).toContainText('Tracker returned a server error.');

      const ref = page.locator('[data-testid="ws-unreadable-refs-item"][data-item-id="yt:TEST-2"]');
      await expect(ref).toHaveText(`TEST-2 — ${UNAVAILABLE}`);
      await ref.click();
      await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'missing-or-unreadable');
      // Saved on the Runway, so it can be removed locally from here too.
      await expect(tid(page, 'ticket-unavailable-remove')).toBeVisible();

      // The project recovers: Retry reads it again.
      await tid(page, 'ticket-unavailable-keep').click();
      await page.evaluate(() => window.vermilian.debugSetTicketFaults!({ 'TEST-2': 404 }));
      await tid(page, 'ws-project-failures-retry').click();
      await expect(tid(page, 'ws-project-failures')).toHaveCount(0);
      await expect(page.locator('[data-testid="ws-issue-row"][data-issue-id="TEST-1"]')).toBeVisible();
    } finally {
      await app.close();
    }
  });
});

// ─── Isolation: workspaces, credentials, late responses ──────────────────────

const ytWorkspace = (workspaceId: string, name: string, order: number, ytRef: string, projectIds: string[]): WorkspaceDocument => ({
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId,
  name,
  order,
  backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: ytRef },
  ai: { credentialRef: null },
  folders: [{ id: `folder-${workspaceId}`, name: 'Projects', order: 0, parentId: null, projectIds }],
  boards: {},
  dismissals: {},
});

test.describe('Tracker context isolation (VERM-204)', () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeEach(async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
      VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({ 'TEST-1': 'hold', 'TEST-2': 404 }),
    });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    for (const d of [ytWorkspace('ws-ctx-a', 'Context A', 0, 'youtrack-a', ['0-e1']), ytWorkspace('ws-ctx-b', 'Context B', 1, 'youtrack-b', ['0-e2'])]) {
      expect((await page.evaluate((doc) => window.vermilian.createWorkspaceArticle(doc), d)).ok).toBe(true);
    }
    await page.reload();
    await expect(tid(page, 'workspace-switcher')).toBeVisible({ timeout: 15_000 });
    expect((await page.evaluate(() => window.vermilian.setActiveWorkspace('ws-ctx-a'))).ok).toBe(true);
  });
  test.afterEach(async () => { await app.close(); });

  const context = () => page.evaluate(() => window.vermilian.getTrackerContext());
  const held = () => page.evaluate(() => window.vermilian.debugHeldTicketReads!());
  const release = () => page.evaluate(() => window.vermilian.debugReleaseTicketReads!());
  const detail = (id: string, ctx: string) =>
    page.evaluate(async ([issueId, c]) => {
      try {
        await window.vermilian.getIssueDetail(issueId, c);
        return 'resolved';
      } catch (e) {
        return String((e as Error).message);
      }
    }, [id, ctx] as const);

  test('a late response from before a workspace switch is discarded, and the old context is refused', async () => {
    // Make sure A's connection has been seen, then read slowly under A.
    const ctxA = await context();
    expect(await detail('TEST-3', ctxA)).toBe('resolved');
    const late = detail('TEST-1', ctxA);
    await expect.poll(held).toBe(1); // the read is at the tracker
    expect((await page.evaluate(() => window.vermilian.setActiveWorkspace('ws-ctx-b'))).ok).toBe(true);
    await release();
    expect(failureIn(await late)).toMatchObject({ scope: 'connection', cause: 'superseded' });

    // The old context is refused before anything is read, and a new one is current.
    expect(failureIn(await detail('TEST-3', ctxA))).toMatchObject({ cause: 'superseded' });
    const ctxB = await context();
    expect(ctxB).not.toBe(ctxA);
    expect(await detail('TEST-3', ctxB)).toBe('resolved');
  });

  test('an availability error is not reused under another context', async () => {
    const ctxA = await context();
    expect(failureIn(await detail('TEST-2', ctxA))).toMatchObject({ scope: 'ticket', state: 'missing-or-unreadable' });
    expect((await page.evaluate(() => window.vermilian.setActiveWorkspace('ws-ctx-b'))).ok).toBe(true);
    const ctxB = await context();
    expect(ctxB).not.toBe(ctxA);
    // Under B it is read afresh: the tracker is asked again, and answers for B's connection.
    await page.evaluate(() => window.vermilian.debugSetTicketFaults!({}));
    expect(await detail('TEST-2', ctxB)).toBe('resolved');
  });

  test("a credential change in the same workspace moves the context on and discards a read made under the old one", async () => {
    const ctx0 = await context();
    expect(await detail('TEST-3', ctx0)).toBe('resolved');
    const late = detail('TEST-1', ctx0);
    await expect.poll(held).toBe(1); // the read is at the tracker, on the old credential
    const read = await page.evaluate(() => window.vermilian.readWorkspaceArticle('ws-ctx-a'));
    if (!read.ok || read.entry.status !== 'ok') throw new Error('workspace article not readable');
    const base = read.entry.document;
    const edited: WorkspaceDocument = { ...base, backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-c' } };
    expect((await page.evaluate(([b, e]) => window.vermilian.updateWorkspaceArticle(b, e), [base, edited] as const)).ok).toBe(true);
    // Saving the changed reference moved the context on before the old read answered.
    const ctx1 = await context();
    expect(ctx1).not.toBe(ctx0);
    await release();
    // The answer read with the old credential is discarded, not shown.
    expect(failureIn(await late)).toMatchObject({ scope: 'connection', cause: 'superseded' });
    // The old context is refused; the new one reads on the new reference.
    expect(failureIn(await detail('TEST-3', ctx0))).toMatchObject({ cause: 'superseded' });
    expect(await detail('TEST-3', ctx1)).toBe('resolved');
  });

  test('the panel recovers after a switch: no stale ticket and no stale error', async () => {
    await page.locator('[data-testid="nav-project"]').first().click();
    await page.locator('[data-task-id="0-e1-2"] [data-testid="issue-id"]').click();
    await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'missing-or-unreadable');
    await page.evaluate(() => window.vermilian.debugSetTicketFaults!({}));
    expect((await page.evaluate(() => window.vermilian.setActiveWorkspace('ws-ctx-b'))).ok).toBe(true);
    // The panel's issue is read again under the new context, not shown from A's cache.
    await expect(tid(page, 'ticket-unavailable')).toHaveCount(0, { timeout: 10_000 });
  });
});

// ─── Jira detail panel ───────────────────────────────────────────────────────

const JIRA_WS: WorkspaceDocument = {
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: 'ws-e2eun1',
  name: 'Unavailable Jira',
  order: 0,
  backend: { kind: 'jira', siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '', credentialRef: 'jira-1' },
  ai: { credentialRef: null },
  folders: [{ id: 'folder-j', name: 'Projects', order: 0, parentId: null, projectIds: ['DEMO'] }],
  boards: {},
  dismissals: {},
};

test.describe('Jira detail panel: unavailable states, Runway references and Remove local reference (VERM-204)', () => {
  test('each ticket class has its own state; the Runway keeps the references; Remove changes only the local Runway', async () => {
    const app = await launchAppWithUserDataDir(freshUserDataDir(), {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
      VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({ 'DEMO-901': 404, 'DEMO-902': 403, 'DEMO-903': 410 }),
    });
    try {
      const page = await app.firstWindow();
      await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
      expect((await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), JIRA_WS)).ok).toBe(true);
      await page.reload();
      await tid(page, 'workspace-switcher').click();
      await page.locator('[data-testid="workspace-menu-item"]').filter({ hasText: 'Unavailable Jira' }).click();
      await expect(tid(page, 'jira-workspace-board')).toBeVisible();
      await seed(page, JIRA_WS.workspaceId, ['jira:DEMO-101', 'jira:DEMO-901', 'jira:DEMO-902', 'jira:DEMO-903']);
      // Seeded behind the board's back: read the Runway again.
      await page.reload();
      await expect(tid(page, 'jira-workspace-board')).toBeVisible({ timeout: 15_000 });

      // All tasks (the Jira board) names them.
      await expect(page.locator('[data-testid="jira-unreadable-refs-item"]')).toHaveCount(3);

      await tid(page, 'nav-runway').click();
      const row = (id: string) => page.locator(`[data-testid="runway-row"][data-item-id="${id}"]`);
      for (const [id, state, title] of [
        ['jira:DEMO-901', 'missing-or-unreadable', UNAVAILABLE],
        ['jira:DEMO-902', 'not-readable', 'Permission denied.'],
        ['jira:DEMO-903', 'missing', 'The tracker reports that this resource is gone.'],
      ] as const) {
        await expect(row(id)).toHaveAttribute('data-state', state);
        await row(id).locator('[data-testid="runway-open-unreadable"]').click();
        await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', state);
        await expect(tid(page, 'ticket-unavailable-title')).toHaveText(title);
        await expect(tid(page, 'ticket-unavailable-open')).toHaveText('Open in Jira');
        await tid(page, 'ticket-unavailable-keep').click();
        await expect(tid(page, 'jira-issue-detail-panel')).toHaveCount(0);
      }
      expect(await storedOrder(page, JIRA_WS.workspaceId)).toEqual(['jira:DEMO-101', 'jira:DEMO-901', 'jira:DEMO-902', 'jira:DEMO-903']);

      await row('jira:DEMO-902').locator('[data-testid="runway-open-unreadable"]').click();
      await tid(page, 'ticket-unavailable-remove').click();
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toContainText(SQLITE);
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toContainText('The ticket in Jira is not changed or deleted.');
      await tid(page, 'ticket-unavailable-remove-confirm').click();
      await expect.poll(() => storedOrder(page, JIRA_WS.workspaceId)).toEqual(['jira:DEMO-101', 'jira:DEMO-901', 'jira:DEMO-903']);
    } finally {
      await app.close();
    }
  });
});
