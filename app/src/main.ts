// e2e only, and first: wraps process launches before any module captures them (VERM-106).
import './main/e2eProcessRecorder';
import { appendFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { app, BrowserWindow, dialog } from 'electron';
import started from 'electron-squirrel-startup';
import { createWindow, installApplicationMenu, registerQuitProtection, registerTerminationSignals } from './main/window';
import { openStateStore, registerIpc, runStateMaintenance } from './main/ipc';
import { windowCloseQuits } from './main/windowClose';
import { ensureSettingsBackup } from './main/services/config';
import { RESTORE_KILL_POINTS, runMigrationRestore, type RestoreKillPoint } from './main/services/migrationRestore';
import { encryptPlaintextSecrets } from './main/services/credentials';
import { runSqliteSelfTestTo } from './main/services/sqliteSelfTest';
import { focusWindow, startSingleInstance } from './main/singleInstance';
import { IS_E2E } from './main/e2e';
import { sanitizeStamp } from './shared/buildInfo';

// CI-only SQLite compatibility check (ADR-0011): when this variable names an
// absolute file path, run the self-test in this packaged main process, write
// its JSON result there, and exit without opening a window. A file is used
// rather than stdout because Windows GUI builds do not reliably expose stdout.
//
// It is deliberately exempt from data-directory ownership (VERM-174): it runs
// only on a fresh temporary directory of its own (sqliteSelfTest.ts), never
// opens the data directory's databases, registers no IPC, creates no window,
// recovers no timer and reaches no tracker, and exits as soon as it has
// written its result. So it can run while Vermilian is open. Its result file
// is created exclusively, never over an existing file, and never inside the
// data directory (exit code 3 when refused), so it cannot overwrite application
// state either.
const sqliteSelfTestOut = process.env.VERMILIAN_SQLITE_SELFTEST_OUT;

if (started) {
  app.quit();
} else if (sqliteSelfTestOut && isAbsolute(sqliteSelfTestOut)) {
  // The result file is created exclusively, outside the data directory, before
  // the test starts, and written through that descriptor (sqliteSelfTest.ts).
  void runSqliteSelfTestTo(sqliteSelfTestOut, app.getPath('userData')).then(
    (code) => app.exit(code),
    () => app.exit(2),
  );
} else {
  // One process per data directory (VERM-174, ADR-0014 §10): resolved and
  // claimed here, at module load, synchronously. A launch that does not own
  // the directory never initializes: it asks the owner to show its window and
  // exits (or reports an acquisition error). The owner initializes once, after
  // both ownership and Electron's readiness (singleInstance.ts).
  const { settled } = startSingleInstance(app, {
    initialize: async () => {
      // e2e only (VERM-174): hold the owner in start-up for a while, so a
      // test can launch again while it is still starting.
      const delay = Number(process.env.VERMILIAN_E2E_INIT_DELAY_MS ?? 0);
      if (__VERMILIAN_E2E_BUILD__ && IS_E2E && delay > 0) await new Promise((r) => setTimeout(r, delay));
      initialize();
    },
    activate: () => {
      if (IS_E2E) {
        const g = globalThis as { __vermilianSecondInstances?: number };
        g.__vermilianSecondInstances = (g.__vermilianSecondInstances ?? 0) + 1;
      }
      focusWindow(BrowserWindow.getAllWindows()[0], () => createWindow());
    },
    reportError: (message) => {
      if (!IS_E2E) dialog.showErrorBox('Vermilian cannot start', message);
    },
    log: (message) => console.error(message),
  });
  // An exception in initialization surfaces as it did from the ready handler.
  settled.catch((err: unknown) =>
    process.nextTick(() => {
      throw err;
    }),
  );
}

/** Exit code when a restore is part-way and could not be completed or put back (VERM-253). */
const RESTORE_BLOCKED_EXIT = 4;

// e2e only (VERM-253): kills the process, with no clean shutdown, at one step
// of a restore. Compiled out of every non-e2e package.
function e2eRestoreKill(): ((point: RestoreKillPoint) => void) | undefined {
  if (!(__VERMILIAN_E2E_BUILD__ && IS_E2E)) return undefined;
  const at = process.env.VERMILIAN_E2E_RESTORE_KILL;
  if (!at || !(RESTORE_KILL_POINTS as readonly string[]).includes(at)) return undefined;
  return (point) => {
    if (point === at) process.kill(process.pid, 'SIGKILL');
  };
}

// Vermilian's normal initialization: only ever called by startSingleInstance,
// once, in the process that owns the data directory, after ready.
function initialize(): void {
  // e2e only (VERM-174): one line per process that reached normal
  // initialization, so a test can prove a refused instance never did.
  if (__VERMILIAN_E2E_BUILD__ && IS_E2E && process.env.VERMILIAN_E2E_INIT_LOG) appendFileSync(process.env.VERMILIAN_E2E_INIT_LOG, `${process.pid}\n`);
  // The native About panel (macOS app menu) carries the same build stamp as
  // the in-app About dialog (VERM-197).
  const stamp = sanitizeStamp(__BUILD_STAMP__);
  app.setAboutPanelOptions({
    applicationName: 'Vermilian',
    applicationVersion: stamp.version,
    version: `${stamp.channel}, ${stamp.commit === 'unknown' ? 'commit unknown' : stamp.commit.slice(0, 12)}, built ${stamp.buildDate}`,
  });
  // A confirmed Restore to before migration (VERM-253) replaces files, so it
  // runs before anything below opens or caches one.
  const restore = runMigrationRestore(app.getPath('userData'), { at: e2eRestoreKill() });
  if (restore.state === 'blocked') {
    console.error(restore.message);
    if (!IS_E2E) dialog.showErrorBox('Vermilian cannot start', restore.message);
    // Not inside the ready event: Electron is still starting its threads there, and about 1 exit in
    // 30 crashed instead of returning the code.
    setImmediate(() => app.exit(RESTORE_BLOCKED_EXIT));
    return;
  }
  // The state database (VERM-175) opens before any IPC is served, so every
  // journal-dependent request and every Runway edit sees its real status.
  openStateStore();
  registerIpc();
  // Plain-text credentials left by versions before VERM-57 are encrypted
  // as soon as safeStorage can; Settings reports any that remain.
  if (process.env.VERMILIAN_E2E !== '1') void encryptPlaintextSecrets().catch(() => {});
  void ensureSettingsBackup();
  registerQuitProtection();
  registerTerminationSignals();
  installApplicationMenu();
  createWindow();
  // Daily backup, retention and compaction, off the start-up path. The isolated
  // e2e suite can hold it longer, to see the window before it runs.
  const e2eMaintenanceDelay = __VERMILIAN_E2E_BUILD__ && IS_E2E ? Number(process.env.VERMILIAN_E2E_MAINTENANCE_DELAY_MS) || 0 : 0;
  setTimeout(runStateMaintenance, Math.max(2_000, e2eMaintenanceDelay));

  app.on('window-all-closed', () => {
    if (windowCloseQuits()) {
      app.quit();
    }
  });

  // macOS: reopen the window from the Dock when none is left.
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}
