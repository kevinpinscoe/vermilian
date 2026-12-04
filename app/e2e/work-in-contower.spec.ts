/**
 * Work in ConTower button (VERM-127, epic VERM-124): the one explicit action
 * on the YouTrack and Jira ticket detail panels that asks ConTower to open or
 * start work on the ticket.
 *
 * A fake ConTower is served from this test process on a temporary owner-only
 * Unix socket and answers with the contract fixtures (requestId echoed), so
 * the packaged app's real client path runs end to end with no TCP. It records
 * every request, which is how "only a click sends" and "a double-click sends
 * one request" are asserted. Synthetic keys, names and hosts only.
 */

import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { test, expect, type Page, type ElectronApplication } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { expectDialogLayout } from './helpers/dialogLayout';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const FIXTURES = path.join(__dirname, '..', 'src', 'shared', 'fixtures', 'contower');
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
const CLOUD_ID = '0b9e7c1a-5d3f-4e2a-9c61-7f0a2b3c4d5e';

let app: ElectronApplication | undefined;
let server: http.Server | undefined;
let dir: string;
let sock: string;
/** Every /v1/work body ConTower received, parsed. */
let received: Array<{ version: number; requestId: string; ticket: Record<string, unknown>; followsRequestId?: string; choice?: Record<string, unknown> }>;
/** The /v1/health fixture: version 1 only, or versions 1 and 2 (VERM-131). */
let healthWith: string;
/** The fixture the next /v1/work answer is built from; a follow-up (a request with a choice) uses `followUpWith`. */
let answerWith: string;
let followUpWith: string;
/** Milliseconds to hold each /v1/work answer. */
let delayMs: number;

test.beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm-ct127-')); // 0700
  sock = path.join(dir, 'api.sock');
  received = [];
  answerWith = 'result-started.json';
  followUpWith = 'result-focused.json';
  delayMs = 0;
  healthWith = 'health.json';
});

test.afterEach(async () => {
  await app?.close();
  app = undefined;
  await stopConTower();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function startConTower() {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (req.method === 'GET' && req.url === '/v1/health') return send(200, fixture(healthWith));
      if (req.method === 'POST' && req.url === '/v1/work') {
        const request = JSON.parse(body);
        received.push(request);
        // A ConTower answers in the version it was asked in.
        const reply = { ...fixture(request.choice ? followUpWith : answerWith), requestId: request.requestId, version: request.version };
        setTimeout(() => send(200, reply), delayMs);
        return;
      }
      send(404, {});
    });
  });
  await new Promise<void>((r) => server!.listen(sock, r));
  fs.chmodSync(sock, 0o600);
}

async function stopConTower() {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
}

/** A profile with ConTower turned on, pointed at the fake's socket. */
function profileWithConTower(): string {
  const userData = freshUserDataDir();
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'app-config.json'), JSON.stringify({ contower: { enabled: true, socketPath: sock } }));
  return userData;
}

const clientCalls = (page: Page) => page.evaluate(async () => (await window.vermilian.debugGetContowerCalls?.()) ?? -1);

async function openYouTrackTicket(page: Page, project = 'Test Project', taskId = '0-e1-1', key = 'TEST-1') {
  await page.waitForSelector('[data-testid="nav-project"]', { timeout: 15_000 });
  await page.locator('[data-testid="nav-project"]').filter({ hasText: project }).first().click();
  await page.locator(`[data-task-id="${taskId}"] [data-testid="issue-id"]`).click();
  await expect(tid(page, 'task-detail-panel')).toBeVisible();
  await expect(tid(page, 'detail-issue-id')).toHaveText(key);
}

// CTW-45 is entity 2-45 in the fake YouTrack (VERMILIAN_E2E_YT_CONTOWER_FIXTURES).
const openCtw45 = (page: Page) => openYouTrackTicket(page, 'ConTower Handoff', '2-45', 'CTW-45');

async function openJiraWorkspace(page: Page, workspaceId: string) {
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
  // Fictional values only (ADR-0011 §10). No cloudId yet.
  const jira: WorkspaceDocument = {
    schema: WORKSPACE_SCHEMA_VERSION,
    workspaceId,
    name: 'Jira ConTower',
    order: 0,
    backend: { kind: 'jira', siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '', credentialRef: 'jira-1' },
    ai: { credentialRef: null },
    folders: [{ id: 'folder-j', name: 'Projects', order: 0, parentId: null, projectIds: ['DEMO'] }],
    boards: {},
    dismissals: {},
  };
  expect((await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), jira)).ok).toBe(true);
  await page.reload();
  await tid(page, 'workspace-switcher').click();
  await page.locator('[data-testid="workspace-menu-item"]').filter({ hasText: 'Jira ConTower' }).click();
  await expect(tid(page, 'jira-workspace-board')).toBeVisible({ timeout: 15_000 });
  await page.locator('[data-testid="jira-card"][data-issue-key="DEMO-102"]').click();
  await expect(tid(page, 'jira-issue-detail-panel')).toBeVisible();
  await expect(tid(page, 'jira-detail-summary')).toBeVisible();
}

test('the button is hidden while ConTower is off in Settings', async () => {
  app = await launchAppWithUserDataDir(freshUserDataDir());
  const page = await app.firstWindow();
  await openYouTrackTicket(page);
  await expect(tid(page, 'detail-start-timer')).toBeVisible();
  await expect(tid(page, 'work-in-contower-btn')).toHaveCount(0);
  expect(await clientCalls(page)).toBe(0);
});

test('YouTrack panel: only a click sends; the outcome names the host and lane; a double-click sends one request', async () => {
  await startConTower();
  app = await launchAppWithUserDataDir(profileWithConTower(), { VERMILIAN_E2E_YT_CONTOWER_FIXTURES: '1' });
  const page = await app.firstWindow();
  await openCtw45(page);
  const button = tid(page, 'work-in-contower-btn');
  const result = tid(page, 'work-in-contower-result');
  await expect(button).toBeVisible();

  // Opening the ticket and a Runway move from the panel send nothing.
  await tid(page, 'detail-runway-add-end').click();
  await expect(tid(page, 'detail-runway-number')).toHaveText(/^#\d+$/);
  expect(received).toEqual([]);
  expect(await clientCalls(page)).toBe(0);
  await expect(result).toHaveCount(0);

  // Started: host and lane. Identity is the workspace's server and the entity ID.
  const started = fixture('result-started.json');
  await button.click();
  await expect(result).toHaveAttribute('data-outcome', 'started');
  await expect(result).toContainText(`Started CTW-45 in ConTower on ${started.host}: lane ${started.lane.laneName}.`);
  expect(received).toHaveLength(1);
  expect(received[0].ticket).toMatchObject({ tracker: 'youtrack', instance: 'http://e2e.local', nativeId: '2-45', key: 'CTW-45' });
  // A ConTower that lists only version 1 is asked in version 1 (VERM-131).
  expect(received[0].version).toBe(1);

  // Focused through the Ticket field mapping.
  answerWith = 'result-focused-via-mapping.json';
  await button.click();
  await expect(result).toHaveAttribute('data-outcome', 'focused');
  await expect(result).toContainText('Ticket field');

  // Full capacity.
  answerWith = 'result-no-capacity.json';
  await button.click();
  await expect(result).toHaveAttribute('data-outcome', 'no-capacity');
  await expect(result).toContainText('busy');

  // A double-click while ConTower is answering is one request.
  answerWith = 'result-started.json';
  delayMs = 800;
  const before = received.length;
  await button.dblclick();
  await expect(result).toHaveAttribute('data-outcome', 'started');
  expect(received.length - before).toBe(1);
  expect(new Set(received.map((r) => r.requestId)).size).toBe(received.length);

  // ConTower stopped: unavailable, with what to do.
  await stopConTower();
  await button.click();
  await expect(result).toHaveAttribute('data-outcome', 'unavailable');
  await expect(result).toContainText('ConTower is not running');
});

test('Jira panel: a missing cloudId is detected on the click, saved on the workspace, and the request is sent', async () => {
  await startConTower();
  answerWith = 'result-focused.json';
  app = await launchAppWithUserDataDir(profileWithConTower(), {
    VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
    VERMILIAN_E2E_JIRA_CLOUD_ID: CLOUD_ID,
  });
  const page = await app.firstWindow();
  await openJiraWorkspace(page, 'ws-e2ejct127');
  const button = tid(page, 'work-in-contower-btn');
  await expect(button).toBeVisible();
  expect(received).toEqual([]);

  const focused = fixture('result-focused.json');
  await button.click();
  const result = tid(page, 'work-in-contower-result');
  await expect(result).toHaveAttribute('data-outcome', 'focused');
  await expect(result).toContainText(`In ConTower on ${focused.host}: lane ${focused.lane.laneName}.`);
  expect(received).toHaveLength(1);
  expect(received[0].ticket).toMatchObject({ tracker: 'jira', instance: CLOUD_ID, nativeId: '10002', key: 'DEMO-102' });
  expect(received[0].ticket.url).toBe('https://example.atlassian.net/browse/DEMO-102');

  await expect
    .poll(async () => {
      const r = await page.evaluate(() => window.vermilian.readWorkspaceArticle('ws-e2ejct127'));
      return r.ok && r.entry.status === 'ok' && r.entry.document.backend.kind === 'jira' ? r.entry.document.backend.cloudId : null;
    })
    .toBe(CLOUD_ID);
});

test('Jira panel: when the cloudId cannot be detected, nothing is sent and the step is named', async () => {
  await startConTower();
  app = await launchAppWithUserDataDir(profileWithConTower(), { VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace' });
  const page = await app.firstWindow();
  await openJiraWorkspace(page, 'ws-e2ejcu127');
  await tid(page, 'work-in-contower-btn').click();
  const result = tid(page, 'work-in-contower-result');
  await expect(result).toHaveAttribute('data-outcome', 'not-sent');
  await expect(result).toContainText('https://example.atlassian.net');
  await expect(result).toContainText('site URL');
  expect(received).toEqual([]);
});

// ── VERM-128: the two choices the v1 contract can ask for ────────────────────

test('choose-lane: the chooser lists each candidate; the chosen lane goes back linked to the first request; Cancel sends nothing', async () => {
  await startConTower();
  answerWith = 'result-choose-lane.json';
  followUpWith = 'result-focused.json';
  app = await launchAppWithUserDataDir(profileWithConTower(), { VERMILIAN_E2E_YT_CONTOWER_FIXTURES: '1' });
  const page = await app.firstWindow();
  await openCtw45(page);
  const button = tid(page, 'work-in-contower-btn');
  const dialog = page.locator('#contower-choose-lane-modal');
  const choose = fixture('result-choose-lane.json');

  // Cancel: the dialog closes and nothing further is sent.
  await button.click();
  await expectDialogLayout('contower-choose-lane', dialog, dialog.getByRole('heading', { name: 'Choose a ConTower lane', exact: true }), {
    Cancel: tid(page, 'contower-choice-cancel'),
  });
  const rows = tid(page, 'contower-lane-candidate');
  await expect(rows).toHaveCount(choose.candidates.length);
  for (const c of choose.candidates) {
    const row = rows.filter({ has: page.locator(`text="${c.laneName}"`) }).first();
    await expect(row).toContainText(choose.host);
    await expect(row).toContainText(c.state);
    await expect(row).toContainText(c.ticketKey);
  }
  await tid(page, 'contower-choice-cancel').click();
  await expect(dialog).toHaveCount(0);
  await expect(tid(page, 'work-in-contower-result')).toHaveCount(0);
  expect(received).toHaveLength(1);

  // Choose the second lane: a follow-up with a new request ID, linked to the one that asked.
  await button.click();
  await expect(rows).toHaveCount(choose.candidates.length);
  expect(received).toHaveLength(2);
  const asked = received[1];
  await rows.nth(1).getByRole('button', { name: 'Use this lane' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(tid(page, 'work-in-contower-result')).toHaveAttribute('data-outcome', 'focused');
  expect(received).toHaveLength(3);
  const followUp = received[2];
  expect(followUp.choice).toEqual({ kind: 'lane', laneId: choose.candidates[1].laneId });
  expect(followUp.followsRequestId).toBe(asked.requestId);
  expect(followUp.requestId).not.toBe(asked.requestId);
  expect(followUp.ticket).toEqual(asked.ticket);
  expect(asked.choice).toBeUndefined();
});

test('ended-session-known: Start fresh is asked before it is sent; Cancel and Escape send nothing', async () => {
  await startConTower();
  answerWith = 'result-ended-session-known.json';
  followUpWith = 'result-started.json';
  app = await launchAppWithUserDataDir(profileWithConTower(), { VERMILIAN_E2E_YT_CONTOWER_FIXTURES: '1' });
  const page = await app.firstWindow();
  await openCtw45(page);
  const button = tid(page, 'work-in-contower-btn');
  const dialog = page.locator('#contower-start-fresh-modal');
  const ended = fixture('result-ended-session-known.json');

  await button.click();
  await expectDialogLayout('contower-start-fresh', dialog, dialog.getByRole('heading', { name: 'Start fresh in ConTower?', exact: true }), {
    Cancel: tid(page, 'contower-choice-cancel'),
    'Start fresh': tid(page, 'contower-start-fresh'),
  });
  await expect(tid(page, 'contower-start-fresh-message')).toContainText(ended.sessionLabel);
  await expect(tid(page, 'contower-start-fresh-message')).toContainText('not resumed');
  await tid(page, 'contower-choice-cancel').click();
  await expect(dialog).toHaveCount(0);
  expect(received).toHaveLength(1);

  // Escape closes the dialog, sends nothing, and leaves the ticket open.
  await button.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(tid(page, 'task-detail-panel')).toBeVisible();
  expect(received).toHaveLength(2);

  await button.click();
  await expect(dialog).toBeVisible();
  const asked = received[2];
  await tid(page, 'contower-start-fresh').click();
  await expect(tid(page, 'work-in-contower-result')).toHaveAttribute('data-outcome', 'started');
  expect(received).toHaveLength(4);
  expect(received[3].choice).toEqual({ kind: 'start-fresh' });
  expect(received[3].followsRequestId).toBe(asked.requestId);
});

test('Jira panel: Escape on a choice dialog closes the dialog only, and sends nothing', async () => {
  await startConTower();
  answerWith = 'result-choose-lane.json';
  app = await launchAppWithUserDataDir(profileWithConTower(), {
    VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
    VERMILIAN_E2E_JIRA_CLOUD_ID: CLOUD_ID,
  });
  const page = await app.firstWindow();
  await openJiraWorkspace(page, 'ws-e2ejch128');
  await tid(page, 'work-in-contower-btn').click();
  const dialog = page.locator('#contower-choose-lane-modal');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(tid(page, 'jira-issue-detail-panel')).toBeVisible();
  expect(received).toHaveLength(1);
});

test('an unambiguous answer opens no dialog', async () => {
  await startConTower();
  app = await launchAppWithUserDataDir(profileWithConTower(), { VERMILIAN_E2E_YT_CONTOWER_FIXTURES: '1' });
  const page = await app.firstWindow();
  await openCtw45(page);
  for (const name of ['result-started.json', 'result-focused.json', 'result-no-capacity.json', 'result-refused-mapping-ambiguous.json']) {
    answerWith = name;
    await tid(page, 'work-in-contower-btn').click();
    await expect(tid(page, 'work-in-contower-result')).toHaveAttribute('data-outcome', fixture(name).outcome);
    await expect(page.locator('#contower-choose-lane-modal, #contower-start-fresh-modal')).toHaveCount(0);
  }
  expect(received.every((r) => r.choice === undefined)).toBe(true);
});

// ── VERM-131: version 2, resume ──────────────────────────────────────────────

/** `YYYY-MM-DD HH:MM` local, as the chooser shows it. */
function localTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

test('version 2: a resumed answer names the host and lane, and opens no dialog', async () => {
  await startConTower();
  healthWith = 'health-v2.json';
  answerWith = 'result-resumed.json';
  app = await launchAppWithUserDataDir(profileWithConTower(), { VERMILIAN_E2E_YT_CONTOWER_FIXTURES: '1' });
  const page = await app.firstWindow();
  await openCtw45(page);
  const resumed = fixture('result-resumed.json');
  await tid(page, 'work-in-contower-btn').click();
  const result = tid(page, 'work-in-contower-result');
  await expect(result).toHaveAttribute('data-outcome', 'resumed');
  await expect(result).toContainText(`Resumed CTW-45 in ConTower on ${resumed.host}: lane ${resumed.lane.laneName}.`);
  await expect(page.locator('[id^="contower-"][id$="-modal"]')).toHaveCount(0);
  expect(received).toHaveLength(1);
  expect(received[0].version).toBe(2);
  expect(received[0].choice).toBeUndefined();
});

test('choose-session: the chooser shows each session; Resume sends the picked session; Start fresh sits beside; Cancel and Escape send nothing', async () => {
  await startConTower();
  healthWith = 'health-v2.json';
  answerWith = 'result-choose-session.json';
  followUpWith = 'result-resumed.json';
  app = await launchAppWithUserDataDir(profileWithConTower(), { VERMILIAN_E2E_YT_CONTOWER_FIXTURES: '1' });
  const page = await app.firstWindow();
  await openCtw45(page);
  const button = tid(page, 'work-in-contower-btn');
  const dialog = page.locator('#contower-choose-session-modal');
  const choose = fixture('result-choose-session.json');

  await button.click();
  await expectDialogLayout('contower-choose-session', dialog, dialog.getByRole('heading', { name: 'Resume a session in ConTower', exact: true }), {
    Cancel: tid(page, 'contower-choice-cancel'),
    'Start fresh': tid(page, 'contower-start-fresh'),
  });
  await expect(tid(page, 'contower-choose-session-message')).toContainText(`${choose.candidates.length} sessions for CTW-45`);
  await expect(tid(page, 'contower-choose-session-message')).toContainText(choose.host);
  const rows = tid(page, 'contower-session-candidate');
  await expect(rows).toHaveCount(choose.candidates.length);
  for (const [i, c] of choose.candidates.entries()) {
    const row = rows.nth(i);
    await expect(row).toHaveAttribute('data-session-id', c.sessionId);
    await expect(row).toContainText(`ast active ${localTime(c.lastActivityAt)}`);
    await expect(row).toContainText(`Started ${localTime(c.startedAt)} on ${c.host}`);
    await expect(row).toContainText(c.directory);
    if (c.label) await expect(row).toContainText(c.label);
    if (c.branch) await expect(row).toContainText(`branch ${c.branch}`);
  }
  await tid(page, 'contower-choice-cancel').click();
  await expect(dialog).toHaveCount(0);
  await expect(tid(page, 'work-in-contower-result')).toHaveCount(0);
  expect(received).toHaveLength(1);

  // Escape closes the chooser only.
  await button.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(tid(page, 'task-detail-panel')).toBeVisible();
  expect(received).toHaveLength(2);

  // Resume the second session: a version 2 follow-up naming it, linked to the request that asked.
  await button.click();
  await expect(rows).toHaveCount(choose.candidates.length);
  const asked = received[2];
  await rows.nth(1).getByRole('button', { name: 'Resume' }).click();
  await expect(dialog).toHaveCount(0);
  const resumed = fixture('result-resumed.json');
  await expect(tid(page, 'work-in-contower-result')).toHaveAttribute('data-outcome', 'resumed');
  await expect(tid(page, 'work-in-contower-result')).toContainText(`on ${resumed.host}: lane ${resumed.lane.laneName}`);
  expect(received).toHaveLength(4);
  expect(received[3]).toMatchObject({ version: 2, followsRequestId: asked.requestId, choice: { kind: 'resume', sessionId: choose.candidates[1].sessionId } });
  expect(received[3].requestId).not.toBe(asked.requestId);
  expect(received[3].ticket).toEqual(asked.ticket);

  // Start fresh from the chooser.
  followUpWith = 'result-started.json';
  await button.click();
  await expect(dialog).toBeVisible();
  const askedAgain = received[4];
  await tid(page, 'contower-start-fresh').click();
  await expect(tid(page, 'work-in-contower-result')).toHaveAttribute('data-outcome', 'started');
  expect(received).toHaveLength(6);
  expect(received[5]).toMatchObject({ version: 2, followsRequestId: askedAgain.requestId, choice: { kind: 'start-fresh' } });
});

test('session-unavailable: explains what is missing and offers Start fresh; Cancel sends nothing', async () => {
  await startConTower();
  healthWith = 'health-v2.json';
  answerWith = 'result-session-unavailable.json';
  followUpWith = 'result-started.json';
  app = await launchAppWithUserDataDir(profileWithConTower(), { VERMILIAN_E2E_YT_CONTOWER_FIXTURES: '1' });
  const page = await app.firstWindow();
  await openCtw45(page);
  const button = tid(page, 'work-in-contower-btn');
  const dialog = page.locator('#contower-session-unavailable-modal');
  const unavailable = fixture('result-session-unavailable.json');

  await button.click();
  await expectDialogLayout('contower-session-unavailable', dialog, dialog.getByRole('heading', { name: 'The session cannot be resumed', exact: true }), {
    Cancel: tid(page, 'contower-choice-cancel'),
    'Start fresh': tid(page, 'contower-start-fresh'),
  });
  await expect(tid(page, 'contower-session-unavailable-message')).toContainText(unavailable.sessionLabel);
  await expect(tid(page, 'contower-session-unavailable-message')).toContainText(unavailable.host);
  const pieces = tid(page, 'contower-missing-piece');
  await expect(pieces).toHaveCount(unavailable.missing.length);
  for (const [i, m] of unavailable.missing.entries()) {
    await expect(pieces.nth(i)).toHaveText(m.message);
    await expect(pieces.nth(i)).toHaveAttribute('data-code', m.code);
  }
  await expect(dialog).toContainText('not resumed');
  await tid(page, 'contower-choice-cancel').click();
  await expect(dialog).toHaveCount(0);
  expect(received).toHaveLength(1);

  await button.click();
  await expect(dialog).toBeVisible();
  const asked = received[1];
  await tid(page, 'contower-start-fresh').click();
  await expect(tid(page, 'work-in-contower-result')).toHaveAttribute('data-outcome', 'started');
  expect(received).toHaveLength(3);
  expect(received[2]).toMatchObject({ version: 2, followsRequestId: asked.requestId, choice: { kind: 'start-fresh' } });
});

test('Jira panel, version 2: the session chooser resumes the picked session, and session-unavailable offers Start fresh', async () => {
  await startConTower();
  healthWith = 'health-v2.json';
  answerWith = 'result-choose-session.json';
  followUpWith = 'result-resumed.json';
  app = await launchAppWithUserDataDir(profileWithConTower(), {
    VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
    VERMILIAN_E2E_JIRA_CLOUD_ID: CLOUD_ID,
  });
  const page = await app.firstWindow();
  await openJiraWorkspace(page, 'ws-e2ejcs131');
  const button = tid(page, 'work-in-contower-btn');
  const choose = fixture('result-choose-session.json');

  await button.click();
  const chooser = page.locator('#contower-choose-session-modal');
  await expect(chooser).toBeVisible();
  await tid(page, 'contower-session-resume').first().click();
  await expect(chooser).toHaveCount(0);
  await expect(tid(page, 'work-in-contower-result')).toHaveAttribute('data-outcome', 'resumed');
  expect(received).toHaveLength(2);
  expect(received[1]).toMatchObject({ version: 2, followsRequestId: received[0].requestId, choice: { kind: 'resume', sessionId: choose.candidates[0].sessionId } });
  expect(received[1].ticket).toMatchObject({ tracker: 'jira', instance: CLOUD_ID, key: 'DEMO-102' });

  answerWith = 'result-session-unavailable.json';
  followUpWith = 'result-started.json';
  await button.click();
  const explain = page.locator('#contower-session-unavailable-modal');
  await expect(explain).toBeVisible();
  await expect(tid(page, 'contower-missing-piece')).toHaveCount(fixture('result-session-unavailable.json').missing.length);
  // Escape closes the dialog only, and leaves the Jira ticket open.
  await page.keyboard.press('Escape');
  await expect(explain).toHaveCount(0);
  await expect(tid(page, 'jira-issue-detail-panel')).toBeVisible();
  expect(received).toHaveLength(3);
  await button.click();
  await expect(explain).toBeVisible();
  await tid(page, 'contower-start-fresh').click();
  await expect(tid(page, 'work-in-contower-result')).toHaveAttribute('data-outcome', 'started');
  expect(received).toHaveLength(5);
  expect(received[4].choice).toEqual({ kind: 'start-fresh' });
});
