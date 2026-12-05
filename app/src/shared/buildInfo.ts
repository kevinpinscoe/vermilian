// Build identification for the About dialog (VERM-197).
//
// The stamp is computed once, at build time, by the Vite configs (`define`), from
// three environment variables the build sets on purpose:
//
//   VERMILIAN_BUILD_CHANNEL  stable | preview | development
//   VERMILIAN_BUILD_COMMIT   the full or abbreviated Git commit SHA being built
//   VERMILIAN_BUILD_DATE     optional ISO 8601 UTC time; defaults to the build time
//
// release.yml sets `stable` and the tagged commit; `pnpm make:preview` sets
// `preview` and HEAD of a clean tree. Anything else is a development build.
// Nothing is ever read from a repository after installation.
//
// Every value is validated against a strict pattern or a fixed list, so the
// copied text can only ever hold a version, a channel name, hex digits, a
// timestamp and a platform name: no path, username, hostname or credential can
// reach it, whatever the build environment contained.
//
// Pure TypeScript: no Electron, no Node, no DOM.

export type BuildChannel = 'stable' | 'preview' | 'development';

export interface BuildStamp {
  version: string;
  channel: BuildChannel;
  /** Lower-case hex SHA (7–40 digits), or 'unknown'. */
  commit: string;
  /** ISO 8601 UTC, second precision, or 'unknown'. */
  buildDate: string;
}

export interface RuntimePlatform {
  /** Node's process.platform. */
  os: string;
  /** Node's process.arch. */
  arch: string;
}

const CHANNELS: readonly BuildChannel[] = ['stable', 'preview', 'development'];
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA = /^[0-9a-f]{7,40}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const OS_NAMES: Record<string, string> = {
  linux: 'Linux',
  darwin: 'macOS',
  win32: 'Windows',
  freebsd: 'FreeBSD',
  openbsd: 'OpenBSD',
};
const ARCHES = new Set(['x64', 'arm64', 'ia32', 'arm', 'riscv64', 'ppc64', 's390x', 'loong64']);

export const UNKNOWN = 'unknown';

function isoSeconds(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Build the stamp from the build environment. Unset or malformed values fall
 * back to the safe defaults: channel `development`, commit `unknown`. A build is
 * never labelled stable or preview unless the build said so explicitly.
 */
export function buildStampFromEnv(
  env: Record<string, string | undefined>,
  version: string,
  now: Date,
): BuildStamp {
  const channel = (env.VERMILIAN_BUILD_CHANNEL ?? '').trim().toLowerCase();
  const commit = (env.VERMILIAN_BUILD_COMMIT ?? '').trim().toLowerCase();
  const date = (env.VERMILIAN_BUILD_DATE ?? '').trim();
  return sanitizeStamp({
    version,
    channel: channel as BuildChannel,
    commit: commit || UNKNOWN,
    buildDate: date || (Number.isNaN(now.getTime()) ? UNKNOWN : isoSeconds(now)),
  });
}

/** Re-validate a stamp (also applied at run time, so a hand-edited bundle cannot inject text). */
export function sanitizeStamp(stamp: Partial<BuildStamp> | null | undefined): BuildStamp {
  const s = stamp ?? {};
  return {
    version: typeof s.version === 'string' && SEMVER.test(s.version) ? s.version : UNKNOWN,
    channel: CHANNELS.includes(s.channel as BuildChannel) ? (s.channel as BuildChannel) : 'development',
    commit: typeof s.commit === 'string' && SHA.test(s.commit) ? s.commit : UNKNOWN,
    buildDate: typeof s.buildDate === 'string' && ISO_UTC.test(s.buildDate) ? s.buildDate : UNKNOWN,
  };
}

export function platformLabel(p: Partial<RuntimePlatform> | null | undefined): string {
  const os = p?.os && Object.prototype.hasOwnProperty.call(OS_NAMES, p.os) ? OS_NAMES[p.os] : UNKNOWN;
  const arch = p?.arch && ARCHES.has(p.arch) ? p.arch : UNKNOWN;
  return `${os} ${arch}`;
}

export interface BuildInfoRow {
  label: string;
  value: string;
  testId: string;
}

/** The rows the About dialog shows, in order. The copied text is made from the same rows. */
export function buildInfoRows(stamp: BuildStamp, platform: Partial<RuntimePlatform> | null | undefined): BuildInfoRow[] {
  const s = sanitizeStamp(stamp);
  return [
    { label: 'Version', value: s.version, testId: 'about-version' },
    { label: 'Channel', value: s.channel, testId: 'about-channel' },
    { label: 'Commit', value: s.commit, testId: 'about-commit' },
    { label: 'Build date', value: s.buildDate, testId: 'about-build-date' },
    { label: 'Platform', value: platformLabel(platform), testId: 'about-platform' },
  ];
}

/** Plain text for "Copy build information": one `Label: value` per line, for agent sessions and defect reports. */
export function formatBuildInfo(stamp: BuildStamp, platform: Partial<RuntimePlatform> | null | undefined): string {
  return ['Vermilian build information', ...buildInfoRows(stamp, platform).map((r) => `${r.label}: ${r.value}`)].join('\n');
}
