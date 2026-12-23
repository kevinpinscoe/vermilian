import { defineConfig } from '@playwright/test';
import path from 'path';
import { loadSettings } from './e2e-live/harness/settings';
import { scrubRunner } from './e2e/helpers/display';
import { keepTestTmpOutOfHome } from './e2e/helpers/testTmp';

// Before anything can open a window on the desktop (VERM-154).
scrubRunner();
// Before any worker or temp folder exists (FLDW-47).
keepTestTmpOutOfHome();

// Live acceptance harness — real YouTrack, real application identity, never
// the fake services. Kept apart from playwright.config.ts (the deterministic
// fake-YouTrack suite in e2e/) so neither can pick up the other's tests.
//
// Serial by design: scenarios share server-side fixtures, so one worker, no
// parallelism, and no retries — a retry would hide the initial failure. Each
// run writes to its own timestamped directory and never overwrites another.
const settings = loadSettings(); // also fixes VERMILIAN_LIVE_RUN_DIR for the workers

export default defineConfig({
  testDir: './e2e-live',
  globalSetup: './e2e-live/global-setup.ts',
  testMatch: '**/*.live.ts',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  outputDir: path.join(settings.evidenceDir, 'test-output'),
  preserveOutput: 'always',
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: path.join(settings.evidenceDir, 'html') }],
    ['./e2e-live/harness/reporter.ts'],
  ],
  // Page-fixture capture options do not reach windows of a manually launched
  // Electron app; e2e-live/harness/app.ts configures tracing, screenshots and
  // log capture on the ElectronApplication itself.
});
