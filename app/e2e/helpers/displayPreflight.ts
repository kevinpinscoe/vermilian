import { execFile, spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { Display, HEIGHT, isolatedEnv, OZONE_ARG, pointerPosition, queryDisplay, RUN_ARG, runtimeDir, WIDTH } from './display';
import { processProblem } from './electronLaunch';
import { processStart } from './processes';

// Proves, before the first test, that the app under test cannot reach the
// real desktop (VERM-154). It starts the packaged app against decoy Wayland,
// X and session-bus sockets: first with an environment that points at a decoy
// (the decoy must be hit, or it proves nothing), then through the harness's
// own environment rules with every variable pointing at the decoys (no decoy
// may be hit, and a window must appear on the private display). Nothing here
// points at the real session, so a failure cannot open a window on it.

export interface Check { check: string; expected: string; observed: string; ok: boolean }

const HIT_TIMEOUT_MS = 20_000;
const SETTLE_MS = 1500;

interface Decoy { path: string; hits: number; close: () => Promise<void> }

function decoy(file: string): Promise<Decoy> {
  return new Promise((resolve, reject) => {
    const open = new Set<net.Socket>();
    const d: Decoy = {
      path: file,
      hits: 0,
      close: () => new Promise((r) => { for (const s of open) s.destroy(); server.close(() => r()); }),
    };
    // Accept and never answer: the client waits instead of crashing.
    const server = net.createServer((s) => { d.hits++; open.add(s); s.on('error', () => undefined); });
    server.once('error', reject);
    server.listen(file, () => resolve(d));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await cond()) return true;
  return false;
}

interface Probe { pid: number; stderr: () => string; kill: () => Promise<void> }

function probe(executable: string, dir: string, name: string, env: Record<string, string>, args: string[]): Probe {
  const profile = path.join(dir, `probe-${name}`);
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(
    executable,
    [`--user-data-dir=${profile}`, '--no-sandbox', '--disable-gpu', '--disable-software-rasterizer',
      '--disable-gpu-compositing', '--in-process-gpu', `${RUN_ARG}=${path.basename(dir)}`, ...args],
    // HOME: nothing of the user's is read, even by a build without the fake services.
    { env: { ...env, HOME: profile, XDG_CONFIG_HOME: profile, VERMILIAN_E2E: '1' }, stdio: ['ignore', 'ignore', 'pipe'], detached: true },
  );
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.on('error', (e) => { err += e.message; });
  const exited = new Promise<void>((r) => { child.once('exit', () => r()); child.once('error', () => r()); });
  return {
    pid: child.pid ?? 0,
    stderr: () => err.trim().split('\n').slice(-3).join(' | '),
    kill: async () => {
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }
      await exited;
    },
  };
}

const BUS_CLIENT = `
const net = require('net');
const tries = [];
const addr = (process.env.DBUS_SESSION_BUS_ADDRESS || '').match(/unix:(?:path=([^,;]+)|abstract=([^,;]+))/);
if (addr) tries.push(['address', addr[1] || '\\0' + addr[2]]);
if (process.env.XDG_RUNTIME_DIR) tries.push(['runtime-dir', process.env.XDG_RUNTIME_DIR + '/bus']);
const found = [];
(function next() {
  const t = tries.shift();
  if (!t) return console.log(found.join(',') || 'none');
  const s = net.connect(t[1]);
  s.on('connect', () => { found.push(t[0]); s.destroy(); next(); });
  s.on('error', next);
})();
`;

/** Which routes to a session bus a process with this environment has. */
function busReached(env: Record<string, string>): Promise<string> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['-e', BUS_CLIENT], { env, timeout: 10_000 }, (e, out) => resolve(e ? `client failed: ${e.message}` : out.trim()));
  });
}

export async function preflight(display: Display, executable: string, hostile: NodeJS.ProcessEnv = process.env): Promise<Check[]> {
  const { run, cookie } = display;
  const checks: Check[] = [];
  const add = (check: string, expected: string, observed: string, ok: boolean) => { checks.push({ check, expected, observed, ok }); return ok; };

  // The server.
  const exe = (() => { try { return path.basename(fs.readlinkSync(`/proc/${run.xvfbPid}/exe`)); } catch { return 'not running'; } })();
  const start = processStart(run.xvfbPid);
  add('the X server is the process this run started', `Xvfb, pid ${run.xvfbPid}, start ${run.xvfbStart}`, `${exe}, start ${start}`,
    exe === 'Xvfb' && start === run.xvfbStart);
  const lock = (() => { try { return Number(fs.readFileSync(`/tmp/.X${run.display}-lock`, 'utf-8').trim()); } catch { return 0; } })();
  add(`display :${run.display} belongs to that process`, `lock pid ${run.xvfbPid}`, `lock pid ${lock}`, lock === run.xvfbPid);
  const info = await queryDisplay(run.display!, cookie).catch((e: Error) => e);
  add('display size', `${WIDTH}x${HEIGHT}`, info instanceof Error ? info.message : `${info.width}x${info.height}`,
    !(info instanceof Error) && info.width === WIDTH && info.height === HEIGHT);
  const stranger = await queryDisplay(run.display!, Buffer.alloc(16)).then(() => 'accepted', () => 'refused');
  add('the display refuses a client without its cookie', 'refused', stranger, stranger === 'refused');

  const cursor = await pointerPosition(run.display!, cookie).then((p) => `${p.x},${p.y}`, (e: Error) => e.message);
  add("the display's cursor is parked away from the windows", `${WIDTH - 1},${HEIGHT - 1}`, cursor, cursor === `${WIDTH - 1},${HEIGHT - 1}`);

  // The environment.
  const st = fs.statSync(runtimeDir(run.dir));
  const mode = (st.mode & 0o777).toString(8);
  const entries = fs.readdirSync(runtimeDir(run.dir));
  add('private runtime directory', '700, mine, empty', `${mode}, uid ${st.uid}, [${entries.join(', ')}]`,
    mode === '700' && st.uid === process.getuid?.() && entries.length === 0);
  if (!add('the packaged app exists', executable, fs.existsSync(executable) ? executable : 'missing', fs.existsSync(executable))) return checks;
  if (checks.some((c) => !c.ok)) return checks;

  // The proof.
  const decoys = path.join(run.dir, 'decoy');
  fs.mkdirSync(decoys, { mode: 0o700 });
  const wayland = await decoy(path.join(decoys, 'wayland-0'));
  const x11 = await decoy(path.join(decoys, 'x11'));
  const bus = await decoy(path.join(decoys, 'bus'));
  const all = [wayland, x11, bus];
  try {
    const iso = isolatedEnv(hostile, run);
    const noBus = iso.DBUS_SESSION_BUS_ADDRESS;
    const without = (e: Record<string, string>, ...keys: string[]) => Object.fromEntries(Object.entries(e).filter(([k]) => !keys.includes(k)));
    const controls: Array<[string, Decoy, Record<string, string>, string[]]> = [
      ['wayland', wayland, {
        ...without(iso, 'DISPLAY', 'XAUTHORITY'), XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: wayland.path, XDG_RUNTIME_DIR: decoys, DBUS_SESSION_BUS_ADDRESS: noBus,
      }, []],
      ['x11', x11, { ...without(iso, 'XAUTHORITY'), DISPLAY: `unix:${x11.path}` }, [OZONE_ARG]],
      ['bus-by-address', bus, { ...iso, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus.path}` }, [OZONE_ARG]],
    ];
    for (const [name, target, env, args] of controls) {
      const before = target.hits;
      const p = probe(executable, run.dir, name, env, args);
      const hit = await until(() => target.hits > before, HIT_TIMEOUT_MS);
      await p.kill();
      add(`control: an app sent to the ${name} decoy reaches it`, 'reached', hit ? 'reached' : `not reached (${p.stderr()})`, hit);
    }

    // Other programs find the bus through $XDG_RUNTIME_DIR/bus when no address is
    // set (this Electron does not). A client that tries both routes shows both.
    const sentToFallback = await busReached({ ...without(iso, 'DBUS_SESSION_BUS_ADDRESS'), XDG_RUNTIME_DIR: decoys });
    add('control: a client sent to the bus decoy by runtime directory reaches it', 'runtime-dir', sentToFallback, sentToFallback === 'runtime-dir');
    const isolatedBus = await busReached(iso);
    add('no session bus by address or runtime directory', 'none', isolatedBus, isolatedBus === 'none');

    // Through the harness's rules, every variable hostile: no decoy may be reached.
    for (const d of all) d.hits = 0;
    const base = (await queryDisplay(run.display!, cookie)).children;
    const p = probe(executable, run.dir, 'isolated', isolatedEnv({
      ...hostile, DISPLAY: `unix:${x11.path}`, WAYLAND_DISPLAY: wayland.path, XDG_RUNTIME_DIR: decoys, XDG_SESSION_TYPE: 'wayland',
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus.path}`,
    }, run), [OZONE_ARG]);
    try {
      const shown = await until(async () => (await queryDisplay(run.display!, cookie)).children > base, HIT_TIMEOUT_MS);
      add('the isolated app opens its window on the private display', 'window', shown ? 'window' : `none (${p.stderr()})`, shown);
      await sleep(SETTLE_MS);
      const problem = (() => { try { return processProblem(p.pid); } catch (e) { return (e as Error).message; } })();
      add('the isolated app process', 'x11 platform', problem ?? 'x11 platform', problem === null);
    } finally {
      await p.kill();
    }
    const hits = `wayland ${wayland.hits}, x11 ${x11.hits}, session bus ${bus.hits}`;
    add('the isolated app reaches no decoy', 'wayland 0, x11 0, session bus 0', hits, all.every((d) => d.hits === 0));
  } finally {
    await Promise.all(all.map((d) => d.close()));
  }
  for (const n of fs.readdirSync(run.dir)) if (n.startsWith('probe-')) fs.rmSync(path.join(run.dir, n), { recursive: true, force: true, maxRetries: 5 });
  return checks;
}

/** Writes the checks where a person will look for them; returns the file. */
export function writeEvidence(checks: Check[], why: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const home = path.join(os.homedir(), 'evidence');
  const dir = process.env.VERMILIAN_DISPLAY_EVIDENCE_DIR
    || (fs.existsSync(home) ? path.join(home, 'VERM-154', stamp) : path.join('/tmp', `vermilian-preflight-${stamp}`));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'display-preflight.json');
  fs.writeFileSync(file, JSON.stringify({ why, checks }, null, 2));
  return file;
}
