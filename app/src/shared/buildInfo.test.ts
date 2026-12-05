import os from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  buildInfoRows,
  buildStampFromEnv,
  formatBuildInfo,
  platformLabel,
  sanitizeStamp,
  type BuildStamp,
} from './buildInfo';

const NOW = new Date('2026-12-04T22:10:33.456Z');
const SHA = '47eb7c79772f5c1b5fe7422c01b7358570d60a97';

describe('buildStampFromEnv', () => {
  it('an unstamped build is development with commit unknown, never a guessed value', () => {
    expect(buildStampFromEnv({}, '1.9.0', NOW)).toEqual({
      version: '1.9.0',
      channel: 'development',
      commit: 'unknown',
      buildDate: '2026-12-04T22:10:33Z',
    });
  });

  it('takes an explicit stable stamp from the release workflow', () => {
    const s = buildStampFromEnv({ VERMILIAN_BUILD_CHANNEL: 'stable', VERMILIAN_BUILD_COMMIT: SHA }, '1.9.0', NOW);
    expect(s.channel).toBe('stable');
    expect(s.commit).toBe(SHA);
  });

  it('takes a preview stamp with an abbreviated, upper-case SHA', () => {
    const s = buildStampFromEnv({ VERMILIAN_BUILD_CHANNEL: ' Preview ', VERMILIAN_BUILD_COMMIT: '47EB7C7' }, '1.9.0', NOW);
    expect(s).toMatchObject({ channel: 'preview', commit: '47eb7c7' });
  });

  it('an unknown channel falls back to development', () => {
    expect(buildStampFromEnv({ VERMILIAN_BUILD_CHANNEL: 'beta' }, '1.9.0', NOW).channel).toBe('development');
  });

  it('a malformed commit becomes unknown', () => {
    for (const c of ['main', 'HEAD', '47eb7c', 'g47eb7c7', `${SHA}0`, '47eb7c7-dirty']) {
      expect(buildStampFromEnv({ VERMILIAN_BUILD_COMMIT: c }, '1.9.0', NOW).commit).toBe('unknown');
    }
  });

  it('accepts an explicit build date and rejects a malformed one', () => {
    expect(buildStampFromEnv({ VERMILIAN_BUILD_DATE: '2026-12-01T08:00:00Z' }, '1.9.0', NOW).buildDate).toBe('2026-12-01T08:00:00Z');
    expect(buildStampFromEnv({ VERMILIAN_BUILD_DATE: 'yesterday' }, '1.9.0', NOW).buildDate).toBe('unknown');
    expect(buildStampFromEnv({}, '1.9.0', new Date('nope')).buildDate).toBe('unknown');
  });

  it('keeps the existing version scheme as written in package.json', () => {
    expect(buildStampFromEnv({}, '1.10.0', NOW).version).toBe('1.10.0');
    expect(buildStampFromEnv({}, '2.0.0-rc.1', NOW).version).toBe('2.0.0-rc.1');
  });
});

describe('platformLabel', () => {
  it('names known platforms and architectures', () => {
    expect(platformLabel({ os: 'linux', arch: 'x64' })).toBe('Linux x64');
    expect(platformLabel({ os: 'darwin', arch: 'arm64' })).toBe('macOS arm64');
    expect(platformLabel({ os: 'win32', arch: 'x64' })).toBe('Windows x64');
  });

  it('anything else is unknown', () => {
    expect(platformLabel({ os: 'toString', arch: '__proto__' })).toBe('unknown unknown');
    expect(platformLabel(null)).toBe('unknown unknown');
  });
});

describe('formatBuildInfo', () => {
  const stamp: BuildStamp = { version: '1.9.0', channel: 'preview', commit: SHA, buildDate: '2026-12-04T22:10:33Z' };

  it('is plain text, one label per line, matching the dialog rows', () => {
    const text = formatBuildInfo(stamp, { os: 'linux', arch: 'x64' });
    expect(text).toBe(
      [
        'Vermilian build information',
        'Version: 1.9.0',
        'Channel: preview',
        `Commit: ${SHA}`,
        'Build date: 2026-12-04T22:10:33Z',
        'Platform: Linux x64',
      ].join('\n'),
    );
    const rows = buildInfoRows(stamp, { os: 'linux', arch: 'x64' });
    expect(text.split('\n').slice(1)).toEqual(rows.map((r) => `${r.label}: ${r.value}`));
  });

  it('contains no path, username or hostname, even when the build environment tried to put them there', () => {
    const user = os.userInfo().username;
    const host = os.hostname();
    const home = os.homedir();
    const hostile = {
      VERMILIAN_BUILD_CHANNEL: `preview ${home}`,
      VERMILIAN_BUILD_COMMIT: `${SHA} ${user}@${host}`,
      VERMILIAN_BUILD_DATE: `2026-12-04T22:10:33Z /home/${user}`,
      HOME: home,
      USER: user,
      HOSTNAME: host,
    };
    const injected = sanitizeStamp({
      version: `1.9.0 ${home}`,
      channel: 'stable',
      commit: `${SHA}\nPath: /home/${user}`,
      buildDate: `C:\\Users\\${user}`,
    } as BuildStamp);
    const texts = [
      formatBuildInfo(buildStampFromEnv(hostile, `1.9.0+${user}`, NOW), { os: `/home/${user}`, arch: host }),
      formatBuildInfo(injected, { os: 'linux', arch: 'x64' }),
      formatBuildInfo(buildStampFromEnv(process.env, '1.9.0', NOW), { os: process.platform, arch: process.arch }),
    ];
    for (const text of texts) {
      expect(text).not.toMatch(/[/\\]/);
      expect(text).not.toContain('@');
      expect(text).not.toContain(home);
      if (user.length >= 3) expect(text.toLowerCase()).not.toContain(user.toLowerCase());
      if (host.length >= 3) expect(text.toLowerCase()).not.toContain(host.toLowerCase());
      expect(text.split('\n')).toHaveLength(6);
      // Every line is a fixed label and a value drawn from a closed alphabet.
      for (const line of text.split('\n').slice(1)) {
        expect(line).toMatch(/^(Version|Channel|Commit|Build date|Platform): [0-9A-Za-z.:+ -]+$/);
      }
    }
  });
});
