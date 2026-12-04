#!/usr/bin/env node
// Inspect a packaged Vermilian build for node-tar code (VERM-193, VERM-192).
//
// Run after `pnpm package`, on the runner that built the package:
//
//   node scripts/inspect-package.mjs --out <dir> [--install-log <file>]
//
// It writes <dir>/package-inspection.json and .md: a small report, never the
// package itself. It looks at the whole packaged resources directory: the
// app.asar contents, app.asar.unpacked, any other resource files, and every
// node_modules directory anywhere in the package. It searches all JavaScript
// for node-tar's own string literals, not just file names, because a bundler
// can inline a dependency under any name.
//
// A positive control proves that the search finds node-tar after bundling: the
// installed tar is bundled and minified with esbuild, and the same search must
// find it. If the control fails, a clean result would mean nothing, so the
// script fails too.
//
// With --install-log (the tee'd output of `pnpm install`), it also records
// which node-gyp built each native dependency at install time, and the tar
// version that node-gyp resolves. That is the macOS fs-xattr/macos-alias path.
//
// Exit 0: package clean and control passed. Exit 1: node-tar found in the
// package, or the control failed. Exit 2: the package could not be inspected.
// Reads only; writes only to --out and a temporary directory it removes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// String literals that only node-tar's code carries. A file counts as
// containing node-tar when it holds at least MIN_DISTINCT of them.
const SIGNATURES = [
  'TAR_ENTRY_INVALID',
  'TAR_ENTRY_ERROR',
  'TAR_ENTRY_INFO',
  'TAR_ENTRY_UNSUPPORTED',
  'TAR_BAD_ARCHIVE',
  'TAR_ABORT',
  'TAR_SYMLINK_ERROR',
  'invalid base256 encoding',
];
const MIN_DISTINCT = 3;
const SCAN_EXT = new Set(['.js', '.cjs', '.mjs', '.json']);

function args() {
  const a = process.argv.slice(2);
  const get = (k) => {
    const i = a.indexOf(k);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const out = get('--out');
  if (!out) {
    console.error('usage: inspect-package.mjs --out <dir> [--install-log <file>]');
    process.exit(2);
  }
  return { out: path.resolve(out), installLog: get('--install-log') };
}

function walk(dir, base = dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) acc.push({ rel: path.relative(base, p), size: 0, link: true });
    else if (e.isDirectory()) walk(p, base, acc);
    else acc.push({ rel: path.relative(base, p), size: fs.statSync(p).size });
  }
  return acc;
}

function scanText(text) {
  return SIGNATURES.filter((s) => text.includes(s));
}

function scanTree(root, label) {
  const hits = [];
  let scanned = 0;
  for (const f of walk(root)) {
    if (f.link || !SCAN_EXT.has(path.extname(f.rel))) continue;
    scanned += 1;
    const found = scanText(fs.readFileSync(path.join(root, f.rel), 'utf8'));
    if (found.length > 0) hits.push({ where: label, file: f.rel.split(path.sep).join('/'), signatures: found, nodeTar: found.length >= MIN_DISTINCT });
  }
  return { scanned, hits };
}

function nodeModulesDirs(root) {
  const found = [];
  const visit = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const p = path.join(dir, e.name);
      if (e.name === 'node_modules') found.push(path.relative(root, p).split(path.sep).join('/'));
      else visit(p);
    }
  };
  visit(root);
  return found;
}

function findPackage() {
  const out = path.join(appDir, 'out');
  const dirs = fs.existsSync(out) ? fs.readdirSync(out).filter((d) => d.startsWith('Vermilian-')) : [];
  if (dirs.length !== 1) throw new Error(`expected one out/Vermilian-* package, found: ${dirs.join(', ') || 'none'}`);
  const pkgDir = path.join(out, dirs[0]);
  const resources = process.platform === 'darwin'
    ? path.join(pkgDir, 'Vermilian.app', 'Contents', 'Resources')
    : path.join(pkgDir, 'resources');
  if (!fs.existsSync(path.join(resources, 'app.asar'))) throw new Error(`no app.asar under ${resources}`);
  return { name: dirs[0], pkgDir, resources };
}

function positiveControl(tmp) {
  // Bundle the installed tar, minified, the way a bundler could inline it.
  const esbuild = require('esbuild');
  const tarEntry = require.resolve('tar');
  const outfile = path.join(tmp, 'control', 'bundle.js');
  esbuild.buildSync({ entryPoints: [tarEntry], bundle: true, minify: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent' });
  const found = scanText(fs.readFileSync(outfile, 'utf8'));
  return { tarVersion: require('tar/package.json').version, signatures: found, passed: found.length >= MIN_DISTINCT };
}

function installPath(installLog) {
  const r = {};
  const gypPkg = require.resolve('node-gyp/package.json');
  r.nodeGypResolved = { version: require(gypPkg).version, path: path.relative(appDir, path.dirname(gypPkg)).split(path.sep).join('/') };
  const tarForGyp = require.resolve('tar/package.json', { paths: [path.dirname(gypPkg)] });
  r.tarResolvedByNodeGyp = { version: require(tarForGyp).version, path: path.relative(appDir, path.dirname(tarForGyp)).split(path.sep).join('/') };
  const bin = path.join(appDir, 'node_modules', '.bin', process.platform === 'win32' ? 'node-gyp.cmd' : 'node-gyp');
  r.binNodeGyp = fs.existsSync(bin) ? { present: true, target: fs.lstatSync(bin).isSymbolicLink() ? fs.readlinkSync(bin) : '(not a symlink)' } : { present: false };
  for (const native of ['fs-xattr', 'macos-alias']) {
    const dir = path.join(appDir, 'node_modules', native);
    const rel = path.join(dir, 'build', 'Release');
    r[native] = { installed: fs.existsSync(dir), built: fs.existsSync(rel) ? fs.readdirSync(rel).filter((f) => f.endsWith('.node')) : [] };
  }
  if (installLog && fs.existsSync(installLog)) {
    const lines = fs.readFileSync(installLog, 'utf8').split(/\r?\n/);
    r.installLog = {
      nodeGypRuns: lines.filter((l) => /install\$ node-gyp|gyp info using node-gyp@/.test(l)).map((l) => l.trim()),
      headerDownloads: lines.filter((l) => /gyp http (GET|200) .*headers\.tar\.gz/.test(l)).map((l) => l.trim()),
    };
  } else {
    r.installLog = installLog ? { error: `not found: ${installLog}` } : { note: 'no --install-log given' };
  }
  return r;
}

function markdown(rep) {
  const L = [];
  L.push(`# Package inspection: ${rep.package}`, '');
  L.push(`- Platform/arch: ${rep.platform}/${rep.arch} (runner ${rep.runner})`);
  L.push(`- Commit: ${rep.commit}`);
  L.push(`- Electron: ${rep.electron}`);
  L.push(`- Verdict: **${rep.verdict}**`, '');
  L.push(`## Package contents`, '');
  L.push(`- app.asar entries: ${rep.asar.entries} (${rep.asar.files} files)`);
  L.push(`- node_modules inside app.asar: ${rep.asar.nodeModules.length ? rep.asar.nodeModules.join(', ') : 'none'}`);
  L.push(`- Packaged package.json dependencies: ${rep.asar.declaredDependencies.length ? rep.asar.declaredDependencies.join(', ') : 'none'}`);
  L.push(`- app.asar.unpacked: ${rep.unpacked.present ? `${rep.unpacked.files.length} files` : 'absent'}`);
  L.push(`- Other resource files: ${rep.resources.otherFiles.map((f) => f.rel).join(', ') || 'none'}`);
  L.push(`- node_modules directories anywhere in the package: ${rep.package_node_modules.length ? rep.package_node_modules.join(', ') : 'none'}`, '');
  L.push(`## node-tar search`, '');
  L.push(`Signatures (a file counts at ${MIN_DISTINCT}+ distinct): ${SIGNATURES.map((s) => `\`${s}\``).join(', ')}`, '');
  L.push(`- Files scanned: ${rep.scan.scanned}`);
  L.push(`- Files with any signature: ${rep.scan.hits.length}`);
  for (const h of rep.scan.hits) L.push(`  - ${h.where}:${h.file} — ${h.signatures.join(', ')}${h.nodeTar ? ' **(node-tar)**' : ''}`);
  L.push(`- Positive control (tar ${rep.control.tarVersion} bundled and minified with esbuild): ${rep.control.passed ? 'detected' : '**NOT detected — search is not trustworthy**'} (${rep.control.signatures.length} signatures)`, '');
  L.push(`## Install-time native builds`, '');
  const ip = rep.installPath;
  L.push(`- node-gyp resolved by the project: ${ip.nodeGypResolved.version} (${ip.nodeGypResolved.path}); node_modules/.bin/node-gyp: ${ip.binNodeGyp.present ? ip.binNodeGyp.target : 'absent'}`);
  L.push(`- tar resolved by that node-gyp: ${ip.tarResolvedByNodeGyp.version} (${ip.tarResolvedByNodeGyp.path})`);
  for (const n of ['fs-xattr', 'macos-alias']) L.push(`- ${n}: ${ip[n].installed ? `installed, built: ${ip[n].built.join(', ') || 'nothing'}` : 'not installed on this platform'}`);
  if (ip.installLog.nodeGypRuns) {
    L.push(`- node-gyp runs in the install log: ${ip.installLog.nodeGypRuns.length ? '' : 'none'}`);
    for (const l of ip.installLog.nodeGypRuns) L.push(`  - \`${l}\``);
    for (const l of ip.installLog.headerDownloads) L.push(`  - \`${l}\``);
  } else {
    L.push(`- Install log: ${ip.installLog.error || ip.installLog.note}`);
  }
  return L.join('\n') + '\n';
}

function main() {
  const { out, installLog } = args();
  fs.mkdirSync(out, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verm-inspect-'));
  try {
    const { name, pkgDir, resources } = findPackage();
    const asar = require('@electron/asar');
    const asarPath = path.join(resources, 'app.asar');
    const entries = asar.listPackage(asarPath);
    const extracted = path.join(tmp, 'asar');
    asar.extractAll(asarPath, extracted);
    const asarFiles = walk(extracted);
    const pkgJson = JSON.parse(fs.readFileSync(path.join(extracted, 'package.json'), 'utf8'));
    const unpackedDir = path.join(resources, 'app.asar.unpacked');

    const scans = [scanTree(extracted, 'app.asar')];
    if (fs.existsSync(unpackedDir)) scans.push(scanTree(unpackedDir, 'app.asar.unpacked'));
    // Every other file in resources (outside app.asar and its unpacked copy).
    const otherFiles = walk(resources).filter((f) => f.rel !== 'app.asar' && !f.rel.startsWith(`app.asar.unpacked${path.sep}`));
    for (const f of otherFiles) {
      if (SCAN_EXT.has(path.extname(f.rel))) {
        const found = scanText(fs.readFileSync(path.join(resources, f.rel), 'utf8'));
        scans.push({ scanned: 1, hits: found.length ? [{ where: 'resources', file: f.rel, signatures: found, nodeTar: found.length >= MIN_DISTINCT }] : [] });
      }
    }
    const scan = { scanned: scans.reduce((n, s) => n + s.scanned, 0), hits: scans.flatMap((s) => s.hits) };
    const control = positiveControl(tmp);

    let commit = process.env.GITHUB_SHA || '';
    if (!commit) {
      try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: appDir, encoding: 'utf8' }).trim(); } catch { commit = 'unknown'; }
    }
    const found = scan.hits.some((h) => h.nodeTar);
    const rep = {
      package: name,
      platform: process.platform,
      arch: process.arch,
      runner: process.env.RUNNER_OS ? `${process.env.RUNNER_OS} ${process.env.ImageOS || ''}`.trim() : os.hostname(),
      commit,
      electron: require('electron/package.json').version,
      verdict: !control.passed ? 'INCONCLUSIVE: positive control failed' : found ? 'FAIL: node-tar code found in the package' : 'PASS: no node-tar code in the package',
      asar: {
        entries: entries.length,
        files: asarFiles.length,
        nodeModules: [...new Set(asarFiles.map((f) => f.rel.split(path.sep)).filter((p) => p[0] === 'node_modules').map((p) => (p[1].startsWith('@') ? `${p[1]}/${p[2]}` : p[1])))],
        declaredDependencies: Object.keys(pkgJson.dependencies || {}),
      },
      unpacked: { present: fs.existsSync(unpackedDir), files: fs.existsSync(unpackedDir) ? walk(unpackedDir).map((f) => f.rel) : [] },
      resources: { otherFiles },
      package_node_modules: nodeModulesDirs(pkgDir),
      scan,
      control,
      installPath: installPath(installLog),
    };
    fs.writeFileSync(path.join(out, 'package-inspection.json'), JSON.stringify(rep, null, 2));
    const md = markdown(rep);
    fs.writeFileSync(path.join(out, 'package-inspection.md'), md);
    process.stdout.write(md);
    process.exitCode = !control.passed || found ? 1 : 0;
  } catch (err) {
    console.error(`inspect-package: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main();
