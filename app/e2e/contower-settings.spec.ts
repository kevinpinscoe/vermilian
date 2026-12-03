/**
 * Work in ConTower settings (VERM-126): the optional ConTower connection on
 * this computer. A ConTower stand-in is served from this test process on a
 * temporary owner-only Unix socket, so the real client path is exercised:
 * the packaged app connects to it with Node's http client, no TCP involved.
 */

import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { test, expect, type Page, type ElectronApplication } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { readAppConfig } from './helpers/appConfig';

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
// Vibe puts a TextField's test id on the input itself or on its wrapper.
const field = (page: Page, id: string) => page.locator(`input[data-testid="${id}"], [data-testid="${id}"] input`).first();
const enabledBox = (page: Page) => page.getByRole('checkbox', { name: 'Use ConTower on this computer' });
const HEALTH = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'shared', 'fixtures', 'contower', 'health.json'), 'utf8'));

let app: ElectronApplication | undefined;
let server: http.Server | undefined;
let dir: string;

test.beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm-ct-e2e-')); // 0700
});

test.afterEach(async () => {
  await app?.close();
  app = undefined;
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function serveHealth(sock: string) {
  server = http.createServer((req, res) => {
    res.writeHead(req.url === '/v1/health' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/v1/health' ? HEALTH : {}));
  });
  await new Promise<void>((r) => server!.listen(sock, r));
  fs.chmodSync(sock, 0o600);
}

async function openSettings(page: Page) {
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
  await tid(page, 'topbar-settings-btn').click();
  await expect(tid(page, 'contower-section')).toBeVisible();
}

test('ConTower is off by default and Test connection explains a missing socket', async () => {
  app = await launchAppWithUserDataDir(freshUserDataDir());
  const page = await app.firstWindow();
  await openSettings(page);
  await expect(enabledBox(page)).not.toBeChecked();
  await field(page, 'contower-socket-path').fill(path.join(dir, 'missing.sock'));
  await tid(page, 'contower-test-btn').click();
  await expect(tid(page, 'contower-test-result')).toContainText('ConTower unavailable');
  await expect(tid(page, 'contower-test-result')).toContainText('not running');

  // With the integration off, a work request is refused before any connection.
  const out = await page.evaluate(() =>
    window.vermilian.contowerWork({
      workspaceId: 'any',
      issue: { nativeId: '2-45', key: 'READ-12' },
      requestId: '00000000-0000-4000-8000-000000000001',
    }),
  );
  expect(out.outcome === 'unavailable' || out.outcome === 'not-sent').toBe(true);
});

test('Test connection reaches ConTower over its socket, and the setting is saved on this computer', async () => {
  const sock = path.join(dir, 'api.sock');
  await serveHealth(sock);
  const userData = freshUserDataDir();
  app = await launchAppWithUserDataDir(userData);
  const page = await app.firstWindow();
  await openSettings(page);

  await field(page, 'contower-socket-path').fill(sock);
  await tid(page, 'contower-test-btn').click();
  await expect(tid(page, 'contower-test-result')).toContainText(`ConTower 0.3.0 answered on ${sock}`);

  await enabledBox(page).evaluate((el: HTMLInputElement) => el.click());
  await expect(enabledBox(page)).toBeChecked();
  await tid(page, 'settings-save-btn').click();
  await expect(tid(page, 'contower-section')).toHaveCount(0, { timeout: 15_000 });

  await expect
    .poll(() => readAppConfig(userData)?.contower)
    .toEqual({ enabled: true, socketPath: sock });

  await openSettings(page);
  await expect(enabledBox(page)).toBeChecked();
  await expect(field(page, 'contower-socket-path')).toHaveValue(sock);
});

test('a socket others can open is refused', async () => {
  const sock = path.join(dir, 'api.sock');
  await serveHealth(sock);
  fs.chmodSync(sock, 0o666);
  app = await launchAppWithUserDataDir(freshUserDataDir());
  const page = await app.firstWindow();
  await openSettings(page);
  await field(page, 'contower-socket-path').fill(sock);
  await tid(page, 'contower-test-btn').click();
  await expect(tid(page, 'contower-test-result')).toContainText('not owned by you, or others can open it');
});
