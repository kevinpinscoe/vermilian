// The rehearsal script Kevin runs on a copy of real data (VERM-253), exercised
// on synthetic profiles in fixture homes under /tmp.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openRunwayDb } from '../src/main/services/runwayDb';
import { openComputer, restoredFiles } from '../src/main/services/migrationRestoreRehearsal';

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function run(home: string, ...args: string[]) {
  const r = spawnSync('bash', [join(__dirname, 'rehearse-migration-restore.sh'), ...args], {
    encoding: 'utf8', timeout: 240_000, env: { ...process.env, VERMILIAN_FIXTURE_HOME: home },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** A synthetic profile where a real one would be, with a credential file that must never be copied. */
async function home(mode: 'legacy' | 'per-workspace'): Promise<{ home: string; data: string }> {
  const h = mkdtempSync('/tmp/vermilian-rehearsal-test-');
  homes.push(h);
  const data = join(h, '.config', 'Vermilian');
  mkdirSync(join(data, 'credentials'), { recursive: true });
  writeFileSync(join(data, 'credentials', 'placeholder.json'), '{"note":"synthetic placeholder"}');
  if (mode === 'per-workspace') writeFileSync(join(data, 'workspace-storage.json'), JSON.stringify({ schema: 1, mode, generation: 'gen-12345678', changedAt: null, backupFile: null }));
  writeFileSync(join(data, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: 'ws-a' }));
  writeFileSync(join(data, 'app-config.json'), JSON.stringify({ youtrackUrl: 'https://yt.example', secretMarker: 'CONTENT-NOT-FOR-EVIDENCE' }));
  const db = openRunwayDb(join(data, 'runway-metadata.sqlite'));
  db.prepare("INSERT INTO runway_item (workspace_id, item_id, kind, position, depth, text, added_at, updated_at) VALUES ('ws-b', 'note:1', 'note', 1, 0, 'CONTENT-NOT-FOR-EVIDENCE', 'now', 'now')").run();
  db.close();
  (await openComputer(data)).close();
  return { home: h, data };
}

describe.skipIf(process.platform === 'win32')('rehearse-migration-restore.sh (VERM-253)', () => {
  it.each(['legacy', 'per-workspace'] as const)('%s profile: copies, rehearses and passes, leaving the profile and the copy unchanged', async (mode) => {
    const { home: h, data } = await home(mode);
    const live = restoredFiles(data);
    const copy = join(h, 'sandbox', 'copy');
    expect(run(h, 'copy', '--from', data, '--to', copy)).toMatchObject({ status: 0 });
    expect(existsSync(join(copy, 'credentials'))).toBe(false);
    expect(restoredFiles(copy)).toEqual(live);

    const evidence = join(h, 'evidence');
    const r = run(h, 'run', '--copy', copy, '--evidence', evidence);
    expect(r.out).toContain('REHEARSAL PASSED');
    expect(r.status).toBe(0);
    expect(restoredFiles(data)).toEqual(live);
    expect(restoredFiles(copy)).toEqual(live);
    expect(readdirSync(join(h, 'sandbox'))).toEqual(['copy']); // the throwaway copies are gone
    const summaries = readdirSync(evidence).filter((n) => n.startsWith('summary-'));
    expect(summaries).toHaveLength(3);
    for (const n of readdirSync(evidence)) expect(readFileSync(join(evidence, n), 'utf8')).not.toContain('CONTENT-NOT-FOR-EVIDENCE');
    expect(JSON.parse(readFileSync(join(evidence, 'summary-uninterrupted.json'), 'utf8'))).toMatchObject({ pass: true, storageMode: mode, outcome: 'restored', workspaces: 2 });
  }, 300_000);

  it('refuses a live profile, an unmarked directory, a changed copy, a running Vermilian and a timer', async () => {
    const { home: h, data } = await home('per-workspace');
    const copy = join(h, 'copy');
    const refused = (r: { status: number | null; out: string }, why: string) => {
      expect(r.out).toContain(why);
      expect(r.status).toBe(1);
    };
    refused(run(h, 'run', '--copy', data), 'is a live Vermilian profile');
    refused(run(h, 'copy', '--from', data, '--to', join(h, '.config', 'Vermilian.copy')), 'is a live Vermilian profile');
    mkdirSync(join(h, 'unmarked'));
    refused(run(h, 'run', '--copy', join(h, 'unmarked')), 'was not made by this script');
    writeFileSync(join(h, '.vermilian-running'), '');
    refused(run(h, 'copy', '--from', data, '--to', copy), 'Vermilian is running');
    rmSync(join(h, '.vermilian-running'));
    writeFileSync(join(data, 'timer-recovery-0123456789abcdef.json'), '{}');
    refused(run(h, 'copy', '--from', data, '--to', copy), 'held or uncertain');
    rmSync(join(data, 'timer-recovery-0123456789abcdef.json'));
    expect(existsSync(copy)).toBe(false);
    expect(run(h, 'copy', '--from', data, '--to', copy).status).toBe(0);
    refused(run(h, 'copy', '--from', data, '--to', copy), 'already exists');
    writeFileSync(join(copy, 'app-config.json'), '{}');
    refused(run(h, 'run', '--copy', copy), 'changed since it was made');
  }, 60_000);
});
