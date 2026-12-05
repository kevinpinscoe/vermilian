/**
 * VERM-203: one ticket availability classification, carried across IPC, for
 * YouTrack and Jira. The fakes fail chosen tickets (VERMILIAN_E2E_TICKET_FAULTS,
 * src/main/api/fakeTicketFaults.ts) with 404, 403, 410, 401, 5xx, no answer or
 * a timeout; each must reach the renderer as its own class, and a failed Jira
 * board-membership check or exact-key lookup must never read as "not in this
 * workspace" or vanish.
 *
 * The detail panels' wording and actions are VERM-204's; this spec checks the
 * classification and that the YouTrack panel no longer shows "[object Object]".
 */

import { test, expect, type Page, type ElectronApplication } from '@playwright/test';
import { freshUserDataDir, launchAppWithEnv, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

const UNAVAILABLE = 'Unavailable — deleted, moved, or not visible to this account.';

// The JSON a classified failure carries in the IPC message, read in the page.
async function ytDetailFailure(page: Page, id: string): Promise<{ text: string; failure: Record<string, unknown> | null }> {
  return page.evaluate(async (issueId) => {
    try {
      await window.vermilian.getIssueDetail(issueId);
      return { text: 'resolved', failure: null };
    } catch (e) {
      const text = String((e as Error).message);
      const m = /⟦vermilian-tracker-failure:(.*)⟧/.exec(text);
      return { text, failure: m ? (JSON.parse(m[1]) as Record<string, unknown>) : null };
    }
  }, id);
}

test.describe('YouTrack: classified failures cross IPC (VERM-203)', () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    app = await launchAppWithEnv({
      VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({
        'TEST-2': 404, 'TEST-3': 403, 'TEST-4': 410, 'TEST-5': 401, 'TEST-6': 503, 'TST2-1': 'network', 'TST2-2': 'timeout',
      }),
    });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="nav-project"]', { timeout: 15_000 });
  });
  test.afterAll(async () => { await app.close(); });

  const cases: Array<[string, Record<string, unknown>]> = [
    ['TEST-2', { scope: 'ticket', state: 'missing-or-unreadable', status: 404 }],
    ['TEST-3', { scope: 'ticket', state: 'not-readable', status: 403 }],
    ['TEST-4', { scope: 'ticket', state: 'missing', status: 410 }],
    ['TEST-5', { scope: 'connection', cause: 'unauthorized', status: 401 }],
    ['TEST-6', { scope: 'connection', cause: 'server', status: 503 }],
    ['TST2-1', { scope: 'connection', cause: 'network', status: null }],
    ['TST2-2', { scope: 'connection', cause: 'timeout', status: null }],
  ];
  for (const [key, expected] of cases) {
    test(`${key}: getIssueDetail carries ${JSON.stringify(expected)}`, async () => {
      const r = await ytDetailFailure(page, key);
      expect(r.text).not.toContain('[object Object]');
      expect(r.failure).toMatchObject(expected);
    });
  }

  test('an unaffected ticket still loads', async () => {
    expect((await ytDetailFailure(page, 'TEST-1')).text).toBe('resolved');
  });

  test('the detail panel shows the classified summary, not "[object Object]"', async () => {
    await page.locator('[data-testid="nav-project"]').first().click();
    await page.waitForSelector('[data-testid="main-table"]', { timeout: 15_000 });
    await page.locator('[data-task-id="0-e1-2"] [data-testid="issue-id"]').click();
    const panel = page.locator('[data-testid="task-detail-panel"]');
    await expect(panel).toContainText(UNAVAILABLE);
    await expect(panel).not.toContainText('[object Object]');
    await expect(panel).not.toContainText(/\bwas deleted\b|\bhas been deleted\b/i);
  });
});

// Fictional values only (ADR-0011 §10).
const JIRA_WS: WorkspaceDocument = {
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: 'ws-e2eav1',
  name: 'Availability',
  order: 0,
  backend: { kind: 'jira', siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '', credentialRef: 'jira-1' },
  ai: { credentialRef: null },
  folders: [{ id: 'folder-j', name: 'Projects', order: 0, parentId: null, projectIds: ['DEMO'] }],
  jiraBoards: [{ id: 2, name: 'Ops tasks' }],
  boards: {},
  dismissals: {},
};

test.describe('Jira: classified failures, board checks and exact-key search (VERM-203)', () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
      VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({
        'DEMO-901': 404, 'DEMO-902': 403, 'DEMO-903': 410, 'DEMO-905': 503, 'DEMO-906': 'network', 'DEMO-907': 'timeout',
        'board:OPS-71': 'network', 'board:OPS-72': 'unknown-key', 'board:OPS-73': 503, 'board:OPS-74': 'timeout',
      }),
    });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    const r = await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), JIRA_WS);
    expect(r.ok).toBe(true);
  });
  test.afterAll(async () => { await app.close(); });

  const detail = (issueKey: string) =>
    page.evaluate((a) => window.vermilian.getWorkspaceJiraIssueDetail(a), { workspaceId: 'ws-e2eav1', issueKey });
  const search = (query: string) =>
    page.evaluate((a) => window.vermilian.searchWorkspaceJiraIssues(a), { workspaceId: 'ws-e2eav1', query });

  const detailCases: Array<[string, Record<string, unknown>]> = [
    ['DEMO-901', { scope: 'ticket', state: 'missing-or-unreadable', status: 404 }],
    ['DEMO-902', { scope: 'ticket', state: 'not-readable', status: 403 }],
    ['DEMO-903', { scope: 'ticket', state: 'missing', status: 410 }],
    ['DEMO-905', { scope: 'connection', cause: 'server', status: 503 }],
    ['DEMO-906', { scope: 'connection', cause: 'network' }],
    ['DEMO-907', { scope: 'connection', cause: 'timeout' }],
  ];
  for (const [key, expected] of detailCases) {
    test(`${key}: the detail read reports ${JSON.stringify(expected)}`, async () => {
      const r = await detail(key);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.failure).toMatchObject(expected);
    });
  }

  test('a ticket in the workspace still loads', async () => {
    expect((await detail('DEMO-101')).ok).toBe(true);
  });

  const boardCases: Array<[string, Record<string, unknown>]> = [
    ['OPS-71', { scope: 'connection', cause: 'network' }],
    ['OPS-72', { scope: 'ticket', state: 'missing-or-unreadable', status: 404 }],
    ['OPS-73', { scope: 'connection', cause: 'server', status: 503 }],
    ['OPS-74', { scope: 'connection', cause: 'timeout' }],
  ];
  for (const [key, expected] of boardCases) {
    test(`${key}: a failed board check is ${JSON.stringify(expected)}, never "not in this workspace"`, async () => {
      const r = await detail(key);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.message).not.toMatch(/is not in one of this workspace/);
        expect(r.failure).toMatchObject(expected);
      }
      const s = await search(key);
      expect(s.ok).toBe(true);
      if (s.ok) expect(s.keyLookup).toMatchObject({ key, failure: expected });
    });
  }

  test('a key the board answered without is refused as outside the workspace, with no failure', async () => {
    const r = await detail('OPS-75');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toMatch(/is not in one of this workspace/);
      expect(r.failure).toBeUndefined();
    }
  });

  test('an exact-key lookup failure keeps the text matches and reports the key', async () => {
    for (const [key, expected] of detailCases) {
      const s = await search(key);
      expect(s.ok, key).toBe(true);
      if (s.ok) {
        expect(Array.isArray(s.issues)).toBe(true);
        expect(s.keyLookup, key).toMatchObject({ key, failure: expected });
      }
    }
  });
});
