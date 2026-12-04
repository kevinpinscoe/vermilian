// Per-reference credential sources are sanitised whenever app-config.json is
// read or written (VERM-45).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs, mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const state = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.userData } }));

import { readConfig, writeConfig } from './config';

beforeEach(() => {
  state.userData = mkdtempSync(path.join(tmpdir(), 'verm45-cfg-'));
});
afterEach(() => rmSync(state.userData, { recursive: true, force: true }));

const file = () => path.join(state.userData, 'app-config.json');

describe('credentialSources in app-config.json', () => {
  it('defaults to an empty map', async () => {
    expect((await readConfig()).credentialSources).toEqual({});
  });

  it('drops legacy, malformed and empty entries on read, and keeps the legacy fields', async () => {
    writeFileSync(
      file(),
      JSON.stringify({
        claudeKeyCommand: 'show legacy',
        credentialSources: {
          'anthropic-2': { command: 'show two', file: '' },
          'anthropic-1': { command: 'must not shadow legacy', file: '' },
          'Bad Ref': { command: 'x', file: '' },
          'empty-1': { command: '', file: '' },
        },
      }),
    );
    const cfg = await readConfig();
    expect(cfg.credentialSources).toEqual({ 'anthropic-2': { command: 'show two', file: '' } });
    expect(cfg.claudeKeyCommand).toBe('show legacy');
  });

  it('writes only sanitised entries, and other settings survive', async () => {
    await writeConfig({ claudeKeyFile: '/legacy/path' });
    await writeConfig({
      credentialSources: {
        'jira-2': { command: '', file: '/x' },
        'jira-1': { command: 'nope', file: '' },
      },
    });
    const saved = JSON.parse(readFileSync(file(), 'utf8'));
    expect(saved.credentialSources).toEqual({ 'jira-2': { command: '', file: '/x' } });
    expect(saved.claudeKeyFile).toBe('/legacy/path');
  });
});

// Overlapping saves (VERM-162). The first call to a file operation is held, so
// the order is fixed: anything a second save may do meanwhile has been done
// before the first one goes on.
describe('overlapping saves', () => {
  afterEach(() => vi.restoreAllMocks());

  function holdFirst(op: 'open' | 'rename') {
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    let reached!: () => void;
    const held = new Promise<void>((r) => { reached = r; });
    const original = fs[op] as (...a: unknown[]) => Promise<unknown>;
    let first = true;
    vi.spyOn(fs, op).mockImplementation((async (...a: unknown[]) => {
      if (first) {
        first = false;
        reached();
        await released;
      }
      return original(...a);
    }) as never);
    return { held, release };
  }
  const othersRun = () => new Promise((r) => setTimeout(r, 50));
  const saved = () => JSON.parse(readFileSync(file(), 'utf8')) as Record<string, unknown>;

  it.each(['open', 'rename'] as const)('keeps both fields and neither fails (first %s held)', async (op) => {
    const gate = holdFirst(op);
    const a = writeConfig({ claudeKeyFile: '/a' });
    await gate.held;
    const b = writeConfig({ jiraTokenFile: '/b' });
    const results = Promise.allSettled([a, b]);
    await othersRun();
    gate.release();
    expect((await results).map((r) => (r.status === 'rejected' ? String(r.reason) : 'ok'))).toEqual(['ok', 'ok']);
    expect(saved()).toMatchObject({ claudeKeyFile: '/a', jiraTokenFile: '/b' });
    expect(readdirSync(state.userData).sort()).toEqual(['app-config.json', 'app-config.json.last-good']);
  });

  it('later saves of one field win in call order', async () => {
    await Promise.all(['/1', '/2', '/3'].map((f) => writeConfig({ claudeKeyFile: f })));
    expect(saved().claudeKeyFile).toBe('/3');
  });

  it('a change built from the current config keeps the one saved just before it', async () => {
    const gate = holdFirst('open');
    const add = (ref: string) => writeConfig((cur) => ({
      credentialSources: { ...cur.credentialSources, [ref]: { command: '', file: `/${ref}` } },
    }));
    const a = add('jira-2');
    await gate.held;
    const b = add('anthropic-2');
    await othersRun();
    gate.release();
    await Promise.all([a, b]);
    expect(Object.keys(saved().credentialSources as object).sort()).toEqual(['anthropic-2', 'jira-2']);
  });

  it('a change that returns null writes nothing', async () => {
    await writeConfig({ claudeKeyFile: '/a' });
    const write = vi.spyOn(fs, 'open');
    expect(await writeConfig(() => null)).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['open', 'rename'] as const)('a failed %s rejects its own caller and does not block the next save', async (op) => {
    vi.spyOn(fs, op).mockRejectedValueOnce(new Error('disk full'));
    const [a, b] = await Promise.allSettled([writeConfig({ claudeKeyFile: '/a' }), writeConfig({ jiraTokenFile: '/b' })]);
    expect(a).toMatchObject({ status: 'rejected', reason: { message: 'disk full' } });
    expect(b.status).toBe('fulfilled');
    expect(saved()).toMatchObject({ claudeKeyFile: '', jiraTokenFile: '/b' });
  });

  it('a change that throws rejects its own caller and does not block the next save', async () => {
    const [a, b] = await Promise.allSettled([
      writeConfig(() => { throw new Error('bad change'); }),
      writeConfig({ jiraTokenFile: '/b' }),
    ]);
    expect(a).toMatchObject({ status: 'rejected', reason: { message: 'bad change' } });
    expect(b.status).toBe('fulfilled');
    expect(saved().jiraTokenFile).toBe('/b');
  });

  it('token-like keys are still removed, and the file is replaced by rename', async () => {
    const rename = vi.spyOn(fs, 'rename');
    const tokens = { youtrackToken: 'x', claudeKey: 'x', jiraToken: 'x', apiKey: 'x' };
    await writeConfig({ claudeKeyFile: '/a', ...tokens } as never);
    expect(Object.keys(saved()).filter((k) => k in tokens)).toEqual([]);
    expect(rename).toHaveBeenCalledWith(expect.stringMatching(/app-config\.json\.[\w-]+\.tmp$/), file());
  });
});
