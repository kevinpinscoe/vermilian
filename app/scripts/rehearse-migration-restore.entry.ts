// The sandboxed half of rehearse-migration-restore.sh (VERM-253). Bundled by
// that script and started with an empty environment, under Node's permission
// model (no child process, no file outside the rehearsal) and, on Linux, in a
// network namespace with no network. It proves those limits hold before it
// touches any data, and stops if one does not.
//
// Its stdout and stderr go to a private log that may quote real data. Evidence
// gets only what is written below: file names, counts, fixed words, true/false.

import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import type { RestoreKillPoint } from '../src/main/services/migrationRestore';
import { rehearseRestore } from '../src/main/services/migrationRestoreRehearsal';

const OPERATION = '11111111-2222-4333-8444-555555555555';
const RUNS: { name: string; at: RestoreKillPoint | null }[] = [
  { name: 'uninterrupted', at: null },
  { name: 'after-app-config.json', at: 'after-app-config.json' },
  { name: 'after-vermilian-state.sqlite', at: 'after-vermilian-state.sqlite' },
];

const [, , work, evidence, network, commit, outside, probe] = process.argv;
const REFUSED = 'ERR_REHEARSAL_NO_NETWORK';
const code = (err: unknown): string | undefined => (err as { code?: string; cause?: { code?: string } }).code ?? (err as { cause?: { code?: string } }).cause?.code;

function install(): void {
  // Every TCP, TLS and fetch connection of Node goes through this one method.
  net.Socket.prototype.connect = function refuse(): never {
    throw Object.assign(new Error('The rehearsal contacts nothing'), { code: REFUSED });
  } as typeof net.Socket.prototype.connect;
  // The permission model disables calls on open files. Skipped: fsync matters only for a power
  // loss, which is not rehearsed, and every file here is 0600 already, so fchmod changes nothing.
  fs.fsyncSync = () => undefined;
  fs.fchmodSync = () => undefined;
  syncBuiltinESMExports();
}

async function installOnHandles(): Promise<void> {
  const h = await fs.promises.open(join(work, 'tmp', 'handle'), 'w', 0o600);
  const proto = Object.getPrototypeOf(h);
  proto.sync = async () => undefined;
  proto.chmod = async () => undefined;
  await h.close();
}

const readRefused = (path: string): boolean => {
  try {
    fs.readdirSync(path);
    return false;
  } catch (err) {
    return code(err) === 'ERR_ACCESS_DENIED';
  }
};
const commandRefused = (run: () => unknown): boolean => {
  try {
    run();
    return false;
  } catch (err) {
    return code(err) === 'ERR_ACCESS_DENIED';
  }
};
const connectionRefused = async (url: string): Promise<boolean> => {
  try {
    await fetch(url);
    return false;
  } catch (err) {
    return code(err) === REFUSED;
  }
};

async function main(): Promise<void> {
  process.umask(0o077);
  install();
  await installOnHandles();
  const limits = {
    commands: commandRefused(() => spawnSync(process.execPath, ['--version'])) ? 'refused' : 'ALLOWED',
    connections: (await connectionRefused('http://127.0.0.1:47321/')) ? 'refused' : 'ALLOWED',
    filesOutsideTheRehearsal: readRefused(outside) ? 'refused' : 'ALLOWED',
    inheritedEnvironment: Object.keys(process.env).every((k) => ['HOME', 'TMPDIR', 'NODE_NO_WARNINGS'].includes(k)) ? 'absent' : 'PRESENT',
    network: network !== 'none' ? 'not isolated' : Object.values(networkInterfaces()).flat().some((i) => i && !i.internal) ? 'PRESENT' : 'absent',
  };
  fs.writeFileSync(join(evidence, 'isolation.json'), JSON.stringify({ commit, ...limits }, null, 2));
  if (Object.values(limits).some((v) => v === 'ALLOWED' || v === 'PRESENT')) throw new Error('The rehearsal is not isolated; no data was used');

  if (probe === 'probe') {
    // Tests only: what a mistake would do, with the profile's own settings.
    const config = JSON.parse(fs.readFileSync(join(work, 'run-uninterrupted', 'app-config.json'), 'utf8')) as { youtrackUrl: string; youtrackTokenCommand: string };
    fs.writeFileSync(join(evidence, 'probe.json'), JSON.stringify({
      credentialCommandRefused: commandRefused(() => execSync(config.youtrackTokenCommand)),
      trackerRefused: await connectionRefused(config.youtrackUrl),
    }));
  }

  for (const { name, at } of RUNS) {
    try {
      const s = await rehearseRestore(join(work, `run-${name}`), OPERATION, at);
      const summary = {
        pass: s.pass, storageMode: s.storageMode, workspaces: s.workspaces, interruptedAt: s.interruptedAt, outcome: s.outcome, opensAfterwards: s.opensAfterwards,
        files: s.files.map((f) => ({ name: f.name, existedBeforeTheMove: f.source !== null, identical: f.identical, displacedKept: f.displacedKept })),
        databases: s.databases.map((d) => ({ name: d.name, rowsBeforeMove: d.rowsBeforeMove, rowsRestored: d.rowsRestored, sameContent: d.sameContent })),
      };
      fs.writeFileSync(join(evidence, `summary-${name}.json`), JSON.stringify(summary, null, 2));
      if (!s.pass) process.exitCode = 1;
    } catch (err) {
      console.error(name, err); // the private log
      fs.writeFileSync(join(evidence, `summary-${name}.json`), JSON.stringify({ pass: false, error: 'the run stopped; see the private log' }, null, 2));
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
