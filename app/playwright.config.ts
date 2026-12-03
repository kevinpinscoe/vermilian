import { defineConfig } from '@playwright/test';
import { scrubRunner } from './e2e/helpers/display';

// Before anything can open a window on the desktop (VERM-154).
scrubRunner();

export default defineConfig({
  testDir: './e2e',
  // One Electron profile root per run, removed when the run ends (VERM-54).
  globalSetup: './e2e/global-setup.ts',
  timeout: 30_000,
  retries: 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
});
