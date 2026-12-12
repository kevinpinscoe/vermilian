// VERM-174: data-directory ownership and the activation channel (vitest).
// Native contention on every platform is in scripts/instance-lock-stress.mjs
// (.github/workflows/instance-lock.yml); the packaged app in
// e2e/single-instance.spec.ts.

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync, lstatSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ACTIVATE_REPLY,
  ACTIVATE_REQUEST,
  claimOwnership,
  endpointFor,
  ownershipKey,
  prepareSocketPath,
  requestActivation,
  requestActivationAt,
  safeSocketDir,
  SERVER_CONNECTION_MS,
  type Owner,
} from './instanceLock';

let root: string;
const owners: Owner[] = [];

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'vermilian-instance-lock-')));
});

afterEach(async () => {
  for (const o of owners.splice(0)) await o.release();
  rmSync(root, { recursive: true, force: true });
});

const endpointPlatform = process.platform === 'linux' || process.platform === 'win32';

async function own(dir: string): Promise<Owner> {
  const claim = claimOwnership(dir);
  expect(claim.owner).toBe(true);
  const o = await claim.outcome;
  if (o.kind !== 'owner') throw new Error(`expected owner, got ${JSON.stringify(o)}`);
  owners.push(o);
  return o;
}

/** Sends raw bytes to an endpoint; resolves with whatever came back before close. */
function raw(endpoint: string, bytes: string | Buffer): Promise<string> {
  return new Promise((resolve) => {
    let got = '';
    const s = net.connect(endpoint, () => s.write(bytes));
    s.on('data', (c: Buffer) => (got += c.toString('latin1')));
    s.on('error', () => undefined);
    s.on('close', () => resolve(got));
  });
}

describe('ownershipKey', () => {
  it('is the same for every spelling of one directory', () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    const link = join(root, 'alias');
    symlinkSync(dir, link, 'dir');
    const spellings = [dir, `${dir}/`, join(root, 'x', '..', 'Vermilian'), link, `${link}/`];
    expect(new Set(spellings.map((s) => ownershipKey(s))).size).toBe(1);
  });

  it('differs between directories', () => {
    mkdirSync(join(root, 'a'));
    mkdirSync(join(root, 'b'));
    expect(ownershipKey(join(root, 'a'))).not.toBe(ownershipKey(join(root, 'b')));
  });

  it('depends on no user name or environment variable', () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    const before = ownershipKey(dir);
    const saved = { USER: process.env.USER, USERNAME: process.env.USERNAME, HOME: process.env.HOME };
    try {
      process.env.USER = 'someone-else';
      process.env.USERNAME = 'someone-else';
      process.env.HOME = root;
      expect(ownershipKey(dir)).toBe(before);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('fails closed when the file system reports no identity, rather than using the path', () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    const noIdentity = (p: string) => Object.assign(statSync(p, { bigint: true }), { ino: 0n });
    expect(() => ownershipKey(dir, noIdentity)).toThrow(expect.objectContaining({ code: 'ENOIDENTITY' }));
  });

  it('fails for a missing directory and for a file', () => {
    expect(() => ownershipKey(join(root, 'missing'))).toThrow();
    writeFileSync(join(root, 'file'), 'x');
    expect(() => ownershipKey(join(root, 'file'))).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
  });
});

describe.runIf(endpointPlatform)('claimOwnership (Linux, Windows)', () => {
  it('decides ownership synchronously; a second claim is held, never an owner', async () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    await own(dir);
    const second = claimOwnership(dir);
    expect(second.owner).toBe(false);
    expect(await second.outcome).toEqual({ kind: 'held', key: ownershipKey(dir) });
  });

  it('keeps separate directories independent', async () => {
    mkdirSync(join(root, 'a'));
    mkdirSync(join(root, 'b'));
    await own(join(root, 'a'));
    await own(join(root, 'b'));
  });

  it('can be claimed again once released', async () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    const first = await own(dir);
    await first.release();
    owners.splice(owners.indexOf(first), 1);
    await own(dir);
  });

  it('reports an unidentifiable directory as an error, not as held', async () => {
    const claim = claimOwnership(join(root, 'missing'));
    expect(claim.owner).toBe(false);
    expect((await claim.outcome).kind).toBe('error');
  });

  it('does not report a deliberate release as a loss of ownership', async () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    const claim = claimOwnership(dir);
    const o = await claim.outcome;
    if (o.kind !== 'owner') throw new Error('expected owner');
    const reasons: string[] = [];
    o.onLost((r) => reasons.push(r));
    await o.release();
    expect(reasons).toEqual([]);
  });
});

describe.runIf(endpointPlatform)('activation channel', () => {
  it('queues a request that arrives before the owner is ready, and delivers it once', async () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    const o = await own(dir);
    // Two early requests: both accepted, coalesced into one delivery.
    expect(await requestActivation(dir)).toBe(true);
    expect(await requestActivation(dir)).toBe(true);
    let shown = 0;
    o.onActivate(() => shown++);
    expect(shown).toBe(1);
    // Once ready, each request is delivered.
    expect(await requestActivation(dir)).toBe(true);
    expect(shown).toBe(2);
  });

  it('accepts nothing but the fixed request, and bounds what it reads', async () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    const o = await own(dir);
    let shown = 0;
    o.onActivate(() => shown++);
    const endpoint = endpointFor(o.key);
    expect(await raw(endpoint, 'vermilian-quit/1\n')).toBe('');
    expect(await raw(endpoint, `${ACTIVATE_REQUEST}extra`)).toBe('');
    expect(await raw(endpoint, Buffer.alloc(64 * 1024, 0x61))).toBe('');
    expect(shown).toBe(0);
    expect(await raw(endpoint, ACTIVATE_REQUEST)).toBe(ACTIVATE_REPLY);
    expect(shown).toBe(1);
  });

  it(`closes a connection that sends nothing within ${SERVER_CONNECTION_MS} ms`, async () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    const o = await own(dir);
    const t0 = Date.now();
    const closed = await new Promise<number>((resolve) => {
      const s = net.connect(endpointFor(o.key));
      s.on('error', () => undefined);
      s.on('close', () => resolve(Date.now() - t0));
    });
    expect(closed).toBeGreaterThanOrEqual(SERVER_CONNECTION_MS - 100);
    expect(closed).toBeLessThan(SERVER_CONNECTION_MS + 2_000);
  });

  it('gives up at an absolute deadline when the owner answers slowly', async () => {
    // A stand-in owner that accepts and trickles a valid prefix of the reply,
    // so only an absolute deadline (not an idle timeout) ends the wait.
    const endpoint = endpointFor(`test-${process.pid}-${Date.now()}`);
    const trickle = net.createServer((s) => {
      s.on('error', () => undefined);
      const t = setInterval(() => s.write(''), 100);
      s.write('o');
      s.on('close', () => clearInterval(t));
    });
    await new Promise<void>((r) => trickle.listen(endpoint, r));
    try {
      const t0 = Date.now();
      expect(await requestActivationAt(endpoint, 800)).toBe(false);
      const took = Date.now() - t0;
      expect(took).toBeGreaterThanOrEqual(750);
      expect(took).toBeLessThan(2_000);
    } finally {
      await new Promise((r) => trickle.close(r));
    }
  });

  it('gives up at once when there is no owner', async () => {
    mkdirSync(join(root, 'Vermilian'));
    const t0 = Date.now();
    expect(await requestActivation(join(root, 'Vermilian'))).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});

describe('macOS activation endpoint safety', () => {
  const uid = process.getuid?.() ?? 0;

  it('uses only a private directory of this user', () => {
    const dir = join(root, 'tmp');
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    expect(safeSocketDir(dir, uid)).toBe(true);
    chmodSync(dir, 0o777);
    expect(safeSocketDir(dir, uid)).toBe(false);
    chmodSync(dir, 0o700);
    expect(safeSocketDir(dir, uid + 1)).toBe(false);
    expect(safeSocketDir(join(root, 'missing'), uid)).toBe(false);
  });

  it('accepts a free path', () => {
    expect(prepareSocketPath(join(root, 'free.sock'), uid)).toBe(true);
  });

  it('never deletes a regular file, a symbolic link or a directory', () => {
    const file = join(root, 'file.sock');
    writeFileSync(file, 'keep');
    const link = join(root, 'link.sock');
    symlinkSync(file, link);
    const dir = join(root, 'dir.sock');
    mkdirSync(dir);
    for (const p of [file, link, dir]) expect(prepareSocketPath(p, uid)).toBe(false);
    expect(existsSync(file) && lstatSync(link).isSymbolicLink() && existsSync(dir)).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('removes a leftover socket of this user, but not one of another user', () => {
    const sock = join(root, 'left.sock');
    // A socket file left behind by a process that was killed.
    const r = spawnSync(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sock)}, () => process.kill(process.pid, 'SIGKILL'))`]);
    expect(r.signal).toBe('SIGKILL');
    expect(lstatSync(sock).isSocket()).toBe(true);
    const otherUser = {
      lstatSync: ((p: string) => Object.assign(lstatSync(p), { uid: uid + 1 })) as typeof lstatSync,
      unlinkSync: () => {
        throw new Error('must not unlink');
      },
    };
    expect(prepareSocketPath(sock, uid, otherUser as never)).toBe(false);
    expect(existsSync(sock)).toBe(true);
    expect(prepareSocketPath(sock, uid)).toBe(true);
    expect(existsSync(sock)).toBe(false);
  });
});

describe.runIf(process.platform === 'darwin')('claimOwnership (macOS)', () => {
  it('holds the lock file and refuses a second claim', async () => {
    const dir = join(root, 'Vermilian');
    mkdirSync(dir);
    await own(dir);
    const second = claimOwnership(dir);
    expect(second.owner).toBe(false);
    expect((await second.outcome).kind).toBe('held');
  });
});
