// Stops physical-desktop test runs at once: the runner, its workers and every
// app window they opened (VERM-154). `--all` also stops isolated runs;
// `--run=ID` stops that one run.
// Only processes of a recorded run are touched.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const all = process.argv.includes('--all');
const only = process.argv.find((a) => a.startsWith('--run='))?.slice('--run='.length);
const RUNS_DIR = '/tmp';
const PREFIX = 'vermilian-display-';

function table() {
  const out = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,stat=,lstart=,args='], { encoding: 'utf-8', env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 64e6 });
  return out.split('\n').flatMap((l) => {
    const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s(.*)$/);
    // A zombie has already ended; only its parent can remove the entry.
    return m && !m[3].startsWith('Z') ? [{ pid: Number(m[1]), ppid: Number(m[2]), start: m[4], args: m[5] }] : [];
  });
}

function startOf(pid, proc) {
  if (process.platform !== 'linux') return proc.start.trim();
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
    return s.slice(s.lastIndexOf(')') + 2).split(' ')[19];
  } catch { return null; }
}

function members(run) {
  const procs = table();
  const ids = new Set();
  for (const p of procs) {
    if (p.pid === run.runnerPid && startOf(p.pid, p) === run.runnerStart) ids.add(p.pid);
    if (p.pid === run.xvfbPid && startOf(p.pid, p) === run.xvfbStart) ids.add(p.pid);
    if (p.args.includes(`--vermilian-display-run=${run.id}`)) ids.add(p.pid);
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs) if (ids.has(p.ppid) && !ids.has(p.pid)) { ids.add(p.pid); grew = true; }
  }
  ids.delete(process.pid);
  return procs.filter((p) => ids.has(p.pid));
}

const key = (p) => `${p.pid} ${p.start}`;
const signal = (pid, sig) => { try { process.kill(pid, sig); } catch { /* gone */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let stopped = 0;
let left = 0;
for (const name of fs.readdirSync(RUNS_DIR)) {
  if (!name.startsWith(PREFIX)) continue;
  const dir = path.join(RUNS_DIR, name);
  let run;
  try {
    if (fs.lstatSync(dir).uid !== process.getuid()) continue;
    run = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf-8'));
  } catch { continue; }
  if (only ? run.id !== only : run.mode !== 'physical' && !all) continue;
  // Snapshot first: children of a killed runner are no longer its children.
  const wanted = new Map(members(run).map((p) => [key(p), p]));
  for (const p of wanted.values()) signal(p.pid, 'SIGTERM');
  await sleep(2000);
  const alive = () => table().filter((p) => wanted.has(key(p)));
  for (const p of [...alive(), ...members(run)]) signal(p.pid, 'SIGKILL');
  await sleep(500);
  const rest = alive();
  left += rest.length;
  for (const p of rest) console.error(`still running: ${p.pid} ${p.args.slice(0, 120)}`);
  if (rest.length === 0) fs.rmSync(dir, { recursive: true, force: true });
  console.log(`stopped ${run.mode} run ${run.id}${run.session ? ` (${run.session})` : ''}: ${wanted.size} process(es)`);
  stopped++;
}
if (stopped === 0) console.log(all ? 'no test run is recorded' : 'no physical-desktop test run is recorded');
process.exit(left ? 1 : 0);
