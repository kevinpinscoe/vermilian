import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Runs the shell harness for the rollback checks, inventory and retirement procedure
// (scripts/rollback.test.sh, VERM-250) so `pnpm test`, and with it CI, covers it. The harness
// works only on fixture directories it creates under /tmp and on a synthetic git history.
describe('rollback compatibility, inventory and retirement harness (VERM-250)', () => {
  it.skipIf(process.platform === 'win32')('passes every case', () => {
    const r = spawnSync('bash', [join(__dirname, 'rollback.test.sh')], { encoding: 'utf8', timeout: 240_000 });
    const out = `${r.stdout}${r.stderr}`;
    // In CI the harness must really run, not skip for want of sqlite3.
    if (process.env.CI) expect(out).not.toMatch(/^SKIP/m);
    expect(out).not.toMatch(/^FAIL /m);
    expect(r.status, out).toBe(0);
  }, 300_000);
});
