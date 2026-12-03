import path from 'path';
import { applyEnv, isolatedEnv, PHYSICAL_ENV, RUN_FILE_ENV, startDisplay, sweepDeadRuns } from './display';
import { preflight, writeEvidence } from './displayPreflight';
import { confirmPhysical, physicalRun } from './physical';
import fs from 'fs';

/**
 * Prepares the display for a run, or refuses the run. Used by the global
 * setup of every Playwright config. Returns the teardown.
 */
export async function setupDisplay(executable: string, platform: NodeJS.Platform = process.platform): Promise<() => Promise<void>> {
  delete process.env[RUN_FILE_ENV];
  const session = process.env[PHYSICAL_ENV];
  if (session) {
    if (process.platform === 'win32') throw new Error('REFUSED: physical-desktop mode is not supported on Windows');
    confirmPhysical(session);
    const run = physicalRun(session);
    process.env[RUN_FILE_ENV] = path.join(run.dir, 'run.json');
    console.log(`[display] PHYSICAL desktop session "${session}". Stop everything: pnpm test:e2e:stop`);
    return async () => {
      delete process.env[RUN_FILE_ENV];
      fs.rmSync(run.dir, { recursive: true, force: true });
      console.log('[display] the desktop is returned');
    };
  }
  if (platform !== 'linux') {
    throw new Error(
      `REFUSED: an isolated display is not available on ${platform} yet (VERM-156), and this run would use the desktop. ` +
        `A person can authorize that at a terminal: see "E2e tests and the desktop" in RUNBOOK.md.`,
    );
  }
  for (const dir of sweepDeadRuns()) console.log(`[display] removed a dead run's ${dir}`);
  let display;
  try {
    display = await startDisplay();
  } catch (e) {
    const check = { check: 'start a private X display', expected: 'Xvfb running', observed: (e as Error).message, ok: false };
    throw new Error(`REFUSED: ${check.observed}\nEvidence: ${writeEvidence([check], 'display start failed')}`, { cause: e });
  }
  const { run, stop } = display;
  try {
    const checks = await preflight(display, executable);
    const failed = checks.filter((c) => !c.ok);
    if (failed.length) {
      const file = writeEvidence(checks, 'preflight failed');
      throw new Error(
        `REFUSED: the display isolation could not be proved, so no test was run.\n${failed
          .map((c) => `  check:    ${c.check}\n  expected: ${c.expected}\n  observed: ${c.observed}`).join('\n')}\nEvidence: ${file}`,
      );
    }
    if (process.env.VERMILIAN_DISPLAY_EVIDENCE_DIR) writeEvidence(checks, 'preflight passed');
    console.log(`[display] isolated on :${run.display}; ${checks.length} preflight checks passed`);
  } catch (e) {
    await stop();
    throw e;
  }
  const restore = applyEnv({ ...isolatedEnv(process.env, run), [RUN_FILE_ENV]: path.join(run.dir, 'run.json') });
  return async () => {
    restore();
    delete process.env[RUN_FILE_ENV];
    await stop();
  };
}
