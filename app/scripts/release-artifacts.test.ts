import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, appendFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXPECTED, MANIFEST, assetName, channelValues, checksumsText, verifyArtifacts, writeManifest } from './release-artifacts.mjs';

// VERM-195 Part 2: the publish gate. Each build job writes a manifest of what
// it made; the publish job refuses anything but this run's complete, unaltered
// set. Fixtures are tiny stand-in files; AppImages get a real ELF header.

const VERSION = '1.10.0';
const COMMIT = 'a'.repeat(40);
const RUN = '123456';

function elf(machine: number): Buffer {
  const b = Buffer.alloc(64);
  b.writeUInt32BE(0x7f454c46, 0);
  b[4] = 2; // 64-bit
  b[5] = 1; // little-endian
  b.writeUInt16LE(machine, 18);
  return b;
}

let root: string;
let make: string;
let incoming: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'release-artifacts-'));
  make = join(root, 'make');
  incoming = join(root, 'incoming');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function build(key: string, opts: { commit?: string; runId?: string; version?: string; platform?: string; arch?: string; extra?: string } = {}) {
  const exp = EXPECTED[key];
  const mk = join(make, key);
  for (const [i, name] of exp.files(VERSION).entries()) {
    // Nested like out/make/<maker>/<platform>/<arch>/
    const d = join(mk, `maker${i}`, exp.platform, exp.arch);
    mkdirSync(d, { recursive: true });
    const body = name.endsWith('.AppImage') ? elf(exp.arch === 'x64' ? 62 : 183) : Buffer.from(`${key}:${name}`);
    writeFileSync(join(d, name), body);
  }
  if (opts.extra) writeFileSync(join(mk, opts.extra), 'stray');
  return writeManifest({
    makeDir: mk,
    outDir: join(incoming, `release-${key}`),
    provenance: {
      version: opts.version ?? VERSION,
      commit: opts.commit ?? COMMIT,
      runId: opts.runId ?? RUN,
      platform: opts.platform ?? exp.platform,
      arch: opts.arch ?? exp.arch,
    },
  });
}

function buildAll() {
  for (const key of Object.keys(EXPECTED)) build(key);
}

const verify = (over: Partial<{ version: string; commit: string; runId: string }> = {}) =>
  verifyArtifacts({ inDir: incoming, version: VERSION, commit: COMMIT, runId: RUN, ...over });

describe('writeManifest (build job)', () => {
  it('flattens the make output and records each file and the provenance', () => {
    const m = build('win32-x64');
    expect(m.files.map((f: { name: string }) => f.name).sort()).toEqual([...EXPECTED['win32-x64'].files(VERSION)].sort());
    expect(m).toMatchObject({ schema: 1, version: VERSION, commit: COMMIT, runId: RUN, platform: 'win32', arch: 'x64' });
    expect(readdirSync(join(incoming, 'release-win32-x64')).sort()).toEqual([...EXPECTED['win32-x64'].files(VERSION), MANIFEST].sort());
    for (const f of m.files) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses two outputs with the same name', () => {
    const d = join(make, 'dup');
    mkdirSync(join(d, 'a'), { recursive: true });
    mkdirSync(join(d, 'b'), { recursive: true });
    writeFileSync(join(d, 'a', 'x.zip'), '1');
    writeFileSync(join(d, 'b', 'x.zip'), '2');
    expect(() => writeManifest({ makeDir: d, outDir: join(root, 'o'), provenance: {} })).toThrow(/two make outputs/);
  });

  it('refuses an empty or missing make output', () => {
    mkdirSync(join(make, 'empty'), { recursive: true });
    expect(() => writeManifest({ makeDir: join(make, 'empty'), outDir: join(root, 'o'), provenance: {} })).toThrow(/no files/);
    expect(() => writeManifest({ makeDir: join(make, 'nope'), outDir: join(root, 'o'), provenance: {} })).toThrow(/no make output/);
  });
});

describe('verifyArtifacts (publish gate)', () => {
  it('passes this run\'s complete, unaltered set', () => {
    buildAll();
    const r = verify();
    expect(r.errors).toEqual([]);
    expect(r.files.map((f) => f.name).sort()).toEqual(Object.values(EXPECTED).flatMap((e) => e.files(VERSION)).map(assetName).sort());
  });

  it('publishes Squirrel\'s "<version> Setup.exe" under GitHub\'s asset name, with a dot', () => {
    buildAll();
    const setup = verify().files.find((f) => f.built === `Vermilian-${VERSION} Setup.exe`);
    expect(setup?.name).toBe(`Vermilian-${VERSION}.Setup.exe`);
    expect(checksumsText(verify().files)).toContain(`  Vermilian-${VERSION}.Setup.exe\n`);
    expect(checksumsText(verify().files)).not.toContain(' Setup.exe');
  });

  it('refuses a missing platform', () => {
    buildAll();
    rmSync(join(incoming, 'release-darwin-arm64'), { recursive: true });
    expect(verify().errors).toContain('missing artifact release-darwin-arm64');
  });

  it('refuses an unexpected artifact or a stray file', () => {
    buildAll();
    mkdirSync(join(incoming, 'release-linux-riscv64'));
    writeFileSync(join(incoming, 'loose.bin'), 'x');
    const e = verify().errors.join('\n');
    expect(e).toMatch(/unexpected artifact release-linux-riscv64/);
    expect(e).toMatch(/unexpected files beside the artifacts: loose.bin/);
  });

  it('refuses a file whose content changed after the build', () => {
    buildAll();
    appendFileSync(join(incoming, 'release-win32-x64', `Vermilian-win32-x64-${VERSION}.zip`), 'tampered');
    const e = verify().errors.join('\n');
    expect(e).toMatch(/win32-x64: Vermilian-win32-x64-1\.10\.0\.zip sha256 [0-9a-f]+ does not match its manifest/);
    expect(e).toMatch(/bytes, manifest says/);
  });

  it('refuses a file added to an artifact after its manifest was written', () => {
    buildAll();
    writeFileSync(join(incoming, 'release-linux-x64', 'extra.sh'), 'echo');
    expect(verify().errors.join('\n')).toMatch(/linux-x64: artifact holds \[.*extra\.sh.*\], manifest lists/);
  });

  it('refuses a build with an unexpected file name (wrong version or extra output)', () => {
    for (const key of Object.keys(EXPECTED)) if (key !== 'linux-x64') build(key);
    build('linux-x64', { extra: 'Vermilian-1.10.0-x64.deb' });
    expect(verify().errors.join('\n')).toMatch(/linux-x64: manifest lists \[.*\.deb.*\], expected \[Vermilian-1\.10\.0-x64\.AppImage\]/);
    expect(verify({ version: '1.10.1' }).errors.join('\n')).toMatch(/built as version 1\.10\.0, not 1\.10\.1/);
  });

  it('refuses artifacts from another workflow run', () => {
    for (const key of Object.keys(EXPECTED)) build(key, key === 'win32-x64' ? { runId: '999' } : {});
    expect(verify().errors).toContain('win32-x64: built by run 999, not this run 123456');
  });

  it('refuses artifacts built from another commit', () => {
    for (const key of Object.keys(EXPECTED)) build(key, key === 'darwin-arm64' ? { commit: 'b'.repeat(40) } : {});
    expect(verify().errors).toContain(`darwin-arm64: built from ${'b'.repeat(40)}, not ${COMMIT}`);
  });

  it('refuses a build from the wrong platform or architecture', () => {
    for (const key of Object.keys(EXPECTED)) build(key, key === 'darwin-arm64' ? { arch: 'x64' } : {});
    expect(verify().errors).toContain('darwin-arm64: built on darwin-x64, expected darwin-arm64');
  });

  it('refuses an AppImage whose binary is for the other architecture', () => {
    buildAll();
    // Swap the two AppImages' contents, then fix the manifests so only the ELF check can tell.
    const a = join(incoming, 'release-linux-x64', `Vermilian-${VERSION}-x64.AppImage`);
    const b = join(incoming, 'release-linux-arm64', `Vermilian-${VERSION}-arm64.AppImage`);
    const tmp = join(root, 'swap');
    renameSync(a, tmp); renameSync(b, a); renameSync(tmp, b);
    for (const key of ['linux-x64', 'linux-arm64']) {
      const p = join(incoming, `release-${key}`, MANIFEST);
      const m = JSON.parse(readFileSync(p, 'utf8'));
      const other = verifyArtifacts({ inDir: incoming, version: VERSION, commit: COMMIT, runId: RUN }).files;
      for (const f of m.files) f.sha256 = other.find((o) => o.name === f.name)?.sha256 ?? f.sha256;
      writeFileSync(p, JSON.stringify(m));
    }
    const e = verify().errors.join('\n');
    expect(e).toMatch(/linux-x64: Vermilian-1\.10\.0-x64\.AppImage is ELF machine 183, expected 62 \(x64\)/);
    expect(e).toMatch(/linux-arm64: Vermilian-1\.10\.0-arm64\.AppImage is ELF machine 62, expected 183 \(arm64\)/);
  });

  it('refuses a missing or unreadable manifest', () => {
    buildAll();
    writeFileSync(join(incoming, 'release-linux-arm64', MANIFEST), '{not json');
    expect(verify().errors.join('\n')).toMatch(/linux-arm64: no readable manifest\.json/);
  });

  it('refuses malformed inputs before reading anything', () => {
    expect(verify({ commit: 'abc' }).errors).toEqual(["commit 'abc' is not a full sha"]);
    expect(verify({ version: 'v1.10.0' }).errors).toEqual(["version 'v1.10.0' is not MAJOR.MINOR.PATCH"]);
  });
});

describe('checksums.txt and channel values', () => {
  it('lists every file once, sorted, in sha256sum format; channels get the two ZIPs', () => {
    buildAll();
    const { files } = verify();
    const text = checksumsText(files);
    const lines = text.trimEnd().split('\n');
    expect(lines).toHaveLength(7);
    expect(lines.every((l) => /^[0-9a-f]{64} {2}\S+$/.test(l))).toBe(true);
    expect(lines.map((l) => l.slice(66))).toEqual([...lines.map((l) => l.slice(66))].sort());
    const v = channelValues(files, VERSION);
    expect(v.mac_zip).toBe(`Vermilian-darwin-arm64-${VERSION}.zip`);
    expect(v.win_zip).toBe(`Vermilian-win32-x64-${VERSION}.zip`);
    expect(v.mac_sha).toMatch(/^[0-9a-f]{64}$/);
    expect(v.win_sha).toMatch(/^[0-9a-f]{64}$/);
  });
});
