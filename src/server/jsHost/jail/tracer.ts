/**
 * The `v8-jail` startup tracer, bundled to `jshost/tracer.js` (CommonJS,
 * `koffi` and `isolated-vm` external). The server runs it as `node
 * tracer.js` with its config in `JAIL_TRACE_CONFIG_ENV`; it runs that node
 * outside any jail under a seccomp user-notification filter and prints one
 * JSON line on stdout (`parseJailTraceOutput` reads it): every path the
 * node opened, stat'ed, exec'd or read a link of, or why it couldn't trace.
 *
 * Two roles in this file, picked by `JAIL_TRACE_TARGET_ENV`:
 *
 * - The supervisor (default) starts this file again as the shim, takes the
 *   filter's listener out of it with `pidfd_getfd`, then answers every
 *   notification with CONTINUE after reading the path argument from
 *   `/proc/<pid>/mem`. It needs Linux 5.6 and ptrace access to its own
 *   child (Yama `ptrace_scope` 0 or 1).
 * - The shim installs the filter on its main thread only: no `TSYNC`, since
 *   `execve` leaves only the calling thread, and every thread the traced
 *   node starts inherits it. It hands the listener's fd number over on fd 3,
 *   waits for `go`, and execs the traced node with only the config's env,
 *   keeping stdio across the exec (Node marks it close-on-exec), so the
 *   traced node's stderr reaches the server through the supervisor's.
 *
 * It watches and confines nothing: the traced node is the server's own,
 * running `TRACE_SCRIPT`, never user code. The pure parts live in
 * `pathTrace.ts`, where tests reach them without `koffi`.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { Duplex } from 'node:stream';
import { errnoMessage, errnoName, loadJailFfi, type JailFfi } from './ffi';
import type { JailArch } from './jailProtocol';
import {
  JAIL_TRACE_CONFIG_ENV,
  JAIL_TRACE_TARGET_ENV,
  MAX_TRACED_PATHS,
  PATH_MAX,
  SECCOMP_FILTER_FLAG_NEW_LISTENER,
  SECCOMP_IOCTL,
  SECCOMP_NOTIF_RESP_SIZE,
  SECCOMP_NOTIF_SIZE,
  decodeSeccompNotification,
  encodeContinue,
  formatShimError,
  isGoneStat,
  joinTracedPath,
  parseJailTraceConfig,
  parseShimLine,
  relativeBaseLink,
  traceFailureReason,
  traceOutcome,
  type JailTraceConfig,
  type JailTraceResult,
  type TracedPath,
} from './pathTrace';
import { buildTraceFilter, tracedSyscalls } from './seccompFilter';
import { syscallNumber } from './syscallTables';

/** The pipe between the two roles, in the shim */
const CHANNEL_FD = 3;
const PR_SET_NO_NEW_PRIVS = 38;
const F_SETFD = 2;
const FD_CLOEXEC = 1;
const POLLIN = 0x1;
const POLLERR = 0x8;
const POLLHUP = 0x10;
const POLLNVAL = 0x20;
const EINTR = 4;
/** How often the loop looks whether the traced node is gone, when no call arrives */
const POLL_TIMEOUT_MS = 100;
/** Reads of a path argument stop at these boundaries, so an unmapped next page can't fail a read */
const READ_CHUNK = 4096n;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A failure that means tracing can't work here: reported as unavailable. */
class TraceUnavailable extends Error {}

// ---------------------------------------------------------------------------
// Shim
// ---------------------------------------------------------------------------

/** Blocks until the supervisor writes `go`; false when it went away first. */
function waitForGo(): boolean {
  const buffer = Buffer.alloc(64);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let seen = '';
  for (;;) {
    let count: number;
    try {
      count = fs.readSync(CHANNEL_FD, buffer, 0, buffer.length, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') return false;
      Atomics.wait(sleeper, 0, 0, 5);
      continue;
    }
    if (count === 0) return false;
    seen += buffer.toString('utf8', 0, count);
    if (seen.includes('go\n')) return true;
  }
}

function runShim(): void {
  const say = (line: string) => fs.writeSync(CHANNEL_FD, `${line}\n`);
  let config: JailTraceConfig;
  let ffi: JailFfi;
  try {
    config = parseJailTraceConfig(process.env[JAIL_TRACE_CONFIG_ENV] ?? '');
  } catch (error) {
    say(formatShimError(null, 'config', messageOf(error)));
    process.exit(1);
  }
  try {
    ffi = loadJailFfi(config.koffiEntry, config.arch);
  } catch (error) {
    say(formatShimError(null, 'koffi', messageOf(error)));
    process.exit(1);
  }
  const failed = (step: string): never => {
    const errno = ffi.errno();
    say(formatShimError(errnoName(errno), step, errnoMessage(errno)));
    process.exit(1);
  };
  if (ffi.prctl(PR_SET_NO_NEW_PRIVS, 1) !== 0) failed('prctl');
  // From here on this thread's path calls wait for the supervisor, which
  // only listens once it has the listener: write and read aren't traced
  const listener = ffi.seccompSetFilter(
    SECCOMP_FILTER_FLAG_NEW_LISTENER,
    buildTraceFilter(config.arch)
  );
  if (listener < 0) failed('seccomp');
  say(`fd ${listener}`);
  if (!waitForGo()) process.exit(1);
  // Node marks its stdio close-on-exec: left so, the traced node would start
  // on /dev/null and its stderr (why it failed) would never reach the server
  for (const fd of [0, 1, 2]) ffi.fcntl(fd, F_SETFD, 0);
  ffi.fcntl(CHANNEL_FD, F_SETFD, FD_CLOEXEC);
  ffi.fcntl(listener, F_SETFD, FD_CLOEXEC);
  ffi.execve(
    config.nodePath,
    [config.nodePath, ...config.nodeArgs],
    Object.entries(config.env).map(([key, value]) => `${key}=${value}`)
  );
  failed('execve');
}

// ---------------------------------------------------------------------------
// Supervisor
// ---------------------------------------------------------------------------

interface KoffiFunction {
  (...args: unknown[]): unknown;
}
interface KoffiModule {
  load(path: string): { func(signature: string): KoffiFunction };
  struct(name: string, members: Record<string, string>): unknown;
  errno(): number;
}

interface PollFd {
  fd: number;
  events: number;
  revents: number;
}

/** The calls only the supervisor makes. Each returns the libc return value. */
interface TraceCalls {
  pidfdOpen(pid: number): number;
  pidfdGetfd(pidfd: number, targetFd: number): number;
  ioctl(fd: number, request: number, buffer: Buffer): number;
  poll(pollFd: PollFd, timeoutMs: number): number;
  errno(): number;
}

const LIBC_NAMES: Record<JailArch, readonly string[]> = {
  x86_64: ['libc.so.6', 'libc.musl-x86_64.so.1'],
  arm64: ['libc.so.6', 'libc.musl-aarch64.so.1'],
};

function bindTraceCalls(koffiEntry: string, arch: JailArch): TraceCalls {
  const koffi = createRequire(koffiEntry)(koffiEntry) as KoffiModule;
  let libc: ReturnType<KoffiModule['load']> | null = null;
  const failures: string[] = [];
  for (const name of LIBC_NAMES[arch]) {
    try {
      libc = koffi.load(name);
      break;
    } catch (error) {
      failures.push(`${name}: ${messageOf(error)}`);
    }
  }
  if (!libc) throw new Error(`No C library found (${failures.join('; ')})`);
  koffi.struct('gremlin_trace_pollfd', { fd: 'int', events: 'short', revents: 'short' });
  const syscall = libc.func('long syscall(long nr, ...)');
  const ioctl = libc.func('int ioctl(int fd, unsigned long request, void *arg)');
  const poll = libc.func(
    'int poll(_Inout_ gremlin_trace_pollfd *fds, unsigned long nfds, int timeout)'
  );
  return {
    pidfdOpen: pid =>
      Number(syscall(syscallNumber(arch, 'pidfd_open'), 'int', pid, 'unsigned int', 0)),
    pidfdGetfd: (pidfd, targetFd) =>
      Number(
        syscall(
          syscallNumber(arch, 'pidfd_getfd'),
          'int',
          pidfd,
          'int',
          targetFd,
          'unsigned int',
          0
        )
      ),
    ioctl: (fd, request, buffer) => Number(ioctl(fd, request, buffer)),
    poll: (pollFd, timeoutMs) => Number(poll(pollFd, 1, timeoutMs)),
    errno: () => koffi.errno(),
  };
}

/**
 * A NUL-terminated string at `address` in `pid`'s memory, read through
 * `/proc/<pid>/mem` opened afresh (an exec swaps the memory it shows), or
 * null when it can't be read. Throws `TraceUnavailable` when ptrace access
 * is denied.
 */
function readCallerString(pid: number, address: bigint): string | null {
  if (address === 0n) return null;
  let fd: number;
  try {
    fd = fs.openSync(`/proc/${pid}/mem`, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? null;
    if (code === 'EACCES' || code === 'EPERM') {
      throw new TraceUnavailable(traceFailureReason('reading the caller', code));
    }
    return null;
  }
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    let at = address;
    while (total < PATH_MAX) {
      const toBoundary = Number((at / READ_CHUNK + 1n) * READ_CHUNK - at);
      const want = Math.min(toBoundary, PATH_MAX - total);
      const chunk = Buffer.alloc(want);
      let count: number;
      try {
        count = fs.readSync(fd, chunk, 0, want, at);
      } catch {
        return null;
      }
      if (count <= 0) return null;
      const end = chunk.indexOf(0);
      if (end !== -1 && end < count) {
        chunks.push(chunk.subarray(0, end));
        return Buffer.concat(chunks).toString('utf8');
      }
      chunks.push(chunk.subarray(0, count));
      total += count;
      at += BigInt(count);
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** SIGKILL to one process; never to a pid that names a group or every process (≤ 0). */
function killQuietly(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Gone already
  }
}

function targetGone(pid: number): boolean {
  try {
    return isGoneStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return true;
  }
}

interface TraceState {
  config: JailTraceConfig;
  calls: TraceCalls;
  syscalls: ReturnType<typeof tracedSyscalls>;
  childPid: number;
  deadline: number;
  seen: Map<string, Set<string>>;
  timedOut: boolean;
  /** Set when tracing turned out impossible here */
  unavailable: string | null;
}

function record(state: TraceState, notification: ReturnType<typeof decodeSeccompNotification>) {
  const syscall = state.syscalls.get(notification.nr);
  if (!syscall) return;
  let tracedPath = readCallerString(notification.pid, notification.args[syscall.pathArg]);
  if (!tracedPath) return;
  if (!tracedPath.startsWith('/')) {
    const link = relativeBaseLink(notification.pid, syscall.pathArg, notification.args[0]);
    if (link === null) return;
    try {
      tracedPath = joinTracedPath(fs.readlinkSync(link), tracedPath);
    } catch {
      return;
    }
  }
  const calls = state.seen.get(tracedPath);
  if (calls) calls.add(syscall.name);
  else if (state.seen.size < MAX_TRACED_PATHS) state.seen.set(tracedPath, new Set([syscall.name]));
}

/**
 * Answers notifications until the traced node is gone, the listener hangs
 * up, or the deadline passes (then it kills the node). Synchronous: the
 * node waits in every traced call until it's answered, so nothing else
 * should run meanwhile.
 */
function traceLoop(state: TraceState, listener: number): void {
  const notification = Buffer.alloc(SECCOMP_NOTIF_SIZE);
  const response = Buffer.alloc(SECCOMP_NOTIF_RESP_SIZE);
  for (;;) {
    if (Date.now() >= state.deadline) {
      state.timedOut = true;
      killQuietly(state.childPid);
      return;
    }
    const pollFd: PollFd = { fd: listener, events: POLLIN, revents: 0 };
    const ready = state.calls.poll(pollFd, POLL_TIMEOUT_MS);
    if (ready < 0) {
      const errno = state.calls.errno();
      if (errno === EINTR) continue;
      state.unavailable = traceFailureReason('poll', errnoName(errno));
      killQuietly(state.childPid);
      return;
    }
    if (ready === 0 || (pollFd.revents & POLLIN) === 0) {
      if (pollFd.revents & (POLLHUP | POLLERR | POLLNVAL)) return;
      if (targetGone(state.childPid)) return;
      continue;
    }
    notification.fill(0);
    // ENOENT: the caller died between poll and here
    if (state.calls.ioctl(listener, SECCOMP_IOCTL.NOTIF_RECV, notification) < 0) continue;
    const decoded = decodeSeccompNotification(notification);
    try {
      record(state, decoded);
    } catch (error) {
      if (!(error instanceof TraceUnavailable)) throw error;
      state.unavailable = error.message;
    }
    state.calls.ioctl(listener, SECCOMP_IOCTL.NOTIF_SEND, encodeContinue(response, decoded.id));
    if (state.unavailable !== null) {
      killQuietly(state.childPid);
      return;
    }
  }
}

let finished = false;
/** The shim or the traced node while it may still run */
let livePid: number | null = null;

/** Prints the one result line and exits, taking the traced node down if it still runs. */
function finish(result: JailTraceResult): void {
  if (finished) return;
  finished = true;
  if (livePid !== null) killQuietly(livePid);
  fs.writeSync(1, `${JSON.stringify(result)}\n`);
  process.exit(0);
}

function unavailable(reason: string): JailTraceResult {
  return { ok: false, unavailable: true, reason };
}

function runSupervisor(): void {
  const configText = process.env[JAIL_TRACE_CONFIG_ENV] ?? '';
  let config: JailTraceConfig;
  let calls: TraceCalls;
  try {
    config = parseJailTraceConfig(configText);
  } catch (error) {
    finish(unavailable(messageOf(error)));
    return;
  }
  try {
    calls = bindTraceCalls(config.koffiEntry, config.arch);
  } catch (error) {
    finish(unavailable(traceFailureReason('koffi', null, messageOf(error))));
    return;
  }

  const child = spawn(process.execPath, [__filename], {
    cwd: '/',
    env: { [JAIL_TRACE_CONFIG_ENV]: configText, [JAIL_TRACE_TARGET_ENV]: '1' },
    stdio: ['ignore', 'ignore', 'inherit', 'pipe'],
  });
  livePid = child.pid ?? null;
  const channel = child.stdio[3] as Duplex;
  const state: TraceState = {
    config,
    calls,
    syscalls: tracedSyscalls(config.arch),
    childPid: child.pid ?? -1,
    deadline: Date.now() + config.timeoutMs,
    seen: new Map(),
    timedOut: false,
    unavailable: null,
  };
  let traced = false;
  let shimFailure: string | null = null;
  let execFailure: string | null = null;

  const stopChild = () => {
    if (child.exitCode === null && child.signalCode === null) killQuietly(state.childPid);
  };
  const startupTimer = setTimeout(() => {
    state.timedOut = true;
    stopChild();
  }, config.timeoutMs);

  const startTracing = (targetFd: number) => {
    const pidfd = calls.pidfdOpen(state.childPid);
    if (pidfd < 0) {
      shimFailure = traceFailureReason('pidfd_open', errnoName(calls.errno()));
      stopChild();
      return;
    }
    const listener = calls.pidfdGetfd(pidfd, targetFd);
    const getfdErrno = listener < 0 ? calls.errno() : 0;
    fs.closeSync(pidfd);
    if (listener < 0) {
      shimFailure = traceFailureReason('pidfd_getfd', errnoName(getfdErrno));
      stopChild();
      return;
    }
    traced = true;
    // The loop checks the deadline itself, and a timer can't fire while it runs
    clearTimeout(startupTimer);
    channel.write('go\n', () => {
      try {
        traceLoop(state, listener);
      } finally {
        fs.closeSync(listener);
      }
    });
  };

  let pending = '';
  channel.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n')) {
      const line = parseShimLine(pending.slice(0, end));
      pending = pending.slice(end + 1);
      if (line.kind === 'fd' && !traced && shimFailure === null) {
        startTracing(line.fd);
      } else if (line.kind === 'err' && line.step === 'execve') {
        execFailure = `${line.message} (${line.errno ?? 'no errno'})`;
      } else if (line.kind === 'err') {
        shimFailure = traceFailureReason(line.step, line.errno, line.message);
      } else if (line.kind === 'other') {
        shimFailure = `the trace shim said something unexpected: ${line.text.slice(0, 200)}`;
        stopChild();
      }
    }
  });
  channel.on('error', () => {});

  child.on('error', error => {
    finish(unavailable(`the trace shim didn't start: ${error.message}`));
  });
  child.on('close', (code, signal) => {
    livePid = null;
    clearTimeout(startupTimer);
    if (state.unavailable !== null) return finish(unavailable(state.unavailable));
    if (shimFailure !== null) return finish(unavailable(shimFailure));
    if (!traced && !state.timedOut) {
      return finish(
        unavailable(`the trace shim exited before it was ready (${signal ?? `exit code ${code}`})`)
      );
    }
    const paths: TracedPath[] = [...state.seen].map(([tracedPath, names]) => ({
      path: tracedPath,
      calls: [...names],
    }));
    finish(
      traceOutcome({
        paths,
        exitCode: code,
        signal,
        timeoutMs: config.timeoutMs,
        timedOut: state.timedOut,
        execFailure,
        nodePath: config.nodePath,
      })
    );
  });
}

function main(): void {
  if (process.env[JAIL_TRACE_TARGET_ENV] === '1') {
    runShim();
    return;
  }
  process.on('uncaughtException', error => {
    finish(unavailable(`the tracer failed: ${messageOf(error)}`));
  });
  runSupervisor();
}

main();
