/**
 * File ▸ Restore… (VERM-272): the round trip. A backup made by File ▸ Backup…
 * in one isolated installation is restored into a second one through the
 * native open dialog and the confirmation (both stubbed in the main process,
 * the e2e seam). After the restore the app quits (the e2e build never
 * relaunches itself, except in the AppImage test, where a script stands in for
 * the AppImage); its data then matches the backup, and it starts again
 * on that data. Cancel and an invalid archive leave everything as it was.
 * While one restore waits for its confirmation, a second Restore… and a
 * Backup… are refused with a message (VERM-272 corrections).
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unzipSync } from 'fflate';
import { BACKUP_CREDENTIAL_WARNING } from '../src/shared/backupArchive';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';

interface Shown {
  type?: string;
  message: string;
  detail?: string;
}

const SETTINGS_FILES = ['app-config.json', 'workspace-storage.json', 'active-workspace.json', 'workspace-config.json', 'field-identity.json'];

async function ready(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="nav-project"]', { timeout: 15_000 });
  return page;
}

// The e2e seam: the save and open dialogs answer with `file` (null = Cancel);
// a message box is recorded, and a confirmation (type warning) answers
// `confirm` (0 = Restore, 1 = Cancel; -1 = wait until `release(app, n)`).
// `holdResult` makes the success message wait for `release` too.
// Each message is also appended to `log` (when given), which outlives the
// process: after a restore the app quits straight after its last message.
async function stubDialogs(app: ElectronApplication, file: string | null, confirm = 0, log = '', holdResult = false): Promise<void> {
  await app.evaluate(({ dialog }, [target, answer, logFile, holdInfo]) => {
    const g = globalThis as unknown as { __shown: unknown[] };
    g.__shown = [];
    const fsm = (process as unknown as { getBuiltinModule(id: string): typeof import('node:fs') }).getBuiltinModule('node:fs');
    const save = async () => (target === null ? { canceled: true, filePath: '' } : { canceled: false, filePath: target });
    const open = async () => (target === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [target] });
    const box = async (...args: unknown[]) => {
      const opts = args.find((a) => typeof a === 'object' && a !== null && 'message' in (a as object)) as { type?: string; message: string; detail?: string };
      const entry = { type: opts.type, message: opts.message, detail: opts.detail };
      g.__shown.push(entry);
      if (logFile) fsm.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
      if ((opts.type === 'warning' && answer === -1) || (opts.type === 'info' && holdInfo)) {
        return new Promise((resolve) => {
          (g as unknown as { __release: (n: number) => void }).__release = (n: number) => resolve({ response: n, checkboxChecked: false });
        });
      }
      return { response: opts.type === 'warning' ? answer : 0, checkboxChecked: false };
    };
    const d = dialog as unknown as Record<string, unknown>;
    d.showSaveDialog = save;
    d.showOpenDialog = open;
    d.showMessageBox = box;
  }, [file, confirm, log, holdResult] as const);
}

async function release(app: ElectronApplication, response: number): Promise<void> {
  await app.evaluate((_e, n) => (globalThis as unknown as { __release: (n: number) => void }).__release(n), response);
}

async function shown(app: ElectronApplication): Promise<Shown[]> {
  return app.evaluate(() => (globalThis as unknown as { __shown: Shown[] }).__shown);
}

async function choose(app: ElectronApplication, id: 'file-backup' | 'file-restore'): Promise<void> {
  await app.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
    if (!item) throw new Error(`${itemId} is not in the application menu`);
    item.click();
  }, id);
}

function runwayRows(dir: string): string[] {
  const db = new DatabaseSync(path.join(dir, 'runway-metadata.sqlite'), { readOnly: true });
  try {
    return (db.prepare('SELECT workspace_id, issue_id FROM runway_entry ORDER BY workspace_id, issue_id').all() as Array<Record<string, string>>).map((r) => `${r.workspace_id}/${r.issue_id}`);
  } finally {
    db.close();
  }
}

function settingsImage(dir: string): Record<string, string> {
  return Object.fromEntries(
    SETTINGS_FILES.map((n) => {
      const p = path.join(dir, n);
      return [n, fs.existsSync(p) ? createHash('sha256').update(fs.readFileSync(p)).digest('hex') : 'absent'];
    }),
  );
}

test.describe('File ▸ Restore…', () => {
  let app: ElectronApplication | undefined;
  let outDir: string;
  let zip: string;

  // Installation A: populated, then backed up.
  test.beforeEach(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vermilian-e2e-restore-'));
    zip = path.join(outDir, 'backup.zip');
    const a = await launchAppWithUserDataDir(freshUserDataDir());
    try {
      const page = await ready(a);
      for (const issueId of ['jira:SRC-1', 'jira:SRC-2', 'jira:SRC-3']) {
        const r = await page.evaluate((i) => window.vermilian.runwayUpdate({ workspaceId: 'workspace-source', issueId: i, patch: { focus: true } }), issueId);
        expect(r.ok).toBe(true);
      }
      await stubDialogs(a, zip);
      await choose(a, 'file-backup');
      await expect.poll(async () => (await shown(a)).map((s) => s.message), { timeout: 15_000 }).toEqual(['Backup complete.']);
    } finally {
      await a.close();
    }
  });

  test.afterEach(async () => {
    await app?.close().catch(() => undefined);
    app = undefined;
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('restores a backup into a second installation, which then starts on the restored data', async () => {
    const dir = freshUserDataDir();
    app = await launchAppWithUserDataDir(dir);
    const page = await ready(app);
    const r = await page.evaluate(() => window.vermilian.runwayUpdate({ workspaceId: 'workspace-dest', issueId: 'jira:DST-1', patch: { focus: true } }));
    expect(r.ok).toBe(true);
    const storageBefore = settingsImage(dir)['workspace-storage.json'];

    const log = path.join(outDir, 'shown.jsonl');
    await stubDialogs(app, zip, 0, log, true);
    const exited = new Promise<void>((resolve) => app!.process().once('exit', () => resolve()));
    await choose(app, 'file-restore');
    await expect.poll(async () => (await shown(app!)).length, { timeout: 15_000 }).toBe(2);
    // Between the restore and the restart, the window still asks for writes: one
    // that queues on the write gate (a Runway edit, a setting) and one that
    // does not (the workspace layout). None may reach the restored data, and
    // the quit must not wait for them (Kevin, 2026-12-21).
    await page.evaluate(() => {
      const g = window as unknown as { __late: string[] };
      g.__late = [];
      const v = window.vermilian;
      void v.runwayUpdate({ workspaceId: 'workspace-late', issueId: 'jira:LATE-1', patch: { focus: true } }).then(() => g.__late.push('runway'));
      void v.saveConfig({ theme: 'light' }).then(() => g.__late.push('settings'));
      void v.saveWorkspaceConfig({ version: 1, workspaces: [], activeWorkspaceId: 'late' }, null).then(() => g.__late.push('layout'));
    });
    await page.waitForTimeout(1_500);
    expect(await page.evaluate(() => (window as unknown as { __late: string[] }).__late)).toEqual([]);
    const releasedAt = Date.now();
    await release(app, 0).catch(() => undefined); // the app may exit before it answers
    await exited;
    // An ordinary quit, not the 10 s hard exit behind it.
    expect(Date.now() - releasedAt).toBeLessThan(8_000);
    app = undefined;
    const messages = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Shown);
    expect(messages).toHaveLength(2);
    // The confirmation names the backup's time, version and storage mode.
    expect(messages[0].type).toBe('warning');
    expect(messages[0].message).toBe('Replace this computer\'s Vermilian data with the backup?');
    expect(messages[0].detail).toMatch(/Backup made .* by Vermilian \d+\.\d+\.\d+ \(linux\); workspace storage: (legacy|per-workspace)\./);
    expect(messages[0].detail).toContain('Workspace configuration held in YouTrack');
    expect(messages[0].detail).toMatch(/workspace storage setting \(workspace-storage\.json, (legacy|per-workspace)\) is kept as it is/);
    expect(messages[0].detail).toContain(BACKUP_CREDENTIAL_WARNING);
    expect(messages[0].detail).not.toMatch(/Credentials are never in a backup|never in it/);
    expect(messages[1]).toMatchObject({ type: 'info', message: 'Restore complete. Vermilian will now restart.' });

    // The data now matches the backup.
    const entries = unzipSync(fs.readFileSync(zip));
    expect(runwayRows(dir)).toEqual(['workspace-source/jira:SRC-1', 'workspace-source/jira:SRC-2', 'workspace-source/jira:SRC-3']);
    // The storage marker is never written by a restore.
    expect(settingsImage(dir)['workspace-storage.json']).toBe(storageBefore);
    for (const n of SETTINGS_FILES.filter((f) => f !== 'workspace-storage.json')) {
      const p = path.join(dir, n);
      if (entries[n]) expect(fs.readFileSync(p).equals(Buffer.from(entries[n])), n).toBe(true);
      else expect(fs.existsSync(p), n).toBe(false);
    }
    const restored = new DatabaseSync(path.join(dir, 'vermilian-state.sqlite'), { readOnly: true });
    try {
      expect((restored.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
      // The restore path clears the backup's own marker.
      expect((restored.prepare('SELECT count(*) AS n FROM backup_meta').get() as { n: number }).n).toBe(0);
    } finally {
      restored.close();
    }
    // What was replaced is kept.
    expect(fs.readdirSync(path.join(dir, 'state-backups')).some((n) => n.includes('pre-recovery'))).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'runway-backups')).length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(dir, 'backup-restore-staging'))).toBe(false);

    // It starts again on the restored data.
    app = await launchAppWithUserDataDir(dir);
    const again = await ready(app);
    const after = await again.evaluate(() => window.vermilian.runwayUpdate({ workspaceId: 'workspace-source', issueId: 'jira:SRC-4', patch: { focus: true } }));
    expect(after.ok).toBe(true);
  });

  // A script stands in for the AppImage, so nothing outside the harness starts:
  // it records the arguments it was given (Kevin, 2026-12-21).
  test('in an AppImage, the restart runs the original file with the same command line', async () => {
    test.skip(process.platform !== 'linux', 'AppImages are Linux only');
    const dir = freshUserDataDir();
    const recorded = path.join(outDir, 'relaunched.txt');
    const appImage = path.join(outDir, 'Stand-in.AppImage');
    fs.writeFileSync(appImage, `#!/bin/sh\nprintf '%s\\n' "$@" > '${recorded}.part' && mv '${recorded}.part' '${recorded}'\n`, { mode: 0o755 });
    app = await launchAppWithUserDataDir(dir, { APPIMAGE: appImage, VERMILIAN_E2E_RELAUNCH: '1' });
    await ready(app);
    const args = await app.evaluate(() => process.argv.slice(1));
    expect(args).toContain(`--user-data-dir=${dir}`);
    await stubDialogs(app, zip);
    const exited = new Promise<void>((resolve) => app!.process().once('exit', () => resolve()));
    await choose(app, 'file-restore').catch(() => undefined); // the app may exit before it answers
    await exited;
    app = undefined;
    await expect.poll(() => fs.existsSync(recorded), { timeout: 10_000 }).toBe(true);
    expect(fs.readFileSync(recorded, 'utf8').trimEnd().split('\n')).toEqual(['--appimage-extract-and-run', ...args]);
    expect(runwayRows(dir)).toEqual(['workspace-source/jira:SRC-1', 'workspace-source/jira:SRC-2', 'workspace-source/jira:SRC-3']);
  });

  test('cancelling the confirmation, or the file dialog, changes nothing', async () => {
    const dir = freshUserDataDir();
    app = await launchAppWithUserDataDir(dir);
    const page = await ready(app);
    await page.evaluate(() => window.vermilian.runwayUpdate({ workspaceId: 'workspace-dest', issueId: 'jira:DST-1', patch: { focus: true } }));
    const before = { rows: runwayRows(dir), settings: settingsImage(dir) };

    await stubDialogs(app, zip, 1);
    await choose(app, 'file-restore');
    await expect.poll(async () => (await shown(app!)).length, { timeout: 15_000 }).toBe(1);
    await new Promise((r) => setTimeout(r, 500));
    expect((await shown(app)).map((s) => s.type)).toEqual(['warning']);

    await stubDialogs(app, null);
    await choose(app, 'file-restore');
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await shown(app)).toEqual([]);

    expect(runwayRows(dir)).toEqual(before.rows);
    expect(settingsImage(dir)).toEqual(before.settings);
    // Still running and writing.
    const r = await page.evaluate(() => window.vermilian.runwayUpdate({ workspaceId: 'workspace-dest', issueId: 'jira:DST-2', patch: { focus: true } }));
    expect(r.ok).toBe(true);
  });

  test('an invalid archive is refused with a reason and changes nothing', async () => {
    const dir = freshUserDataDir();
    app = await launchAppWithUserDataDir(dir);
    const page = await ready(app);
    await page.evaluate(() => window.vermilian.runwayUpdate({ workspaceId: 'workspace-dest', issueId: 'jira:DST-1', patch: { focus: true } }));
    const before = { rows: runwayRows(dir), settings: settingsImage(dir) };

    const bad = path.join(outDir, 'damaged.zip');
    const raw = fs.readFileSync(zip);
    fs.writeFileSync(bad, raw.subarray(0, Math.floor(raw.length / 2)));
    await stubDialogs(app, bad, 0);
    await choose(app, 'file-restore');
    await expect.poll(async () => (await shown(app!)).length, { timeout: 15_000 }).toBe(1);
    const [msg] = await shown(app);
    expect(msg).toMatchObject({ type: 'error', message: 'Nothing was restored.' });
    expect(msg.detail).toMatch(/Nothing was changed/);
    expect(runwayRows(dir)).toEqual(before.rows);
    expect(settingsImage(dir)).toEqual(before.settings);
  });

  test('while a restore waits for its confirmation, a second Restore… and a Backup… are refused with a message', async () => {
    const dir = freshUserDataDir();
    app = await launchAppWithUserDataDir(dir);
    const page = await ready(app);
    await page.evaluate(() => window.vermilian.runwayUpdate({ workspaceId: 'workspace-dest', issueId: 'jira:DST-1', patch: { focus: true } }));
    const before = { rows: runwayRows(dir), settings: settingsImage(dir), zip: createHash('sha256').update(fs.readFileSync(zip)).digest('hex') };

    await stubDialogs(app, zip, -1);
    await choose(app, 'file-restore');
    await expect.poll(async () => (await shown(app!)).map((s) => s.type), { timeout: 15_000 }).toEqual(['warning']);

    // The first restore is waiting on its confirmation.
    await choose(app, 'file-backup');
    await choose(app, 'file-restore');
    await expect.poll(async () => (await shown(app!)).length, { timeout: 15_000 }).toBe(3);
    const refusals = (await shown(app)).slice(1).sort((x, y) => x.message.localeCompare(y.message));
    expect(refusals).toEqual([
      { type: 'error', message: 'The backup was not started.', detail: expect.stringMatching(/restore is in progress/) },
      { type: 'error', message: 'The restore was not started.', detail: expect.stringMatching(/restore is in progress/) },
    ]);

    await release(app, 1); // Cancel the first
    await new Promise((r) => setTimeout(r, 500));
    expect((await shown(app)).length).toBe(3);
    expect(runwayRows(dir)).toEqual(before.rows);
    expect(settingsImage(dir)).toEqual(before.settings);
    // The refused backup did not write over the chosen file.
    expect(createHash('sha256').update(fs.readFileSync(zip)).digest('hex')).toBe(before.zip);

    // Once it has finished, Restore… can be chosen again.
    await stubDialogs(app, null);
    await choose(app, 'file-restore');
    await new Promise((r) => setTimeout(r, 500));
    expect(await shown(app)).toEqual([]);
  });
});
