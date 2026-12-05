#!/usr/bin/env node
// Build a local preview of Vermilian (VERM-197, VERM-196): `pnpm make:preview`.
//
// The preview channel is a validated local build from merged main, installed by
// hand on the FLDW; it is never tagged or published. This stamps the build so
// About shows channel `preview` and the exact commit:
//
//   VERMILIAN_BUILD_CHANNEL=preview  VERMILIAN_BUILD_COMMIT=<HEAD sha>
//
// and then runs `electron-forge make` with any extra arguments passed through.
// It refuses, before building anything, when:
//   - the working tree has uncommitted or untracked changes (the commit would not
//     describe what was built);
//   - HEAD is not already merged into origin/main (run `git fetch` first; a
//     branch build is a development build: use `pnpm make`);
//   - the host is not Linux or macOS. macOS previews are allowed since VERM-195
//     Part 1 was verified on 2026-12-05 (no native build, no Node headers
//     extraction on install). VERM-210: a macOS preview is built by Kevin on
//     his Mac, from an install with pnpm's side-effects cache off, and checked
//     with `inspect-package.mjs --require-no-native-build` before it is used.
// Plain `pnpm make` / `pnpm package` stay development builds.
import { execFileSync, spawnSync } from 'node:child_process';

function fail(msg) {
  console.error(`make:preview: ${msg}`);
  process.exit(1);
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

if (process.platform !== 'linux' && process.platform !== 'darwin') {
  fail('preview builds are made on Linux (Fedora) or macOS only.');
}

let commit;
try {
  if (git('status', '--porcelain', '--untracked-files=normal') !== '') {
    fail('the working tree has uncommitted or untracked changes; commit or remove them first.');
  }
  commit = git('rev-parse', 'HEAD');
  try {
    git('merge-base', '--is-ancestor', commit, 'origin/main');
  } catch {
    fail(`HEAD ${commit.slice(0, 12)} is not merged into origin/main (run git fetch?). Use pnpm make for a development build.`);
  }
} catch (e) {
  if (e && e.status !== undefined && typeof e.stderr === 'string') fail(`git failed: ${e.stderr.trim()}`);
  throw e;
}

console.log(`make:preview: channel preview, commit ${commit}`);
const r = spawnSync('pnpm', ['exec', 'electron-forge', 'make', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, VERMILIAN_BUILD_CHANNEL: 'preview', VERMILIAN_BUILD_COMMIT: commit },
});
process.exit(r.status ?? 1);
