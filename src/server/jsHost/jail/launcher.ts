/**
 * The `v8-jail` launcher: `node launcher.js`, started by the server (inside
 * `unshare` when the namespace layer is on) with its config as JSON in
 * `JAIL_CONFIG_ENV` and `koffi`'s entry in `JAIL_KOFFI_ENV`. Bundled to
 * `dist/server/jshost/launcher.js` (CommonJS, `koffi` external).
 *
 * It locks itself, then execs the engine host, so every thread the host
 * ever starts inherits the lock (Landlock and plain seccomp filters cover
 * the calling thread only): `oom_score_adj` 1000, the namespace root, every
 * capability dropped, `PR_SET_NO_NEW_PRIVS`, Landlock, the launcher's
 * seccomp filter (the deny set without the exec pair, `TSYNC`), the kept fds
 * cleared of close-on-exec and every other fd marked with it. It then writes one
 * `JailLauncherReport` frame on the channel (fd 3) and execs node with
 * `hostArgs` and `hostEnv` alone, so its own config never reaches the host.
 * The one addition: the host's own `/proc/self/status`, opened before the
 * jail closes `/proc`, kept across the exec and named in
 * `GREMLIN_JSHOST_STATUS_FD`.
 *
 * Strict by default: a layer the config enables and the launcher can't
 * apply ends it with a report saying why, and the host never starts. With
 * `probe` set it reports every layer and execs without the failed ones.
 * Seccomp and the capability drop are never optional. The launcher runs no
 * user code and has no `--permission` flag.
 */

import fs from 'node:fs';
import os from 'node:os';
import { buildSeccompFilter } from './seccompFilter';
import {
  CAP_DATA_BYTES,
  JailStepError,
  checkCall,
  errnoMessage,
  errnoName,
  failedStep,
  installSeccompFilter,
  loadJailFfi,
  type JailFfi,
} from './ffi';
import {
  JAIL_CONFIG_ENV,
  JAIL_KOFFI_ENV,
  JAIL_KOFFI_LOAD_FAILED,
  JAIL_LAUNCHER_REFUSED_EXIT,
  parseJailLaunchConfig,
  type JailArch,
  type JailLandlockResult,
  type JailLaunchConfig,
  type JailLauncherReport,
  type JailNamespaceConfig,
  type JailReadablePaths,
  type JailStepResult,
} from './jailProtocol';
import { applyLandlock, landlockAbi, type LandlockAbi } from './landlock';
import { buildRoot } from './nsRoot';
import { jailArch } from './syscallTables';
import { encodeFrame } from '../channel';
import { JS_HOST_CHANNEL_FD, JS_HOST_ENV } from '../protocol';

const PR_SET_NO_NEW_PRIVS = 38;
const PR_CAPBSET_READ = 23;
const PR_CAPBSET_DROP = 24;
const PR_CAP_AMBIENT = 47;
const PR_CAP_AMBIENT_CLEAR_ALL = 4;
const CAP_SETPCAP = 8;
/** Capability numbers fit in the two 32-bit words of a set */
const CAP_LIMIT = 64;
const F_GETFD = 1;
const F_SETFD = 2;
const FD_CLOEXEC = 1;
/** Highest fd the close-on-exec fallback walks when `close_range` is missing (Linux < 5.11) */
const FALLBACK_FD_LIMIT = 1024;

/** The launcher's actions, apart from the order and the strict / probe rules `runLaunchSteps` keeps. */
export interface LaunchSteps {
  /** Root, pivot and hostname; throws a `JailStepError` */
  namespaces(config: JailNamespaceConfig, paths: JailReadablePaths): void;
  /** Empties every capability set the launcher holds; throws a `JailStepError` */
  capabilities(): void;
  /** Throws a `JailStepError` */
  noNewPrivs(): void;
  landlockAbi(): LandlockAbi;
  landlock(paths: JailReadablePaths, abi: LandlockAbi): JailLandlockResult;
  /** Installs `filter` with `TSYNC`; throws a `JailStepError` */
  seccomp(filter: Buffer): void;
  /** Clears close-on-exec on `keepFds`, sets it on every other fd; throws a `JailStepError` */
  keepFds(keepFds: readonly number[]): void;
}

const SKIPPED: JailStepResult = { ok: false, skipped: true };

function attempt(action: () => void): JailStepResult {
  try {
    action();
    return { ok: true };
  } catch (error) {
    return failedStep(error);
  }
}

function describeFailure(layer: string, result: JailStepResult): string {
  if (result.ok || result.skipped) return `${layer} failed`;
  return `${layer} failed at ${result.step}${result.errno ? ` (${result.errno})` : ''}: ${result.message}`;
}

/**
 * Applies the layers `config` enables, in order, and says what happened.
 * `fatal` is set when the host must not be exec'd: an enabled layer failed
 * outside probe mode, or the capability drop, `PR_SET_NO_NEW_PRIVS` (seccomp
 * needs it), seccomp or the fd setup failed in any mode. Stops at the first
 * fatal failure, leaving later steps skipped.
 */
export function runLaunchSteps(
  config: JailLaunchConfig,
  steps: LaunchSteps,
  context: { pid: number; arch: JailArch }
): JailLauncherReport {
  const report: JailLauncherReport = {
    type: 'jail-report',
    pid: context.pid,
    arch: context.arch,
    namespaces: SKIPPED,
    capabilities: SKIPPED,
    noNewPrivs: SKIPPED,
    landlock: { abi: 0, applied: SKIPPED, fs: false, tcp: false, signals: false },
    seccomp: SKIPPED,
  };
  const refuse = (fatal: string): JailLauncherReport => ({ ...report, fatal });
  const paths: JailReadablePaths = {
    readDirs: config.readDirs,
    readFiles: config.readFiles,
    execFiles: config.execFiles,
  };

  if (config.namespaces) {
    const namespaces = config.namespaces;
    report.namespaces = attempt(() => steps.namespaces(namespaces, paths));
    if (!report.namespaces.ok && !config.probe) {
      return refuse(describeFailure('The namespace layer', report.namespaces));
    }
  }

  // Root in its user namespace, or a root server without one, would keep
  // every capability across the exec; PR_SET_NO_NEW_PRIVS doesn't drop them
  report.capabilities = attempt(() => steps.capabilities());
  if (!report.capabilities.ok) {
    return refuse(describeFailure('Dropping capabilities', report.capabilities));
  }

  report.noNewPrivs = attempt(() => steps.noNewPrivs());
  if (!report.noNewPrivs.ok) {
    return refuse(describeFailure('PR_SET_NO_NEW_PRIVS', report.noNewPrivs));
  }

  if (config.landlock) {
    const abi = steps.landlockAbi();
    report.landlock = steps.landlock(paths, abi);
    if (!report.landlock.applied.ok && !config.probe) {
      return refuse(describeFailure('Landlock', report.landlock.applied));
    }
  }

  report.seccomp = attempt(() => {
    if (config.arch !== context.arch) {
      throw new JailStepError(
        'arch',
        `the config's arch is ${config.arch}, but this machine runs ${context.arch}`
      );
    }
    steps.seccomp(buildSeccompFilter(config.arch, { denyExec: false, ownPid: context.pid }));
  });
  if (!report.seccomp.ok) return refuse(describeFailure('Seccomp', report.seccomp));

  const fds = attempt(() => steps.keepFds(config.keepFds));
  if (!fds.ok) return refuse(describeFailure('Keeping the channel fds', fds));
  return report;
}

/** Marks every fd but `keepFds` close-on-exec, one fd at a time. */
function markCloexecByLoop(ffi: JailFfi, keep: ReadonlySet<number>): void {
  for (let fd = 0; fd < FALLBACK_FD_LIMIT; fd++) {
    if (keep.has(fd)) continue;
    const flags = ffi.fcntl(fd, F_GETFD, 0);
    if (flags < 0 || flags & FD_CLOEXEC) continue;
    checkCall(ffi, ffi.fcntl(fd, F_SETFD, flags | FD_CLOEXEC), `mark fd ${fd} close-on-exec`);
  }
}

/**
 * Node marks its own stdio close-on-exec; without clearing that, the host
 * starts with no stdio and no channel, fails to reopen `/dev/null` in the
 * jail and aborts with no message. Any other fd the launcher inherited
 * without close-on-exec (a leak from up the chain) is closed at the exec.
 */
function keepOnlyFds(ffi: JailFfi, keepFds: readonly number[]): void {
  const keep = new Set(keepFds);
  for (const fd of keep) {
    checkCall(ffi, ffi.fcntl(fd, F_SETFD, 0), `clear close-on-exec on fd ${fd}`);
  }
  const sorted = [...keep].sort((a, b) => a - b);
  let first = 0;
  let rangesMarked = true;
  for (const fd of [...sorted, 0xffffffff]) {
    if (fd > first && ffi.closeRangeCloexec(first, fd - 1) < 0) {
      rangesMarked = false;
      break;
    }
    first = fd + 1;
  }
  if (!rangesMarked) markCloexecByLoop(ffi, keep);
}

/** The effective, permitted and inheritable sets, from `capget`. */
function capabilitySets(ffi: JailFfi): {
  effective: bigint;
  permitted: bigint;
  inheritable: bigint;
} {
  const data = Buffer.alloc(CAP_DATA_BYTES);
  checkCall(ffi, ffi.capget(data), 'capget');
  // Two entries of three words each: the low words, then the high ones
  const set = (offset: number) =>
    (BigInt(data.readUInt32LE(offset + 12)) << 32n) | BigInt(data.readUInt32LE(offset));
  return { effective: set(0), permitted: set(4), inheritable: set(8) };
}

/**
 * Empties the bounding, ambient, effective, permitted and inheritable sets.
 * The bounding set takes `CAP_SETPCAP` to change, so a launcher without it
 * keeps that one; after `capset` to zero plus `PR_SET_NO_NEW_PRIVS` no exec
 * gives a capability back anyway (not uid 0's, not a binary's file
 * capabilities). The kernel's last capability is where `PR_CAPBSET_READ`
 * answers `EINVAL`, so the jail needs no `/proc` for it.
 */
export function dropCapabilities(ffi: JailFfi): void {
  if (capabilitySets(ffi).effective & (1n << BigInt(CAP_SETPCAP))) {
    for (let cap = 0; cap < CAP_LIMIT; cap++) {
      const inSet = ffi.prctl(PR_CAPBSET_READ, cap);
      if (inSet < 0 && ffi.errno() === os.constants.errno.EINVAL) break;
      checkCall(ffi, inSet, `read capability ${cap} of the bounding set`);
      if (inSet === 1) {
        checkCall(
          ffi,
          ffi.prctl(PR_CAPBSET_DROP, cap),
          `drop capability ${cap} from the bounding set`
        );
      }
    }
  }
  checkCall(
    ffi,
    ffi.prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL),
    'clear the ambient capabilities'
  );
  checkCall(ffi, ffi.capsetEmpty(), 'capset');
  const left = capabilitySets(ffi);
  if (left.effective !== 0n || left.permitted !== 0n || left.inheritable !== 0n) {
    throw new JailStepError(
      'capset',
      `capabilities left after capset: effective ${left.effective.toString(16)}, permitted ${left.permitted.toString(16)}, inheritable ${left.inheritable.toString(16)}`
    );
  }
}

export function realLaunchSteps(ffi: JailFfi): LaunchSteps {
  return {
    namespaces: (config, paths) => buildRoot(ffi, config, paths),
    capabilities: () => dropCapabilities(ffi),
    noNewPrivs() {
      checkCall(ffi, ffi.prctl(PR_SET_NO_NEW_PRIVS, 1), 'prctl(PR_SET_NO_NEW_PRIVS)');
    },
    landlockAbi: () => landlockAbi(ffi),
    landlock: (paths, abi) => applyLandlock(ffi, paths, abi),
    seccomp: filter => installSeccompFilter(ffi, filter),
    keepFds: keepFds => keepOnlyFds(ffi, keepFds),
  };
}

/** Writes one frame on the channel before the exec replaces this process. */
function writeChannelFrame(message: unknown): void {
  const { buffers } = encodeFrame(message);
  const bytes = Buffer.concat(buffers);
  let written = 0;
  while (written < bytes.length) {
    try {
      written += fs.writeSync(JS_HOST_CHANNEL_FD, bytes, written);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
    }
  }
}

/**
 * `/proc/self/status`, opened while `/proc` is still there and kept open
 * across the exec: the jailed host reads its resident memory from it for
 * its memory budget, and can't open `/proc` itself (no `/proc` in the
 * namespace root, none in Landlock's readable set). The fd names the host's
 * own process only; a regular file fd opens nothing else.
 */
function openOwnStatus(): number | null {
  try {
    return fs.openSync('/proc/self/status', 'r');
  } catch (error) {
    console.debug('[jailLauncher] /proc/self/status not opened:', (error as Error).message);
    return null;
  }
}

/** The OOM killer takes the host before the server; written while `/proc` is still there. */
function raiseOomScore(): void {
  try {
    fs.writeFileSync('/proc/self/oom_score_adj', '1000');
  } catch (error) {
    console.debug('[jailLauncher] oom_score_adj not set:', (error as Error).message);
  }
}

function main(): void {
  const arch = jailArch();
  if (!arch) {
    console.error(`[jailLauncher] no syscall table for ${process.arch}`);
    process.exit(JAIL_LAUNCHER_REFUSED_EXIT);
  }
  const refuse = (fatal: string, partial?: JailLauncherReport): never => {
    writeChannelFrame({
      type: 'jail-report',
      pid: process.pid,
      arch,
      namespaces: SKIPPED,
      capabilities: SKIPPED,
      noNewPrivs: SKIPPED,
      landlock: { abi: 0, applied: SKIPPED, fs: false, tcp: false, signals: false },
      seccomp: SKIPPED,
      ...partial,
      fatal,
    } satisfies JailLauncherReport);
    process.exit(JAIL_LAUNCHER_REFUSED_EXIT);
  };

  let config: JailLaunchConfig;
  try {
    config = parseJailLaunchConfig(process.env[JAIL_CONFIG_ENV] ?? '');
  } catch (error) {
    return refuse((error as Error).message);
  }
  let ffi: JailFfi;
  try {
    ffi = loadJailFfi(process.env[JAIL_KOFFI_ENV] ?? '', arch);
  } catch (error) {
    return refuse(`${JAIL_KOFFI_LOAD_FAILED}${(error as Error).message}`);
  }

  raiseOomScore();
  const statusFd = openOwnStatus();
  const keepFds = statusFd === null ? config.keepFds : [...config.keepFds, statusFd];
  const report = runLaunchSteps({ ...config, keepFds }, realLaunchSteps(ffi), {
    pid: process.pid,
    arch,
  });
  if (report.fatal) return refuse(report.fatal, report);
  writeChannelFrame(report);

  const hostEnv =
    statusFd === null
      ? config.hostEnv
      : { ...config.hostEnv, [JS_HOST_ENV.statusFd]: String(statusFd) };
  const env = Object.entries(hostEnv).map(([key, value]) => `${key}=${value}`);
  ffi.execve(config.nodePath, [config.nodePath, ...config.hostArgs], env);
  const errno = ffi.errno();
  const reason = `execve ${config.nodePath} failed: ${errnoName(errno)} (${errnoMessage(errno)})`;
  writeChannelFrame({ type: 'diag', level: 'error', message: reason });
  process.exit(JAIL_LAUNCHER_REFUSED_EXIT);
}

// Runs as the bundle's entry; a test importing the module gets the functions only
if (typeof require !== 'undefined' && require.main === module) main();
