import { defineConfig } from '@playwright/test';
import os from 'os';
import path from 'path';
import { scrubRunner } from './e2e/helpers/display';
import { keepTestTmpOutOfHome } from './e2e/helpers/testTmp';

// Before anything can open a window on the desktop (VERM-154).
scrubRunner();
// Before any worker or temp folder exists (FLDW-47).
keepTestTmpOutOfHome();

// Direct-launch harness for released older builds (VERM-249, ADR-0015 D10,
// R1, AI-151). Each released build (fetched and checksum-verified by
// e2e-older-builds/fetch-older-builds.sh) is launched in the same private Xvfb
// display as the e2e suite, against an isolated migrated data directory, and
// must refuse configuration and Runway writes while leaving
// workspace-storage.json, runway-metadata.sqlite and vermilian-state.sqlite
// byte-identical. Kept apart from the e2e suite: it downloads release
// artifacts and is run on demand, not in CI.
//
// Evidence (always kept) goes to VERMILIAN_OLDER_BUILDS_EVIDENCE, by default
// ~/evidence/VERM-249/<UTC>/; fixed here so every worker writes to one place.
process.env.VERMILIAN_OLDER_BUILDS_EVIDENCE ??= path.join(
  os.homedir(),
  'evidence',
  'VERM-249',
  new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z'),
);
const evidenceDir = process.env.VERMILIAN_OLDER_BUILDS_EVIDENCE;

export default defineConfig({
  testDir: './e2e-older-builds',
  globalSetup: './e2e/global-setup.ts',
  testMatch: '**/*.older.ts',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 300_000,
  expect: { timeout: 20_000 },
  captureGitInfo: { commit: false, diff: false },
  outputDir: path.join(evidenceDir, 'test-output'),
  preserveOutput: 'always',
  reporter: [['list'], ['json', { outputFile: path.join(evidenceDir, 'report.json') }]],
  use: { screenshot: 'on', video: 'off' },
});
