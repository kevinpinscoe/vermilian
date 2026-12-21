// File ▸ Restore… (VERM-272): choose a backup ZIP, validate it, confirm, put
// it back through the existing restore paths, then restart so every store and
// cache reads the restored data. Main process only. The dialogs are looked up
// on Electron's `dialog` at call time, which is the seam the isolated e2e
// build answers.

import { BrowserWindow, app, dialog } from 'electron';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { BACKUP_CREDENTIAL_WARNING } from '../shared/backupArchive';
import { hasUnsaved } from '../shared/quitGuard';
import { currentUnsavedState, getUnsavedState, isQuitProtected, restorePorts } from './ipc';
import { beginLocalDataOperation } from './localDataOperation';
import {
  RESTORE_STAGING_DIRNAME,
  STORAGE_FILE,
  applyRestore,
  describeRestoreFailure,
  needsRestart,
  discardOpenedBackup,
  openBackupArchive,
  prepareRestore,
  type OpenedBackup,
  type RestoreDeps,
  type RestorePlan,
} from './services/backupRestore';

function parentWindow(): BrowserWindow | null {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
}

async function ask(options: Electron.MessageBoxOptions): Promise<number> {
  const parent = parentWindow();
  const r = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
  return r.response;
}

async function report(type: 'info' | 'error', message: string, detail: string): Promise<void> {
  await ask({ type, title: 'Restore', message, detail, buttons: ['OK'] });
}

const FILE_ACTIONS = { replace: 'replaced', create: 'added', remove: 'removed (the backup has none)', unchanged: '' } as const;

/** The confirmation's wording: what the backup is, what is replaced, and what is kept. */
export function confirmationDetail(plan: RestorePlan): string {
  const m = plan.backup.manifest;
  const p = plan.statePreview;
  const when = new Date(m.createdAt).toLocaleString();
  const lines: string[] = [];
  lines.push(`Backup made ${when} by Vermilian ${m.appVersion} (${m.platform}); workspace storage: ${m.storageMode}.`);
  lines.push(...m.notes);
  const replaced = ['the state database (vermilian-state.sqlite)'];
  if (plan.runway === 'replace') replaced.push('the Runway database (runway-metadata.sqlite)');
  const files = plan.files.filter((f) => f.action !== 'unchanged').map((f) => `${f.name} ${FILE_ACTIONS[f.action]}`);
  lines.push(`This replaces ${replaced.join(' and ')}${files.length ? `; settings files: ${files.join(', ')}` : ''}.`);
  if (plan.runway === 'keep') lines.push('The backup has no Runway database, so this computer\'s Runway data is kept.');
  lines.push(`This computer's workspace storage setting (${STORAGE_FILE}, ${plan.storageMode}) is kept as it is: a restore never changes it.`);
  if (p.workspaces.length > 0) lines.push(`Workspaces in the backup: ${p.workspaces.map((w) => w.name || w.id).join(', ')}.`);
  if (p.foreign) lines.push('The backup was made by another installation of Vermilian.');
  const quarantined = p.unfinishedOperations.filter((o) => o.becomes === 'quarantined');
  if (quarantined.length > 0) lines.push(`${quarantined.length} unfinished operation(s) from that installation will be quarantined, never replayed.`);
  for (const c of p.credentialProblems) lines.push(`Credential reference ${c.reference}: ${c.problem}.`);
  lines.push(...p.notes);
  lines.push('A restore never changes the encrypted credential store or separate secret files on this computer. Nothing is sent to a tracker.');
  lines.push('The current data is kept first (a state database backup, a Runway backup, and a .pre-restore copy of each settings file). Vermilian restarts when the restore is done.');
  lines.push(BACKUP_CREDENTIAL_WARNING);
  return lines.join('\n\n');
}

export interface RestoreActionHooks {
  /** Quits and starts again on the restored data. */
  restart: () => void;
  /** Writes what is waiting to be saved automatically, as a quit would (window.ts). */
  flushPendingWrites: () => Promise<{ ok: true } | { ok: false; message: string }>;
}

const TIMER_RUNNING = 'A timer is running. Stop it (and log its time) before restoring.';
const UNSAVED = 'Some edits are not saved yet. Save or discard them before restoring.';

/** Asked again inside the restore's gate turn, without asking the window (which could wait on the gate). */
function activityProblem(): string | null {
  if (isQuitProtected()) return TIMER_RUNNING;
  if (hasUnsaved(getUnsavedState())) return UNSAVED;
  return null;
}

async function refusalBeforeStart(hooks: RestoreActionHooks): Promise<string | null> {
  if (isQuitProtected()) return TIMER_RUNNING;
  let state = getUnsavedState();
  if (!hasUnsaved(state)) state = await currentUnsavedState().catch(() => getUnsavedState());
  if (hasUnsaved(state)) return UNSAVED;
  // The restart after a restore asks nothing, so what a quit would save is saved now.
  const flushed = await hooks.flushPendingWrites();
  if (!flushed.ok) return flushed.message;
  return null;
}

/**
 * The whole Restore… action. Never throws. Holds the one Backup…/Restore…
 * slot from the first dialog to the last, so a second Restore… or a Backup…
 * meanwhile is refused with a message rather than interleaved.
 */
export async function runRestoreAction(hooks: RestoreActionHooks): Promise<void> {
  const slot = beginLocalDataOperation('restore');
  if (!slot.ok) {
    await report('error', 'The restore was not started.', slot.message).catch(() => undefined);
    return;
  }
  let opened: OpenedBackup | null = null;
  let stagingRoot: string | null = null;
  try {
    const refusal = await refusalBeforeStart(hooks);
    if (refusal) {
      await report('error', 'Nothing was restored.', refusal);
      return;
    }
    const options: Electron.OpenDialogOptions = {
      title: 'Restore Vermilian from a backup',
      defaultPath: app.getPath('documents'),
      buttonLabel: 'Choose backup',
      filters: [{ name: 'Vermilian backup', extensions: ['zip'] }],
      properties: ['openFile'],
    };
    const parent = parentWindow();
    const choice = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
    if (choice.canceled || choice.filePaths.length === 0) return;

    let ports: ReturnType<typeof restorePorts> & Pick<RestoreDeps, 'activityProblem'>;
    try {
      ports = { ...restorePorts(), activityProblem };
    } catch (err) {
      await report('error', 'Nothing was restored.', (err as Error).message);
      return;
    }
    stagingRoot = path.join(ports.dataDir, RESTORE_STAGING_DIRNAME);
    rmSync(stagingRoot, { recursive: true, force: true });

    const o = openBackupArchive(choice.filePaths[0], stagingRoot);
    if (!o.ok) {
      await report('error', 'Nothing was restored.', `${o.problem} Nothing was changed.`);
      return;
    }
    opened = o.backup;
    const prepared = await prepareRestore(opened, ports);
    if (!prepared.ok) {
      await report('error', 'Nothing was restored.', prepared.problem);
      return;
    }

    const response = await ask({
      type: 'warning',
      title: 'Restore',
      message: 'Replace this computer\'s Vermilian data with the backup?',
      detail: confirmationDetail(prepared.plan),
      buttons: ['Restore', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0) {
      await ports.state.cancel().catch(() => undefined);
      return;
    }
    // Asked again: a timer or an edit may have started while the question was open.
    const late = await refusalBeforeStart(hooks);
    if (late) {
      await ports.state.cancel().catch(() => undefined);
      await report('error', 'Nothing was restored.', late);
      return;
    }

    // The report is shown while every other write is still held, and after a
    // restore they are held until the app exits (applyRestore).
    const outcome = await applyRestore(prepared.plan, ports, async (result) => {
      if (result.ok) {
        const kept = [
          result.stateKept.path ? `State database: ${result.stateKept.path}` : null,
          result.runwayKept ? `Runway data: ${result.runwayKept}` : null,
          ...result.filesKept.map((f) => `Settings: ${f}`),
        ].filter((x): x is string => !!x);
        await report(
          'info',
          'Restore complete. Vermilian will now restart.',
          [kept.length ? `The data that was replaced is kept here:\n${kept.join('\n')}` : 'Nothing needed to be kept.', ...(result.quarantined.length ? [`${result.quarantined.length} operation(s) from another installation were quarantined.`] : [])].join('\n\n'),
        );
        return;
      }
      const failed = describeRestoreFailure(result);
      await report('error', failed.message, failed.detail);
    });
    // Restarts on success, and whenever anything may differ from what is in memory.
    if (needsRestart(outcome)) hooks.restart();
  } catch (err) {
    console.error(`[vermilian] restore: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    discardOpenedBackup(opened);
    if (stagingRoot) rmSync(stagingRoot, { recursive: true, force: true });
    slot.end();
  }
}
