// A settings file that cannot be read: refused saves, the last good copy and
// the three recovery actions (VERM-166).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs, chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const state = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.userData } }));

type Config = typeof import('./config');
let c: Config;
/** A new start of the app: no settings in memory. */
const restart = async () => { vi.resetModules(); c = await import('./config'); };

beforeEach(async () => {
  state.userData = mkdtempSync(path.join(tmpdir(), 'verm166-set-'));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await restart();
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(state.userData, { recursive: true, force: true });
});

const file = () => path.join(state.userData, 'app-config.json');
const backup = () => `${file()}.last-good`;
const names = (re: RegExp) => readdirSync(state.userData).filter((n) => re.test(n));
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>;
const DAMAGED = '{"youtrackUrl":"http://mine.local","dailyNotesFolder":"/precious"';
const eacces = () => Object.assign(new Error('x'), { code: 'EACCES' });
const unix = it.skipIf(process.platform === 'win32' || process.getuid?.() === 0);

describe('missing versus damaged', () => {
  it('a missing file is a first launch', async () => {
    expect((await c.readConfig()).youtrackUrl).toBe('');
    expect(await c.settingsDamage()).toBeNull();
    await c.writeConfig({ youtrackUrl: 'http://a' });
    expect(json(file()).youtrackUrl).toBe('http://a');
  });

  it.each([
    ['truncated', DAMAGED, 'it is not complete, valid JSON'],
    ['empty', '', 'it is empty'],
    ['null', 'null', 'it does not contain settings'],
    ['an array', '[]', 'it does not contain settings'],
    ['a wrong type', '{"youtrackUrl":5}', '"youtrackUrl" has the wrong type'],
    ['a wrong pomodoro', '{"pomodoro":null}', '"pomodoro" has the wrong type'],
  ])('%s: reported, refused and left byte for byte', async (_n, text, reason) => {
    writeFileSync(file(), text);
    const notified = vi.fn();
    c.setSettingsDamageNotifier(notified);
    expect(await c.readConfig()).toMatchObject({ youtrackUrl: '' });
    expect(notified).toHaveBeenCalledTimes(1);
    expect(await c.settingsDamage()).toMatchObject({ file: file(), reason, usingLoaded: false, backup: { available: false } });
    await expect(c.writeConfig({ theme: 'dark' })).rejects.toThrow('cannot be read');
    await expect(c.writeConfig(() => ({ theme: 'dark' as const }))).rejects.toThrow('cannot be read');
    await c.ensureSettingsBackup();
    expect(readFileSync(file(), 'utf8')).toBe(text);
    expect(readdirSync(state.userData)).toEqual(['app-config.json']);
  });

  unix('a file without read permission is damaged, not missing', async () => {
    writeFileSync(file(), '{}');
    chmodSync(file(), 0o000);
    expect((await c.settingsDamage())?.reason).toBe('permission denied');
    await expect(c.writeConfig({ theme: 'dark' })).rejects.toThrow('cannot be read');
  });

  it('the reason never quotes the file', async () => {
    writeFileSync(file(), '{"claudeKey":"sk-secret" oops');
    expect(JSON.stringify(await c.settingsDamage())).not.toContain('sk-secret');
  });

  it('mid-session damage keeps the settings already read, and still refuses saves', async () => {
    await c.writeConfig({ youtrackUrl: 'http://mine.local' });
    writeFileSync(file(), DAMAGED);
    expect((await c.readConfig()).youtrackUrl).toBe('http://mine.local');
    expect((await c.settingsDamage())?.usingLoaded).toBe(true);
    await expect(c.writeConfig({ theme: 'dark' })).rejects.toThrow('cannot be read');
    expect(readFileSync(file(), 'utf8')).toBe(DAMAGED);
  });

  it('a file repaired outside is not saved over until Try again', async () => {
    writeFileSync(file(), DAMAGED);
    await c.readConfig();
    writeFileSync(file(), `${DAMAGED}}`);
    await expect(c.writeConfig({ theme: 'dark' })).rejects.toThrow('cannot be read');
    expect(await c.recoverSettings('retry', false)).toEqual({ ok: true, kept: null });
    expect((await c.readConfig()).dailyNotesFolder).toBe('/precious');
    await c.writeConfig({ theme: 'dark' });
    expect(json(file())).toMatchObject({ dailyNotesFolder: '/precious', theme: 'dark' });
  });

  it('never writes settings the next read would refuse', async () => {
    await c.writeConfig({ youtrackUrl: 'http://a' });
    await expect(c.writeConfig({ theme: 5 } as never)).rejects.toThrow('"theme" has the wrong type');
    expect(json(file()).youtrackUrl).toBe('http://a');
  });
});

describe('the last good copy', () => {
  it('follows each save, private, without token-like keys', async () => {
    const tokens = { youtrackToken: 'x', claudeKey: 'x', jiraToken: 'x', apiKey: 'x' };
    await c.writeConfig({ youtrackUrl: 'http://a', ...tokens } as never);
    expect(json(backup())).toEqual(json(file()));
    expect(Object.keys(json(backup())).filter((k) => k in tokens)).toEqual([]);
    if (process.platform !== 'win32') for (const f of [file(), backup()]) expect(statSync(f).mode & 0o077).toBe(0);
  });

  it('is made at start-up for settings that predate it, without tokens', async () => {
    writeFileSync(file(), '{"youtrackUrl":"http://a","apiKey":"x"}');
    await c.ensureSettingsBackup();
    expect(json(backup()).youtrackUrl).toBe('http://a');
    expect(json(backup())).not.toHaveProperty('apiKey');
  });

  it('a valid copy is not replaced at start-up, a damaged one is', async () => {
    writeFileSync(file(), '{"youtrackUrl":"http://new"}');
    writeFileSync(backup(), '{"youtrackUrl":"http://old"}');
    await c.ensureSettingsBackup();
    expect(json(backup()).youtrackUrl).toBe('http://old');
    writeFileSync(backup(), '{');
    await c.ensureSettingsBackup();
    expect(json(backup()).youtrackUrl).toBe('http://new');
  });

  it('a copy that cannot be written does not fail the save, and stays valid', async () => {
    await c.writeConfig({ youtrackUrl: 'http://a' });
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (a, b) => {
      if (b === backup()) throw eacces();
      await rename(a, b);
    });
    await c.writeConfig({ youtrackUrl: 'http://b' });
    expect(json(file()).youtrackUrl).toBe('http://b');
    expect(json(backup()).youtrackUrl).toBe('http://a');
  });

  it('when the settings were missing, the earlier copy is kept before the first save', async () => {
    writeFileSync(backup(), '{"youtrackUrl":"http://old"}');
    await c.writeConfig({ youtrackUrl: 'http://new' });
    const [kept] = names(/last-good\.kept-/);
    expect(json(path.join(state.userData, kept)).youtrackUrl).toBe('http://old');
  });

  it('is offered with its date only when valid, and says why not', async () => {
    writeFileSync(file(), DAMAGED);
    expect((await c.settingsDamage())?.backup).toEqual({ available: false, reason: 'no copy has been made yet' });
    writeFileSync(backup(), '{');
    expect((await c.settingsDamage())?.backup).toEqual({ available: false, reason: 'it is not complete, valid JSON' });
    writeFileSync(backup(), '{"youtrackUrl":"http://old"}');
    expect((await c.settingsDamage())?.backup).toEqual({ available: true, savedAt: statSync(backup()).mtimeMs });
  });
});

describe('recovery', () => {
  const withBackup = async () => {
    writeFileSync(file(), DAMAGED);
    writeFileSync(backup(), '{"youtrackUrl":"http://old"}');
    await c.readConfig();
  };
  const keptDamaged = () => names(/app-config\.json\.damaged-/).map((n) => readFileSync(path.join(state.userData, n), 'utf8'));

  it('Try again with the file still damaged changes nothing', async () => {
    await withBackup();
    expect(await c.recoverSettings('retry', false)).toMatchObject({ ok: false });
    expect(readFileSync(file(), 'utf8')).toBe(DAMAGED);
  });

  it('Try again does not take a file that has gone for a first launch', async () => {
    await withBackup();
    rmSync(file());
    expect(await c.recoverSettings('retry', false)).toMatchObject({ ok: false });
    await expect(c.writeConfig({ theme: 'dark' })).rejects.toThrow('cannot be read');
    expect(await c.recoverSettings('restore', false)).toEqual({ ok: true, kept: null });
    expect(json(file()).youtrackUrl).toBe('http://old');
  });

  it('Restore keeps the damaged file and takes up saving again', async () => {
    await withBackup();
    const r = await c.recoverSettings('restore', false);
    expect(r).toMatchObject({ ok: true, kept: expect.stringContaining('.damaged-') });
    expect(keptDamaged()).toEqual([DAMAGED]);
    expect((await c.readConfig()).youtrackUrl).toBe('http://old');
    expect(await c.settingsDamage()).toBeNull();
    await c.writeConfig({ theme: 'dark' });
    expect(json(file())).toMatchObject({ youtrackUrl: 'http://old', theme: 'dark' });
    expect(names(/\.tmp$/)).toEqual([]);
  });

  unix('Restore works when the file has no read permission, and the result is readable', async () => {
    await withBackup();
    chmodSync(file(), 0o000);
    expect(await c.recoverSettings('restore', false)).toMatchObject({ ok: true });
    await restart();
    expect((await c.readConfig()).youtrackUrl).toBe('http://old');
    const [kept] = names(/\.damaged-/);
    expect(statSync(path.join(state.userData, kept)).mode & 0o777).toBe(0);
  });

  it('Restore checks the copy again when it is used', async () => {
    await withBackup();
    expect((await c.settingsDamage())?.backup.available).toBe(true);
    writeFileSync(backup(), '{');
    expect(await c.recoverSettings('restore', false)).toMatchObject({ ok: false });
    expect(readFileSync(file(), 'utf8')).toBe(DAMAGED);
  });

  it('Defaults needs an explicit confirmation', async () => {
    await withBackup();
    for (const given of [false, undefined, 'yes']) {
      expect(await c.recoverSettings('defaults', given as never)).toMatchObject({ ok: false });
    }
    expect(readFileSync(file(), 'utf8')).toBe(DAMAGED);
  });

  it('Defaults keeps the damaged file and the last good copy, through later saves', async () => {
    await withBackup();
    expect(await c.recoverSettings('defaults', true)).toMatchObject({ ok: true });
    await c.writeConfig({ youtrackUrl: 'http://new' });
    expect(keptDamaged()).toEqual([DAMAGED]);
    const [kept] = names(/last-good\.kept-/);
    expect(json(path.join(state.userData, kept)).youtrackUrl).toBe('http://old');
  });

  it.each([
    ['the damaged file cannot be kept', () => { vi.spyOn(fs, 'link').mockRejectedValue(eacces()); vi.spyOn(fs, 'stat').mockRejectedValue(eacces()); }],
    ['the new file cannot be opened', () => { vi.spyOn(fs, 'open').mockRejectedValue(eacces()); }],
    ['the rename fails', () => { vi.spyOn(fs, 'rename').mockRejectedValue(eacces()); }],
  ])('when %s the damaged file stays, both copies remain and it can be tried again', async (_n, inject) => {
    await withBackup();
    inject();
    for (const [action, confirmed] of [['restore', false], ['defaults', true]] as const) {
      expect(await c.recoverSettings(action, confirmed)).toMatchObject({ ok: false, message: expect.stringContaining('permission denied') });
      expect(readFileSync(file(), 'utf8')).toBe(DAMAGED);
      expect(json(backup()).youtrackUrl).toBe('http://old');
    }
    vi.restoreAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await c.settingsDamage()).not.toBeNull();
    expect(await c.recoverSettings('restore', false)).toMatchObject({ ok: true });
  });

  it('interrupted between keeping and replacing, the next start still sees the damage', async () => {
    await withBackup();
    let reached!: () => void;
    const atRename = new Promise<void>((r) => { reached = r; });
    vi.spyOn(fs, 'rename').mockImplementation(() => { reached(); return new Promise(() => undefined); });
    void c.recoverSettings('restore', false);
    await atRename;
    vi.restoreAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await restart();
    expect(existsSync(file())).toBe(true);
    expect(await c.settingsDamage()).toMatchObject({ reason: 'it is not complete, valid JSON', backup: { available: true } });
    expect(keptDamaged()).toEqual([DAMAGED]);
    expect(await c.recoverSettings('restore', false)).toMatchObject({ ok: true });
  });

  it('runs in turn with saves: one sent during the recovery is kept', async () => {
    await withBackup();
    const [r] = await Promise.all([c.recoverSettings('restore', false), c.writeConfig({ theme: 'dark' })]);
    expect(r.ok).toBe(true);
    expect(json(file())).toMatchObject({ youtrackUrl: 'http://old', theme: 'dark' });
  });

  it('a read that began before the recovery does not bring the damage back', async () => {
    await withBackup();
    await c.recoverSettings('restore', false);
    const real = fs.readFile.bind(fs);
    let go!: () => void;
    const gate = new Promise<void>((r) => { go = r; });
    let reached!: () => void;
    const began = new Promise<void>((r) => { reached = r; });
    writeFileSync(file(), DAMAGED);
    await c.readConfig(); // damaged again
    await c.recoverSettings('restore', false);
    vi.spyOn(fs, 'readFile').mockImplementationOnce((async () => { reached(); await gate; return DAMAGED; }) as never);
    const slow = c.readConfig();
    await began;
    vi.mocked(fs.readFile).mockImplementation(real as never);
    writeFileSync(file(), DAMAGED);
    await c.readConfig();
    await c.recoverSettings('restore', false);
    go();
    await slow;
    expect(await c.settingsDamage()).toBeNull();
  });
});
