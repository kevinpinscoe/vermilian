#!/usr/bin/env node
// Inspect the macOS release ZIP (VERM-195). macOS only.
//
//   node scripts/inspect-macos-zip.mjs --zip <Vermilian-darwin-*.zip> \
//     --app <out/Vermilian-darwin-*/Vermilian.app> --out <dir> [--reference-dmg <file>]
//
// The ZIP replaced the .dmg. A user unpacks it with Archive Utility (ditto) and
// Homebrew unpacks it for the Cask, so this extracts it both ways, with
// `ditto -x -k` and with `unzip`, and checks each copy against the packaged app
// that went into it:
//
// - exactly one top-level entry, Vermilian.app;
// - the same tree: every file, directory and symlink, with the same permission
//   bits (so executables stay executable), the same symlink targets (Electron's
//   frameworks depend on them) and the same file contents (sha256);
// - the same Info.plist identity (bundle identifier, name, executable, version);
// - the same code-signature state (`codesign --verify --deep --strict`, and the
//   Signature line of `codesign -dv`) and the same Gatekeeper assessment
//   (`spctl --assess --type execute`). Vermilian is unsigned, so the expected
//   Gatekeeper result is a rejection; what matters is that the ZIP does not
//   change it. Downloaded copies also carry the quarantine attribute, which
//   the Cask and the README workaround remove, exactly as with the .dmg.
//
// With --reference-dmg (the previous release's .dmg), it also mounts that image
// read-only and compares the identity of the app inside it: bundle identifier,
// name and executable must match, so an installed copy upgrades in place and
// keeps its configuration, credentials and local data.
//
// It writes <dir>/macos-zip-inspection.json and .md. Exit 0: all checks pass.
// Exit 1: a check failed. Exit 2: the inspection could not run.
// Reads only; writes only to --out and a temporary directory it removes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

const IDENTITY_KEYS = ['CFBundleIdentifier', 'CFBundleName', 'CFBundleExecutable', 'CFBundleShortVersionString'];
// Keys that must match the previous release for an in-place upgrade.
const UPGRADE_KEYS = ['CFBundleIdentifier', 'CFBundleName', 'CFBundleExecutable'];

function args() {
  const a = process.argv.slice(2);
  const get = (k) => {
    const i = a.indexOf(k);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const zip = get('--zip');
  const app = get('--app');
  const out = get('--out');
  if (!zip || !app || !out) {
    console.error('usage: inspect-macos-zip.mjs --zip <file> --app <Vermilian.app> --out <dir> [--reference-dmg <file>]');
    process.exit(2);
  }
  return { zip: path.resolve(zip), app: path.resolve(app), out: path.resolve(out), referenceDmg: get('--reference-dmg') };
}

function run(cmd, argv) {
  const r = spawnSync(cmd, argv, { encoding: 'utf8' });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

// Every entry under root: type, permission bits, symlink target, content hash.
function manifest(root) {
  const m = new Map();
  const visit = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const rel = path.relative(root, p);
      const st = fs.lstatSync(p);
      const mode = (st.mode & 0o7777).toString(8);
      if (st.isSymbolicLink()) m.set(rel, { type: 'link', mode, target: fs.readlinkSync(p) });
      else if (st.isDirectory()) {
        m.set(rel, { type: 'dir', mode });
        visit(p);
      } else {
        m.set(rel, { type: 'file', mode, sha256: crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') });
      }
    }
  };
  visit(root);
  return m;
}

function compareManifests(expected, actual) {
  const diffs = [];
  for (const [rel, e] of expected) {
    const a = actual.get(rel);
    if (!a) diffs.push(`missing: ${rel}`);
    else if (a.type !== e.type) diffs.push(`type ${e.type} -> ${a.type}: ${rel}`);
    else if (a.mode !== e.mode) diffs.push(`mode ${e.mode} -> ${a.mode}: ${rel}`);
    else if (e.type === 'link' && a.target !== e.target) diffs.push(`link target ${e.target} -> ${a.target}: ${rel}`);
    else if (e.type === 'file' && a.sha256 !== e.sha256) diffs.push(`content differs: ${rel}`);
  }
  for (const rel of actual.keys()) if (!expected.has(rel)) diffs.push(`extra: ${rel}`);
  return diffs;
}

function plistValue(app, key) {
  const r = run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', path.join(app, 'Contents', 'Info.plist')]);
  return r.status === 0 ? r.stdout : null;
}

function identity(app, keys = IDENTITY_KEYS) {
  return Object.fromEntries(keys.map((k) => [k, plistValue(app, k)]));
}

function signatureState(app) {
  const verify = run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  const display = run('/usr/bin/codesign', ['-dv', app]);
  const sigLine = `${display.stdout}\n${display.stderr}`.split('\n').find((l) => l.startsWith('Signature=')) || '(no Signature line)';
  const assess = run('/usr/sbin/spctl', ['--assess', '--type', 'execute', app]);
  return {
    codesignVerifyStatus: verify.status,
    signature: sigLine,
    gatekeeperStatus: assess.status,
    gatekeeper: assess.stderr.replace(app, '<app>') || assess.stdout.replace(app, '<app>') || '(no output)',
  };
}

function inspectExtraction(method, dir, expected, packagedIdentity, packagedSig) {
  const top = fs.readdirSync(dir).filter((n) => n !== '__MACOSX');
  const res = { method, topLevel: top, failures: [] };
  if (top.length !== 1 || top[0] !== 'Vermilian.app') {
    res.failures.push(`top level is ${JSON.stringify(top)}, expected ["Vermilian.app"]`);
    return res;
  }
  const app = path.join(dir, 'Vermilian.app');
  const actual = manifest(app);
  const diffs = compareManifests(expected, actual);
  res.entries = actual.size;
  res.treeDifferences = diffs.slice(0, 50);
  res.treeDifferenceCount = diffs.length;
  if (diffs.length) res.failures.push(`${diffs.length} difference(s) from the packaged app`);
  const exe = fs.lstatSync(path.join(app, 'Contents', 'MacOS', 'Vermilian'));
  res.mainExecutableMode = (exe.mode & 0o7777).toString(8);
  if (!(exe.mode & 0o111)) res.failures.push('Contents/MacOS/Vermilian is not executable');
  res.identity = identity(app);
  for (const k of IDENTITY_KEYS) if (res.identity[k] !== packagedIdentity[k]) res.failures.push(`${k} ${packagedIdentity[k]} -> ${res.identity[k]}`);
  res.signatureState = signatureState(app);
  for (const k of ['codesignVerifyStatus', 'signature', 'gatekeeperStatus']) {
    if (res.signatureState[k] !== packagedSig[k]) res.failures.push(`${k} differs from the packaged app: ${packagedSig[k]} -> ${res.signatureState[k]}`);
  }
  return res;
}

function inspectReferenceDmg(dmg, tmp, current) {
  const mnt = path.join(tmp, 'reference-dmg');
  fs.mkdirSync(mnt);
  execFileSync('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mnt, dmg], { stdio: 'ignore' });
  try {
    const app = path.join(mnt, 'Vermilian.app');
    if (!fs.existsSync(app)) return { dmg: path.basename(dmg), failures: ['no Vermilian.app in the reference .dmg'] };
    const ref = identity(app);
    const failures = UPGRADE_KEYS.filter((k) => ref[k] !== current[k]).map((k) => `${k}: previous release ${ref[k]}, ZIP ${current[k]}`);
    return { dmg: path.basename(dmg), identity: ref, signatureState: signatureState(app), failures };
  } finally {
    spawnSync('/usr/bin/hdiutil', ['detach', mnt, '-force'], { stdio: 'ignore' });
  }
}

function markdown(rep) {
  const L = [`# macOS ZIP inspection: ${rep.zip}`, '', `- Verdict: **${rep.passed ? 'PASS' : 'FAIL'}**`];
  L.push(`- ZIP sha256: \`${rep.zipSha256}\``);
  L.push(`- Packaged app entries: ${rep.packaged.entries}; executables: ${rep.packaged.executables}; symlinks: ${rep.packaged.symlinks}`);
  L.push(`- Packaged identity: ${IDENTITY_KEYS.map((k) => `${k}=${rep.packaged.identity[k]}`).join(', ')}`);
  L.push(`- Packaged signature state: codesign verify exit ${rep.packaged.signatureState.codesignVerifyStatus}; ${rep.packaged.signatureState.signature}; Gatekeeper exit ${rep.packaged.signatureState.gatekeeperStatus} (${rep.packaged.signatureState.gatekeeper})`, '');
  for (const x of rep.extractions) {
    L.push(`## Extracted with ${x.method}`, '');
    L.push(`- Top level: ${x.topLevel.join(', ')}`);
    if (x.entries !== undefined) {
      L.push(`- Entries: ${x.entries}; differences from the packaged app: ${x.treeDifferenceCount}`);
      for (const d of x.treeDifferences) L.push(`  - ${d}`);
      L.push(`- Contents/MacOS/Vermilian mode: ${x.mainExecutableMode}`);
      L.push(`- Identity: ${IDENTITY_KEYS.map((k) => `${k}=${x.identity[k]}`).join(', ')}`);
      L.push(`- Signature state: codesign verify exit ${x.signatureState.codesignVerifyStatus}; ${x.signatureState.signature}; Gatekeeper exit ${x.signatureState.gatekeeperStatus}`);
    }
    L.push(`- Result: ${x.failures.length ? `**FAIL**: ${x.failures.join('; ')}` : 'PASS'}`, '');
  }
  if (rep.reference) {
    L.push(`## Previous release (${rep.reference.dmg})`, '');
    if (rep.reference.identity) L.push(`- Identity: ${IDENTITY_KEYS.map((k) => `${k}=${rep.reference.identity[k]}`).join(', ')}`);
    if (rep.reference.signatureState) L.push(`- Signature state: codesign verify exit ${rep.reference.signatureState.codesignVerifyStatus}; ${rep.reference.signatureState.signature}; Gatekeeper exit ${rep.reference.signatureState.gatekeeperStatus}`);
    L.push(`- Upgrade identity (${UPGRADE_KEYS.join(', ')}): ${rep.reference.failures.length ? `**FAIL**: ${rep.reference.failures.join('; ')}` : 'matches'}`, '');
  }
  return L.join('\n') + '\n';
}

function main() {
  const { zip, app, out, referenceDmg } = args();
  if (process.platform !== 'darwin') {
    console.error('inspect-macos-zip: macOS only');
    process.exit(2);
  }
  fs.mkdirSync(out, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verm-zip-'));
  try {
    const expected = manifest(app);
    const packaged = {
      entries: expected.size,
      executables: [...expected.values()].filter((e) => e.type === 'file' && parseInt(e.mode, 8) & 0o111).length,
      symlinks: [...expected.values()].filter((e) => e.type === 'link').length,
      identity: identity(app),
      signatureState: signatureState(app),
    };
    const dittoDir = path.join(tmp, 'ditto');
    const unzipDir = path.join(tmp, 'unzip');
    fs.mkdirSync(dittoDir);
    fs.mkdirSync(unzipDir);
    execFileSync('/usr/bin/ditto', ['-x', '-k', zip, dittoDir]);
    execFileSync('/usr/bin/unzip', ['-q', zip, '-d', unzipDir]);
    const extractions = [
      inspectExtraction('ditto -x -k (Archive Utility)', dittoDir, expected, packaged.identity, packaged.signatureState),
      inspectExtraction('unzip', unzipDir, expected, packaged.identity, packaged.signatureState),
    ];
    const reference = referenceDmg ? inspectReferenceDmg(path.resolve(referenceDmg), tmp, packaged.identity) : undefined;
    const passed = packaged.symlinks > 0 && extractions.every((x) => x.failures.length === 0) && (!reference || reference.failures.length === 0);
    const rep = {
      zip: path.basename(zip),
      zipSha256: crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex'),
      commit: process.env.GITHUB_SHA || 'local',
      packaged,
      extractions,
      reference,
      passed,
    };
    if (packaged.symlinks === 0) rep.note = 'the packaged app has no symlinks, which an Electron app always has: inspection is not trustworthy';
    fs.writeFileSync(path.join(out, 'macos-zip-inspection.json'), JSON.stringify(rep, null, 2));
    const md = markdown(rep);
    fs.writeFileSync(path.join(out, 'macos-zip-inspection.md'), md);
    process.stdout.write(md);
    process.exitCode = passed ? 0 : 1;
  } catch (err) {
    console.error(`inspect-macos-zip: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main();
