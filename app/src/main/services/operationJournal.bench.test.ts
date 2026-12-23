// Boundary-interval measurement for the operation journal (VERM-176):
// what the protocol costs per step and per boundary backup, on a realistic
// state database, so the approved interval (25 steps or 60 s) is tuned from
// measurement and the result recorded (RUNBOOK "Operation journal").
//
// Skipped unless VERMILIAN_JOURNAL_BENCH=1. Run it with TMPDIR on the disk to
// measure, and VERMILIAN_KEEP_TMPDIR=1 if that is in the home folder
// (the data directory is created there). VERMILIAN_JOURNAL_BENCH_MB
// sets the database size (default 4, the expected size after compaction);
// VERMILIAN_JOURNAL_BENCH_OUT names a JSON file for the result.

import { statSync, writeFileSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BOUNDARY_INTERVAL_MS, BOUNDARY_INTERVAL_STEPS, OperationJournal } from './operationJournal';
import { registerOperationKind } from './operationKinds';
import { statePaths } from './stateDb';
import { StateStore } from './stateStore';
import { seedOperation, tempDataDir } from './stateTestFixtures';

const RUN = process.env.VERMILIAN_JOURNAL_BENCH === '1';
const TARGET_BYTES = Number(process.env.VERMILIAN_JOURNAL_BENCH_MB ?? 4) * 1024 * 1024;
const OPERATIONS = 5;
const STEPS = 100;

registerOperationKind({ kind: 'bench.step', owner: 'import', idempotent: true, recognition: 'observable', recognizedBy: 'benchmark only' });

describe.skipIf(!RUN)('operation journal boundary interval', () => {
  it(`measures ${OPERATIONS} operations of ${STEPS} steps`, async () => {
    const dir = tempDataDir();
    try {
      const store = new StateStore({ dataDir: dir });
      if (store.open().state !== 'ready') throw new Error('not ready');
      const db = store.requireJournal('bench');
      const installationId = store.installationId as string;
      db.exec('PRAGMA synchronous = OFF');
      let n = 0;
      while (statSync(statePaths(dir).db).size < TARGET_BYTES) {
        for (let i = 0; i < 200; i++, n++) seedOperation(db, { id: `seed-${n}`, installationId, status: 'completed', padding: 1500, steps: 3 });
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      }
      db.exec('PRAGMA synchronous = FULL');
      const bytes = statSync(statePaths(dir).db).size;

      const journal = new OperationJournal(store);
      const stepMs: number[] = [];
      const backupMs: Record<string, number[]> = { 'pre-operation': [], interval: [], final: [] };
      const totalMs: number[] = [];
      for (let o = 0; o < OPERATIONS; o++) {
        const t0 = performance.now();
        const h = await journal.begin({ kind: 'bench.step', trackerContext: null, baseState: { o }, change: { o }, steps: Array.from({ length: STEPS }, (_, i) => `step ${i + 1}`) });
        for (let s = 1; s <= STEPS; s++) {
          const before = h.backups.length;
          const t = performance.now();
          await h.runStep(s, async () => 'ok');
          // Step cost without any boundary backup it triggered.
          if (h.backups.length === before) stepMs.push(performance.now() - t);
        }
        const r = await h.finish();
        totalMs.push(performance.now() - t0);
        for (const b of r.backups) backupMs[b.reason].push(b.ms);
      }
      store.close();
      const stats = (xs: number[]) => {
        const s = [...xs].sort((a, b) => a - b);
        const p = (q: number) => s[Math.min(s.length - 1, Math.ceil((q / 100) * s.length) - 1)];
        return { n: s.length, min: s[0], median: p(50), p95: p(95), max: s[s.length - 1] };
      };
      const step = stats(stepMs);
      const interval = stats([...backupMs.interval, ...backupMs['pre-operation'], ...backupMs.final]);
      const result = {
        databaseBytes: bytes,
        operations: OPERATIONS,
        stepsPerOperation: STEPS,
        intervalSteps: BOUNDARY_INTERVAL_STEPS,
        intervalMs: BOUNDARY_INTERVAL_MS,
        stepMs: step,
        boundaryBackupMs: interval,
        backupsPerOperation: (backupMs.interval.length + backupMs['pre-operation'].length + backupMs.final.length) / OPERATIONS,
        operationMs: stats(totalMs),
        // Share of a 25-step stretch spent on its boundary backup, at the measured medians.
        intervalOverheadMedian: interval.median / (interval.median + BOUNDARY_INTERVAL_STEPS * step.median),
        node: process.versions.node,
        sqlite: process.versions.sqlite,
        platform: `${process.platform}-${process.arch}`,
        tmpdir: process.env.TMPDIR ?? null,
      };
      if (process.env.VERMILIAN_JOURNAL_BENCH_OUT) writeFileSync(process.env.VERMILIAN_JOURNAL_BENCH_OUT, `${JSON.stringify(result, null, 2)}\n`);
      console.log(JSON.stringify(result));
      expect(bytes).toBeGreaterThanOrEqual(TARGET_BYTES);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 900_000);
});
