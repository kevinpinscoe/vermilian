import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { processStart, sameProcess } from './processes';

// The private X display every e2e and live run uses (VERM-154).
//
// Kevin's desktop is not a test environment. On Linux each run gets its own
// Xvfb, runtime directory and (absent) session bus, and the environment of
// everything it starts points only there. See displayPreflight.ts for the
// proof and electronLaunch.ts for the one place an app is launched.

/** Everything a process could use to find the user's real desktop session. */
export const DESKTOP_VARS = [
  'DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'WAYLAND_SOCKET',
  'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_SESSION_ID', 'XDG_SESSION_DESKTOP', 'XDG_CURRENT_DESKTOP',
  'XDG_ACTIVATION_TOKEN', 'DESKTOP_STARTUP_ID', 'DESKTOP_SESSION',
  'DBUS_SESSION_BUS_ADDRESS', 'DBUS_SESSION_BUS_PID', 'DBUS_SESSION_BUS_WINDOWID',
  'DBUS_STARTER_ADDRESS', 'DBUS_STARTER_BUS_TYPE', 'AT_SPI_BUS_ADDRESS',
  'SESSION_MANAGER', 'ICEAUTHORITY', 'KDE_FULL_SESSION', 'KDE_SESSION_VERSION', 'GNOME_DESKTOP_SESSION_ID',
  'IBUS_ADDRESS', 'GTK_IM_MODULE', 'QT_IM_MODULE', 'XMODIFIERS',
  'GNOME_KEYRING_CONTROL', 'PULSE_SERVER', 'PIPEWIRE_REMOTE', 'PIPEWIRE_RUNTIME_DIR',
  'ELECTRON_OZONE_PLATFORM_HINT', 'OZONE_PLATFORM', 'NIXOS_OZONE_WL', 'GDK_BACKEND', 'QT_QPA_PLATFORM',
] as const;

/** Set by global setup for the workers: the run's record. */
export const RUN_FILE_ENV = 'VERMILIAN_DISPLAY_RUN';
/** Names a human-authorized physical-desktop session. See physical.ts. */
export const PHYSICAL_ENV = 'VERMILIAN_PHYSICAL_SESSION';
export const RUN_ARG = '--vermilian-display-run';
export const OZONE_ARG = '--ozone-platform=x11';

export const WIDTH = 1920;
export const HEIGHT = 1080;
/** Fixed, not os.tmpdir(): the stop command must find runs from any shell. */
export const RUNS_DIR = '/tmp';
export const RUN_DIR_PREFIX = 'vermilian-display-';
const X11_DIR = '/tmp/.X11-unix';

export interface RunRecord {
  id: string;
  mode: 'isolated' | 'physical';
  dir: string;
  runnerPid: number;
  runnerStart: string;
  session?: string;
  display?: number;
  guardPid?: number;
  guardStart?: string;
  xvfbPid?: number;
  xvfbStart?: string;
}

type Env = Record<string, string | undefined>;

/** `base` without any route to the desktop. Pure. */
export function withoutDesktop(base: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || (DESKTOP_VARS as readonly string[]).includes(k)) continue;
    out[k] = v;
  }
  return out;
}

/** `base` pointed at the run's private display, runtime directory and no bus. Pure. */
export function isolatedEnv(base: Env, run: Pick<RunRecord, 'dir' | 'display'>): Record<string, string> {
  return {
    ...withoutDesktop(base),
    DISPLAY: `:${run.display}`,
    XAUTHORITY: path.join(run.dir, 'Xauthority'),
    XDG_SESSION_TYPE: 'x11',
    XDG_RUNTIME_DIR: runtimeDir(run.dir),
    // Set to a path that does not exist, not unset: unset clients fall back to
    // $XDG_RUNTIME_DIR/bus (also absent here) or try to start a bus.
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(runtimeDir(run.dir), 'no-session-bus')}`,
    NO_AT_BRIDGE: '1',
    GTK_USE_PORTAL: '0',
    // Nothing a test opens externally may start a browser.
    BROWSER: '/bin/true',
  };
}

export function runtimeDir(dir: string): string {
  return path.join(dir, 'runtime');
}

/** Applies `next` to process.env and returns a function restoring what changed. */
export function applyEnv(next: Record<string, string>): () => void {
  const before = { ...process.env };
  for (const k of Object.keys(process.env)) if (!(k in next)) delete process.env[k];
  Object.assign(process.env, next);
  return () => {
    for (const k of new Set([...DESKTOP_VARS, ...Object.keys(next)])) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  };
}

/**
 * Called when a Playwright config is loaded in the runner, before anything
 * can open: UI mode opens its own window before global setup runs.
 */
export function scrubRunner(argv = process.argv, platform = process.platform): void {
  if (process.env.TEST_WORKER_INDEX !== undefined) return;
  const ui = argv.includes('--ui');
  if (ui && process.env[PHYSICAL_ENV]) {
    process.stderr.write(`REFUSED: UI mode opens before a physical session can be confirmed. Unset ${PHYSICAL_ENV}, or run without --ui.\n`);
    process.exit(1);
  }
  const served = argv.some((a) => a.startsWith('--ui-host') || a.startsWith('--ui-port'));
  if (ui && !served) {
    process.stderr.write(
      'REFUSED: Playwright UI mode would open its window on this desktop. Use `pnpm test:e2e:ui`, which serves it at an address to open yourself.\n',
    );
    process.exit(1);
  }
  if (platform === 'linux' && !process.env[PHYSICAL_ENV]) {
    applyEnv({ ...withoutDesktop(process.env), BROWSER: '/bin/true' });
  }
}

export function newRunDir(): string {
  const dir = fs.mkdtempSync(path.join(RUNS_DIR, RUN_DIR_PREFIX));
  fs.mkdirSync(runtimeDir(dir), { mode: 0o700 });
  return dir;
}

export function writeRecord(run: RunRecord): void {
  fs.writeFileSync(path.join(run.dir, 'run.json'), JSON.stringify(run, null, 2));
}

export function readRecord(file: string): RunRecord {
  return JSON.parse(fs.readFileSync(file, 'utf-8')) as RunRecord;
}

// ---------------------------------------------------------------------------
// Display number

/**
 * Display numbers that anything uses or left a trace of: a lock file, a socket
 * file, or a listening abstract socket. Lock files alone are not enough:
 * /tmp cleaners remove them from servers that are still running, which is how
 * `xvfb-run -a` attached to a leftover 640x480 server.
 */
export function usedDisplays(): Set<number> {
  const used = new Set<number>();
  const add = (m: RegExpMatchArray | null) => { if (m) used.add(Number(m[1])); };
  for (const n of fs.readdirSync('/tmp')) add(n.match(/^\.X(\d+)-lock$/));
  try { for (const n of fs.readdirSync(X11_DIR)) add(n.match(/^X(\d+)$/)); } catch { /* none yet */ }
  for (const line of fs.readFileSync('/proc/net/unix', 'utf-8').split('\n')) add(line.match(/@?\/tmp\/\.X11-unix\/X(\d+)$/));
  return used;
}

export function pickDisplay(used = usedDisplays(), random = Math.random): number {
  for (let i = 0; i < 1000; i++) {
    const n = 1000 + Math.floor(random() * 8000);
    if (!used.has(n)) return n;
  }
  throw new Error('no free X display number found');
}

function writeXauthority(file: string, cookie: Buffer): void {
  const field = (b: Buffer) => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(b.length);
    return Buffer.concat([len, b]);
  };
  const entry = Buffer.concat([
    Buffer.from([0xff, 0xff]), // FamilyWild: any host, any display
    field(Buffer.alloc(0)), field(Buffer.alloc(0)),
    field(Buffer.from('MIT-MAGIC-COOKIE-1')), field(cookie),
  ]);
  fs.writeFileSync(file, entry, { mode: 0o600 });
}

// ---------------------------------------------------------------------------
// Start and stop

export interface Display {
  run: RunRecord;
  cookie: Buffer;
  stop: () => Promise<void>;
}

export interface StartOptions {
  xvfb?: string;
  width?: number;
  height?: number;
  pick?: () => number;
}

/** Starts a new Xvfb on an unused display number. Never attaches to one. */
export async function startDisplay(opts: StartOptions = {}): Promise<Display> {
  const errors: string[] = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const display = (opts.pick ?? pickDisplay)();
    const dir = newRunDir();
    const cookie = crypto.randomBytes(16);
    writeXauthority(path.join(dir, 'Xauthority'), cookie);
    const guard = spawn(
      process.execPath,
      [path.join(__dirname, 'displayGuard.mjs'), JSON.stringify({
        dir, display, width: opts.width ?? WIDTH, height: opts.height ?? HEIGHT, xvfb: opts.xvfb ?? 'Xvfb',
      })],
      { stdio: ['pipe', 'pipe', 'ignore'], detached: true, env: withoutDesktop(process.env) },
    );
    guard.stdin!.on('error', () => undefined);
    try {
      const xvfbPid = await ready(guard, display);
      await parkPointer(display, cookie);
      const run: RunRecord = {
        id: path.basename(dir).slice(RUN_DIR_PREFIX.length),
        mode: 'isolated',
        dir,
        runnerPid: process.pid,
        runnerStart: processStart(process.pid)!,
        display,
        guardPid: guard.pid,
        guardStart: processStart(guard.pid!) ?? undefined,
        xvfbPid,
        xvfbStart: processStart(xvfbPid) ?? undefined,
      };
      writeRecord(run);
      return { run, cookie, stop: () => stopGuard(guard, dir) };
    } catch (e) {
      let log = '';
      try { log = fs.readFileSync(path.join(dir, 'xvfb.log'), 'utf-8').trim(); } catch { /* none */ }
      errors.push(`:${display} ${(e as Error).message}${log ? ` (${log.split('\n').slice(-3).join('; ')})` : ''}`);
      await stopGuard(guard, dir).catch((x: Error) => errors.push(x.message));
    }
  }
  throw new Error(`could not start a private X display: ${errors.join(' | ')}`);
}

function ready(guard: ChildProcess, display: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Xvfb was not ready within 15 s')), 15_000);
    const fail = (msg: string) => { clearTimeout(timer); reject(new Error(msg)); };
    let buf = '';
    guard.once('error', (e) => fail(e.message));
    guard.once('exit', (c) => fail(`display guard exited (${c})`));
    guard.stdout!.on('data', (d) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, i)) as { type: string; error?: string; xvfbPid?: number; display?: number };
        buf = buf.slice(i + 1);
        if (msg.type !== 'ready') return fail(msg.error ?? 'failed');
        if (msg.display !== display) return fail(`Xvfb reports display :${msg.display}`);
        clearTimeout(timer);
        resolve(msg.xvfbPid!);
      }
    });
  });
}

async function stopGuard(guard: ChildProcess, dir: string): Promise<void> {
  if (guard.pid !== undefined && guard.exitCode === null && guard.signalCode === null) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { guard.kill('SIGKILL'); }, 10_000);
      guard.once('exit', () => { clearTimeout(timer); resolve(); });
      guard.stdin!.end();
    });
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Removes what runs whose runner and guard are both gone left behind. A
 * server is stopped only when it is the recorded process (pid and start time).
 */
export function sweepDeadRuns(runsDir = RUNS_DIR): string[] {
  const removed: string[] = [];
  const uid = process.getuid?.();
  for (const name of fs.readdirSync(runsDir)) {
    if (!name.startsWith(RUN_DIR_PREFIX)) continue;
    const dir = path.join(runsDir, name);
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.uid !== uid) continue;
      const run = readRecord(path.join(dir, 'run.json'));
      if (sameProcess(run.runnerPid, run.runnerStart) || sameProcess(run.guardPid, run.guardStart)) continue;
      if (sameProcess(run.xvfbPid, run.xvfbStart)) process.kill(run.xvfbPid!, 'SIGTERM');
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch {
      // No record yet (a run that is starting), or raced with another run: leave it.
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// A minimal X client: enough to ask the server who it is.

export interface XInfo { width: number; height: number; children: number }

/** Connects to :display with `cookie`; resolves the screen size and the number of top-level windows. */
export async function queryDisplay(display: number, cookie: Buffer | null): Promise<XInfo> {
  const { width, height, reply } = await ask(display, cookie, (root) => {
    const req = Buffer.alloc(8); // QueryTree
    req[0] = 15;
    req.writeUInt16LE(2, 2);
    req.writeUInt32LE(root, 4);
    return req;
  });
  return { width, height, children: reply.readUInt16LE(16) };
}

function queryPointer(root: number): Buffer {
  const req = Buffer.alloc(8);
  req[0] = 38;
  req.writeUInt16LE(2, 2);
  req.writeUInt32LE(root, 4);
  return req;
}

/** Where the display's own cursor is. */
export async function pointerPosition(display: number, cookie: Buffer | null): Promise<{ x: number; y: number }> {
  const { reply } = await ask(display, cookie, queryPointer);
  return { x: reply.readInt16LE(16), y: reply.readInt16LE(18) };
}

/**
 * Puts the display's own cursor in the bottom right corner, which the app's
 * centred window never covers (VERM-159). It starts in the middle of the
 * screen, under every window. Whenever a window above another came or went,
 * X reported that position to the window below, and the mouse move landed in
 * the middle of whatever drag a test was making there.
 */
export async function parkPointer(display: number, cookie: Buffer | null): Promise<void> {
  await ask(display, cookie, (root, width, height) => {
    const warp = Buffer.alloc(24);
    warp[0] = 41;
    warp.writeUInt16LE(6, 2);
    warp.writeUInt32LE(root, 8);
    warp.writeInt16LE(width - 1, 20);
    warp.writeInt16LE(height - 1, 22);
    return Buffer.concat([warp, queryPointer(root)]); // the reply says the warp was done
  });
}

/** Sends one request (made from the root window and screen size) and resolves its reply. */
function ask(
  display: number,
  cookie: Buffer | null,
  request: (root: number, width: number, height: number) => Buffer,
): Promise<{ width: number; height: number; reply: Buffer }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(path.join(X11_DIR, `X${display}`));
    const timer = setTimeout(() => sock.destroy(new Error('X server did not answer')), 5000);
    let buf = Buffer.alloc(0);
    let info: { width: number; height: number } | null = null;
    sock.on('error', (e) => { clearTimeout(timer); reject(e); });
    sock.on('close', () => { clearTimeout(timer); reject(new Error('X server closed the connection')); });
    const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
    sock.on('connect', () => {
      const name = Buffer.from(cookie ? 'MIT-MAGIC-COOKIE-1' : '');
      const data = cookie ?? Buffer.alloc(0);
      const head = Buffer.alloc(12);
      head.write('l', 0);
      head.writeUInt16LE(11, 2);
      head.writeUInt16LE(name.length, 6);
      head.writeUInt16LE(data.length, 8);
      sock.write(Buffer.concat([head, pad(name), pad(data)]));
    });
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!info) {
        if (buf.length < 8) return;
        const size = 8 + buf.readUInt16LE(6) * 4;
        if (buf.length < size) return;
        if (buf[0] !== 1) return sock.destroy(new Error(`X server refused the connection (${buf.subarray(8, 8 + buf[1]).toString().trim()})`));
        const screen = 40 + Math.ceil(buf.readUInt16LE(24) / 4) * 4 + buf[29] * 8;
        const root = buf.readUInt32LE(screen);
        info = { width: buf.readUInt16LE(screen + 20), height: buf.readUInt16LE(screen + 22) };
        buf = buf.subarray(size);
        sock.write(request(root, info.width, info.height));
      }
      if (info && buf.length >= 32) {
        clearTimeout(timer);
        resolve({ ...info, reply: buf });
        sock.destroy();
      }
    });
  });
}
