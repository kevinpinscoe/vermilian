#!/usr/bin/env node
// Headless contention tests for src/main/instanceLock.ts (VERM-174). Runs the
// real OS primitive of the platform it runs on: no Electron, no window, no
// application data. Every directory is a fresh temporary directory.
//
//   node scripts/instance-lock-stress.mjs [--rounds 1000] [--out result.json]
//
// Workers are separate processes. Contenders start at one shared instant: each
// spins until the coordinator's "go" file appears, reads the start time in it,
// and spins on the system-wide monotonic clock (process.hrtime: CLOCK_MONOTONIC,
// mach_absolute_time, QueryPerformanceCounter) until that time. Each measures
// its claim on the same clock: t0 just before claimOwnership(), t1 just after
// it returns (the kernel decides inside that synchronous call). A round counts
// as overlapping when every contender's [t0, t1] overlaps every other's. An
// owner keeps its ownership until the result of every contender in the round
// is known, so sequential ownership can never be mistaken for simultaneous.
//
// Under Electron (ELECTRON_RUN_AS_NODE=1 with an unfused electron binary) the
// same script exercises the libuv embedded in Electron.

import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireOwnership, claimOwnership, requestActivation } from '../src/main/instanceLock.ts';

const SELF = fileURLToPath(import.meta.url);

// ─── Worker ────────────────────────────────────────────────────────────────

async function worker() {
  let own = null;
  const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  let buf = '';
  process.stdin.on('data', async (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const m = JSON.parse(line);
      if (m.op === 'acquire') {
        // Spin until the coordinator creates the shared "go" file, so every
        // contender starts at the same moment across processes.
        if (m.go) {
          let at = '';
          while (!at) {
            try {
              at = fs.readFileSync(m.go, 'utf8');
            } catch {
              // Not there yet: spin.
            }
          }
          const start = BigInt(at);
          while (process.hrtime.bigint() < start) {
            // Spin to the shared instant.
          }
        }
        const t0 = process.hrtime.bigint();
        const claim = claimOwnership(m.dir);
        const t1 = process.hrtime.bigint();
        const r = await claim.outcome;
        if (r.kind === 'owner') {
          own = r;
          r.onActivate(() => send({ op: 'activated' }));
        }
        // The synchronous answer and the settled outcome must agree.
        const consistent = claim.owner === (r.kind === 'owner');
        send({ op: 'result', kind: r.kind, code: r.code, message: r.message, t0: String(t0), t1: String(t1), consistent });
      } else if (m.op === 'release') {
        await own.release();
        own = null;
        send({ op: 'released' });
      } else if (m.op === 'activate') {
        send({ op: 'activation', ok: await requestActivation(m.dir) });
      } else if (m.op === 'shutdown-writes') {
        // An owner shutting down: keeps writing until it exits; ownership is
        // released only by the exit itself.
        const end = Date.now() + m.ms;
        let n = 0;
        while (Date.now() < end) {
          fs.appendFileSync(m.file, `W ${process.pid} ${n++} ${process.hrtime.bigint()}\n`);
          await new Promise((r) => setTimeout(r, 2));
        }
        process.exit(0);
      } else if (m.op === 'acquire-poll') {
        for (;;) {
          const r = await acquireOwnership(m.dir);
          if (r.kind === 'owner') {
            own = r;
            // Whether the previous owner still runs. A zombie has ended and
            // its descriptors are closed (the kernel closes them before the
            // process becomes a zombie); only its exit status waits for the
            // parent, so kill(pid, 0) alone would count it as alive.
            let prevState = 'gone';
            try {
              process.kill(m.prevPid, 0);
              if (process.platform === 'linux') {
                const st = fs.readFileSync(`/proc/${m.prevPid}/stat`, 'utf8');
                prevState = st.slice(st.lastIndexOf(')') + 2, st.lastIndexOf(')') + 3);
              } else if (process.platform === 'darwin') {
                prevState = execFileSync('ps', ['-o', 'stat=', '-p', String(m.prevPid)], { encoding: 'utf8' }).trim().slice(0, 1) || 'gone';
              } else {
                prevState = 'running';
              }
            } catch {
              // ESRCH, or reaped while being read: it has ended.
            }
            const prevAlive = prevState !== 'gone' && prevState !== 'Z';
            fs.appendFileSync(m.file, `A ${process.pid} ${prevAlive} ${process.hrtime.bigint()}\n`);
            send({ op: 'result', kind: 'owner', prevAlive, prevState });
            break;
          }
          if (r.kind === 'error') {
            send({ op: 'result', kind: 'error', code: r.code, message: r.message });
            break;
          }
          await new Promise((res) => setTimeout(res, 2));
        }
      } else if (m.op === 'exit') {
        process.exit(0);
      }
    }
  });
  send({ op: 'ready', pid: process.pid });
}

// ─── Coordinator ───────────────────────────────────────────────────────────

class Worker {
  constructor() {
    this.proc = spawn(process.execPath, [...process.execArgv, SELF, '--worker'], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.queue = [];
    this.waiters = [];
    this.exited = new Promise((r) => this.proc.on('exit', (code, signal) => r({ code, signal })));
    let buf = '';
    this.proc.stdout.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        const w = this.waiters.findIndex((x) => x.op === m.op);
        if (w >= 0) this.waiters.splice(w, 1)[0].resolve(m);
        else this.queue.push(m);
      }
    });
  }
  next(op, ms = 20_000) {
    const q = this.queue.findIndex((x) => x.op === op);
    if (q >= 0) return Promise.resolve(this.queue.splice(q, 1)[0]);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`worker ${this.proc.pid}: no ${op} within ${ms} ms`)), ms);
      this.waiters.push({ op, resolve: (m) => (clearTimeout(t), resolve(m)) });
    });
  }
  send(m) {
    this.proc.stdin.write(`${JSON.stringify(m)}\n`);
  }
  async ready() {
    this.pid = (await this.next('ready')).pid;
    return this;
  }
}

const spawnWorkers = (n) => Promise.all(Array.from({ length: n }, () => new Worker().ready()));

function tmpDir(tag) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `vermilian-lock-${tag}-`)));
}

const GO_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vermilian-lock-go-'));
let goSeq = 0;
// Rounds in which every contender's acquisition overlapped every other's.
const overlap = { rounds: 0, overlapping: 0 };

// One round: every worker acquires `dirs[i]` at one instant. Returns the results.
async function round(workers, dirs) {
  const go = path.join(GO_DIR, `go-${goSeq++}`);
  workers.forEach((w, i) => w.send({ op: 'acquire', dir: dirs[i], go }));
  await new Promise((r) => setTimeout(r, 15));
  // Written whole (rename), so a worker never reads a partial time.
  fs.writeFileSync(`${go}.tmp`, String(process.hrtime.bigint() + 30_000_000n));
  fs.renameSync(`${go}.tmp`, go);
  const res = await Promise.all(workers.map((w) => w.next('result')));
  fs.rmSync(go, { force: true });
  if (res.length > 1) {
    overlap.rounds++;
    const t0 = res.map((x) => BigInt(x.t0));
    const t1 = res.map((x) => BigInt(x.t1));
    const maxT0 = t0.reduce((a, b) => (b > a ? b : a));
    const minT1 = t1.reduce((a, b) => (b < a ? b : a));
    if (maxT0 < minT1) overlap.overlapping++;
    // Spread of the start instants, for the report.
    const minT0 = t0.reduce((a, b) => (b < a ? b : a));
    overlap.maxStartSpreadNs = Math.max(overlap.maxStartSpreadNs ?? 0, Number(maxT0 - minT0));
  }
  return res;
}

async function releaseOwners(workers, results) {
  await Promise.all(
    results.map((r, i) => {
      if (r.kind !== 'owner') return null;
      workers[i].send({ op: 'release' });
      return workers[i].next('released');
    }),
  );
}

// Groups workers by the key their directory maps to (`group[i]`), and counts
// owners per group.
function tally(results, group) {
  const owners = new Map();
  let errors = 0;
  results.forEach((r, i) => {
    if (r.kind === 'owner') owners.set(group[i], (owners.get(group[i]) ?? 0) + 1);
    if (r.kind === 'error') errors++;
  });
  return { owners, errors };
}

async function contention(n, rounds) {
  overlap.rounds = 0;
  overlap.overlapping = 0;
  overlap.maxStartSpreadNs = 0;
  const dir = tmpDir(`c${n}`);
  const workers = await spawnWorkers(n);
  const out = { test: `contention-${n}`, rounds, duplicateOwners: 0, noOwner: 0, errors: 0, inconsistent: 0, wins: {} };
  for (let r = 0; r < rounds; r++) {
    const res = await round(workers, Array(n).fill(dir));
    const { owners, errors } = tally(res, Array(n).fill(0));
    const count = owners.get(0) ?? 0;
    if (count > 1) out.duplicateOwners++;
    if (count === 0) out.noOwner++;
    out.errors += errors;
    out.inconsistent += res.filter((x) => !x.consistent).length;
    if (errors && !out.firstError) out.firstError = res.find((x) => x.kind === 'error');
    const winner = res.findIndex((x) => x.kind === 'owner');
    out.wins[winner] = (out.wins[winner] ?? 0) + 1;
    await releaseOwners(workers, res);
  }
  workers.forEach((w) => w.send({ op: 'exit' }));
  // Measured on the system-wide monotonic clock: evidence of simultaneity, not a pass condition.
  out.overlappingRounds = overlap.overlapping;
  out.maxStartSpreadMicros = Math.round(overlap.maxStartSpreadNs / 1000);
  out.pass = out.duplicateOwners === 0 && out.noOwner === 0 && out.errors === 0 && out.inconsistent === 0;
  return out;
}

// Fresh processes each round; the owner releases by exiting (normal exit or
// SIGKILL), and the next process must then own the directory.
async function exitRelease(rounds, kill) {
  const dir = tmpDir(kill ? 'kill' : 'exit');
  const out = { test: kill ? 'sigkill-owner-then-acquire' : 'exit-owner-then-acquire', rounds, failures: 0 };
  for (let r = 0; r < rounds; r++) {
    const ws = await spawnWorkers(2);
    const res = await round(ws, [dir, dir]);
    const oi = res.findIndex((x) => x.kind === 'owner');
    const ok1 = oi >= 0 && res.filter((x) => x.kind === 'owner').length === 1;
    const owner = ws[oi] ?? ws[0];
    if (kill) owner.proc.kill('SIGKILL');
    else owner.send({ op: 'exit' });
    await owner.exited;
    const other = ws[oi === 0 ? 1 : 0];
    other.send({ op: 'acquire', dir });
    const res2 = await other.next('result');
    if (!ok1 || res2.kind !== 'owner') {
      out.failures++;
      out.firstFailure ??= { round: r, first: res, second: res2 };
    }
    other.send({ op: 'exit' });
    await other.exited;
  }
  out.pass = out.failures === 0;
  return out;
}

async function separateDirs(rounds) {
  const a = tmpDir('sepA');
  const b = tmpDir('sepB');
  const workers = await spawnWorkers(4);
  const out = { test: 'separate-directories', rounds, failures: 0 };
  for (let r = 0; r < rounds; r++) {
    const res = await round(workers, [a, a, b, b]);
    const { owners, errors } = tally(res, [0, 0, 1, 1]);
    if (owners.get(0) !== 1 || owners.get(1) !== 1 || errors) {
      out.failures++;
      out.firstFailure ??= res;
    }
    await releaseOwners(workers, res);
  }
  workers.forEach((w) => w.send({ op: 'exit' }));
  out.pass = out.failures === 0;
  return out;
}

function caseInsensitive(dir) {
  const flipped = dir.replace(/[a-z]/g, (c) => c.toUpperCase());
  return flipped !== dir && fs.existsSync(flipped) ? flipped : null;
}

async function equivalentPaths(rounds) {
  const root = tmpDir('eq');
  const dir = path.join(root, 'Vermilian');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  const link = path.join(root, 'alias');
  fs.symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
  const spellings = [dir, link, `${dir}${path.sep}sub${path.sep}..`, `${dir}${path.sep}`];
  const ci = caseInsensitive(dir);
  if (ci) spellings.push(ci);
  const workers = await spawnWorkers(spellings.length);
  const out = { test: 'equivalent-paths', rounds, spellings: spellings.map((s) => s.replace(root, '<root>')), failures: 0 };
  for (let r = 0; r < rounds; r++) {
    const res = await round(workers, spellings);
    const { owners, errors } = tally(res, spellings.map(() => 0));
    if (owners.get(0) !== 1 || errors) {
      out.failures++;
      out.firstFailure ??= res;
    }
    await releaseOwners(workers, res);
  }
  workers.forEach((w) => w.send({ op: 'exit' }));
  out.pass = out.failures === 0;
  return out;
}

async function errorsTest() {
  const root = tmpDir('err');
  const file = path.join(root, 'a-file');
  fs.writeFileSync(file, 'x');
  const cases = [
    ['missing directory', path.join(root, 'missing')],
    ['a file, not a directory', file],
  ];
  if (process.platform === 'darwin') {
    const d = path.join(root, 'lockdir');
    fs.mkdirSync(path.join(d, 'vermilian-owner.lock'), { recursive: true });
    cases.push(['lock file path is a directory', d]);
    const l = path.join(root, 'locklink');
    fs.mkdirSync(l);
    fs.writeFileSync(path.join(root, 'elsewhere.lock'), '');
    fs.symlinkSync(path.join(root, 'elsewhere.lock'), path.join(l, 'vermilian-owner.lock'));
    cases.push(['lock file path is a symbolic link', l]);
  }
  const out = { test: 'acquisition-errors', cases: [], failures: 0 };
  const [w] = await spawnWorkers(1);
  for (const [name, dir] of cases) {
    w.send({ op: 'acquire', dir });
    const r = await w.next('result');
    out.cases.push({ name, kind: r.kind, code: r.code });
    if (r.kind !== 'error') out.failures++;
    if (r.kind === 'owner') {
      w.send({ op: 'release' });
      await w.next('released');
    }
  }
  w.send({ op: 'exit' });
  out.pass = out.failures === 0;
  return out;
}

// An owner keeps writing while it shuts down; a contender that keeps trying
// must not own the directory until the owner has exited, and the owner must
// write nothing after that.
async function shutdownContention(rounds) {
  const dir = tmpDir('shut');
  const out = { test: 'shutdown-contention', rounds, overlaps: 0, prevAlive: 0, failures: 0 };
  for (let r = 0; r < rounds; r++) {
    const journal = path.join(dir, `journal-${r}.txt`);
    const [a] = await spawnWorkers(1);
    a.send({ op: 'acquire', dir });
    if ((await a.next('result')).kind !== 'owner') {
      out.failures++;
      continue;
    }
    const [b] = await spawnWorkers(1);
    b.send({ op: 'acquire-poll', dir, file: journal, prevPid: a.pid });
    a.send({ op: 'shutdown-writes', file: journal, ms: 150 });
    const rb = await b.next('result', 30_000);
    await a.exited;
    const lines = fs.readFileSync(journal, 'utf8').trim().split('\n').map((l) => l.split(' '));
    const ai = lines.findIndex((l) => l[0] === 'A');
    const lastW = lines.map((l) => l[0]).lastIndexOf('W');
    const aTime = ai >= 0 ? BigInt(lines[ai][3]) : 0n;
    const lastWTime = lastW >= 0 ? BigInt(lines[lastW][3]) : 0n;
    if (rb.kind !== 'owner' || ai < 0) out.failures++;
    if (ai >= 0 && (lastW > ai || lastWTime > aTime)) out.overlaps++;
    if (rb.prevAlive) {
      out.prevAlive++;
      out.prevStates = [...(out.prevStates ?? []), rb.prevState];
    } else if (rb.prevState === 'Z') out.prevZombie = (out.prevZombie ?? 0) + 1;
    b.send({ op: 'exit' });
    await b.exited;
  }
  out.pass = out.failures === 0 && out.overlaps === 0 && out.prevAlive === 0;
  return out;
}

async function activation() {
  const dir = tmpDir('act');
  const [a, b] = await spawnWorkers(2);
  a.send({ op: 'acquire', dir });
  const ra = await a.next('result');
  b.send({ op: 'activate', dir });
  const rb = await b.next('activation');
  const got = await a.next('activated', 5_000).then(() => true, () => false);
  a.send({ op: 'release' });
  await a.next('released');
  // With no owner, activation fails quietly.
  b.send({ op: 'activate', dir });
  const none = await b.next('activation');
  [a, b].forEach((w) => w.send({ op: 'exit' }));
  const out = { test: 'activation', owner: ra.kind, acknowledged: rb.ok, ownerNotified: got, withoutOwner: none.ok };
  out.pass = ra.kind === 'owner' && rb.ok && got && !none.ok;
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const rounds = Number(args[args.indexOf('--rounds') + 1] ?? 1000) || 1000;
  const outFile = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
  const started = Date.now();
  const results = [];
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
  const shutdownRounds = Number(args.includes('--shutdown-rounds') ? args[args.indexOf('--shutdown-rounds') + 1] : 50) || 50;
  for (const [name, t] of Object.entries({
    'contention-2': () => contention(2, rounds),
    'contention-4': () => contention(4, rounds),
    'exit-owner-then-acquire': () => exitRelease(100, false),
    'sigkill-owner-then-acquire': () => exitRelease(100, true),
    'separate-directories': () => separateDirs(200),
    'equivalent-paths': () => equivalentPaths(200),
    'acquisition-errors': () => errorsTest(),
    'shutdown-contention': () => shutdownContention(shutdownRounds),
    activation: () => activation(),
  })) {
    if (only && name !== only) continue;
    const r = await t();
    results.push(r);
    console.log(`${r.pass ? 'PASS' : 'FAIL'} ${JSON.stringify(r)}`);
  }
  const summary = {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    uv: process.versions.uv,
    electron: process.versions.electron ?? null,
    os: `${os.type()} ${os.release()}`,
    seconds: Math.round((Date.now() - started) / 1000),
    pass: results.every((r) => r.pass),
    results,
  };
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(summary, null, 2));
  console.log(summary.pass ? 'ALL PASS' : 'FAILURES');
  process.exit(summary.pass ? 0 : 1);
}

if (process.argv.includes('--worker')) worker();
else main();
