// File ▸ Backup… (VERM-271): the native Save As dialog, the backup in one turn
// of the application write gate, and a native message saying what happened.
// Main process only: it needs no tracker and no renderer, so it works while
// the connection is broken. The dialogs are looked up on Electron's `dialog`
// at call time, which is the seam the isolated e2e build answers.

import { BrowserWindow, app, dialog } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { BACKUP_UNENCRYPTED_WARNING, backupArchiveFileName } from '../shared/backupArchive';
import { backupSources } from './ipc';
import { beginLocalDataOperation } from './localDataOperation';
import { workspaceStorageMode } from './services/activeWorkspace';
import { applicationWriteGate } from './services/applicationWriteGate';
import { createBackupArchive, type CreateBackupResult } from './services/backupArchive';

function parentWindow(): BrowserWindow | null {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
}

async function report(type: 'info' | 'error', message: string, detail: string): Promise<void> {
  const options: Electron.MessageBoxOptions = { type, title: 'Backup', message, detail, buttons: ['OK'] };
  const parent = parentWindow();
  await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
}

/** Adds `.zip` when the name has no extension of its own; null when that would replace an unconfirmed file. */
function withZipExtension(chosen: string): string | null {
  if (path.extname(chosen).toLowerCase() === '.zip') return chosen;
  const withExt = `${chosen}.zip`;
  return existsSync(withExt) ? null : withExt;
}

/** The whole Backup… action. Never throws; refused, with a message, while another Backup… or a Restore… runs. */
export async function runBackupAction(): Promise<void> {
  const slot = beginLocalDataOperation('backup');
  if (!slot.ok) {
    await report('error', 'The backup was not started.', slot.message).catch(() => undefined);
    return;
  }
  try {
    const now = new Date();
    const options: Electron.SaveDialogOptions = {
      title: 'Back up Vermilian',
      defaultPath: path.join(app.getPath('documents'), backupArchiveFileName(now)),
      buttonLabel: 'Back up',
      filters: [{ name: 'Vermilian backup', extensions: ['zip'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    };
    const parent = parentWindow();
    const choice = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
    if (choice.canceled || !choice.filePath) return;
    const destination = withZipExtension(choice.filePath);
    if (!destination) {
      await report('error', 'The backup was not saved.', `${choice.filePath}.zip already exists. Choose Backup… again and pick another name.`);
      return;
    }

    // One turn of the write gate: no local write lands between the copies.
    let result: CreateBackupResult;
    try {
      result = await applicationWriteGate.exclusive(() =>
        createBackupArchive({
          dataDir: app.getPath('userData'),
          destination,
          sources: backupSources(),
          appVersion: app.getVersion(),
          storageMode: workspaceStorageMode(),
          now: () => now,
        }),
      );
    } catch (err) {
      result = { ok: false, message: err instanceof Error ? err.message : String(err) };
    }

    if (result.ok) {
      const lines = [`Saved to ${result.path}`];
      lines.push(...result.manifest.notes);
      lines.push(BACKUP_UNENCRYPTED_WARNING);
      await report('info', 'Backup complete.', lines.join('\n\n'));
    } else {
      await report('error', 'The backup was not saved.', result.message);
    }
  } catch (err) {
    console.error(`[vermilian] backup: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    slot.end();
  }
}
