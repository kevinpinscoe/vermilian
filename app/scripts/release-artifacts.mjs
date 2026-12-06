#!/usr/bin/env node
// Release artifact manifests and the publish gate (VERM-195 Part 2).
//
// release.yml builds on four runners that hold no publishing credential, then
// publishes from one job that builds nothing. This script is the hand-off
// between them:
//
//   manifest  (build job) — collect every file under out/make into one flat
//             directory and write manifest.json beside them: each file's name,
//             size and sha256, plus the build's provenance (workflow run, commit,
//             ref, runner OS, architecture and image, toolchain versions).
//
//   verify    (verify and publish jobs) — given the downloaded artifacts of
//             this run, refuse unless the set is exactly what a release ships:
//             every expected platform and architecture, no other; the expected
//             file names for the version and no others; every file's sha256 and
//             size as its manifest says; every manifest from this workflow run
//             and this commit, for this version. Only then write the flat upload
//             directory, a checksums.txt over it, and the channel values.
//
// It only reads the artifacts: nothing in them is executed, extracted or
// installed. Passing it shows the files are the ones this run's build jobs
// made. It does not show the build itself was not compromised (RUNBOOK.md,
// Release process).
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MANIFEST = 'manifest.json';
export const MANIFEST_SCHEMA = 1;

/**
 * What one release ships, by build key (`<platform>-<arch>`). Changing a maker
 * or the matrix means changing this table, or the gate refuses the release.
 * @type {Record<string, { platform: string, arch: string, files: (v: string) => string[] }>}
 */
export const EXPECTED = {
  'linux-x64': { platform: 'linux', arch: 'x64', files: (v) => [`Vermilian-${v}-x64.AppImage`] },
  'linux-arm64': { platform: 'linux', arch: 'arm64', files: (v) => [`Vermilian-${v}-arm64.AppImage`] },
  'darwin-arm64': { platform: 'darwin', arch: 'arm64', files: (v) => [`Vermilian-darwin-arm64-${v}.zip`] },
  'win32-x64': {
    platform: 'win32',
    arch: 'x64',
    // Squirrel names the installer with a space; GitHub turns it into a dot on upload.
    files: (v) => ['RELEASES', `Vermilian-${v} Setup.exe`, `Vermilian-win32-x64-${v}.zip`, `vermilian-${v}-full.nupkg`],
  },
};

/**
 * The name a file gets as a GitHub release asset: GitHub replaces spaces with
 * dots, so `Vermilian-1.9.0 Setup.exe` is published as `Vermilian-1.9.0.Setup.exe`.
 * checksums.txt and the upload directory use this name, so they match what
 * users download.
 */
export function assetName(name) {
  return name.replace(/ /g, '.');
}

// ELF e_machine values, for the AppImage architecture check (read, never run).
const ELF_MACHINE = { x64: 62, arm64: 183 };

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function listFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else if (e.isFile()) out.push(p);
    else throw new Error(`not a regular file: ${p}`);
  }
  return out;
}

/** The ELF machine of a file, or null when it is not an ELF file. */
export function elfMachine(path) {
  const fd = openSync(path, 'r');
  try {
    const b = Buffer.alloc(20);
    if (readSync(fd, b, 0, 20, 0) < 20) return null;
    if (b.readUInt32BE(0) !== 0x7f454c46) return null;
    return b[5] === 2 ? b.readUInt16BE(18) : b.readUInt16LE(18);
  } finally {
    closeSync(fd);
  }
}

/**
 * Build job: copy every file under makeDir into outDir (flat) and write the
 * manifest. Refuses a name that appears twice.
 */
export function writeManifest({ makeDir, outDir, provenance }) {
  if (!existsSync(makeDir)) throw new Error(`no make output at ${makeDir}`);
  mkdirSync(outDir, { recursive: true });
  const files = [];
  const seen = new Set();
  for (const src of listFiles(makeDir).sort()) {
    const name = basename(src);
    if (name === MANIFEST) throw new Error(`make output contains a file named ${MANIFEST}`);
    if (seen.has(name)) throw new Error(`two make outputs are named ${name}`);
    seen.add(name);
    copyFileSync(src, join(outDir, name));
    files.push({ name, size: statSync(src).size, sha256: sha256File(src) });
  }
  if (files.length === 0) throw new Error(`no files under ${makeDir}`);
  const manifest = { schema: MANIFEST_SCHEMA, ...provenance, files };
  writeFileSync(join(outDir, MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

function sameSet(a, b) {
  const sb = [...b].sort();
  return a.length === b.length && [...a].sort().every((x, i) => x === sb[i]);
}

/**
 * Verify downloaded artifacts. `inDir` holds one directory per artifact
 * (`release-<key>`), each with its files and manifest.json.
 * @returns {{ errors: string[], files: { name: string, built: string, sha256: string, size: number, path: string, key: string }[] }}
 */
export function verifyArtifacts({ inDir, version, commit, runId }) {
  const errors = [];
  const files = [];
  if (!/^\d+\.\d+\.\d+$/.test(version)) errors.push(`version '${version}' is not MAJOR.MINOR.PATCH`);
  if (!/^[0-9a-f]{40}$/.test(commit)) errors.push(`commit '${commit}' is not a full sha`);
  if (!/^\d+$/.test(String(runId))) errors.push(`run id '${runId}' is not a number`);
  if (errors.length) return { errors, files };

  const dirs = existsSync(inDir) ? readdirSync(inDir, { withFileTypes: true }) : [];
  const stray = dirs.filter((d) => !d.isDirectory()).map((d) => d.name);
  if (stray.length) errors.push(`unexpected files beside the artifacts: ${stray.join(', ')}`);
  const got = dirs.filter((d) => d.isDirectory()).map((d) => d.name);
  const want = Object.keys(EXPECTED).map((k) => `release-${k}`);
  for (const w of want) if (!got.includes(w)) errors.push(`missing artifact ${w}`);
  for (const g of got) if (!want.includes(g)) errors.push(`unexpected artifact ${g}`);

  const names = new Set();
  for (const key of Object.keys(EXPECTED)) {
    const dir = join(inDir, `release-${key}`);
    if (!got.includes(`release-${key}`)) continue;
    const exp = EXPECTED[key];
    let m;
    try {
      m = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8'));
    } catch (e) {
      errors.push(`${key}: no readable ${MANIFEST} (${e.message})`);
      continue;
    }
    const where = `${key}:`;
    if (m.schema !== MANIFEST_SCHEMA) errors.push(`${where} manifest schema ${m.schema}, expected ${MANIFEST_SCHEMA}`);
    if (String(m.runId) !== String(runId)) errors.push(`${where} built by run ${m.runId}, not this run ${runId}`);
    if (m.commit !== commit) errors.push(`${where} built from ${m.commit}, not ${commit}`);
    if (m.version !== version) errors.push(`${where} built as version ${m.version}, not ${version}`);
    if (m.platform !== exp.platform || m.arch !== exp.arch) {
      errors.push(`${where} built on ${m.platform}-${m.arch}, expected ${exp.platform}-${exp.arch}`);
    }
    const listed = Array.isArray(m.files) ? m.files : [];
    const expectedNames = exp.files(version);
    const listedNames = listed.map((f) => f.name);
    if (!sameSet(listedNames, expectedNames)) {
      errors.push(`${where} manifest lists [${listedNames.join(', ')}], expected [${expectedNames.join(', ')}]`);
    }
    const present = readdirSync(dir).filter((n) => n !== MANIFEST);
    if (!sameSet(present, listedNames)) {
      errors.push(`${where} artifact holds [${present.join(', ')}], manifest lists [${listedNames.join(', ')}]`);
    }
    for (const f of listed) {
      const p = join(dir, f.name);
      if (!existsSync(p)) continue; // reported above
      const published = assetName(f.name);
      if (names.has(published)) errors.push(`${where} ${f.name} is published as ${published}, which another file also is`);
      names.add(published);
      const size = statSync(p).size;
      const sum = sha256File(p);
      if (size !== f.size) errors.push(`${where} ${f.name} is ${size} bytes, manifest says ${f.size}`);
      if (sum !== f.sha256) errors.push(`${where} ${f.name} sha256 ${sum} does not match its manifest (${f.sha256})`);
      if (f.name.endsWith('.AppImage')) {
        const mach = elfMachine(p);
        if (mach !== ELF_MACHINE[exp.arch]) errors.push(`${where} ${f.name} is ELF machine ${mach}, expected ${ELF_MACHINE[exp.arch]} (${exp.arch})`);
      }
      files.push({ name: published, built: f.name, sha256: sum, size, path: p, key });
    }
  }
  return { errors, files };
}

/** sha256sum-compatible manifest, sorted by name. */
export function checksumsText(files) {
  return [...files]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((f) => `${f.sha256}  ${f.name}\n`)
    .join('');
}

/** Values the channels job needs: the macOS and Windows ZIPs and their sha256. */
export function channelValues(files, version) {
  const mac = files.find((f) => f.name === `Vermilian-darwin-arm64-${version}.zip`);
  const win = files.find((f) => f.name === `Vermilian-win32-x64-${version}.zip`);
  return { version, mac_zip: mac?.name ?? '', mac_sha: mac?.sha256 ?? '', win_zip: win?.name ?? '', win_sha: win?.sha256 ?? '' };
}

function args(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) throw new Error(`unexpected argument ${argv[i]}`);
    a[argv[i].slice(2)] = argv[i + 1];
    i++;
  }
  return a;
}

function need(a, ...keys) {
  for (const k of keys) if (!a[k]) throw new Error(`--${k} is required`);
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const a = args(rest);
  if (cmd === 'manifest') {
    need(a, 'make-dir', 'out', 'version', 'commit', 'run-id');
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    if (pkg.version !== a.version) throw new Error(`package.json version ${pkg.version} is not ${a.version}`);
    const toolchain = { node: process.version };
    for (const [k, p] of [['electron', 'node_modules/electron/package.json'], ['electronForge', 'node_modules/@electron-forge/cli/package.json']]) {
      try { toolchain[k] = JSON.parse(readFileSync(p, 'utf8')).version; } catch { toolchain[k] = null; }
    }
    if (a.pnpm) toolchain.pnpm = a.pnpm;
    const m = writeManifest({
      makeDir: a['make-dir'],
      outDir: a.out,
      provenance: {
        version: a.version,
        commit: a.commit,
        runId: String(a['run-id']),
        runAttempt: a['run-attempt'] ?? null,
        workflow: a.workflow ?? null,
        ref: a.ref ?? null,
        event: a.event ?? null,
        platform: process.platform,
        arch: process.arch,
        runner: { os: process.env.RUNNER_OS ?? null, arch: process.env.RUNNER_ARCH ?? null, imageOS: process.env.ImageOS ?? null, imageVersion: process.env.ImageVersion ?? null },
        toolchain,
        builtAt: new Date().toISOString(),
      },
    });
    console.log(JSON.stringify(m, null, 2));
    return 0;
  }
  if (cmd === 'verify') {
    need(a, 'in', 'version', 'commit', 'run-id');
    const { errors, files } = verifyArtifacts({ inDir: a.in, version: a.version, commit: a.commit, runId: a['run-id'] });
    if (errors.length) {
      console.error(`Release artifacts REFUSED (${errors.length} problem${errors.length === 1 ? '' : 's'}):`);
      for (const e of errors) console.error(`  - ${e}`);
      return 1;
    }
    const sums = checksumsText(files);
    if (a.out) {
      mkdirSync(a.out, { recursive: true });
      for (const f of files) copyFileSync(f.path, join(a.out, f.name));
      writeFileSync(join(a.out, 'checksums.txt'), sums);
    }
    if (a['github-output']) {
      const v = channelValues(files, a.version);
      appendFileSync(a['github-output'], Object.entries(v).map(([k, x]) => `${k}=${x}\n`).join(''));
    }
    console.log(`Release artifacts verified: ${files.length} files from ${Object.keys(EXPECTED).length} builds, run ${a['run-id']}, commit ${a.commit}, version ${a.version}.`);
    process.stdout.write(sums);
    return 0;
  }
  throw new Error(`usage: release-artifacts.mjs manifest|verify --flag value …`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(`release-artifacts: ${e.message}`);
    process.exit(2);
  }
}
