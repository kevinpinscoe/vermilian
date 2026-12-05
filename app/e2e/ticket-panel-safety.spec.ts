/**
 * VERM-204 review corrections (Kevin, 2026-12-05):
 *
 * - Remove local reference: a confirmation authorizes removing exactly one
 *   reference — its workspace, tracker, saved Runway row and tracker context.
 *   Selecting another ticket, switching workspace or changing a credential
 *   while it is open closes it, and nothing is removed.
 * - A failed refresh after a successful read: what was read is kept only when
 *   the tracker could not be reached, marked out of date and read-only, with
 *   deleting and starting a timer off; after a permission failure it is
 *   withheld. A delete confirmation closes when the ticket's availability or
 *   the tracker context changes. A project that fails to refresh is shown as
 *   a failure even when its earlier list is cached.
 * - A Runway reference to a ticket on another tracker is named, kept in its
 *   place and never opened through this workspace's tracker.
 *
 * Synthetic keys and fake trackers only. debugGetIssueWrites counts every
 * ticket write that reached the fake YouTrack; debugGetTicketReads logs every
 * fake ticket read.
 */

import { test, expect, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithEnv, launchAppWithUserDataDir } from './helpers/launch';
import { waitForWorkspaceReady } from './helpers/workspaceReady';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const writes = (page: Page) => page.evaluate(async () => (await window.vermilian.debugGetIssueWrites?.()) ?? -1);
const setFaults = (page: Page, map: Record<string, unknown>) => page.evaluate((m) => window.vermilian.debugSetTicketFaults!(m as never), map);
// A credential save in Settings: moves the tracker context on (a reference no workspace uses).
const credentialSave = (page: Page) =>
  page.evaluate(() => window.vermilian.setCredentialRefSources('youtrack-unused', { command: '', file: '' }));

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

test.describe('Remove local reference is bound to one reference (VERM-204)', () => {
  test('selecting another ticket or changing a credential closes the confirmation; nothing is removed', async () => {
    const app = await launchAppWithEnv({ VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({ 'TEST-2': 404, 'TEST-3': 403 }) });
    try {
      const page = await app.firstWindow();
      await waitForWorkspaceReady(page);
      const ws = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
      await seed(page, ws, ['yt:TEST-1', 'yt:TEST-2', 'yt:TEST-3', 'yt:TEST-4']);
      const order = ['yt:TEST-1', 'yt:TEST-2', 'yt:TEST-3', 'yt:TEST-4'];
      const writesBefore = await writes(page);
      await tid(page, 'nav-runway').click();
      const row = (id: string) => page.locator(`[data-testid="runway-row"][data-item-id="${id}"]`);

      // Open the confirmation for TEST-2, then select TEST-3 instead.
      await row('yt:TEST-2').locator('[data-testid="runway-open-unreadable"]').click();
      await tid(page, 'ticket-unavailable-remove').click();
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toHaveAttribute('data-item-id', 'yt:TEST-2');
      await row('yt:TEST-3').locator('[data-testid="runway-open-unreadable"]').click();
      await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'not-readable');
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toHaveCount(0);
      await expect(tid(page, 'ticket-unavailable-remove')).toBeVisible();
      expect(await storedOrder(page, ws)).toEqual(order);

      // Open it for TEST-3, then change a credential: the context moves on and it closes.
      await tid(page, 'ticket-unavailable-remove').click();
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toHaveAttribute('data-item-id', 'yt:TEST-3');
      expect(await credentialSave(page)).toEqual({ ok: true });
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toHaveCount(0);
      expect(await storedOrder(page, ws)).toEqual(order);

      // A confirmation opened afresh removes exactly the reference it names.
      await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'not-readable');
      await tid(page, 'ticket-unavailable-remove').click();
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toHaveAttribute('data-item-id', 'yt:TEST-3');
      await tid(page, 'ticket-unavailable-remove-confirm').click();
      await expect.poll(() => storedOrder(page, ws)).toEqual(['yt:TEST-1', 'yt:TEST-2', 'yt:TEST-4']);
      expect(await writes(page)).toBe(writesBefore);
    } finally {
      await app.close();
    }
  });

  test('switching workspace closes the confirmation; neither workspace loses a reference', async () => {
    const ytWs = (workspaceId: string, order: number): WorkspaceDocument => ({
      schema: WORKSPACE_SCHEMA_VERSION,
      workspaceId,
      name: `Remove ${workspaceId}`,
      order,
      backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: `youtrack-${order + 1}x` },
      ai: { credentialRef: null },
      folders: [{ id: `folder-${workspaceId}`, name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
      boards: {},
      dismissals: {},
    });
    const app = await launchAppWithUserDataDir(freshUserDataDir(), {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
      VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({ 'TEST-2': 404 }),
    });
    try {
      const page = await app.firstWindow();
      await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
      for (const d of [ytWs('ws-rm-a', 0), ytWs('ws-rm-b', 1)]) {
        expect((await page.evaluate((doc) => window.vermilian.createWorkspaceArticle(doc), d)).ok).toBe(true);
      }
      await page.reload();
      await expect(tid(page, 'workspace-switcher')).toBeVisible({ timeout: 15_000 });
      // A Runway row is added only to the active workspace.
      for (const ws of ['ws-rm-b', 'ws-rm-a']) {
        expect((await page.evaluate((id) => window.vermilian.setActiveWorkspace(id), ws)).ok).toBe(true);
        await seed(page, ws, ['yt:TEST-2', 'yt:TEST-1']);
      }
      await page.reload();
      await expect(tid(page, 'workspace-switcher')).toBeVisible({ timeout: 15_000 });
      const writesBefore = await writes(page);

      await tid(page, 'nav-runway').click();
      await page.locator('[data-testid="runway-row"][data-item-id="yt:TEST-2"] [data-testid="runway-open-unreadable"]').click();
      await tid(page, 'ticket-unavailable-remove').click();
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toHaveAttribute('data-workspace-id', 'ws-rm-a');

      expect((await page.evaluate(() => window.vermilian.setActiveWorkspace('ws-rm-b'))).ok).toBe(true);
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toHaveCount(0);
      expect(await storedOrder(page, 'ws-rm-a')).toEqual(['yt:TEST-2', 'yt:TEST-1']);
      expect(await storedOrder(page, 'ws-rm-b')).toEqual(['yt:TEST-2', 'yt:TEST-1']);
      expect(await writes(page)).toBe(writesBefore);
    } finally {
      await app.close();
    }
  });
});

test.describe('Cancelled confirmations stay cancelled (VERM-204)', () => {
  test('a delete confirmation cancelled by a failed read does not come back when reads recover; deleting needs a new confirmation', async () => {
    const app = await launchAppWithEnv({});
    try {
      const page = await app.firstWindow();
      await waitForWorkspaceReady(page);
      const writesBefore = await writes(page);
      await page.locator('[data-testid="nav-project"]').first().click();
      await page.locator('[data-task-id="0-e1-2"] [data-testid="issue-id"]').click();
      await expect(tid(page, 'detail-body')).toHaveAttribute('data-stale', 'false');
      const key = (await tid(page, 'detail-issue-id').textContent()) ?? '';

      // 1–3. Open the confirmation; a failed refresh closes it.
      await tid(page, 'detail-delete').click();
      await expect(tid(page, 'delete-confirm')).toBeVisible();
      await setFaults(page, { [key]: 'network' });
      await tid(page, 'detail-refresh').click();
      await expect(tid(page, 'delete-confirm')).toHaveCount(0, { timeout: 10_000 });

      // 4–5. Reads recover; the old confirmation does not reappear.
      await setFaults(page, {});
      await tid(page, 'ticket-unavailable-retry').click();
      await expect(tid(page, 'detail-body')).toHaveAttribute('data-stale', 'false', { timeout: 10_000 });
      await expect(tid(page, 'detail-delete')).toBeEnabled();
      await expect(tid(page, 'delete-confirm')).toHaveCount(0);
      expect(await writes(page)).toBe(writesBefore);

      // 6. Deleting needs a new, explicit confirmation.
      await tid(page, 'detail-delete').click();
      await expect(tid(page, 'delete-confirm')).toBeVisible();
      expect(await writes(page)).toBe(writesBefore);
      await tid(page, 'delete-confirm-btn').click();
      await expect.poll(() => writes(page)).toBe(writesBefore + 1);
    } finally {
      await app.close();
    }
  });

  test('a removal confirmation cancelled by a ticket or saved-reference change does not come back when they return', async () => {
    const app = await launchAppWithEnv({ VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({ 'TEST-2': 404, 'TEST-3': 403 }) });
    try {
      const page = await app.firstWindow();
      await waitForWorkspaceReady(page);
      const ws = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
      await seed(page, ws, ['yt:TEST-1', 'yt:TEST-2', 'yt:TEST-3', 'yt:TEST-4']);
      const writesBefore = await writes(page);
      await tid(page, 'nav-runway').click();
      const row = (id: string) => page.locator(`[data-testid="runway-row"][data-item-id="${id}"]`);
      const prompt = tid(page, 'ticket-unavailable-remove-prompt');

      // The ticket changes, then returns.
      await row('yt:TEST-2').locator('[data-testid="runway-open-unreadable"]').click();
      await tid(page, 'ticket-unavailable-remove').click();
      await expect(prompt).toHaveAttribute('data-item-id', 'yt:TEST-2');
      await row('yt:TEST-3').locator('[data-testid="runway-open-unreadable"]').click();
      await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'not-readable');
      await expect(prompt).toHaveCount(0);
      await row('yt:TEST-2').locator('[data-testid="runway-open-unreadable"]').click();
      await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'missing-or-unreadable');
      await expect(tid(page, 'ticket-unavailable-remove')).toBeVisible();
      await expect(prompt).toHaveCount(0);
      expect(await storedOrder(page, ws)).toEqual(['yt:TEST-1', 'yt:TEST-2', 'yt:TEST-3', 'yt:TEST-4']);

      // The saved reference goes (removed from the Runway row itself), then returns.
      await tid(page, 'ticket-unavailable-remove').click();
      await expect(prompt).toHaveAttribute('data-item-id', 'yt:TEST-2');
      // The row's own controls sit under the open panel, which is the point:
      // the reference changes while the confirmation is open. Clicked directly.
      await row('yt:TEST-2').locator('[data-testid="runway-remove"]').dispatchEvent('click');
      await row('yt:TEST-2').locator('[data-testid="runway-remove-confirm"]').dispatchEvent('click');
      await expect.poll(() => storedOrder(page, ws)).toEqual(['yt:TEST-1', 'yt:TEST-3', 'yt:TEST-4']);
      await expect(tid(page, 'ticket-unavailable-remove')).toHaveCount(0); // no saved row: no removal offered
      await expect(prompt).toHaveCount(0);
      await seed(page, ws, ['yt:TEST-2']);
      await row('yt:TEST-1').locator('[data-testid="runway-move-down"]').dispatchEvent('click'); // a Runway edit re-reads the saved rows
      await expect.poll(() => storedOrder(page, ws)).toEqual(['yt:TEST-3', 'yt:TEST-1', 'yt:TEST-4', 'yt:TEST-2']);
      await expect(tid(page, 'ticket-unavailable-remove')).toBeVisible({ timeout: 10_000 });
      await expect(prompt).toHaveCount(0);

      // Removing needs a new confirmation; nothing was removed or written meanwhile.
      expect(await storedOrder(page, ws)).toEqual(['yt:TEST-3', 'yt:TEST-1', 'yt:TEST-4', 'yt:TEST-2']);
      expect(await writes(page)).toBe(writesBefore);
      await tid(page, 'ticket-unavailable-remove').click();
      await expect(prompt).toHaveAttribute('data-item-id', 'yt:TEST-2');
    } finally {
      await app.close();
    }
  });

  test('a removal confirmation cancelled by a workspace switch does not come back on switching back', async () => {
    const ytWs = (workspaceId: string, order: number): WorkspaceDocument => ({
      schema: WORKSPACE_SCHEMA_VERSION,
      workspaceId,
      name: `Return ${workspaceId}`,
      order,
      backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: `youtrack-${order + 1}r` },
      ai: { credentialRef: null },
      folders: [{ id: `folder-${workspaceId}`, name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
      boards: {},
      dismissals: {},
    });
    const app = await launchAppWithUserDataDir(freshUserDataDir(), {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
      VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({ 'TEST-2': 404 }),
    });
    try {
      const page = await app.firstWindow();
      await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
      for (const d of [ytWs('ws-rt-a', 0), ytWs('ws-rt-b', 1)]) {
        expect((await page.evaluate((doc) => window.vermilian.createWorkspaceArticle(doc), d)).ok).toBe(true);
      }
      await page.reload();
      await expect(tid(page, 'workspace-switcher')).toBeVisible({ timeout: 15_000 });
      for (const ws of ['ws-rt-b', 'ws-rt-a']) {
        expect((await page.evaluate((id) => window.vermilian.setActiveWorkspace(id), ws)).ok).toBe(true);
        await seed(page, ws, ['yt:TEST-2', 'yt:TEST-1']);
      }
      await page.reload();
      await expect(tid(page, 'workspace-switcher')).toBeVisible({ timeout: 15_000 });
      const writesBefore = await writes(page);
      await tid(page, 'nav-runway').click();
      const open = () => page.locator('[data-testid="runway-row"][data-item-id="yt:TEST-2"] [data-testid="runway-open-unreadable"]').click();
      await open();
      await tid(page, 'ticket-unavailable-remove').click();
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toHaveAttribute('data-workspace-id', 'ws-rt-a');

      expect((await page.evaluate(() => window.vermilian.setActiveWorkspace('ws-rt-b'))).ok).toBe(true);
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toHaveCount(0);
      expect((await page.evaluate(() => window.vermilian.setActiveWorkspace('ws-rt-a'))).ok).toBe(true);
      await tid(page, 'nav-runway').click();
      await open();
      await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'missing-or-unreadable');
      await expect(tid(page, 'ticket-unavailable-remove')).toBeVisible();
      await expect(tid(page, 'ticket-unavailable-remove-prompt')).toHaveCount(0);
      expect(await storedOrder(page, 'ws-rt-a')).toEqual(['yt:TEST-2', 'yt:TEST-1']);
      expect(await storedOrder(page, 'ws-rt-b')).toEqual(['yt:TEST-2', 'yt:TEST-1']);
      expect(await writes(page)).toBe(writesBefore);
    } finally {
      await app.close();
    }
  });
});

test.describe('A failed refresh after a successful read (VERM-204)', () => {
  test('detail panel: kept and marked out of date only when unreachable; withheld after a permission failure; delete off and its confirmation closed', async () => {
    const app = await launchAppWithEnv({});
    try {
      const page = await app.firstWindow();
      await waitForWorkspaceReady(page);
      const writesBefore = await writes(page);
      await page.locator('[data-testid="nav-project"]').first().click();
      await page.locator('[data-task-id="0-e1-2"] [data-testid="issue-id"]').click();
      await expect(tid(page, 'detail-body')).toHaveAttribute('data-stale', 'false');
      const key = (await tid(page, 'detail-issue-id').textContent()) ?? '';
      await expect(tid(page, 'detail-delete')).toBeEnabled();

      // Unreachable: what was read stays, marked out of date, read-only; delete and timer off.
      await setFaults(page, { [key]: 'network' });
      await tid(page, 'detail-refresh').click();
      await expect(tid(page, 'ticket-stale')).toBeVisible({ timeout: 10_000 });
      await expect(tid(page, 'ticket-stale')).toContainText('may be out of date');
      await expect(tid(page, 'detail-body')).toHaveAttribute('data-stale', 'true');
      await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'network');
      await expect(tid(page, 'detail-delete')).toBeDisabled();
      await expect(tid(page, 'detail-start-timer')).toBeDisabled();

      // Permission denied: nothing read before is shown.
      await setFaults(page, { [key]: 403 });
      await tid(page, 'detail-refresh').click();
      await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'not-readable', { timeout: 10_000 });
      await expect(tid(page, 'detail-body')).toHaveCount(0);
      await expect(tid(page, 'ticket-stale')).toHaveCount(0);
      await expect(tid(page, 'detail-delete')).toBeDisabled();

      // Read again successfully: current, and delete is offered again.
      await setFaults(page, {});
      await tid(page, 'ticket-unavailable-retry').click();
      await expect(tid(page, 'detail-body')).toHaveAttribute('data-stale', 'false', { timeout: 10_000 });
      await expect(tid(page, 'detail-delete')).toBeEnabled();

      // A delete confirmation closes when availability can no longer be established…
      await tid(page, 'detail-delete').click();
      await expect(tid(page, 'delete-confirm')).toBeVisible();
      await setFaults(page, { [key]: 'network' });
      await tid(page, 'detail-refresh').click();
      await expect(tid(page, 'delete-confirm')).toHaveCount(0, { timeout: 10_000 });

      // …and when the tracker context changes.
      await setFaults(page, {});
      await tid(page, 'ticket-unavailable-retry').click();
      await expect(tid(page, 'detail-delete')).toBeEnabled({ timeout: 10_000 });
      await tid(page, 'detail-delete').click();
      await expect(tid(page, 'delete-confirm')).toBeVisible();
      expect(await credentialSave(page)).toEqual({ ok: true });
      await expect(tid(page, 'delete-confirm')).toHaveCount(0);
      expect(await writes(page)).toBe(writesBefore);
    } finally {
      await app.close();
    }
  });

  test('All tasks: a project that fails to refresh is shown as a failure even with its list cached', async () => {
    const app = await launchAppWithEnv({});
    try {
      const page = await app.firstWindow();
      await waitForWorkspaceReady(page);
      await tid(page, 'nav-all-tasks').click();
      const testOne = page.locator('[data-testid="ws-issue-row"][data-issue-id="TEST-1"]');
      await expect(testOne).toBeVisible();
      const item = page.locator('[data-testid="ws-project-failures-item"][data-project="TEST"]');

      // Unreachable: the failure is shown, and the cached list is kept and marked.
      await setFaults(page, { 'project:TEST': 'network' });
      await tid(page, 'ws-refresh').click();
      await expect(item).toHaveAttribute('data-retained', 'true', { timeout: 10_000 });
      await expect(item).toContainText('may be out of date');
      await expect(testOne).toBeVisible();

      // Permission denied: the failure is shown and the cached list is withheld.
      await setFaults(page, { 'project:TEST': 403 });
      await tid(page, 'ws-refresh').click();
      await expect(item).toHaveAttribute('data-retained', 'false', { timeout: 10_000 });
      await expect(item).toContainText('Its tasks are not shown.');
      await expect(testOne).toHaveCount(0);

      await setFaults(page, {});
      await tid(page, 'ws-project-failures-retry').click();
      await expect(tid(page, 'ws-project-failures')).toHaveCount(0);
      await expect(testOne).toBeVisible();
    } finally {
      await app.close();
    }
  });
});

test.describe('Wrong-tracker references (VERM-204)', () => {
  test("a reference to another tracker's ticket is named, kept in place, and never read through this workspace's tracker", async () => {
    const app = await launchAppWithUserDataDir(freshUserDataDir(), { VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace' });
    try {
      const page = await app.firstWindow();
      await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
      // A Jira workspace with a saved Jira row, then turned into a YouTrack one.
      const jira: WorkspaceDocument = {
        schema: WORKSPACE_SCHEMA_VERSION,
        workspaceId: 'ws-wt',
        name: 'Wrong Tracker',
        order: 0,
        backend: { kind: 'jira', siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '', credentialRef: 'jira-1' },
        ai: { credentialRef: null },
        folders: [],
        boards: {},
        dismissals: {},
      };
      expect((await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), jira)).ok).toBe(true);
      await seed(page, 'ws-wt', ['jira:DEMO-101']);
      const read = await page.evaluate(() => window.vermilian.readWorkspaceArticle('ws-wt'));
      if (!read.ok || read.entry.status !== 'ok') throw new Error('workspace article not readable');
      const base = read.entry.document;
      const edited: WorkspaceDocument = {
        ...base,
        backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-wt' },
        folders: [{ id: 'folder-wt', name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
      };
      const saved = await page.evaluate(([b, e]) => window.vermilian.updateWorkspaceArticle(b, e), [base, edited] as const);
      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      await page.reload();
      await expect(tid(page, 'workspace-switcher')).toBeVisible({ timeout: 15_000 });
      expect((await page.evaluate(() => window.vermilian.setActiveWorkspace('ws-wt'))).ok).toBe(true);

      await tid(page, 'nav-all-tasks').click();
      const ref = page.locator('[data-testid="ws-unreadable-refs-item"][data-item-id="jira:DEMO-101"]');
      await expect(ref).toHaveAttribute('data-state', 'wrong-tracker', { timeout: 10_000 });
      await expect(ref).toHaveAttribute('data-openable', 'false');
      await expect(ref).toContainText("Not a ticket on this workspace's tracker.");
      expect(await ref.evaluate((el) => el.tagName)).toBe('SPAN');

      const readsBefore = await page.evaluate(() => window.vermilian.debugGetTicketReads!());
      await ref.click();
      await expect(tid(page, 'task-detail-panel')).toHaveCount(0);
      const readsAfter = await page.evaluate(() => window.vermilian.debugGetTicketReads!());
      expect(readsAfter.filter((r) => r.key.includes('DEMO-101'))).toEqual(readsBefore.filter((r) => r.key.includes('DEMO-101')));
      expect(readsAfter.filter((r) => r.tracker === 'youtrack' && r.key === 'DEMO-101')).toEqual([]);
      expect(await storedOrder(page, 'ws-wt')).toEqual(['jira:DEMO-101']);
    } finally {
      await app.close();
    }
  });
});
