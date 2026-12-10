// e2e only, and first: wraps process launches before any module captures them (VERM-106).
import './main/e2eProcessRecorder';
import { writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { app, BrowserWindow } from 'electron';
import started from 'electron-squirrel-startup';
import { createWindow, registerQuitProtection, registerTerminationSignals } from './main/window';
import { registerIpc } from './main/ipc';
import { windowCloseQuits } from './main/windowClose';
import { ensureSettingsBackup } from './main/services/config';
import { encryptPlaintextSecrets } from './main/services/credentials';
import { runSqliteSelfTest } from './main/services/sqliteSelfTest';
import { enforceSingleInstance, focusWindow } from './main/singleInstance';
import { IS_E2E } from './main/e2e';
import { sanitizeStamp } from './shared/buildInfo';

// CI-only SQLite compatibility check (ADR-0011): when this variable names an
// absolute file path, run the self-test in this packaged main process, write
// its JSON result there, and exit without opening a window. A file is used
// rather than stdout because Windows GUI builds do not reliably expose stdout.
const sqliteSelfTestOut = process.env.VERMILIAN_SQLITE_SELFTEST_OUT;

if (started) {
  app.quit();
} else if (sqliteSelfTestOut && isAbsolute(sqliteSelfTestOut)) {
  runSqliteSelfTest().then(
    (result) => {
      writeFileSync(sqliteSelfTestOut, JSON.stringify(result, null, 2));
      app.exit(result.ok ? 0 : 1);
    },
    (err: unknown) => {
      writeFileSync(sqliteSelfTestOut, JSON.stringify({ ok: false, error: String(err) }));
      app.exit(2);
    },
  );
} else if (
  // One process per data directory (VERM-174): resolved and locked here, at
  // module load, before the ready handler opens a database, recovers a timer
  // or writes a file. A second launch on the same directory exits at once.
  !enforceSingleInstance(app, {
    focusExisting: () => {
      if (IS_E2E) {
        const g = globalThis as { __vermilianSecondInstances?: number };
        g.__vermilianSecondInstances = (g.__vermilianSecondInstances ?? 0) + 1;
      }
      // Before ready the window does not exist yet and is about to be created.
      if (app.isReady()) focusWindow(BrowserWindow.getAllWindows()[0], () => createWindow());
    },
  }).primary
) {
  // Another Vermilian already holds this data directory; this process is exiting.
} else {
  app.on('ready', () => {
    // The native About panel (macOS app menu) carries the same build stamp as
    // the in-app About dialog (VERM-197).
    const stamp = sanitizeStamp(__BUILD_STAMP__);
    app.setAboutPanelOptions({
      applicationName: 'Vermilian',
      applicationVersion: stamp.version,
      version: `${stamp.channel}, ${stamp.commit === 'unknown' ? 'commit unknown' : stamp.commit.slice(0, 12)}, built ${stamp.buildDate}`,
    });
    registerIpc();
    // Plain-text credentials left by versions before VERM-57 are encrypted
    // as soon as safeStorage can; Settings reports any that remain.
    if (process.env.VERMILIAN_E2E !== '1') void encryptPlaintextSecrets().catch(() => {});
    void ensureSettingsBackup();
    registerQuitProtection();
    registerTerminationSignals();
    createWindow();
  });

  app.on('window-all-closed', () => {
    if (windowCloseQuits()) {
      app.quit();
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}
