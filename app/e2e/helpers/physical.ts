import fs from 'fs';
import path from 'path';
import tty from 'tty';
import { newRunDir, PHYSICAL_ENV, RUN_DIR_PREFIX, RunRecord, writeRecord } from './display';
import { processStart } from './processes';

/**
 * Physical mode: the run uses the real desktop. A human authorizes it twice:
 * VERMILIAN_PHYSICAL_SESSION names the session, and that name is typed back
 * at a terminal. With no terminal it refuses, so an agent, a script or CI
 * cannot get here by setting a variable.
 */
export function confirmPhysical(session: string, ask: (prompt: string) => string = askTerminal): void {
  if (!/^[A-Za-z0-9._-]{3,64}$/.test(session)) {
    throw new Error(`REFUSED: ${PHYSICAL_ENV} must name the session (3 to 64 letters, digits, dot, dash, underscore)`);
  }
  const answer = ask(
    '\nThis test run will use THIS desktop. It opens windows, takes keyboard and pointer focus,\n' +
      'changes the clipboard and raises notifications until it ends. Do not use the computer meanwhile.\n' +
      'To stop everything at once, from any terminal:  pnpm test:e2e:stop   (in the app directory)\n' +
      `Type the session name (${session}) to start, anything else to refuse: `,
  );
  if (answer.trim() !== session) throw new Error('REFUSED: physical-desktop session not confirmed');
}

function askTerminal(prompt: string): string {
  let fd: number;
  try {
    fd = fs.openSync('/dev/tty', 'r+');
  } catch {
    throw new Error('REFUSED: physical-desktop mode needs a person at a terminal, and there is no terminal');
  }
  try {
    if (!tty.isatty(fd)) throw new Error('REFUSED: physical-desktop mode needs a person at a terminal');
    fs.writeSync(fd, prompt);
    const buf = Buffer.alloc(256);
    return buf.subarray(0, fs.readSync(fd, buf)).toString();
  } finally {
    fs.closeSync(fd);
  }
}

export function physicalRun(session: string): RunRecord {
  const dir = newRunDir();
  const run: RunRecord = {
    id: path.basename(dir).slice(RUN_DIR_PREFIX.length),
    mode: 'physical',
    dir,
    session,
    runnerPid: process.pid,
    runnerStart: processStart(process.pid)!,
  };
  writeRecord(run);
  return run;
}
