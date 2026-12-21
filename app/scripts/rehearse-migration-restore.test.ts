// The rehearsal script Kevin runs on a copy of real data (VERM-253), exercised
// on synthetic profiles in fixture homes under /tmp.

import { execSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openRunwayDb } from '../src/main/services/runwayDb';
import { openComputer, restoredFiles } from '../src/main/services/migrationRestoreRehearsal';

const homes: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

/** Planted all over the synthetic profile; none may reach the output or the evidence. */
const SECRET = 'PLANTED-SENSITIVE';
const OUTER_ENV = 'PLANTED-SENSITIVE-ENVIRONMENT';

/** Runs the script under the most permissive umask, so nothing is private by luck. */
function run(home: string, ...args: string[]): Promise<{ status: number | null; out: string }> {
  return start({ VERMILIAN_FIXTURE_HOME: home }, args);
}
function start(env: Record<string, string>, args: string[]): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn('bash', ['-c', 'umask 000; exec bash "$@"', '-', join(__dirname, 'rehearse-migration-restore.sh'), ...args], {
      env: { ...process.env, FAKE_TOKEN: OUTER_ENV, ...env },
    });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (status) => resolve({ status, out }));
  });
}

function walk(root: string): string[] {
  const under = lstatSync(root).isDirectory() ? readdirSync(root).flatMap((n) => walk(join(root, n))) : [];
  return [root, ...under];
}
const lax = (root: string) => walk(root).filter((p) => (lstatSync(p).mode & 0o777) !== (lstatSync(p).isDirectory() ? 0o700 : 0o600));
const holding = (root: string, text: string) => walk(root).filter((p) => lstatSync(p).isFile() && readFileSync(p).includes(text));

/**
 * A synthetic profile where a real one would be, world-readable, with a
 * credential command that leaves a mark, a tracker that records calls, and a
 * credential store that must never be copied.
 */
async function home(mode: 'legacy' | 'per-workspace' = 'per-workspace') {
  const h = mkdtempSync('/tmp/vermilian-rehearsal-test-');
  homes.push(h);
  let calls = 0;
  const server = createServer((_q, r) => { calls += 1; r.end('{}'); });
  servers.push(server);
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  const youtrackUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const mark = join(h, 'credential-command-ran');
  const youtrackTokenCommand = `touch ${mark}`;

  const data = join(h, '.config', 'Vermilian');
  mkdirSync(join(data, 'credentials'), { recursive: true });
  writeFileSync(join(data, 'credentials', 'placeholder.json'), `{"note":"${SECRET}-STORE"}`);
  if (mode === 'per-workspace') writeFileSync(join(data, 'workspace-storage.json'), JSON.stringify({ schema: 1, mode, generation: 'gen-12345678', changedAt: null, backupFile: null }));
  const active = `ws-${SECRET}-ACTIVE`;
  writeFileSync(join(data, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: active }));
  writeFileSync(join(data, 'workspace-config.json'), JSON.stringify({ workspaces: [{ id: active, name: `${SECRET}-NAME`, order: 0, folders: [] }] }));
  writeFileSync(join(data, 'app-config.json'), JSON.stringify({ youtrackUrl, youtrackTokenCommand, claudeKeyCommand: `echo ${SECRET}-COMMAND` }));
  const db = openRunwayDb(join(data, 'runway-metadata.sqlite'));
  db.prepare("INSERT INTO runway_item (workspace_id, item_id, kind, position, depth, text, added_at, updated_at) VALUES ('ws-b', 'note:1', 'note', 1, 0, ?, 'now', 'now')").run(`${SECRET}-NOTE`);
  db.close();
  (await openComputer(data)).close();
  for (const n of readdirSync(data)) if (n !== 'credentials') chmodSync(join(data, n), 0o666);
  return { home: h, data, copy: join(h, 'sandbox', 'copy'), evidence: join(h, 'evidence'), mark, youtrackUrl, youtrackTokenCommand, calls: () => calls };
}

describe.skipIf(process.platform === 'win32')('rehearse-migration-restore.sh (VERM-253)', () => {
  it.each(['legacy', 'per-workspace'] as const)('%s profile: copied and restored byte for byte, owner-only, nothing sensitive in the output or evidence, and one command removes it all', async (mode) => {
    const p = await home(mode);
    const live = restoredFiles(p.data);
    writeFileSync(join(p.home, '.keep-work'), ''); // the throwaway copies stay, to be inspected
    const copied = await run(p.home, 'copy', '--from', p.data, '--to', p.copy);
    expect(copied.status).toBe(0);
    expect(restoredFiles(join(p.copy, 'profile'))).toEqual(live);
    expect(holding(p.copy, `${SECRET}-STORE`)).toEqual([]);

    const r = await run(p.home, 'run', '--copy', p.copy, '--evidence', p.evidence);
    expect(r.out).toContain('REHEARSAL PASSED at commit ');
    expect(r.status).toBe(0);
    expect(restoredFiles(p.data)).toEqual(live);
    expect(restoredFiles(join(p.copy, 'profile'))).toEqual(live);
    expect(JSON.parse(readFileSync(join(p.evidence, 'summary-uninterrupted.json'), 'utf8'))).toMatchObject({ pass: true, storageMode: mode, outcome: 'restored', workspaces: 2 });
    expect(readdirSync(p.evidence).sort()).toEqual(['isolation.json', 'summary-after-app-config.json.json', 'summary-after-vermilian-state.sqlite.json', 'summary-uninterrupted.json']);

    // Owner-only, the throwaway copies, temporary files, log and evidence included.
    expect(readdirSync(p.copy).some((n) => n.startsWith('work-'))).toBe(true);
    expect(lax(p.copy)).toEqual([]);
    expect(lax(p.evidence)).toEqual([]);

    // The planted values are in the copy, and nowhere they could be shared from.
    expect(holding(p.copy, SECRET).length).toBeGreaterThan(5);
    expect(holding(p.evidence, 'PLANTED')).toEqual([]);
    expect(copied.out + r.out).not.toContain('PLANTED');
    expect(holding(p.home, OUTER_ENV)).toEqual([]);

    // The printed command, pasted as it is, removes all of it: what is left with a planted value is the profile.
    const command = r.out.match(/rm -rf -- .*$/m)?.[0] as string;
    expect(command).toBe(`rm -rf -- ${p.copy}`);
    expect(copied.out).toContain(command);
    execSync(command, { shell: '/bin/bash' });
    expect(existsSync(p.copy)).toBe(false);
    expect(holding(p.home, SECRET).filter((f) => !f.startsWith(p.data))).toEqual([]);
    expect(restoredFiles(p.data)).toEqual(live);
  }, 120_000);

  it('contacts no tracker and runs no credential source, even when told to with the profile\'s own settings', async () => {
    const p = await home();
    // Both are live: used directly, they leave their mark.
    execSync(p.youtrackTokenCommand);
    expect(existsSync(p.mark)).toBe(true);
    rmSync(p.mark);
    await fetch(p.youtrackUrl);
    expect(p.calls()).toBe(1);

    writeFileSync(join(p.home, '.probe-sandbox'), '');
    expect((await run(p.home, 'copy', '--from', p.data, '--to', p.copy)).status).toBe(0);
    const r = await run(p.home, 'run', '--copy', p.copy, '--evidence', p.evidence);
    expect(r.status).toBe(0);
    expect(JSON.parse(readFileSync(join(p.evidence, 'probe.json'), 'utf8'))).toEqual({ credentialCommandRefused: true, trackerRefused: true });
    expect(JSON.parse(readFileSync(join(p.evidence, 'isolation.json'), 'utf8'))).toMatchObject({ commands: 'refused', connections: 'refused', filesOutsideTheRehearsal: 'refused', inheritedEnvironment: 'absent' });
    expect(existsSync(p.mark)).toBe(false);
    expect(p.calls()).toBe(1);
    // Without .keep-work, only the copy and its private log remain.
    expect(readdirSync(p.copy).sort()).toEqual(['.vermilian-rehearsal-copy', 'private.log', 'profile', 'profile.sha256']);
  }, 120_000);

  it('outside the tests, a computer that cannot take the network away does not rehearse', async () => {
    const p = await home();
    expect((await run(p.home, 'copy', '--from', p.data, '--to', p.copy)).status).toBe(0);
    const bin = join(p.home, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'unshare'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const r = await start({ HOME: p.home, VERMILIAN_FIXTURE_HOME: '', PATH: `${bin}:${process.env.PATH}` }, ['run', '--copy', p.copy, '--evidence', p.evidence]);
    expect(r.out).toContain('cannot isolate the network');
    expect(r.status).toBe(1);
    expect(existsSync(p.evidence)).toBe(false);
  }, 60_000);

  it('a failing run names no content: the reason stays in the private log', async () => {
    const p = await home();
    writeFileSync(join(p.data, 'vermilian-installation.json'), `${SECRET}-UNREADABLE`);
    const copied = await run(p.home, 'copy', '--from', p.data, '--to', p.copy);
    const r = await run(p.home, 'run', '--copy', p.copy, '--evidence', p.evidence);
    expect(r.status).toBe(1);
    expect(r.out).toContain('FAIL  uninterrupted');
    expect(r.out).toContain('do not share it');
    expect(copied.out + r.out).not.toContain('PLANTED');
    expect(holding(p.evidence, 'PLANTED')).toEqual([]);
    expect(readFileSync(join(p.copy, 'private.log'), 'utf8')).toContain('Error');
    expect(lax(p.copy)).toEqual([]);
    expect(lax(p.evidence)).toEqual([]);
  }, 120_000);

  it('an error that quotes profile content reaches the private log and nothing else', async () => {
    const p = await home();
    const db = openRunwayDb(join(p.data, 'runway-metadata.sqlite'));
    db.exec(`CREATE TRIGGER planted BEFORE INSERT ON runway_item BEGIN SELECT RAISE(ABORT, '${SECRET}-TRIGGER'); END`);
    db.close();
    await run(p.home, 'copy', '--from', p.data, '--to', p.copy);
    const r = await run(p.home, 'run', '--copy', p.copy, '--evidence', p.evidence);
    expect(r.status).toBe(1);
    expect(readFileSync(join(p.copy, 'private.log'), 'utf8')).toContain(`${SECRET}-TRIGGER`);
    expect(r.out).not.toContain('PLANTED');
    expect(holding(p.evidence, 'PLANTED')).toEqual([]);
  }, 120_000);

  it('refuses a live profile, an unmarked directory, a changed or readable copy, a running Vermilian and a timer', async () => {
    const p = await home();
    const refused = async (args: string[], why: string) => {
      const r = await run(p.home, ...args);
      expect(r.out).toContain(why);
      expect(r.out).not.toContain('PLANTED');
      expect(r.status).toBe(1);
    };
    const copyArgs = ['copy', '--from', p.data, '--to', p.copy];
    await refused(['run', '--copy', p.data], 'is a live Vermilian profile');
    await refused(['copy', '--from', p.data, '--to', join(p.home, '.config', 'Vermilian.copy')], 'is a live Vermilian profile');
    mkdirSync(join(p.home, 'unmarked'));
    await refused(['run', '--copy', join(p.home, 'unmarked')], 'was not made by this script');
    writeFileSync(join(p.home, '.vermilian-running'), '');
    await refused(copyArgs, 'Vermilian is running');
    rmSync(join(p.home, '.vermilian-running'));
    writeFileSync(join(p.data, 'timer-recovery-0123456789abcdef.json'), '{}');
    await refused(copyArgs, 'held or uncertain');
    rmSync(join(p.data, 'timer-recovery-0123456789abcdef.json'));
    expect(existsSync(p.copy)).toBe(false);
    expect((await run(p.home, ...copyArgs)).status).toBe(0);
    await refused(copyArgs, `rm -rf -- ${p.copy}`);
    chmodSync(join(p.copy, 'profile', 'app-config.json'), 0o644);
    await refused(['run', '--copy', p.copy], 'is not owner-only');
    chmodSync(join(p.copy, 'profile', 'app-config.json'), 0o600);
    writeFileSync(join(p.copy, 'profile', 'app-config.json'), '{}');
    await refused(['run', '--copy', p.copy], 'changed since it was made');
  }, 60_000);
});
