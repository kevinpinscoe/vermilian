/**
 * File ▸ Backup… (VERM-271): the application menu, the native Save As dialog
 * (stubbed in the main process, the e2e seam), the backup ZIP of a populated
 * isolated installation, its success message, cancel, and that synthetic
 * secrets placed in safeStorage, a token file and a token command never reach
 * the archive.
 *
 * For the macOS portability check (VERM-277): set VERMILIAN_E2E_KEEP_BACKUP to
 * a directory and the successful run copies the ZIP it made there, as a
 * Fedora-made test archive (synthetic data only) to carry to the Mac.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unzipSync } from 'fflate';
import { BACKUP_CREDENTIAL_WARNING } from '../src/shared/backupArchive';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';

const SECRET_SAFESTORAGE = 'SYNTHETIC-E2E-SAFESTORAGE-SECRET-91ab';
const SECRET_TOKEN_FILE = 'SYNTHETIC-E2E-TOKEN-FILE-SECRET-77cd';
const SECRET_COMMAND = 'SYNTHETIC-E2E-COMMAND-OUTPUT-SECRET-3e02';

interface Shown {
  type?: string;
  message: string;
  detail?: string;
}

async function ready(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="nav-project"]', { timeout: 15_000 });
  return page;
}

// The e2e seam: dialog.showSaveDialog answers with `filePath` (null = Cancel),
// and dialog.showMessageBox records what it was asked to show.
async function stubDialogs(app: ElectronApplication, filePath: string | null): Promise<void> {
  await app.evaluate(({ dialog }, target) => {
    const g = globalThis as unknown as { __shown: unknown[] };
    g.__shown = [];
    const save = async () => (target === null ? { canceled: true, filePath: '' } : { canceled: false, filePath: target });
    const box = async (...args: unknown[]) => {
      const opts = args.find((a) => typeof a === 'object' && a !== null && 'message' in (a as object)) as { type?: string; message: string; detail?: string };
      g.__shown.push({ type: opts.type, message: opts.message, detail: opts.detail });
      return { response: 0, checkboxChecked: false };
    };
    (dialog as unknown as { showSaveDialog: typeof save }).showSaveDialog = save;
    (dialog as unknown as { showMessageBox: typeof box }).showMessageBox = box;
  }, filePath);
}

async function shown(app: ElectronApplication): Promise<Shown[]> {
  return app.evaluate(() => (globalThis as unknown as { __shown: Shown[] }).__shown);
}

async function chooseBackup(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ Menu }) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('file-backup');
    if (!item) throw new Error('File ▸ Backup… is not in the application menu');
    item.click();
  });
}

test.describe('File ▸ Backup…', () => {
  let app: ElectronApplication | undefined;
  let outDir: string;
  let secretDir: string;

  test.beforeEach(() => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vermilian-e2e-backup-'));
    secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vermilian-e2e-backup-secret-'));
  });

  test.afterEach(async () => {
    await app?.close();
    app = undefined;
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(secretDir, { recursive: true, force: true });
  });

  test('the application menu has File ▸ Backup… and keeps Edit, View and Window', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir());
    await ready(app);
    const labels = await app.evaluate(({ Menu }) => (Menu.getApplicationMenu()?.items ?? []).map((i) => ({ label: i.label, sub: i.submenu?.items.map((s) => s.label) ?? [] })));
    const file = labels.find((l) => l.label === 'File');
    expect(file?.sub[0]).toBe('Backup…');
    for (const name of ['Edit', 'View', 'Window']) expect(labels.map((l) => l.label)).toContain(name);
  });

  test('writes a verified ZIP of a populated installation and says where; no secret is in it', async () => {
    const dir = freshUserDataDir();
    fs.writeFileSync(path.join(secretDir, 'token'), SECRET_TOKEN_FILE);
    fs.writeFileSync(path.join(secretDir, 'cmd'), SECRET_COMMAND);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'app-config.json'),
      JSON.stringify({ jiraTokenFile: path.join(secretDir, 'token'), jiraTokenCommand: `cat ${path.join(secretDir, 'cmd')}` }),
    );
    app = await launchAppWithUserDataDir(dir, { VERMILIAN_E2E_SECURE_STORAGE: '1' });
    const page = await ready(app);

    // Populate: Runway rows in the Runway database, a stored synthetic secret.
    for (const [workspaceId, issueId] of [['workspace-default', 'jira:DEMO-101'], ['workspace-other', 'jira:DEMO-102']] as const) {
      const r = await page.evaluate(([w, i]) => window.vermilian.runwayUpdate({ workspaceId: w, issueId: i, patch: { focus: true } }), [workspaceId, issueId] as const);
      expect(r.ok).toBe(true);
    }
    expect(await page.evaluate((v) => window.vermilian.saveCredentialRefSecret('youtrack-backup-e2e', v), SECRET_SAFESTORAGE)).toEqual({ ok: true });
    expect(fs.readdirSync(path.join(dir, 'credentials')).length).toBeGreaterThan(0);

    const dest = path.join(outDir, 'vermilian-backup.zip');
    await stubDialogs(app, dest);
    await chooseBackup(app);
    await expect.poll(async () => (await shown(app!)).length, { timeout: 15_000 }).toBe(1);
    const [msg] = await shown(app);
    expect(msg.type).toBe('info');
    expect(msg.message).toBe('Backup complete.');
    expect(msg.detail).toContain(`Saved to ${dest}`);
    // Before the move to this computer, the message says what is not in it.
    expect(msg.detail).toContain('Workspace configuration held in YouTrack');
    // Kevin, 2026-12-20 (VERM-272): no unconditional claim that secrets are never in a backup.
    expect(msg.detail).toContain(BACKUP_CREDENTIAL_WARNING);
    expect(msg.detail).not.toMatch(/never (in it|included)/);
    expect(fs.readdirSync(outDir)).toEqual(['vermilian-backup.zip']);

    const raw = fs.readFileSync(dest);
    const entries = unzipSync(raw);
    const manifest = JSON.parse(new TextDecoder().decode(entries['manifest.json'])) as {
      kind: string;
      trackerConfigurationExcluded: boolean;
      exclusions: string[];
      files: Array<{ name: string; present: boolean; sha256?: string; size?: number }>;
    };
    expect(manifest.kind).toBe('vermilian-backup');
    expect(manifest.trackerConfigurationExcluded).toBe(true);
    // The manifest states the same credential caveat as the messages (VERM-272).
    expect(manifest.exclusions[0]).toBe(BACKUP_CREDENTIAL_WARNING);
    const present = manifest.files.filter((f) => f.present).map((f) => f.name);
    expect(present).toEqual(expect.arrayContaining(['vermilian-state.sqlite', 'runway-metadata.sqlite', 'app-config.json']));
    expect(Object.keys(entries).sort()).toEqual(['manifest.json', ...present].sort());
    for (const f of manifest.files.filter((x) => x.present)) {
      expect(createHash('sha256').update(entries[f.name]).digest('hex')).toBe(f.sha256);
    }

    // Both databases pass integrity_check; the Runway rows are there.
    const x = fs.mkdtempSync(path.join(os.tmpdir(), 'vermilian-e2e-backup-x-'));
    try {
      for (const name of ['vermilian-state.sqlite', 'runway-metadata.sqlite']) {
        fs.writeFileSync(path.join(x, name), entries[name]);
        const db = new DatabaseSync(path.join(x, name), { readOnly: true });
        try {
          expect((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
          if (name === 'runway-metadata.sqlite') {
            expect((db.prepare('SELECT count(*) AS n FROM runway_entry').get() as { n: number }).n).toBe(2);
          }
        } finally {
          db.close();
        }
      }
    } finally {
      fs.rmSync(x, { recursive: true, force: true });
    }

    // No secret, in the archive bytes or in any entry; no credential store entry.
    for (const secret of [SECRET_SAFESTORAGE, SECRET_TOKEN_FILE, SECRET_COMMAND]) {
      expect(raw.includes(Buffer.from(secret))).toBe(false);
      for (const bytes of Object.values(entries)) expect(Buffer.from(bytes).includes(Buffer.from(secret))).toBe(false);
    }
    expect(Object.keys(entries).some((n) => n.includes('credentials'))).toBe(false);

    // A standard unzip reads it (Fedora side of archive compatibility).
    execFileSync('unzip', ['-tq', dest]);

    // The app carries on writing after the backup.
    const after = await page.evaluate(() => window.vermilian.runwayUpdate({ workspaceId: 'workspace-default', issueId: 'jira:DEMO-103', patch: { focus: true } }));
    expect(after.ok).toBe(true);

    const keep = process.env.VERMILIAN_E2E_KEEP_BACKUP;
    if (keep) {
      fs.mkdirSync(keep, { recursive: true });
      fs.copyFileSync(dest, path.join(keep, 'vermilian-backup-fedora-e2e.zip'));
    }
  });

  test('cancelling the dialog writes nothing and shows nothing', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir());
    await ready(app);
    await stubDialogs(app, null);
    await chooseBackup(app);
    // Give a would-be backup time to appear.
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await shown(app)).toEqual([]);
    expect(fs.readdirSync(outDir)).toEqual([]);
  });

  test('a backup that cannot be written reports why and leaves nothing behind', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir());
    await ready(app);
    const dest = path.join(outDir, 'missing-directory', 'backup.zip');
    await stubDialogs(app, dest);
    await chooseBackup(app);
    await expect.poll(async () => (await shown(app!)).length, { timeout: 15_000 }).toBe(1);
    const [msg] = await shown(app);
    expect(msg.type).toBe('error');
    expect(msg.message).toBe('The backup was not saved.');
    expect(fs.readdirSync(outDir)).toEqual([]);
  });
});
