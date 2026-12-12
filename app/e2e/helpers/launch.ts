import { test, type ElectronApplication } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { launchElectron, launchExpectingExit, spawnIsolated, type ExitedLaunch, type IsolatedProcess } from './electronLaunch';
import { newProfileDir } from './profiles';

// Uses the packaged binary built by `pnpm package` (electron-forge package).
// Electron Forge names the output dir `<productName>-<platform>-<arch>`
// (e.g. out/Vermilian-linux-x64, out/Vermilian-darwin-arm64), and the
// executable lives at a platform-specific path inside it.
// Run `pnpm package` once before running tests, or use `pnpm test:e2e` which
// packages automatically when out/ does not exist.
//
// VERMILIAN_E2E=1 switches the main process to an in-memory fake YouTrack
// (deterministic fixtures, no network, no production mutation — see
// src/main/api/fakeYouTrack.ts). Each launch also gets a fresh --user-data-dir
// so config/credential state never leaks between tests or touches the real
// user profile; see helpers/profiles.ts for where those directories live and
// how they are removed.
const ELECTRON_ARGS = [
  '--no-sandbox',
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--disable-gpu-compositing',
  '--in-process-gpu',
];

function resolveExecutablePath(): string {
  const outDir = path.join(__dirname, '../../out', `Vermilian-${process.platform}-${process.arch}`);
  switch (process.platform) {
    case 'darwin':
      return path.join(outDir, 'Vermilian.app', 'Contents', 'MacOS', 'Vermilian');
    case 'win32':
      return path.join(outDir, 'Vermilian.exe');
    default:
      return path.join(outDir, 'Vermilian');
  }
}

export const EXECUTABLE = resolveExecutablePath();

// A picture of every open window, taken as the app is about to close (KDA-49):
// a test closes its app before Playwright would take its own, so a failure had
// none. A test that fails inside try/finally has not been marked failed yet, so
// each test takes one, and Playwright deletes a passing test's output
// (preserveOutput in playwright.config.ts). In CI only, or on request.
let captures = 0;
async function captureWindows(app: ElectronApplication): Promise<void> {
  if (!process.env.CI && process.env.VERMILIAN_E2E_FAILURE_SCREENSHOTS !== '1') return;
  for (const page of app.windows()) {
    // Never the reason a test fails: the window may be gone, or hung.
    await page
      .screenshot({ path: test.info().outputPath(`at-close-${++captures}.png`), timeout: 3_000 })
      .catch(() => undefined);
  }
}

// Every launch goes through here so close() can answer the unsaved-changes
// prompt (VERM-123): a test that ends with an edited form open, or with a
// configuration write it made fail, is now asked before quitting, and an
// unanswered prompt would hold close() until the worker times out. Teardown
// is not what such a test checks, so close() chooses "Quit without saving".
// e2e/quit-unsaved.spec.ts drives the prompt itself and never calls close().
async function launch(options: Parameters<typeof launchElectron>[0]): Promise<ElectronApplication> {
  const app = await launchElectron(options);
  const close = app.close.bind(app);
  app.close = async () => {
    await captureWindows(app);
    const win = app.windows()[0];
    // Not awaited: the process may exit before the call can answer.
    if (win) void win.evaluate(() => window.vermilian.quitProceed('discard')).catch(() => undefined);
    await close();
  };
  return app;
}

// A new profile inside this run's profile root, which global-setup.ts removes
// when the run ends (VERM-54) — so callers never clean up after themselves.
export function freshUserDataDir() {
  return newProfileDir();
}

export async function launchApp(): Promise<ElectronApplication> {
  return launch({
    executablePath: EXECUTABLE,
    args: [`--user-data-dir=${freshUserDataDir()}`, ...ELECTRON_ARGS],
    env: { ...process.env, VERMILIAN_E2E: '1' },
  });
}

// Launches against a caller-provided --user-data-dir instead of a fresh one —
// lets a test relaunch the same profile (e.g. after editing a config file on
// disk between launches) rather than always getting a clean slate. `extraEnv`
// layers on top of the base E2E env (e.g. VERMILIAN_E2E_ARTICLE_CONTENT to
// seed the fake _vermilian-config Article with a specific starting body).
export async function launchAppWithUserDataDir(
  userDataDir: string,
  extraEnv: Record<string, string> = {},
): Promise<ElectronApplication> {
  return launch({
    executablePath: EXECUTABLE,
    args: [`--user-data-dir=${userDataDir}`, ...ELECTRON_ARGS],
    env: { ...process.env, VERMILIAN_E2E: '1', ...extraEnv },
  });
}

// Launches a second process on `userDataDir` exactly as launchAppWithUserDataDir
// would, for a test that expects it to exit by itself because another instance
// already holds that data directory (VERM-174).
export function launchSecondInstance(userDataDir: string, timeoutMs?: number): Promise<ExitedLaunch> {
  return launchExpectingExit(
    {
      executablePath: EXECUTABLE,
      args: [`--user-data-dir=${userDataDir}`, ...ELECTRON_ARGS],
      env: { ...process.env, VERMILIAN_E2E: '1' },
    },
    timeoutMs,
  );
}

// Starts the app on `userDataDir` without Playwright's connection and without
// waiting for a window, so a test can start several at the same moment
// (VERM-174). The caller ends every process it starts.
export function startInstance(
  userDataDir: string,
  extraEnv: Record<string, string> = {},
  extraArgs: string[] = [],
): IsolatedProcess {
  return spawnIsolated({
    executablePath: EXECUTABLE,
    args: [`--user-data-dir=${userDataDir}`, ...ELECTRON_ARGS, ...extraArgs],
    env: { ...process.env, VERMILIAN_E2E: '1', ...extraEnv },
  });
}

// Launches with e2e credential mocks but without the pre-seeded youtrackUrl,
// so the app starts in unconfigured (first-run) state. Use this to test the
// settings → save → navigate-to-board flow.
export async function launchAppUnconfigured(): Promise<ElectronApplication> {
  return launch({
    executablePath: EXECUTABLE,
    args: [`--user-data-dir=${freshUserDataDir()}`, ...ELECTRON_ARGS],
    env: { ...process.env, VERMILIAN_E2E: '1', VERMILIAN_E2E_UNCONFIGURED: '1' },
  });
}

// Launches fully configured, but with the fake YouTrack rejecting every
// getProjects call with a 401 — the state a rebuilt/re-tokened YouTrack leaves
// the app in. The token file still exists, so the app considers itself
// connected and routes to the board rather than to first-run Settings.
export async function launchAppWithRevokedToken(): Promise<ElectronApplication> {
  return launch({
    executablePath: EXECUTABLE,
    args: [`--user-data-dir=${freshUserDataDir()}`, ...ELECTRON_ARGS],
    env: { ...process.env, VERMILIAN_E2E: '1', VERMILIAN_E2E_YT_401: '1' },
  });
}

// Launches with a single fake _vermilian-master-plan article seeded with
// `content` (see src/main/api/fakeYouTrack.ts's findMasterPlanArticle).
export async function launchAppWithMasterPlan(content: string): Promise<ElectronApplication> {
  return launch({
    executablePath: EXECUTABLE,
    args: [`--user-data-dir=${freshUserDataDir()}`, ...ELECTRON_ARGS],
    env: { ...process.env, VERMILIAN_E2E: '1', VERMILIAN_E2E_MASTER_PLAN_CONTENT: content },
  });
}

// Simulates two matching _vermilian-master-plan articles — the ambiguous-
// discovery case that must never be resolved by silently picking one.
export async function launchAppWithDuplicateMasterPlan(): Promise<ElectronApplication> {
  return launch({
    executablePath: EXECUTABLE,
    args: [`--user-data-dir=${freshUserDataDir()}`, ...ELECTRON_ARGS],
    env: { ...process.env, VERMILIAN_E2E: '1', VERMILIAN_E2E_MASTER_PLAN_DUPLICATE: '1' },
  });
}

// Simulates a Master Plan discovery request failing outright.
export async function launchAppWithMasterPlanError(): Promise<ElectronApplication> {
  return launch({
    executablePath: EXECUTABLE,
    args: [`--user-data-dir=${freshUserDataDir()}`, ...ELECTRON_ARGS],
    env: { ...process.env, VERMILIAN_E2E: '1', VERMILIAN_E2E_MASTER_PLAN_ERROR: '1' },
  });
}

// General-purpose launcher for combining several VERMILIAN_E2E_* fixture
// flags at once (e.g. a seeded Master Plan article plus a forced fake-Claude
// clarification response) without a dedicated named helper per combination —
// see priority-desk-recommendation.spec.ts (VERM-8).
export async function launchAppWithEnv(extraEnv: Record<string, string>): Promise<ElectronApplication> {
  return launch({
    executablePath: EXECUTABLE,
    args: [`--user-data-dir=${freshUserDataDir()}`, ...ELECTRON_ARGS],
    env: { ...process.env, VERMILIAN_E2E: '1', ...extraEnv },
  });
}

// Launches against a shared fake YouTrack over HTTP (helpers/sharedYouTrack.ts),
// with the real client instead of the in-memory fake, so two instances see one
// server. HOME is the profile directory: nothing of the user's is read.
// `dir`: relaunch on an existing profile (a restart), which keeps its local
// data — the Runway store, the stored active workspace (VERM-134).
export async function launchAgainstServer(url: string, generation: string, dir = freshUserDataDir()): Promise<ElectronApplication> {
  fs.mkdirSync(dir, { recursive: true });
  const token = path.join(dir, 'token');
  fs.writeFileSync(token, 'test-token');
  fs.writeFileSync(path.join(dir, 'app-config.json'), JSON.stringify({ youtrackUrl: url, youtrackLogin: 'tester', youtrackTokenFile: token }));
  fs.writeFileSync(
    path.join(dir, 'workspace-storage.json'),
    JSON.stringify({ schema: 1, mode: 'per-workspace', generation, changedAt: null, backupFile: null }),
  );
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, '.config') } as Record<string, string>;
  delete env.VERMILIAN_E2E;
  return launch({ executablePath: EXECUTABLE, args: [`--user-data-dir=${dir}`, ...ELECTRON_ARGS], env });
}
