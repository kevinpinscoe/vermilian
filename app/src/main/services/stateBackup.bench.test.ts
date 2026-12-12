// Boundary-backup performance on a synthetic 50 MB state database (VERM-175).
// Kevin's threshold (2026-12-04): if the 95th percentile of a boundary backup
// exceeds 500 ms, report it before VERM-176 relies on boundary backups.
//
// Skipped unless VERMILIAN_STATE_BENCH=1, because it writes about a gigabyte.
// VERMILIAN_STATE_BENCH_OUT names a JSON file for the result.

import { rmSync, statSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { publishStateBackup } from './stateBackup';
import { openStateDb, statePaths } from './stateDb';
import { seedOperation, tempDataDir } from './stateTestFixtures';

const RUN = process.env.VERMILIAN_STATE_BENCH === '1';
// VERMILIAN_STATE_BENCH_MB measures another size (default 50, the approved measurement).
const TARGET_BYTES = Number(process.env.VERMILIAN_STATE_BENCH_MB ?? 50) * 1024 * 1024;
const ROUNDS = 20;
const THRESHOLD_MS = 500;

describe.skipIf(!RUN)('boundary backup performance', () => {
  it(`measures ${ROUNDS} durable boundary backups`, async () => {
    const dir = tempDataDir();
    try {
      const r = openStateDb(dir);
      if (r.kind !== 'ready') throw new Error('not ready');
      const { db, installationId } = r;
      let n = 0;
      // Seeding only: the measured backups run with the store's synchronous=FULL.
      db.exec('PRAGMA synchronous = OFF');
      while (statSync(statePaths(dir).db).size + safeSize(`${statePaths(dir).db}-wal`) < TARGET_BYTES) {
        for (let i = 0; i < 500; i++, n++) seedOperation(db, { id: `op-${n}`, installationId, status: 'completed', padding: 1500, steps: 3 });
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      }
      db.exec('PRAGMA synchronous = FULL');
      seedOperation(db, { id: 'boundary-op', installationId, status: 'pending', workspaceId: 'ws', lock: true });
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const bytes = statSync(statePaths(dir).db).size;

      const times: number[] = [];
      for (let i = 0; i < ROUNDS; i++) {
        const start = process.hrtime.bigint();
        const b = await publishStateBackup(db, {
          dir: statePaths(dir).backups,
          kind: 'boundary',
          installationId,
          operationId: 'boundary-op',
          rate: -1,
        });
        times.push(Number(process.hrtime.bigint() - start) / 1e6);
        rmSync(b.path);
      }
      db.close();
      const sorted = [...times].sort((a, b) => a - b);
      const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
      const result = {
        databaseBytes: bytes,
        operations: n + 1,
        rounds: ROUNDS,
        msMin: sorted[0],
        msMedian: pct(50),
        msP95: pct(95),
        msMax: sorted[sorted.length - 1],
        thresholdMs: THRESHOLD_MS,
        exceedsThreshold: pct(95) > THRESHOLD_MS,
        node: process.versions.node,
        sqlite: process.versions.sqlite,
        platform: `${process.platform}-${process.arch}`,
        times,
      };
      if (process.env.VERMILIAN_STATE_BENCH_OUT) writeFileSync(process.env.VERMILIAN_STATE_BENCH_OUT, `${JSON.stringify(result, null, 2)}\n`);
      console.log(JSON.stringify({ ...result, times: undefined }));
      expect(bytes).toBeGreaterThanOrEqual(TARGET_BYTES);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);
});

function safeSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
