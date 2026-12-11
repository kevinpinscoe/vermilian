// Vermilian-owned process ownership of an application data directory
// (VERM-174, ADR-0014 §10). PROTOTYPE under review: not wired into main.ts.
//
// Ownership is a kernel object that is exclusive by construction and that the
// operating system releases when the owning process ends, however it ends:
//
// - Linux: a listening Unix socket in the abstract namespace. bind() of an
//   abstract name is atomic and fails with EADDRINUSE while any socket holds
//   it; the name disappears when the last descriptor closes, which happens at
//   process exit (Node opens it close-on-exec, so no child keeps it).
// - macOS: flock-style exclusive lock (O_EXLOCK | O_NONBLOCK) on a lock file
//   in the data directory, taken atomically by open(2); EWOULDBLOCK while
//   held; released by the kernel when the descriptor closes (at exit). The
//   lock file is never removed, so there is never a second inode to lock.
// - Windows: a named pipe server. The first instance is created with
//   FILE_FLAG_FIRST_PIPE_INSTANCE (libuv), so a second creation fails while
//   it exists; the pipe disappears when the owning process ends.
//
// There is no stale-lock recovery: nothing here ever removes or breaks
// another process's ownership, and no decision is made from process IDs or
// time. Every platform not listed fails closed.
//
// The key is the identity of the canonical data directory (device and inode,
// or volume serial and file ID on Windows), so links, "..", case variants
// and bind mounts of one directory map to one owner.
//
// Window activation is separate: a second launch asks the owner to show its
// window over a local channel that accepts one fixed message and nothing else.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

/** The outcome of trying to own a data directory. */
export type Ownership =
  | { kind: 'owner'; key: string; onActivate(listener: () => void): void; release(): Promise<void> }
  | { kind: 'held'; key: string }
  | { kind: 'error'; message: string; code?: string };

export const ACTIVATE_REQUEST = 'vermilian-activate/1\n';
export const ACTIVATE_REPLY = 'ok\n';

function errCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null ? (err as { code?: string }).code : undefined;
}

/**
 * The identity key of an existing data directory. Throws when the directory
 * cannot be identified; the caller fails closed.
 */
export function ownershipKey(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  const canonical = fs.realpathSync.native(path.resolve(dataDir));
  const st = fs.statSync(canonical, { bigint: true });
  if (!st.isDirectory()) throw Object.assign(new Error(`not a directory: ${canonical}`), { code: 'ENOTDIR' });
  // A file system that reports no file ID falls back to the canonical path
  // (case-folded where the platform's file systems usually are).
  const identity =
    st.ino !== 0n ? `${st.dev}:${st.ino}` : platform === 'win32' || platform === 'darwin' ? canonical.toLowerCase() : canonical;
  const user = platform === 'win32' ? (process.env.USERNAME ?? '') : String(os.userInfo().uid);
  return createHash('sha256').update(`vermilian-owner/1\0${user}\0${identity}`).digest('hex').slice(0, 40);
}

/** The local endpoint for activation (and, on Linux and Windows, ownership). */
export function endpointFor(key: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'linux') return `\0vermilian-${key}`;
  if (platform === 'win32') return `\\\\.\\pipe\\vermilian-${key}`;
  // macOS: a socket file in the per-user temporary directory, only ever
  // created or replaced by the process that holds the ownership lock.
  return path.join(os.tmpdir(), `vermilian-${key.slice(0, 24)}.sock`);
}

export const LOCK_FILENAME = 'vermilian-owner.lock';

// macOS open(2) flags (sys/fcntl.h); Node passes flags to open(2) unchanged.
const DARWIN_O_EXLOCK = 0x20;
const DARWIN_O_NONBLOCK = 0x4;

function serveActivation(server: net.Server, listeners: Array<() => void>): void {
  server.on('connection', (socket) => {
    let got = '';
    socket.setTimeout(2_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      got += chunk.toString('utf8');
      if (got.length > ACTIVATE_REQUEST.length) {
        socket.destroy();
      } else if (got === ACTIVATE_REQUEST) {
        socket.end(ACTIVATE_REPLY);
        for (const l of listeners) {
          try {
            l();
          } catch {
            // A failing listener never affects ownership.
          }
        }
      }
    });
  });
}

function listen(server: net.Server, endpoint: string): Promise<'listening' | NodeJS.ErrnoException> {
  return new Promise((resolve) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      resolve(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve('listening');
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(endpoint);
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/**
 * Tries to own `dataDir` (which must exist). Never waits for an owner to go
 * away and never removes anything another process holds.
 */
export async function acquireOwnership(dataDir: string, platform: NodeJS.Platform = process.platform): Promise<Ownership> {
  let key: string;
  try {
    key = ownershipKey(dataDir, platform);
  } catch (err) {
    return { kind: 'error', message: `the data directory cannot be identified: ${String(err)}`, code: errCode(err) };
  }
  const listeners: Array<() => void> = [];

  if (platform === 'linux' || platform === 'win32') {
    const server = net.createServer();
    const r = await listen(server, endpointFor(key, platform));
    if (r !== 'listening') {
      // EADDRINUSE: another process owns it. Windows reports a pipe that
      // already exists as EADDRINUSE too (ERROR_ACCESS_DENIED / PIPE_BUSY).
      if (r.code === 'EADDRINUSE') return { kind: 'held', key };
      return { kind: 'error', message: `ownership could not be established: ${r.message}`, code: r.code };
    }
    server.unref();
    serveActivation(server, listeners);
    return { kind: 'owner', key, onActivate: (l) => void listeners.push(l), release: () => closeServer(server) };
  }

  if (platform === 'darwin') {
    let fd: number;
    try {
      // O_NOFOLLOW: a symbolic link at the lock path is refused (ELOOP), so
      // every contender locks the same inode in the data directory.
      const flags =
        fs.constants.O_RDONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | DARWIN_O_EXLOCK | DARWIN_O_NONBLOCK;
      fd = fs.openSync(path.join(fs.realpathSync.native(path.resolve(dataDir)), LOCK_FILENAME), flags, 0o600);
    } catch (err) {
      const code = errCode(err);
      if (code === 'EWOULDBLOCK' || code === 'EAGAIN') return { kind: 'held', key };
      return { kind: 'error', message: `ownership could not be established: ${String(err)}`, code };
    }
    // Anything but a regular file (a directory, a device) is not the lock file.
    if (!fs.fstatSync(fd).isFile()) {
      fs.closeSync(fd);
      return { kind: 'error', message: 'ownership could not be established: the lock path is not a regular file', code: 'EFTYPE' };
    }
    // Activation endpoint: replaced only by the lock holder, so a leftover
    // socket file from a crashed owner is removed safely.
    const endpoint = endpointFor(key, platform);
    const server = net.createServer();
    try {
      fs.rmSync(endpoint, { force: true });
    } catch {
      // Activation is best effort; ownership stands.
    }
    const r = await listen(server, endpoint);
    if (r === 'listening') {
      server.unref();
      serveActivation(server, listeners);
    }
    return {
      kind: 'owner',
      key,
      onActivate: (l) => void listeners.push(l),
      release: async () => {
        if (r === 'listening') await closeServer(server);
        fs.closeSync(fd);
      },
    };
  }

  return { kind: 'error', message: `ownership is not supported on ${platform}`, code: 'ENOTSUP' };
}

/**
 * Asks the owner of `dataDir` to show its window. Resolves true when the
 * owner acknowledged within `timeoutMs`; activation is best effort.
 */
export function requestActivation(dataDir: string, timeoutMs = 3_000, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  let endpoint: string;
  try {
    endpoint = endpointFor(ownershipKey(dataDir, platform), platform);
  } catch {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let reply = '';
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = net.connect(endpoint, () => socket.write(ACTIVATE_REQUEST));
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.on('error', () => finish(false));
    socket.on('data', (chunk) => {
      reply += chunk.toString('utf8');
      if (reply === ACTIVATE_REPLY) finish(true);
      else if (reply.length >= ACTIVATE_REPLY.length) finish(false);
    });
    socket.on('end', () => finish(reply === ACTIVATE_REPLY));
  });
}
