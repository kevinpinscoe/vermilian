// Credential files on a real disk (VERM-167). Synthetic values only; the
// stand-in encryption makes bytes that are not valid UTF-8.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs, { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const st = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => st.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s: string) => Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x80]), Buffer.from(s).map((b) => b ^ 0xff)]),
    decryptString: (b: Buffer) => Buffer.from(b.subarray(4).map((x) => x ^ 0xff)).toString(),
  },
}));
import { clearCredentialRefSecret, clearLegacySecret, loadSecret, saveCredentialRefSecret, saveSecret } from './credentials';

const FILE = 'youtrack.token.bin';
beforeEach(() => { st.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm167-cr-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(st.dir, { recursive: true, force: true }); });
const dir = () => path.join(st.dir, 'credentials');
const names = () => (fs.existsSync(dir()) ? fs.readdirSync(dir()) : []);

describe('saving a credential', () => {
  it('overlapping saves all succeed and the last call wins', async () => {
    const r = await Promise.all(['synthetic-first-and-longer', 'synthetic-2'].map((v) => saveSecret(FILE, v)));
    expect(r.every((x) => x.ok)).toBe(true);
    expect(await loadSecret(FILE)).toBe('synthetic-2');
    const refs = await Promise.all(['synthetic-first-and-longer', 'synthetic-2'].map((v) => saveCredentialRefSecret('youtrack-7', v)));
    expect(refs).toEqual([{ ok: true }, { ok: true }]);
    expect(names().filter((n) => n.includes('.tmp'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32').each([null, 0o644, 0o400])('is 0600 from mode %s', async (mode) => {
    if (mode !== null) { await saveSecret(FILE, 'synthetic-0'); fs.chmodSync(path.join(dir(), FILE), mode); }
    await saveSecret(FILE, 'synthetic-1');
    expect(fs.statSync(path.join(dir(), FILE)).mode & 0o777).toBe(0o600);
  });

  it.each(['open', 'rename'] as const)('a failed %s is reported, keeps the old one, leaves no copy and says nothing about it', async (op) => {
    await saveSecret(FILE, 'synthetic-old');
    const logs = (['log', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => undefined));
    vi.spyOn(fsp, op).mockRejectedValueOnce(new Error('EIO'));
    const r = await saveSecret(FILE, 'synthetic-new');
    expect(r.ok).toBe(false);
    expect(JSON.stringify([r, logs.map((l) => l.mock.calls)])).not.toContain('synthetic');
    expect(names()).toEqual([FILE]);
    expect(await loadSecret(FILE)).toBe('synthetic-old');
    expect((await saveSecret(FILE, 'synthetic-3')).ok).toBe(true);
  });

  it('nothing on disk holds the plain value, the temporary file included', async () => {
    const seen: string[] = [];
    const rename = fsp.rename.bind(fsp);
    vi.spyOn(fsp, 'rename').mockImplementation(async (a, b) => {
      seen.push(fs.readFileSync(String(a), 'latin1'));
      if (process.platform !== 'win32') expect(fs.statSync(String(a)).mode & 0o777).toBe(0o600);
      await rename(a, b);
    });
    await saveSecret(FILE, 'synthetic-plain');
    expect(seen).toHaveLength(1);
    expect(seen[0] + fs.readFileSync(path.join(dir(), FILE), 'latin1')).not.toContain('synthetic-plain');
  });

  it('removing one right after saving it leaves it removed', async () => {
    const [, r] = await Promise.all([saveCredentialRefSecret('youtrack-7', 'synthetic-1'), clearCredentialRefSecret('youtrack-7')]);
    expect(r).toEqual({ ok: true });
    await Promise.all([saveSecret(FILE, 'synthetic-1'), clearLegacySecret(FILE)]);
    expect(names()).toEqual([]);
  });
});
