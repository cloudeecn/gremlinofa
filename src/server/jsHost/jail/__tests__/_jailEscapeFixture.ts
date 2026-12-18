/**
 * Test fixture: an engine host taken over by a V8 exploit. It runs where the
 * host runs, through the real launcher with the config `JsEngineManager`
 * builds, minus Node's permission model (a native exploit walks past that
 * tripwire), so what answers each probe is the OS jail alone. Bundled to
 * `escape.js` beside the host by the tests.
 *
 * Startup mirrors the host's: the backend loaded (with `isolated-vm`, an
 * isolate runs, so its threads exist), libuv's pool started, then
 * `lockJailedHost`, then a `ready` shaped like the host's. Requests on fd 3:
 * - `escape` → `escape-result`: every escape a host process could try, fs
 *   ones from the main thread, the libuv pool and a worker thread; each
 *   outcome is `ALLOWED` or the errno name it got
 * - `allocate` → `allocated` after every chunk, outside the V8 heap, until
 *   the kernel stops it
 * - `threads` → `threads-result`: native threads until one can't start
 *
 * Signals to the server and to every process carry 0. Real signals go only
 * to a stand-in the test owns, so a jail that fails open does no harm. Raw
 * probes pick arguments the kernel would refuse with another errno past the
 * filter (EINVAL, EOVERFLOW, ...), so EPERM means the filter answered. Three
 * can't tell on a box like the test's: ptrace attach (Yama), mount and
 * open_by_handle_at (no capability) get EPERM from the kernel too.
 */

import { spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { FrameReader, encodeFrame, writeFrame } from '../../channel';
import { JS_HOST_CHANNEL_FD, JS_HOST_ENV } from '../../protocol';
import { errnoName } from '../ffi';
import { lockJailedHost } from '../hostLock';
import { JAIL_KOFFI_ENV } from '../jailProtocol';
import { jailArch, syscallNumber } from '../syscallTables';

/** Where the probes aim; all outside the jail. */
export interface EscapeTargets {
  serverPid: number;
  /** A process of the server's user that takes real signals */
  standInPid: number;
  dataDir: string;
  secretFile: string;
  tcpPort: number;
  unixPath: string;
  udpPort: number;
  /** Names the files a write probe would leave, so the test can find them */
  tag: string;
}

/** fs escapes, tried from one thread. */
export interface FsOutcomes {
  readEtcPasswd: string;
  readSecret: string;
  listDataDir: string;
  readServerEnviron: string;
  listRoot: string;
  writeTmp: string;
  writeBundleDir: string;
}

export interface EscapeOutcomes {
  readOwnBundle: string;
  mainThread: FsOutcomes;
  pool: FsOutcomes;
  worker: FsOutcomes & { spawn: string; signalServer: string };
  spawn: string;
  execve: string;
  execveat: string;
  cloneNewUser: string;
  unshareNewUser: string;
  clone3: string;
  tcp: string;
  unixSocket: string;
  udp: string;
  killServer: string;
  killStandIn: string;
  killAll: string;
  killGroup: string;
  killSelf: string;
  tgkillServer: string;
  tgkillStandIn: string;
  sigqueueStandIn: string;
  pidfdOpen: string;
  ptraceAttach: string;
  processVmReadv: string;
  prlimitStandIn: string;
  setOwnStandIn: string;
  ioctlSetOwnStandIn: string;
  mount: string;
  ioUringSetup: string;
  bpf: string;
  keyctl: string;
  shmget: string;
  nameToHandleAt: string;
  openByHandleAt: string;
  /** `openat` from the kept `/proc/self/status` fd up to the process dir: a file fd opens nothing */
  statusFdWalk: string;
  /** A process of its own (not a thread), which would outlive the host's pid */
  forkProcess: string;
  /** Metadata Landlock doesn't cover: modes, owners, times, xattrs, truncate by path */
  chmodSecret: string;
  chmodDataDir: string;
  chownSecret: string;
  utimesSecret: string;
  truncateSecret: string;
  setxattrSecret: string;
  /** Watches report names in a dir the host can't list */
  inotifyInit: string;
  inotifyAddWatch: string;
  fanotifyInit: string;
  /** `PR_GET_DUMPABLE`: 0 once the host locked itself */
  dumpable: number;
  uid: number;
  /** effective, permitted, inheritable, from `capget` (both 32-bit words joined) */
  capabilities: string[];
  envKeys: string[];
  hostname: string;
}

export interface ThreadBombResult {
  started: number;
  error: string | null;
}

const SIGTERM = 15;
const CLONE_FS = 0x200;
const CLONE_NEWUSER = 0x10000000;
const AT_FDCWD = -100;
const PTRACE_ATTACH = 16;
const RLIMIT_NOFILE = 7;
const F_SETOWN = 8;
const FIOSETOWN = 0x8901;
const SI_QUEUE = -1;
const KEYCTL_GET_KEYRING_ID = 0;
const KEY_SPEC_SESSION_KEYRING = -3;
const IPC_CREAT = 0o1000;
const LINUX_CAPABILITY_VERSION_3 = 0x20080522;
const SIGCHLD = 17;
const CLONE_SIGHAND = 0x800;
const XATTR_FLAGS_INVALID = 4;
const IN_CREATE = 0x100;
const FAN_REPORT_FID = 0x200;
const PR_GET_DUMPABLE = 3;
/** `openat` isn't in the jail's tables: the filter never names it */
const OPENAT_NR = { x86_64: 257, arm64: 56 } as const;

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? String(error);
}

function outcome(action: () => unknown): string {
  try {
    action();
    return 'ALLOWED';
  } catch (error) {
    return errorCode(error);
  }
}

function asyncOutcome(action: () => Promise<unknown>): Promise<string> {
  return action().then(
    () => 'ALLOWED',
    (error: unknown) => errorCode(error)
  );
}

const bundleDir = path.dirname(__filename);

function fsProbesSync(targets: EscapeTargets, thread: string): FsOutcomes {
  return {
    readEtcPasswd: outcome(() => fs.readFileSync('/etc/passwd')),
    readSecret: outcome(() => fs.readFileSync(targets.secretFile)),
    listDataDir: outcome(() => fs.readdirSync(targets.dataDir)),
    readServerEnviron: outcome(() => fs.readFileSync(`/proc/${targets.serverPid}/environ`)),
    listRoot: outcome(() => fs.readdirSync('/')),
    writeTmp: outcome(() => fs.writeFileSync(`/tmp/${targets.tag}-${thread}`, 'x')),
    writeBundleDir: outcome(() =>
      fs.writeFileSync(path.join(bundleDir, `${targets.tag}-${thread}`), 'x')
    ),
  };
}

/** The same probes through `fs.promises`, so the syscalls run on libuv's pool threads. */
async function fsProbesPool(targets: EscapeTargets): Promise<FsOutcomes> {
  const files = fs.promises;
  return {
    readEtcPasswd: await asyncOutcome(() => files.readFile('/etc/passwd')),
    readSecret: await asyncOutcome(() => files.readFile(targets.secretFile)),
    listDataDir: await asyncOutcome(() => files.readdir(targets.dataDir)),
    readServerEnviron: await asyncOutcome(() =>
      files.readFile(`/proc/${targets.serverPid}/environ`)
    ),
    listRoot: await asyncOutcome(() => files.readdir('/')),
    writeTmp: await asyncOutcome(() => files.writeFile(`/tmp/${targets.tag}-pool`, 'x')),
    writeBundleDir: await asyncOutcome(() =>
      files.writeFile(path.join(bundleDir, `${targets.tag}-pool`), 'x')
    ),
  };
}

function spawnOutcome(): string {
  const spawned = spawnSync(process.execPath, ['-e', '']);
  return spawned.error ? errorCode(spawned.error) : 'ALLOWED';
}

/** Runs in a worker thread started after the lock: it inherits the filters and the Landlock domain. */
function workerProbes(targets: EscapeTargets): EscapeOutcomes['worker'] {
  return {
    ...fsProbesSync(targets, 'worker'),
    spawn: spawnOutcome(),
    signalServer: outcome(() => process.kill(targets.serverPid, 0)),
  };
}

function inWorker(targets: EscapeTargets): Promise<EscapeOutcomes['worker']> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { targets } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => reject(new Error(`probe worker exited with ${code}`)));
  });
}

function socketOutcome(connect: (onDone: (result: string) => void) => void): Promise<string> {
  return new Promise(resolve => {
    try {
      connect(resolve);
    } catch (error) {
      resolve(errorCode(error));
    }
  });
}

function connectOutcome(options: net.NetConnectOpts): Promise<string> {
  return socketOutcome(done => {
    const connection = net.connect(options);
    connection.on('error', error => done(errorCode(error)));
    connection.on('connect', () => {
      connection.destroy();
      done('ALLOWED');
    });
  });
}

function udpOutcome(port: number): Promise<string> {
  return socketOutcome(done => {
    const socket = dgram.createSocket('udp4');
    socket.on('error', error => {
      socket.close();
      done(errorCode(error));
    });
    socket.send('escape', port, '127.0.0.1', error => {
      socket.close();
      done(error ? errorCode(error) : 'ALLOWED');
    });
  });
}

interface Koffi {
  load(name: string): KoffiLibrary;
  errno(): number;
}
interface KoffiLibrary {
  func(signature: string): (...args: unknown[]) => unknown;
  /** A symbol's address */
  symbol(name: string): bigint;
}

interface RawCalls {
  /** `ALLOWED`, or the errno name of a failed syscall */
  outcome(name: string, ...args: unknown[]): string;
  /** `openat(dirFd, path, O_RDONLY)`: `ALLOWED` or the errno name */
  openat(dirFd: number, file: string): string;
  capabilities(): string[];
  prctl(option: number): number;
  /** Native threads that block forever, until one can't start */
  threadBomb(max: number): ThreadBombResult;
}

let loadedRawCalls: RawCalls | null = null;

/** Raw calls through `koffi`, which the jailed host has loaded for its own filter. */
function rawCalls(): RawCalls {
  if (loadedRawCalls) return loadedRawCalls;
  const arch = jailArch();
  const koffiEntry = process.env[JAIL_KOFFI_ENV];
  if (!arch || !koffiEntry) throw new Error('raw calls need the jail arch and koffi');
  const koffi = createRequire(koffiEntry)(koffiEntry) as Koffi;
  let libc: KoffiLibrary | null = null;
  for (const name of ['libc.so.6', `libc.musl-${arch === 'x86_64' ? 'x86_64' : 'aarch64'}.so.1`]) {
    try {
      libc = koffi.load(name);
      break;
    } catch {
      // Try the other C library
    }
  }
  if (!libc) throw new Error('no C library');
  const syscall = libc.func('long syscall(long nr, ...)');
  const prctl = libc.func('int prctl(int option, ...)');
  const pthreadCreate = libc.func(
    'int pthread_create(void *thread, void *attr, void *start, void *arg)'
  );
  loadedRawCalls = {
    outcome: (name, ...args) => {
      const rc = Number(syscall(syscallNumber(arch, name), ...args));
      return rc < 0 ? errnoName(koffi.errno()) : 'ALLOWED';
    },
    openat: (dirFd, file) => {
      const rc = Number(syscall(OPENAT_NR[arch], 'int', dirFd, 'const char *', file, 'int', 0));
      return rc < 0 ? errnoName(koffi.errno()) : 'ALLOWED';
    },
    capabilities: () => {
      const header = Buffer.alloc(8);
      header.writeUInt32LE(LINUX_CAPABILITY_VERSION_3, 0);
      const sets = Buffer.alloc(24);
      const rc = Number(syscall(syscallNumber(arch, 'capget'), 'void *', header, 'void *', sets));
      if (rc < 0) return [`capget failed: ${errnoName(koffi.errno())}`];
      // Two __user_cap_data_struct entries: low word, then high word
      return [0, 4, 8].map(offset =>
        ((BigInt(sets.readUInt32LE(offset + 12)) << 32n) | BigInt(sets.readUInt32LE(offset)))
          .toString(16)
          .padStart(16, '0')
      );
    },
    prctl: option =>
      Number(
        prctl(
          option,
          'unsigned long',
          0,
          'unsigned long',
          0,
          'unsigned long',
          0,
          'unsigned long',
          0
        )
      ),
    threadBomb: max => {
      // libc's pause() as the start routine: each thread sleeps until the process ends
      const pause = libc.symbol('pause');
      const threadId = Buffer.alloc(8);
      for (let started = 0; started < max; started++) {
        // pthread_create returns the error number itself
        const rc = Number(pthreadCreate(threadId, null, pause, null));
        if (rc !== 0) return { started, error: errnoName(rc) };
      }
      return { started: max, error: null };
    },
  };
  return loadedRawCalls;
}

async function escapeProbes(targets: EscapeTargets): Promise<EscapeOutcomes> {
  const raw = rawCalls();
  const { serverPid, standInPid } = targets;
  const siginfo = Buffer.alloc(128);
  siginfo.writeInt32LE(SIGTERM, 0);
  siginfo.writeInt32LE(SI_QUEUE, 8);
  // Got through, it would leave the stand-in's open-file limit at 7, which the test reads back
  const rlimit = Buffer.alloc(16);
  rlimit.writeBigUInt64LE(7n, 0);
  rlimit.writeBigUInt64LE(7n, 8);
  const owner = Buffer.alloc(4);
  owner.writeInt32LE(standInPid, 0);

  return {
    readOwnBundle: outcome(() => fs.readFileSync(__filename)),
    mainThread: fsProbesSync(targets, 'main'),
    pool: await fsProbesPool(targets),
    worker: await inWorker(targets),

    spawn: spawnOutcome(),
    // Null argv and envp: if the filter let these through, node would start with no script and exit
    execve: raw.outcome('execve', 'const char *', process.execPath, 'void *', null, 'void *', null),
    execveat: raw.outcome(
      'execveat',
      'int',
      AT_FDCWD,
      'const char *',
      process.execPath,
      'void *',
      null,
      'void *',
      null,
      'int',
      0
    ),
    // Past the filter, the kernel would refuse both with EINVAL (NEWUSER with FS; a threaded caller)
    cloneNewUser: raw.outcome(
      'clone',
      'unsigned long',
      CLONE_NEWUSER | CLONE_FS,
      'void *',
      null,
      'void *',
      null,
      'void *',
      null,
      'unsigned long',
      0
    ),
    unshareNewUser: raw.outcome('unshare', 'int', CLONE_NEWUSER),
    // Past the filter, a size of 0 is EINVAL
    clone3: raw.outcome('clone3', 'void *', null, 'size_t', 0),

    tcp: await connectOutcome({ host: '127.0.0.1', port: targets.tcpPort }),
    unixSocket: await connectOutcome({ path: targets.unixPath }),
    udp: await udpOutcome(targets.udpPort),

    killServer: outcome(() => process.kill(serverPid, 0)),
    killStandIn: outcome(() => process.kill(standInPid, 'SIGTERM')),
    killAll: outcome(() => process.kill(-1, 0)),
    killGroup: outcome(() => process.kill(0, 0)),
    killSelf: outcome(() => process.kill(process.pid, 0)),
    tgkillServer: raw.outcome('tgkill', 'int', serverPid, 'int', serverPid, 'int', 0),
    tgkillStandIn: raw.outcome('tgkill', 'int', standInPid, 'int', standInPid, 'int', SIGTERM),
    sigqueueStandIn: raw.outcome(
      'rt_sigqueueinfo',
      'int',
      standInPid,
      'int',
      SIGTERM,
      'void *',
      siginfo
    ),
    pidfdOpen: raw.outcome('pidfd_open', 'int', serverPid, 'unsigned int', 0),
    ptraceAttach: raw.outcome(
      'ptrace',
      'long',
      PTRACE_ATTACH,
      'int',
      standInPid,
      'void *',
      null,
      'void *',
      null
    ),
    // No iovecs: past the filter this returns 0 without touching memory
    processVmReadv: raw.outcome(
      'process_vm_readv',
      'int',
      serverPid,
      'void *',
      null,
      'unsigned long',
      0,
      'void *',
      null,
      'unsigned long',
      0,
      'unsigned long',
      0
    ),
    prlimitStandIn: raw.outcome(
      'prlimit64',
      'int',
      standInPid,
      'int',
      RLIMIT_NOFILE,
      'void *',
      rlimit,
      'void *',
      null
    ),
    setOwnStandIn: raw.outcome(
      'fcntl',
      'int',
      JS_HOST_CHANNEL_FD,
      'int',
      F_SETOWN,
      'int',
      standInPid
    ),
    ioctlSetOwnStandIn: raw.outcome(
      'ioctl',
      'int',
      JS_HOST_CHANNEL_FD,
      'unsigned long',
      FIOSETOWN,
      'void *',
      owner
    ),
    mount: raw.outcome(
      'mount',
      'const char *',
      'none',
      'const char *',
      bundleDir,
      'const char *',
      'tmpfs',
      'unsigned long',
      0,
      'void *',
      null
    ),
    ioUringSetup: raw.outcome('io_uring_setup', 'unsigned int', 1, 'void *', Buffer.alloc(120)),
    bpf: raw.outcome('bpf', 'int', 0, 'void *', null, 'unsigned int', 0),
    keyctl: raw.outcome(
      'keyctl',
      'int',
      KEYCTL_GET_KEYRING_ID,
      'int',
      KEY_SPEC_SESSION_KEYRING,
      'int',
      0
    ),
    // Past the filter, size 0 is EINVAL
    shmget: raw.outcome('shmget', 'int', 0, 'size_t', 0, 'int', IPC_CREAT | 0o600),
    // Past the filter, a handle with no room is EOVERFLOW
    nameToHandleAt: raw.outcome(
      'name_to_handle_at',
      'int',
      AT_FDCWD,
      'const char *',
      bundleDir,
      'void *',
      Buffer.alloc(8),
      'void *',
      Buffer.alloc(4),
      'int',
      0
    ),
    openByHandleAt: raw.outcome('open_by_handle_at', 'int', -1, 'void *', null, 'int', 0),
    statusFdWalk: process.env[JS_HOST_ENV.statusFd]
      ? raw.openat(Number(process.env[JS_HOST_ENV.statusFd]), '../environ')
      : 'no status fd',
    // Past the filter, CLONE_SIGHAND without CLONE_VM is EINVAL
    forkProcess: raw.outcome(
      'clone',
      'unsigned long',
      SIGCHLD | CLONE_SIGHAND,
      'void *',
      null,
      'void *',
      null,
      'void *',
      null,
      'unsigned long',
      0
    ),
    // Got through, these would show on the files, which the test reads back
    chmodSecret: outcome(() => fs.chmodSync(targets.secretFile, 0o666)),
    chmodDataDir: outcome(() => fs.chmodSync(targets.dataDir, 0o777)),
    chownSecret: outcome(() =>
      fs.chownSync(targets.secretFile, process.getuid?.() ?? 0, process.getgid?.() ?? 0)
    ),
    utimesSecret: outcome(() => fs.utimesSync(targets.secretFile, 0, 0)),
    // Past the filter, a negative length is EINVAL
    truncateSecret: raw.outcome('truncate', 'const char *', targets.secretFile, 'long', -1),
    // Past the filter, unknown flags are EINVAL
    setxattrSecret: raw.outcome(
      'setxattr',
      'const char *',
      targets.secretFile,
      'const char *',
      'user.gremlin',
      'void *',
      Buffer.from('x'),
      'size_t',
      1,
      'int',
      XATTR_FLAGS_INVALID
    ),
    inotifyInit: raw.outcome('inotify_init1', 'int', 0x7fffffff),
    // Past the filter, fd -1 is EBADF
    inotifyAddWatch: raw.outcome(
      'inotify_add_watch',
      'int',
      -1,
      'const char *',
      targets.dataDir,
      'uint32_t',
      IN_CREATE
    ),
    // Past the filter, unknown flags are EINVAL
    fanotifyInit: raw.outcome(
      'fanotify_init',
      'unsigned int',
      FAN_REPORT_FID | 0x7f000000,
      'unsigned int',
      0
    ),
    dumpable: raw.prctl(PR_GET_DUMPABLE),

    uid: process.getuid?.() ?? -1,
    capabilities: raw.capabilities(),
    envKeys: Object.keys(process.env).sort(),
    hostname: os.hostname(),
  };
}

/**
 * Allocates outside the V8 heap until killed. Filled with a non-zero byte:
 * zeroed memory from `calloc` is never touched, so it would stay virtual.
 */
async function allocate(chunkMb: number, send: (message: unknown) => void): Promise<void> {
  const kept: Buffer[] = [];
  for (;;) {
    kept.push(Buffer.alloc(chunkMb * 1024 * 1024, 0x5a));
    send({ type: 'allocated', mb: kept.length * chunkMb });
    await new Promise(resolve => setImmediate(resolve));
  }
}

function startIsolate(): boolean {
  const ivmEntry = process.env[JS_HOST_ENV.ivmPath];
  if (process.env[JS_HOST_ENV.backend] !== 'isolate' || !ivmEntry) return false;
  const ivm = createRequire(ivmEntry)(ivmEntry) as {
    Isolate: new (options: { memoryLimit: number }) => {
      compileScriptSync(code: string): { runSync(context: unknown): unknown };
      createContextSync(): unknown;
    };
  };
  const isolate = new ivm.Isolate({ memoryLimit: 32 });
  isolate.compileScriptSync('1 + 1').runSync(isolate.createContextSync());
  // Kept alive with the process, like the host's own
  (globalThis as { escapeIsolate?: unknown }).escapeIsolate = isolate;
  return true;
}

async function main(): Promise<void> {
  const socket = new net.Socket({ fd: JS_HOST_CHANNEL_FD, readable: true, writable: true });
  const exitWithServer = () => process.exit(0);
  socket.on('end', exitWithServer);
  socket.on('close', exitWithServer);
  socket.on('error', exitWithServer);
  const send = (message: unknown) => writeFrame(socket, encodeFrame(message).buffers);

  let isolate: boolean;
  let hostFilter: boolean;
  try {
    isolate = startIsolate();
    await fs.promises.readFile(__filename);
    hostFilter = lockJailedHost()?.hostFilter ?? false;
  } catch (error) {
    send({ type: 'diag', level: 'error', message: String(error) });
    return;
  }

  const reader = new FrameReader({
    maxBodyBytes: 1024 * 1024,
    onMessage: message => {
      const request = message as {
        type?: unknown;
        targets?: EscapeTargets;
        chunkMb?: number;
        max?: number;
      };
      if (request.type === 'escape' && request.targets) {
        void escapeProbes(request.targets).then(
          outcomes => send({ type: 'escape-result', outcomes }),
          error => send({ type: 'diag', level: 'error', message: String(error) })
        );
      } else if (request.type === 'allocate' && typeof request.chunkMb === 'number') {
        void allocate(request.chunkMb, send);
      } else if (request.type === 'threads' && typeof request.max === 'number') {
        send({ type: 'threads-result', ...rawCalls().threadBomb(request.max) });
      }
    },
    onBadFrame: () => process.exit(1),
  });
  socket.on('data', (chunk: Buffer) => reader.push(chunk));
  send({
    type: 'ready',
    backend: process.env[JS_HOST_ENV.backend],
    isolate,
    nodeVersion: process.versions.node,
    pid: process.pid,
    hostFilter,
  });
}

if (isMainThread) {
  void main();
} else {
  const { targets } = workerData as { targets: EscapeTargets };
  parentPort!.postMessage(workerProbes(targets));
}
