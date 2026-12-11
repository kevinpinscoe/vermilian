// Vermilian-owned process ownership of an application data directory
// (VERM-174, ADR-0014 §10).
//
// Ownership is a kernel object that is exclusive by construction and that the
// operating system releases when the owning process ends, however it ends:
//
// - Linux: a listening Unix socket in the abstract namespace. bind() of an
//   abstract name is atomic and fails with EADDRINUSE while any socket holds
//   it; the name disappears when the last descriptor closes, which happens at
//   process exit (libuv opens it close-on-exec, so no child keeps it).
// - macOS: flock-style exclusive lock (O_EXLOCK | O_NONBLOCK) on a lock file
//   in the data directory, taken atomically by open(2); EWOULDBLOCK while
//   held; released by the kernel when the descriptor closes (at exit). The
//   lock file is never removed or replaced, so there is never a second inode
//   to lock (see LOCK_FILENAME).
// - Windows: a named pipe server. libuv creates the first instance with
//   FILE_FLAG_FIRST_PIPE_INSTANCE, so a second creation fails (EADDRINUSE)
//   while it exists; the pipe disappears when the owning process ends.
//
// On Linux and Windows the bind happens synchronously inside listen(), so
// `server.listening` says at once whether this process owns the directory;
// the event that follows must agree, or the claim fails closed.
//
// There is no stale-lock recovery: nothing here ever removes or breaks
// another process's ownership, and no decision is made from process IDs,
// user names, environment variables or time. Every platform not listed fails
// closed.
//
// The key is the file-system identity of the canonical data directory (device
// and inode; volume serial number and file ID on Windows), so symbolic links,
// junctions, "..", case variants and bind mounts of one directory map to one
// owner, whichever user or environment the process runs with. A file system
// that reports no file identity fails closed; a path is never used instead.
//
// Window activation is separate: a second launch asks the owner to show its
// window over a local channel that accepts one fixed message and nothing else
// (no commands, no data, no credentials). The owner queues a request that
// arrives before it is ready and delivers it once, when it is.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

/** The owner's side of a claim. */
export interface Owner {
  kind: 'owner';
  key: string;
  /**
   * Sets the listener that shows the window. A request that arrived before
   * this is delivered now, once; repeated pending requests are coalesced.
   */
  onActivate(listener: () => void): void;
  /** Called if the ownership handle ever closes while the process still runs. */
  onLost(listener: (reason: string) => void): void;
  /** Whether a second launch can reach this owner (false only on macOS, when the endpoint is unusable). */
  activationAvailable(): boolean;
  /** Gives ownership up. For controlled tests only: production holds it until the process exits. */
  release(): Promise<void>;
}

/** The outcome of trying to own a data directory. */
export type Ownership =
  | Owner
  | { kind: 'held'; key: string }
  | { kind: 'error'; message: string; code?: string };

/**
 * A claim started synchronously. `owner` is known at once (the kernel object
 * is created or refused inside the call); `outcome` adds the details.
 */
export interface Claim {
  owner: boolean;
  outcome: Promise<Ownership>;
}

export const ACTIVATE_REQUEST = 'vermilian-activate/1\n';
export const ACTIVATE_REPLY = 'ok\n';
/** A connection that has not sent the request within this time is closed. */
export const SERVER_CONNECTION_MS = 2_000;
/** At most this many activation connections at once. */
export const SERVER_MAX_CONNECTIONS = 8;
/** The second launch's absolute deadline for the whole exchange. */
export const CLIENT_DEADLINE_MS = 3_000;

/**
 * The macOS ownership lock file, inside the data directory. It must never be
 * deleted, replaced or recreated while Vermilian may be running, and every
 * application-controlled recovery, restoration, migration, backup cleanup,
 * workspace import or state replacement must leave it (and the directory's
 * identity) in place.
 */
export const LOCK_FILENAME = 'vermilian-owner.lock';

function errCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null ? (err as { code?: string }).code : undefined;
}

/** The stat call ownershipKey uses; replaceable in tests. */
export type DirStat = (p: string) => fs.BigIntStats;

const statDir: DirStat = (p) => fs.statSync(p, { bigint: true });

/**
 * The identity key of an existing data directory: its device and file ID,
 * nothing else. Throws when the directory cannot be identified, including a
 * file system that reports no file ID; the caller fails closed.
 */
export function ownershipKey(dataDir: string, stat: DirStat = statDir): string {
  const canonical = fs.realpathSync.native(path.resolve(dataDir));
  const st = stat(canonical);
  if (!st.isDirectory()) throw Object.assign(new Error(`not a directory: ${canonical}`), { code: 'ENOTDIR' });
  if (st.ino === 0n) {
    throw Object.assign(new Error(`the file system reports no file identity for ${canonical}`), { code: 'ENOIDENTITY' });
  }
  return createHash('sha256').update(`vermilian-owner/2\0${st.dev}:${st.ino}`).digest('hex').slice(0, 40);
}

/** The local endpoint for activation (and, on Linux and Windows, ownership). */
export function endpointFor(key: string, platform: NodeJS.Platform = process.platform, tmp: string = os.tmpdir()): string {
  if (platform === 'linux') return `\0vermilian-${key}`;
  if (platform === 'win32') return `\\\\.\\pipe\\vermilian-${key}`;
  // macOS: a socket file in the per-user temporary directory, only ever
  // created or replaced by the process that holds the ownership lock.
  return path.join(tmp, `vermilian-${key.slice(0, 24)}.sock`);
}

// macOS open(2) flags (sys/fcntl.h); Node passes flags to open(2) unchanged.
const DARWIN_O_EXLOCK = 0x20;
const DARWIN_O_NONBLOCK = 0x4;

/** The activation queue: one pending request at most, delivered once. */
class Activations {
  private listener: (() => void) | undefined;
  private pending = false;

  set(listener: () => void): void {
    this.listener = listener;
    if (this.pending) {
      this.pending = false;
      this.deliver();
    }
  }

  /** Delivers now, or queues; either way the request is safely accepted. */
  request(): void {
    if (this.listener) this.deliver();
    else this.pending = true;
  }

  private deliver(): void {
    try {
      this.listener?.();
    } catch {
      // A failing listener never affects ownership.
    }
  }
}

/** Accepts exactly ACTIVATE_REQUEST per connection, within a bounded time and size. */
function serveActivation(server: net.Server, activations: Activations): void {
  server.maxConnections = SERVER_MAX_CONNECTIONS;
  server.on('connection', (socket) => {
    let got = '';
    const timer = setTimeout(() => socket.destroy(), SERVER_CONNECTION_MS);
    timer.unref();
    const done = () => clearTimeout(timer);
    socket.on('close', done);
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk: Buffer) => {
      if (got === ACTIVATE_REQUEST) return; // already answered; anything more is ignored
      got += chunk.toString('latin1');
      if (got === ACTIVATE_REQUEST) {
        activations.request();
        socket.end(ACTIVATE_REPLY);
      } else if (!ACTIVATE_REQUEST.startsWith(got)) {
        socket.destroy();
      }
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Watches the authoritative server: an unexpected close is a loss of ownership. */
function guard(server: net.Server, released: () => boolean, lost: Array<(reason: string) => void>): void {
  server.on('error', () => {
    // Accept errors (for example EMFILE) leave the server listening and the
    // ownership intact; only activation is affected.
  });
  server.on('close', () => {
    if (released()) return;
    for (const l of lost) {
      try {
        l('the ownership handle closed unexpectedly');
      } catch {
        // Reported once per listener.
      }
    }
  });
}

/** Linux and Windows: the listening endpoint is the ownership itself. */
function claimByEndpoint(key: string, platform: NodeJS.Platform): Claim {
  const activations = new Activations();
  const lost: Array<(reason: string) => void> = [];
  let released = false;
  const server = net.createServer();
  const outcome = new Promise<Ownership>((resolve) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      if (err.code === 'EADDRINUSE') resolve({ kind: 'held', key });
      else resolve({ kind: 'error', message: `ownership could not be established: ${err.message}`, code: err.code });
    };
    const onListening = () => {
      server.off('error', onError);
      if (!owner) {
        // The synchronous answer said no: never become an owner late.
        released = true;
        void closeServer(server);
        resolve({ kind: 'error', message: 'ownership could not be established: inconsistent listen result', code: 'EINCONSISTENT' });
        return;
      }
      guard(server, () => released, lost);
      serveActivation(server, activations);
      resolve({
        kind: 'owner',
        key,
        onActivate: (l) => activations.set(l),
        onLost: (l) => void lost.push(l),
        activationAvailable: () => true,
        release: () => {
          released = true;
          return closeServer(server);
        },
      });
    };
    server.once('error', onError);
    server.once('listening', onListening);
  });
  try {
    server.listen(endpointFor(key, platform));
  } catch (err) {
    return { owner: false, outcome: Promise.resolve({ kind: 'error', message: `ownership could not be established: ${String(err)}`, code: errCode(err) }) };
  }
  // The bind ran inside listen(): true only if this process created the endpoint.
  const owner = server.listening;
  // Electron's event loop runs regardless of libuv references.
  server.unref();
  return { owner, outcome };
}

/** The per-user directory macOS activation sockets live in, if it is safe to use. */
export function safeSocketDir(dir: string, uid: number, lstat: (p: string) => fs.Stats = fs.lstatSync): boolean {
  try {
    const st = lstat(dir);
    return st.isDirectory() && st.uid === uid && (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

/**
 * Prepares the macOS activation endpoint path. Called only by the lock holder,
 * so an existing socket of this user at that path is a leftover of an earlier
 * owner and is removed. Anything else there (a regular file, a symbolic link,
 * another user's socket, a directory) is left alone and activation is off.
 */
export function prepareSocketPath(endpoint: string, uid: number, f: Pick<typeof fs, 'lstatSync' | 'unlinkSync'> = fs): boolean {
  let st: fs.Stats;
  try {
    st = f.lstatSync(endpoint);
  } catch (err) {
    return errCode(err) === 'ENOENT';
  }
  if (!st.isSocket() || st.uid !== uid) return false;
  try {
    f.unlinkSync(endpoint);
    return true;
  } catch {
    return false;
  }
}

/** macOS: an exclusive lock on the lock file; activation over a socket beside it. */
function claimByLockFile(key: string, dataDir: string): Claim {
  let fd: number;
  try {
    // O_NOFOLLOW: a symbolic link at the lock path is refused (ELOOP), so
    // every contender locks the same inode in the data directory.
    const flags =
      fs.constants.O_RDONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | DARWIN_O_EXLOCK | DARWIN_O_NONBLOCK;
    fd = fs.openSync(path.join(fs.realpathSync.native(path.resolve(dataDir)), LOCK_FILENAME), flags, 0o600);
  } catch (err) {
    const code = errCode(err);
    if (code === 'EWOULDBLOCK' || code === 'EAGAIN') return { owner: false, outcome: Promise.resolve({ kind: 'held', key }) };
    return { owner: false, outcome: Promise.resolve({ kind: 'error', message: `ownership could not be established: ${String(err)}`, code }) };
  }
  // Anything but a regular file (a directory, a device) is not the lock file.
  if (!fs.fstatSync(fd).isFile()) {
    fs.closeSync(fd);
    return {
      owner: false,
      outcome: Promise.resolve({ kind: 'error', message: 'ownership could not be established: the lock path is not a regular file', code: 'EFTYPE' }),
    };
  }
  const activations = new Activations();
  const lost: Array<(reason: string) => void> = [];
  let released = false;
  let server: net.Server | undefined;
  const outcome = (async (): Promise<Ownership> => {
    // Activation is best effort: whatever happens here, ownership stands.
    const uid = process.getuid?.() ?? -1;
    const dir = os.tmpdir();
    const endpoint = endpointFor(key, 'darwin', dir);
    if (safeSocketDir(dir, uid) && prepareSocketPath(endpoint, uid)) {
      const s = net.createServer();
      const ok = await new Promise<boolean>((resolve) => {
        s.once('error', () => resolve(false));
        s.once('listening', () => resolve(true));
        s.listen(endpoint);
      });
      if (ok) {
        try {
          fs.chmodSync(endpoint, 0o600);
        } catch {
          // The directory is already private to this user.
        }
        s.on('error', () => undefined);
        s.unref();
        serveActivation(s, activations);
        server = s;
      }
    }
    return {
      kind: 'owner',
      key,
      onActivate: (l) => activations.set(l),
      // The lock is a descriptor this module never closes outside release().
      onLost: (l) => void lost.push(l),
      activationAvailable: () => server !== undefined,
      release: async () => {
        if (released) return;
        released = true;
        if (server) await closeServer(server);
        fs.closeSync(fd);
      },
    };
  })();
  return { owner: true, outcome };
}

/**
 * Starts to own `dataDir` (which must exist). Synchronous: `owner` is decided
 * before this returns. Never waits for an owner to go away and never removes
 * anything another process holds.
 */
export function claimOwnership(dataDir: string, platform: NodeJS.Platform = process.platform): Claim {
  let key: string;
  try {
    key = ownershipKey(dataDir);
  } catch (err) {
    return {
      owner: false,
      outcome: Promise.resolve({ kind: 'error', message: `the data directory cannot be identified: ${String(err)}`, code: errCode(err) }),
    };
  }
  if (platform === 'linux' || platform === 'win32') return claimByEndpoint(key, platform);
  if (platform === 'darwin') return claimByLockFile(key, dataDir);
  return { owner: false, outcome: Promise.resolve({ kind: 'error', message: `ownership is not supported on ${platform}`, code: 'ENOTSUP' }) };
}

/** Kept for the contention tests: the claim's outcome. */
export function acquireOwnership(dataDir: string, platform: NodeJS.Platform = process.platform): Promise<Ownership> {
  return claimOwnership(dataDir, platform).outcome;
}

/**
 * Asks the owner of `dataDir` to show its window. Resolves true when the owner
 * accepted the request (delivered or queued) within `deadlineMs`, measured from
 * this call to the reply, however slowly the owner answers.
 */
export function requestActivation(
  dataDir: string,
  deadlineMs = CLIENT_DEADLINE_MS,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  let endpoint: string;
  try {
    endpoint = endpointFor(ownershipKey(dataDir), platform);
  } catch {
    return Promise.resolve(false);
  }
  return requestActivationAt(endpoint, deadlineMs);
}

/** requestActivation against an explicit endpoint; exported for tests. */
export function requestActivationAt(endpoint: string, deadlineMs = CLIENT_DEADLINE_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let reply = '';
    let done = false;
    const socket = net.connect(endpoint, () => socket.write(ACTIVATE_REQUEST));
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      socket.destroy();
      resolve(ok);
    };
    const deadline = setTimeout(() => finish(false), deadlineMs);
    socket.on('error', () => finish(false));
    socket.on('data', (chunk: Buffer) => {
      reply += chunk.toString('latin1');
      if (reply === ACTIVATE_REPLY) finish(true);
      else if (!ACTIVATE_REPLY.startsWith(reply)) finish(false);
    });
    socket.on('close', () => finish(reply === ACTIVATE_REPLY));
  });
}
