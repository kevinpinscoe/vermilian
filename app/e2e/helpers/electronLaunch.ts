import { _electron as electron, ElectronApplication } from '@playwright/test';
import fs from 'fs';
import { isolatedEnv, OZONE_ARG, readRecord, RUN_ARG, RUN_FILE_ENV, RunRecord } from './display';
import { sameProcess } from './processes';

// The only place a test launches the app (VERM-154). A unit test
// (harness-tests/) fails on any other electron.launch call.

type LaunchOptions = NonNullable<Parameters<typeof electron.launch>[0]>;

/** The run global setup prepared, or a refusal. */
export function currentRun(env: NodeJS.ProcessEnv = process.env): RunRecord {
  const file = env[RUN_FILE_ENV];
  if (!file) throw new Error('REFUSED: no display was prepared for this run (its global setup did not run)');
  let run: RunRecord;
  try {
    run = readRecord(file);
  } catch {
    throw new Error(`REFUSED: the run record ${file} is gone, so its display is too`);
  }
  if (!sameProcess(run.runnerPid, run.runnerStart)) throw new Error('REFUSED: the run that prepared the display has ended');
  if (run.mode === 'isolated' && !sameProcess(run.xvfbPid, run.xvfbStart)) {
    throw new Error(`REFUSED: the private display :${run.display} is no longer running`);
  }
  return run;
}

/** The launch options for `run`: the caller cannot reintroduce the desktop. Pure. */
export function launchOptions(options: LaunchOptions, run: RunRecord): LaunchOptions {
  const args = [...(options.args ?? []), `${RUN_ARG}=${run.id}`];
  if (run.mode === 'physical') return { ...options, args };
  return {
    ...options,
    args: [...args.filter((a) => !a.startsWith('--ozone-platform')), OZONE_ARG],
    env: isolatedEnv(options.env ?? process.env, run),
  };
}

export async function launchElectron(options: LaunchOptions): Promise<ElectronApplication> {
  const run = currentRun();
  const app = await electron.launch(launchOptions(options, run));
  if (run.mode === 'isolated') {
    const problem = processProblem(app.process().pid!);
    if (problem) {
      app.process().kill('SIGKILL');
      throw new Error(`REFUSED: ${problem}`);
    }
  }
  return app;
}

/**
 * What is wrong with a launched process's platform, read from the process
 * itself; null if nothing. Its environment cannot be read back: Chromium
 * reuses that memory for the process title. displayPreflight.ts proves the
 * environment by its effect instead.
 */
export function processProblem(pid: number): string | null {
  const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').replace(/\0/g, ' ');
  return ` ${args} `.includes(` ${OZONE_ARG} `) ? null : `process ${pid} was not started with ${OZONE_ARG}`;
}
