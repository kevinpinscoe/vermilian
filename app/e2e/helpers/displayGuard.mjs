// Owns one Xvfb server for one test run (VERM-154).
//
// It is a separate process so that the server goes away however the run ends:
// its standard input is a pipe held by the test runner, and when the runner
// exits (normally, by a signal, or by SIGKILL) the pipe closes and the guard
// stops the Xvfb it started and removes the run's directory. It never touches
// a process or a file it did not create.
//
// Usage: node displayGuard.mjs '<json: {dir, display, width, height, xvfb}>'
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const { dir, display, width, height, xvfb } = JSON.parse(process.argv[2]);
const say = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
process.stdout.on('error', () => {}); // the runner is gone; stdin says so too
// Ctrl-C reaches the runner, whose teardown still needs the display.
process.on('SIGINT', () => {});

const log = fs.openSync(path.join(dir, 'xvfb.log'), 'a');
const child = spawn(
  xvfb,
  [
    `:${display}`, '-screen', '0', `${width}x${height}x24`, '-nolisten', 'tcp', '-noreset',
    // Not -displayfd: it turns off the lock file, which is what keeps two
    // servers from taking one number.
    '-auth', path.join(dir, 'Xauthority'),
  ],
  { stdio: ['ignore', log, log] },
);

let ending = false;
function end(code) {
  if (ending) return;
  ending = true;
  const done = () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* reported by the runner */ }
    process.exit(code);
  };
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return done();
  child.once('exit', done);
  child.kill('SIGTERM');
  setTimeout(() => child.kill('SIGKILL'), 3000).unref();
  setTimeout(done, 6000);
}

child.on('error', (e) => { say({ type: 'failed', error: e.message }); });
child.on('exit', (code, signal) => {
  // Not the end of the guard: the runner reads the log first, then closes the pipe.
  if (!ending) say({ type: 'failed', error: `Xvfb exited (${signal ?? code})` });
});

// Ready: the lock names our own child, and the socket accepts.
const poll = setInterval(() => {
  let owner = 0;
  try { owner = Number(fs.readFileSync(`/tmp/.X${display}-lock`, 'utf-8').trim()); } catch { /* not yet */ }
  if (owner !== child.pid) return;
  const sock = net.createConnection(`/tmp/.X11-unix/X${display}`);
  sock.on('error', () => {});
  sock.on('connect', () => {
    sock.destroy();
    if (poll.hasRef()) say({ type: 'ready', xvfbPid: child.pid, display });
    clearInterval(poll);
    poll.unref();
  });
}, 25);

process.stdin.on('end', () => end(0));
process.stdin.on('error', () => end(0));
process.stdin.resume();
process.on('SIGTERM', () => end(0));
process.on('SIGHUP', () => end(0));
