import { defineConfig } from '@playwright/test';
import { scrubRunner } from './e2e/helpers/display';
import { keepTestTmpOutOfHome } from './e2e/helpers/testTmp';

// Before anything can open a window on the desktop (VERM-154).
scrubRunner();
// Before any worker or temp folder exists (FLDW-47).
keepTestTmpOutOfHome();

export default defineConfig({
  testDir: './e2e',
  // One Electron profile root per run, removed when the run ends (VERM-54).
  globalSetup: './e2e/global-setup.ts',
  timeout: 30_000,
  retries: 0,
  // In CI the report is a public artifact, and by default Playwright puts the
  // commit author's name and email address in it (KDA-49).
  captureGitInfo: { commit: false, diff: false },
  // A passing test leaves nothing behind (helpers/launch.ts takes a picture as
  // each app closes, and only a failing test's is wanted).
  preserveOutput: 'failures-only',
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
});
