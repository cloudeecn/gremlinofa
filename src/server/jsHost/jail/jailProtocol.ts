/**
 * Contract between the server, the jail launcher and the engine host for
 * `v8-jail`.
 *
 * Launch chain: server → [`systemd-run --user --scope`] → [`unshare …
 * --fork`] → `node launcher.js` → `execve` node `host.js`. The server builds
 * a `JailLaunchConfig`, passes it to the launcher as JSON in
 * `JAIL_CONFIG_ENV`, and the launcher applies the layers it names, sends one
 * `JailLauncherReport` frame on the channel (fd 3, `channel.ts` framing) and
 * execs the host with `hostEnv` only. A layer the config enables and the
 * launcher can't apply ends the launcher with a report saying why, unless
 * `probe` is set, in which case it reports the failure and goes on without
 * that layer. Seccomp is never optional: without it the launcher never execs.
 *
 * The server then checks what Linux shows from outside (`/proc/<pid>`) and
 * trusts the launcher's report only for what `/proc` can't show (Landlock).
 */

import type { JsLayerId } from '../../../shared/protocol/jsEngineSupport';
import { JS_HOST_ENV_PREFIX } from '../protocol';

export type JailArch = 'x86_64' | 'arm64';

/** Env var holding the launcher's JSON config; the host never gets it. */
export const JAIL_CONFIG_ENV = 'GREMLIN_JAIL_CONFIG';

/** Env var naming `koffi`'s entry file, for the launcher and the jailed host. */
export const JAIL_KOFFI_ENV = 'GREMLIN_JSHOST_KOFFI';

/** Env var that tells the host it runs in the jail and must add its own filter. */
export const JAIL_HOST_ENV = 'GREMLIN_JSHOST_JAIL';

export interface JailNamespaceConfig {
  /** Empty dir the launcher mounts its tmpfs root on (`JS_JAIL_ROOT`) */
  stagingDir: string;
  hostname: string;
}

export interface JailLaunchConfig {
  /** Report every layer's outcome instead of stopping at the first failure */
  probe: boolean;
  arch: JailArch;
  /** Real path of the node binary the host runs on */
  nodePath: string;
  /** argv after `nodePath`: node flags, then the host script */
  hostArgs: string[];
  /** The host's whole environment */
  hostEnv: Record<string, string>;
  /**
   * Read-only dirs: the host bundle dir, native package dirs and the readable
   * base (the dirs in `/usr` but `/usr/local`, the top-level lib dirs)
   */
  readDirs: string[];
  /**
   * Read-only files: `/etc/ld.so.cache`, `/etc/alpine-release` and the files
   * the startup trace saw Node open outside the dirs (or the fallback `/etc`
   * files when it couldn't trace)
   */
  readFiles: string[];
  /** Read + execute: the node binary and its ELF interpreter */
  execFiles: string[];
  /** null when the chain runs without `unshare` */
  namespaces: JailNamespaceConfig | null;
  landlock: boolean;
  /** fds kept open across the exec: stdio and the channel */
  keepFds: number[];
}

/** What the host may read (and run): the paths both the namespace root and Landlock are built from. */
export type JailReadablePaths = Pick<JailLaunchConfig, 'readDirs' | 'readFiles' | 'execFiles'>;

/** One step's outcome. `errno` is the code name (`EPERM`) when a syscall failed. */
export type JailStepResult =
  | { ok: true }
  | { ok: false; skipped: true }
  | { ok: false; skipped?: false; step: string; errno?: string; message: string };

export interface JailLandlockResult {
  /** 0 when Landlock is unavailable */
  abi: number;
  /** Errno name of `landlock_create_ruleset(…, VERSION)` when it failed */
  errno?: string;
  applied: JailStepResult;
  fs: boolean;
  /** TCP bind/connect handled (ABI ≥ 4) */
  tcp: boolean;
  /** Signal and abstract-socket scope (ABI ≥ 6) */
  signals: boolean;
}

export interface JailLauncherReport {
  type: 'jail-report';
  /** The launcher's pid in its own pid namespace (1 with namespaces); the host keeps it across exec */
  pid: number;
  arch: JailArch;
  /** Root built, pivoted, read-only */
  namespaces: JailStepResult;
  /**
   * Every capability the launcher held dropped (the bounding set too when it
   * could): root of its user namespace, a root server, ambient capabilities.
   * Runs for every config; a failure is fatal
   */
  capabilities: JailStepResult;
  noNewPrivs: JailStepResult;
  landlock: JailLandlockResult;
  seccomp: JailStepResult;
  /** Set when the launcher won't exec the host; the reason, for logs and the probe */
  fatal?: string;
}

/** What the jailed host adds to its `ready` message. */
export interface JailHostReadyExtra {
  /** The host's own `TSYNC` filter (deny set plus `execve` / `execveat`) is installed */
  hostFilter: boolean;
}

/** Layers the server verified on one jailed host, and why the rest are off. */
export interface JailLayerVerdict {
  on: JsLayerId[];
  off: { id: JsLayerId; reason: string }[];
}

/** Exit status of a launcher that refused to exec the host. */
export const JAIL_LAUNCHER_REFUSED_EXIT = 70;

/** How a launcher's `fatal` starts when `koffi` didn't load, so the probe can offer the install fix. */
export const JAIL_KOFFI_LOAD_FAILED = "koffi didn't load: ";

/** How a jailed host's diag starts when it couldn't lock itself (`hostLock.ts`): a jail bug. */
export const JAIL_LOCK_FAILED = 'jail lock failed: ';

/** The only variables a jailed host's environment may hold: `GREMLIN_JSHOST_*` and `TZ`. */
export function isJailHostEnvKey(key: string): boolean {
  return key === 'TZ' || key.startsWith(JS_HOST_ENV_PREFIX);
}

function fail(field: string, expected: string): never {
  throw new Error(`Bad jail launch config: ${field} must be ${expected}`);
}

/** A string the kernel takes as a C string: no NUL byte. */
function cString(candidate: unknown, field: string): string {
  if (typeof candidate !== 'string' || candidate.includes('\0')) fail(field, 'a string');
  return candidate;
}

function absolutePath(candidate: unknown, field: string): string {
  const path = cString(candidate, field);
  if (!path.startsWith('/')) fail(field, 'an absolute path');
  return path;
}

/** A path the jail may read: absolute, and never the whole filesystem. */
function readablePath(candidate: unknown, field: string): string {
  const path = absolutePath(candidate, field);
  if (path.split('/').every(part => part === '' || part === '.'))
    fail(field, 'a path other than /');
  return path;
}

function list<T>(candidate: unknown, field: string, read: (entry: unknown, at: string) => T): T[] {
  if (!Array.isArray(candidate)) fail(field, 'an array');
  return candidate.map((entry, index) => read(entry, `${field}[${index}]`));
}

function boolean(candidate: unknown, field: string): boolean {
  if (typeof candidate !== 'boolean') fail(field, 'true or false');
  return candidate;
}

function integer(candidate: unknown, field: string, min: number, max: number): number {
  if (!Number.isInteger(candidate) || (candidate as number) < min || (candidate as number) > max) {
    fail(field, `an integer from ${min} to ${max}`);
  }
  return candidate as number;
}

function record(candidate: unknown, field: string): Record<string, unknown> {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    fail(field, 'an object');
  }
  return candidate as Record<string, unknown>;
}

/**
 * The launcher's config from its JSON text, checked field by field. Throws
 * an error naming the first bad field, including a host environment variable
 * outside `isJailHostEnvKey`.
 */
export function parseJailLaunchConfig(text: string): JailLaunchConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Bad jail launch config: not JSON');
  }
  const raw = record(parsed, 'config');
  if (raw.arch !== 'x86_64' && raw.arch !== 'arm64') fail('arch', 'x86_64 or arm64');

  const hostEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(record(raw.hostEnv, 'hostEnv'))) {
    if (!isJailHostEnvKey(key)) fail(`hostEnv.${key}`, `named ${JS_HOST_ENV_PREFIX}* or TZ`);
    hostEnv[cString(key, 'hostEnv key')] = cString(value, `hostEnv.${key}`);
  }

  let namespaces: JailNamespaceConfig | null = null;
  if (raw.namespaces !== null) {
    const ns = record(raw.namespaces, 'namespaces');
    const hostname = cString(ns.hostname, 'namespaces.hostname');
    if (hostname.length === 0 || hostname.length > 64) {
      fail('namespaces.hostname', '1 to 64 characters');
    }
    namespaces = {
      stagingDir: absolutePath(ns.stagingDir, 'namespaces.stagingDir'),
      hostname,
    };
  }

  return {
    probe: boolean(raw.probe, 'probe'),
    arch: raw.arch,
    nodePath: absolutePath(raw.nodePath, 'nodePath'),
    hostArgs: list(raw.hostArgs, 'hostArgs', cString),
    hostEnv,
    readDirs: list(raw.readDirs, 'readDirs', readablePath),
    readFiles: list(raw.readFiles, 'readFiles', readablePath),
    execFiles: list(raw.execFiles, 'execFiles', readablePath),
    namespaces,
    landlock: boolean(raw.landlock, 'landlock'),
    keepFds: list(raw.keepFds, 'keepFds', (entry, at) => integer(entry, at, 0, 0x7fffffff)),
  };
}

/** Longest text kept from a report field; the rest is dropped. */
const MAX_REPORT_TEXT = 2048;

function reportText(candidate: unknown): string | null {
  return typeof candidate === 'string' ? candidate.slice(0, MAX_REPORT_TEXT) : null;
}

function readStepResult(candidate: unknown): JailStepResult | null {
  if (typeof candidate !== 'object' || candidate === null) return null;
  const fields = candidate as Record<string, unknown>;
  if (fields.ok === true) return { ok: true };
  if (fields.ok !== false) return null;
  if (fields.skipped === true) return { ok: false, skipped: true };
  const step = reportText(fields.step);
  const message = reportText(fields.message);
  if (step === null || message === null) return null;
  const errno = fields.errno === undefined ? undefined : reportText(fields.errno);
  if (errno === null) return null;
  return { ok: false, step, message, ...(errno !== undefined ? { errno } : {}) };
}

function readLandlockResult(candidate: unknown): JailLandlockResult | null {
  if (typeof candidate !== 'object' || candidate === null) return null;
  const fields = candidate as Record<string, unknown>;
  const applied = readStepResult(fields.applied);
  const abi = fields.abi;
  if (!applied || !Number.isInteger(abi) || (abi as number) < 0) return null;
  if (![fields.fs, fields.tcp, fields.signals].every(flag => typeof flag === 'boolean')) {
    return null;
  }
  const errno = fields.errno === undefined ? undefined : reportText(fields.errno);
  if (errno === null) return null;
  return {
    abi: abi as number,
    ...(errno !== undefined ? { errno } : {}),
    applied,
    fs: fields.fs as boolean,
    tcp: fields.tcp as boolean,
    signals: fields.signals as boolean,
  };
}

/**
 * The launcher's report as the server reads it off the channel, or null when
 * the frame isn't one. Rebuilt field by field: nothing the frame carries
 * besides these fields reaches the verification.
 */
export function parseJailLauncherReport(message: unknown): JailLauncherReport | null {
  if (typeof message !== 'object' || message === null) return null;
  const fields = message as Record<string, unknown>;
  if (fields.type !== 'jail-report') return null;
  if (fields.arch !== 'x86_64' && fields.arch !== 'arm64') return null;
  const pid = fields.pid;
  if (!Number.isInteger(pid) || (pid as number) <= 0) return null;
  const namespaces = readStepResult(fields.namespaces);
  const capabilities = readStepResult(fields.capabilities);
  const noNewPrivs = readStepResult(fields.noNewPrivs);
  const seccomp = readStepResult(fields.seccomp);
  const landlock = readLandlockResult(fields.landlock);
  if (!namespaces || !capabilities || !noNewPrivs || !seccomp || !landlock) return null;
  const fatal = fields.fatal === undefined ? undefined : reportText(fields.fatal);
  if (fatal === null) return null;
  return {
    type: 'jail-report',
    pid: pid as number,
    arch: fields.arch,
    namespaces,
    capabilities,
    noNewPrivs,
    landlock,
    seccomp,
    ...(fatal !== undefined ? { fatal } : {}),
  };
}
