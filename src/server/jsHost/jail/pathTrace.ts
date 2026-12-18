/**
 * The `v8-jail` startup trace, everything but the syscalls: what the tracer
 * runs, its config and output, the pieces of its notification loop that
 * don't need `koffi`, and which of the files Node opened the jail has to
 * read too.
 *
 * Why: the jail reads `/usr` (not `/usr/local`), the lib dirs and its own
 * code. A Node build can need more at startup than that, and a jailed host
 * that can't open one dies before it says anything useful. So once per jail
 * probe the tracer (`tracer.ts`, bundled to `jshost/tracer.js`) runs the
 * server's node outside the jail on a fixed script (`TRACE_SCRIPT`) under a
 * seccomp user-notification filter and lists every path it opened, stat'ed,
 * exec'd or read a link of; `traceAdditions` turns that list into the files
 * the jail adds. Where tracing can't work, `fallbackEtcFiles` stands in.
 *
 * No `koffi` here: the server imports this module, and the tracer bundles it.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import type { JailArch, JailReadablePaths } from './jailProtocol';
import { TRACED_SYSCALLS } from './seccompFilter';
import type { SecretPath } from './separateUid';

/** Env var holding the tracer's JSON config (`JailTraceConfig`). */
export const JAIL_TRACE_CONFIG_ENV = 'GREMLIN_JAIL_TRACE';

/** Set to `1` in the tracer's own child, the shim that installs the filter and execs node. */
export const JAIL_TRACE_TARGET_ENV = 'GREMLIN_JAIL_TRACE_TARGET';

/** Env vars `TRACE_SCRIPT` reads: the entry files of `koffi` and `isolated-vm`. */
export const TRACE_KOFFI_ENV = 'GREMLIN_TRACE_KOFFI';
export const TRACE_IVM_ENV = 'GREMLIN_TRACE_IVM';

/** How long the traced node may run before the tracer kills it. */
export const DEFAULT_TRACE_TIMEOUT_MS = 20_000;

/** Most distinct paths the tracer records; the rest are answered but not listed. */
export const MAX_TRACED_PATHS = 4096;

/** Most files a trace may add to the jail. */
export const MAX_TRACE_ADDITIONS = 256;

/** The kernel's `PATH_MAX`: a path argument is read up to this many bytes. */
export const PATH_MAX = 4096;

/** Longest reason kept from the tracer's output. */
const MAX_REASON_CHARS = 2048;

// ---------------------------------------------------------------------------
// Local time
// ---------------------------------------------------------------------------

/**
 * UTC offsets in minutes of two fixed instants, winter and summer, joined
 * with `,`: what local time looks like to the engine that evaluates it.
 * QuickJS's `Date` follows the server's zone, so a V8 host whose answer
 * differs would print other local times than QuickJS does.
 */
export const TIME_ZONE_PROBE_CODE =
  "[Date.UTC(2024, 0, 15, 12), Date.UTC(2024, 6, 15, 12)].map(t => new Date(t).getTimezoneOffset()).join(',')";

/** `TIME_ZONE_PROBE_CODE` evaluated here: the server's answer, which a jailed host must match. */
export function localTimeOffsets(): string {
  return String(vm.runInThisContext(TIME_ZONE_PROBE_CODE));
}

// ---------------------------------------------------------------------------
// What the tracer runs
// ---------------------------------------------------------------------------

/**
 * The traced node's script: loads `koffi` and binds libc through it (the
 * jailed host does that for its lock), starts an `isolated-vm` isolate when
 * there is one, and computes local time in the isolate and in Node itself,
 * so the zone files get read. Exits 0 even when `isolated-vm` doesn't load
 * (a Node upgrade without a rebuild): only a clean exit counts as a trace,
 * and the probe finds that failure in the jail itself, then runs `node:vm`
 * on the files this trace found.
 */
export const TRACE_SCRIPT = `'use strict';
const koffi = require(process.env.${TRACE_KOFFI_ENV});
for (const name of ['libc.so.6', 'libc.musl-x86_64.so.1', 'libc.musl-aarch64.so.1']) {
  try { koffi.load(name); break; } catch {}
}
const offsets = () => ${TIME_ZONE_PROBE_CODE};
offsets();
const ivmEntry = process.env.${TRACE_IVM_ENV};
if (ivmEntry) {
  try {
    const ivm = require(ivmEntry);
    const isolate = new ivm.Isolate({ memoryLimit: 32 });
    try {
      isolate.createContextSync().evalSync(${JSON.stringify(TIME_ZONE_PROBE_CODE)});
    } finally {
      isolate.dispose();
    }
  } catch {}
}
`;

export interface JailTraceConfig {
  arch: JailArch;
  /** `koffi`'s entry file, which both of the tracer's roles load */
  koffiEntry: string;
  /** The node binary to trace */
  nodePath: string;
  /** argv after `nodePath` */
  nodeArgs: string[];
  /** The traced node's whole environment: `TZ` and `GREMLIN_TRACE_*` only */
  env: Record<string, string>;
  timeoutMs: number;
}

/** The parts of a `JailInstall` the trace needs. */
export interface TraceInstall {
  nodePath: string;
  opensslConfigPath: string;
  koffiEntryPath: string;
  ivmEntryPath: string | null;
}

/**
 * The tracer's config for `install`: its node, with the host's OpenSSL and
 * snapshot flags, on `TRACE_SCRIPT`. The env holds the host's `TZ` (left
 * out when empty) and the two entry files, nothing from the server's own.
 */
export function traceTarget(
  install: TraceInstall,
  options: { arch: JailArch; timeZone: string; timeoutMs?: number }
): JailTraceConfig {
  const env: Record<string, string> = { [TRACE_KOFFI_ENV]: install.koffiEntryPath };
  if (install.ivmEntryPath) env[TRACE_IVM_ENV] = install.ivmEntryPath;
  if (options.timeZone) env.TZ = options.timeZone;
  return {
    arch: options.arch,
    koffiEntry: install.koffiEntryPath,
    nodePath: install.nodePath,
    nodeArgs: [
      `--openssl-config=${install.opensslConfigPath}`,
      '--no-node-snapshot',
      '-e',
      TRACE_SCRIPT,
    ],
    env,
    timeoutMs: options.timeoutMs ?? DEFAULT_TRACE_TIMEOUT_MS,
  };
}

function fail(field: string, expected: string): never {
  throw new Error(`Bad jail trace config: ${field} must be ${expected}`);
}

function cString(candidate: unknown, field: string): string {
  if (typeof candidate !== 'string' || candidate.includes('\0')) fail(field, 'a string');
  return candidate;
}

function absolutePath(candidate: unknown, field: string): string {
  const text = cString(candidate, field);
  if (!text.startsWith('/')) fail(field, 'an absolute path');
  return text;
}

function record(candidate: unknown, field: string): Record<string, unknown> {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    fail(field, 'an object');
  }
  return candidate as Record<string, unknown>;
}

/** The only variables the traced node's environment may hold. */
export function isTraceEnvKey(key: string): boolean {
  return key === 'TZ' || /^GREMLIN_TRACE_[A-Z0-9_]+$/.test(key);
}

/** The tracer's config from its JSON text, checked field by field; throws naming the first bad one. */
export function parseJailTraceConfig(text: string): JailTraceConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Bad jail trace config: not JSON');
  }
  const raw = record(parsed, 'config');
  if (raw.arch !== 'x86_64' && raw.arch !== 'arm64') fail('arch', 'x86_64 or arm64');
  if (!Array.isArray(raw.nodeArgs)) fail('nodeArgs', 'an array');
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(record(raw.env, 'env'))) {
    if (!isTraceEnvKey(key)) fail(`env.${key}`, 'named TZ or GREMLIN_TRACE_*');
    env[key] = cString(value, `env.${key}`);
  }
  const timeoutMs = raw.timeoutMs;
  if (
    !Number.isInteger(timeoutMs) ||
    (timeoutMs as number) < 1 ||
    (timeoutMs as number) > 600_000
  ) {
    fail('timeoutMs', 'an integer from 1 to 600000');
  }
  return {
    arch: raw.arch,
    koffiEntry: absolutePath(raw.koffiEntry, 'koffiEntry'),
    nodePath: absolutePath(raw.nodePath, 'nodePath'),
    nodeArgs: raw.nodeArgs.map((arg, index) => cString(arg, `nodeArgs[${index}]`)),
    env,
    timeoutMs: timeoutMs as number,
  };
}

// ---------------------------------------------------------------------------
// What the tracer prints
// ---------------------------------------------------------------------------

export interface TracedPath {
  /** Absolute, as the call named it: relative paths are joined to the caller's cwd or dirfd */
  path: string;
  /** Names of the syscalls that named it (`openat`, `newfstatat`, ...) */
  calls: string[];
}

/**
 * The tracer's answer. `ok` when node ran to a clean exit; otherwise
 * `unavailable` says tracing can't work here (kernel, ptrace, seccomp,
 * `koffi`), and without it the traced node itself failed (couldn't start,
 * exited non-zero, was killed, ran out of time).
 */
export type JailTraceResult =
  | { ok: true; paths: TracedPath[]; exitCode: number | null; signal: string | null }
  | { ok: false; unavailable: boolean; reason: string };

function malformed(why: string): JailTraceResult {
  return { ok: false, unavailable: true, reason: `the tracer's output isn't a trace (${why})` };
}

function readTracedPath(candidate: unknown): TracedPath | null {
  if (typeof candidate !== 'object' || candidate === null) return null;
  const fields = candidate as Record<string, unknown>;
  const tracedPath = fields.path;
  if (
    typeof tracedPath !== 'string' ||
    !tracedPath.startsWith('/') ||
    tracedPath.includes('\0') ||
    tracedPath.length > PATH_MAX * 2
  ) {
    return null;
  }
  if (!Array.isArray(fields.calls) || fields.calls.length === 0) return null;
  const calls: string[] = [];
  for (const call of fields.calls) {
    if (typeof call !== 'string' || !Object.hasOwn(TRACED_SYSCALLS, call)) return null;
    if (!calls.includes(call)) calls.push(call);
  }
  return { path: tracedPath, calls };
}

/**
 * The tracer's stdout as a result: exactly one JSON line, checked field by
 * field. Anything else (no line, more than one, bad JSON, a field out of
 * shape) is an unavailable trace saying what was wrong.
 */
export function parseJailTraceOutput(text: string): JailTraceResult {
  const lines = text.split('\n').filter(line => line.trim() !== '');
  if (lines.length === 0) return malformed('it printed nothing');
  if (lines.length > 1) return malformed(`it printed ${lines.length} lines`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(lines[0]);
  } catch {
    return malformed('not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return malformed('not an object');
  }
  const fields = parsed as Record<string, unknown>;
  if (fields.ok === false) {
    if (typeof fields.unavailable !== 'boolean') return malformed('unavailable');
    if (typeof fields.reason !== 'string' || fields.reason === '') return malformed('reason');
    return {
      ok: false,
      unavailable: fields.unavailable,
      reason: fields.reason.slice(0, MAX_REASON_CHARS),
    };
  }
  if (fields.ok !== true) return malformed('ok');
  if (!Array.isArray(fields.paths)) return malformed('paths');
  if (fields.paths.length > MAX_TRACED_PATHS) return malformed('too many paths');
  const paths: TracedPath[] = [];
  for (const entry of fields.paths) {
    const traced = readTracedPath(entry);
    if (!traced) return malformed('a path entry');
    paths.push(traced);
  }
  const { exitCode, signal } = fields;
  if (exitCode !== null && !Number.isInteger(exitCode)) return malformed('exitCode');
  if (signal !== null && (typeof signal !== 'string' || !/^SIG[A-Z0-9]{1,16}$/.test(signal))) {
    return malformed('signal');
  }
  return { ok: true, paths, exitCode: exitCode as number | null, signal: signal as string | null };
}

/**
 * The tracer's result once the traced node is gone, from how it ended. Only
 * a clean exit counts as a trace: a node that failed may have stopped before
 * it read what the host needs.
 */
export function traceOutcome(input: {
  paths: TracedPath[];
  exitCode: number | null;
  signal: string | null;
  timeoutMs: number;
  timedOut: boolean;
  /** The shim's message when exec'ing node failed */
  execFailure: string | null;
  nodePath: string;
}): JailTraceResult {
  if (input.timedOut) {
    return {
      ok: false,
      unavailable: false,
      reason: `node didn't finish its startup trace within ${Math.round(input.timeoutMs / 1000)} s`,
    };
  }
  if (input.execFailure !== null) {
    return {
      ok: false,
      unavailable: false,
      reason: `${input.nodePath} didn't start: ${input.execFailure}`,
    };
  }
  if (input.exitCode === 0) {
    return { ok: true, paths: input.paths, exitCode: 0, signal: null };
  }
  return {
    ok: false,
    unavailable: false,
    reason:
      input.signal !== null
        ? `node was killed by ${input.signal} during its startup trace`
        : `node exited with code ${input.exitCode} during its startup trace`,
  };
}

// ---------------------------------------------------------------------------
// The tracer's loop, minus the syscalls
// ---------------------------------------------------------------------------

/** `ioctl` requests on a seccomp listener; the same encoding on x86_64 and arm64. */
export const SECCOMP_IOCTL = {
  /** `_IOWR('!', 0, struct seccomp_notif)` */
  NOTIF_RECV: 0xc0502100,
  /** `_IOWR('!', 1, struct seccomp_notif_resp)` */
  NOTIF_SEND: 0xc0182101,
} as const;

/** `sizeof(struct seccomp_notif)`: id, pid, flags, then `seccomp_data`. The kernel wants it zeroed. */
export const SECCOMP_NOTIF_SIZE = 80;
/** `sizeof(struct seccomp_notif_resp)`: id, val, error, flags. */
export const SECCOMP_NOTIF_RESP_SIZE = 24;
/** Lets the call go on as if no filter had stopped it (Linux 5.5) */
export const SECCOMP_USER_NOTIF_FLAG_CONTINUE = 1;
/** `seccomp(2)` flag returning a listener fd for the new filter (Linux 5.0) */
export const SECCOMP_FILTER_FLAG_NEW_LISTENER = 8;
/** `AT_FDCWD`: a relative path of an `*at` call starts at the cwd */
export const AT_FDCWD = -100;

export interface SeccompNotification {
  id: bigint;
  /** The calling thread, as the listener's pid namespace numbers it */
  pid: number;
  nr: number;
  args: bigint[];
}

export function decodeSeccompNotification(buffer: Buffer): SeccompNotification {
  return {
    id: buffer.readBigUInt64LE(0),
    pid: buffer.readUInt32LE(8),
    nr: buffer.readInt32LE(16),
    args: Array.from({ length: 6 }, (_unused, index) => buffer.readBigUInt64LE(32 + 8 * index)),
  };
}

/** Fills `buffer` (`SECCOMP_NOTIF_RESP_SIZE` bytes) with a CONTINUE answer to `id`. */
export function encodeContinue(buffer: Buffer, id: bigint): Buffer {
  buffer.fill(0);
  buffer.writeBigUInt64LE(id, 0);
  buffer.writeUInt32LE(SECCOMP_USER_NOTIF_FLAG_CONTINUE, 20);
  return buffer;
}

/**
 * Where a relative path of this call starts, as a `/proc` link to read: the
 * cwd, or the dirfd of an `*at` call. null for a dirfd that names nothing.
 */
export function relativeBaseLink(pid: number, pathArg: 0 | 1, dirfdArg: bigint): string | null {
  const dirfd = pathArg === 1 ? Number(BigInt.asIntN(32, dirfdArg)) : AT_FDCWD;
  if (dirfd === AT_FDCWD) return `/proc/${pid}/cwd`;
  return dirfd >= 0 ? `/proc/${pid}/fd/${dirfd}` : null;
}

/** `relative` joined to the dir it starts from, without collapsing `..`: the kernel follows links first. */
export function joinTracedPath(base: string, relative: string): string {
  return `${base.replace(/\/+$/, '')}/${relative}`;
}

/** Whether `/proc/<pid>/stat` text shows a process that is gone or a zombie. */
export function isGoneStat(statText: string): boolean {
  const state = statText.slice(statText.lastIndexOf(')') + 1).trim()[0];
  return state === undefined || state === 'Z' || state === 'X' || state === 'x';
}

/**
 * One line the shim writes on fd 3: `fd <n>` with the listener's fd number,
 * or `err <ERRNO|-> <step>: <message>` when it couldn't get that far.
 */
export type ShimLine =
  | { kind: 'fd'; fd: number }
  | { kind: 'err'; errno: string | null; step: string; message: string }
  | { kind: 'other'; text: string };

export function parseShimLine(line: string): ShimLine {
  const fdMatch = /^fd (\d{1,9})$/.exec(line);
  if (fdMatch) return { kind: 'fd', fd: Number(fdMatch[1]) };
  const errMatch = /^err (\S+) ([^:]+): (.*)$/.exec(line);
  if (errMatch) {
    return {
      kind: 'err',
      errno: errMatch[1] === '-' ? null : errMatch[1],
      step: errMatch[2],
      message: errMatch[3],
    };
  }
  return { kind: 'other', text: line };
}

/** The shim's `err` line for a failed step. */
export function formatShimError(errno: string | null, step: string, message: string): string {
  return `err ${errno ?? '-'} ${step}: ${message.replace(/\s+/g, ' ')}`;
}

const KERNEL_TOO_OLD = 'the kernel is too old for it (it needs Linux 5.6)';
const PTRACE_RESTRICTED =
  'ptrace is restricted here (Yama ptrace_scope 2 or 3, or a container policy)';

/**
 * Why tracing can't work, from the step that failed and its errno: an old
 * kernel, restricted ptrace, a seccomp profile that blocks filters, another
 * listener, `koffi`. Anything else names the step and errno as they are.
 */
export function traceFailureReason(step: string, errno: string | null, message = ''): string {
  const detail = `${step}: ${errno ?? message}`;
  if (step === 'koffi') return `koffi didn't load (${message})`;
  if ((step === 'pidfd_open' || step === 'pidfd_getfd') && errno === 'ENOSYS') {
    return `${KERNEL_TOO_OLD}; ${detail}`;
  }
  if (step === 'seccomp' && (errno === 'EINVAL' || errno === 'ENOSYS')) {
    return `${KERNEL_TOO_OLD}; ${detail}`;
  }
  if (
    (step === 'pidfd_getfd' || step === 'pidfd_open' || step === 'reading the caller') &&
    (errno === 'EPERM' || errno === 'EACCES')
  ) {
    return `${PTRACE_RESTRICTED}; ${detail}`;
  }
  if (step === 'seccomp' && (errno === 'EPERM' || errno === 'EACCES')) {
    return `the container's seccomp profile blocks seccomp filters; ${detail}`;
  }
  if (step === 'seccomp' && errno === 'EBUSY') {
    return `another seccomp listener already watches the server; ${detail}`;
  }
  return message ? `${detail} (${message})` : detail;
}

// ---------------------------------------------------------------------------
// What the jail adds
// ---------------------------------------------------------------------------

/** Kernel interfaces: never files to bind, and the jailed host runs without them. */
const KERNEL_FS_ROOTS = ['/proc', '/sys', '/dev'];

function isWithin(candidate: string, dir: string): boolean {
  return candidate === dir || candidate.startsWith(dir === '/' ? '/' : `${dir}/`);
}

/** False for anything `stat` fails on, not only a missing path (`ELOOP`, `EACCES`). */
function isRegularFile(file: string): boolean {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

function realOrNull(entryPath: string): string | null {
  try {
    return fs.realpathSync(entryPath);
  } catch {
    return null;
  }
}

export interface TraceAdditions {
  /** Files the jail reads besides its base, sorted */
  files: string[];
  /** Traced paths the jail won't read, and why */
  refused: { path: string; why: string }[];
}

/**
 * The files the jail adds from a trace. For each traced path, in this order:
 * skipped under `/proc`, `/sys` and `/dev`, when missing, when it isn't a
 * regular file (a dir is never added), and when its real path is readable
 * already (inside a read dir's real path, or a read or exec file); refused
 * when its real path is or lies inside a protected path (other than `/`,
 * which holds everything and which the jail never reads); otherwise its real
 * path is added. A path reached through a symlink outside the readable set
 * (`/etc/localtime` → `/usr/share/zoneinfo/...`) is added as it is too, so
 * the namespace root recreates the link. At most `MAX_TRACE_ADDITIONS`; the
 * rest are refused.
 */
export function traceAdditions(
  traced: readonly TracedPath[],
  context: { readable: JailReadablePaths; protectedPaths: readonly SecretPath[] }
): TraceAdditions {
  const { readable } = context;
  const realDirs = readable.readDirs.map(realOrNull).filter((dir): dir is string => dir !== null);
  const readableFiles = [...readable.readFiles, ...readable.execFiles];
  const realFiles = new Set(
    readableFiles.map(realOrNull).filter((file): file is string => file !== null)
  );
  const namedDirs = readable.readDirs.map(dir => path.posix.resolve(dir));
  const namedFiles = new Set(readableFiles.map(file => path.posix.resolve(file)));
  // A secret at `/` (a home of `/`, a server installed at the root) holds
  // every file; the jail never reads `/` itself, so it refuses nothing here
  const secrets = context.protectedPaths.map(secret => ({
    secret,
    roots: [
      ...new Set([path.posix.resolve(secret.path), realOrNull(secret.path) ?? secret.path]),
    ].filter(root => root !== '/'),
  }));

  const isReadable = (real: string) =>
    realDirs.some(dir => isWithin(real, dir)) || realFiles.has(real);
  const isNamed = (entry: string) =>
    namedDirs.some(dir => isWithin(entry, dir)) || namedFiles.has(entry);

  const added = new Set<string>();
  const refused = new Map<string, string>();
  for (const { path: tracedPath } of traced) {
    const named = path.posix.resolve(tracedPath);
    if (KERNEL_FS_ROOTS.some(root => isWithin(named, root))) continue;
    const real = realOrNull(tracedPath);
    if (real === null || KERNEL_FS_ROOTS.some(root => isWithin(real, root))) continue;
    if (!isRegularFile(real)) continue;

    const wanted: string[] = [];
    if (!isReadable(real)) wanted.push(real);
    // Only a plain spelling: `/usr/bin/../lib/x` is the loader probing, not a link to keep
    if (tracedPath !== real && tracedPath === path.posix.normalize(tracedPath)) {
      if (!isNamed(tracedPath)) wanted.push(tracedPath);
    }
    if (wanted.length === 0) continue;

    const hit = secrets.find(({ roots }) =>
      roots.some(root => isWithin(real, root) || isWithin(named, root))
    );
    if (hit) {
      const relation = hit.roots.includes(real) || hit.roots.includes(named) ? 'is' : 'lies inside';
      refused.set(tracedPath, `it ${relation} ${hit.secret.label} (${hit.secret.path})`);
      continue;
    }
    for (const file of wanted) added.add(file);
  }

  const sorted = [...added].sort();
  for (const file of sorted.slice(MAX_TRACE_ADDITIONS)) {
    refused.set(file, `the trace found more than ${MAX_TRACE_ADDITIONS} files to add`);
  }
  return {
    files: sorted.slice(0, MAX_TRACE_ADDITIONS),
    refused: [...refused.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([refusedPath, why]) => ({ path: refusedPath, why })),
  };
}

/**
 * The `/etc` files a jail reads when its startup couldn't be traced, those
 * that exist: the loader cache, musl's marker and library path, and the
 * local time zone (`/etc/localtime`, kept as the link it usually is).
 */
export function fallbackEtcFiles(
  arch: JailArch,
  exists: (file: string) => boolean = isRegularFile
): string[] {
  const muslArch = arch === 'x86_64' ? 'x86_64' : 'aarch64';
  return [
    '/etc/ld.so.cache',
    '/etc/alpine-release',
    `/etc/ld-musl-${muslArch}.path`,
    '/etc/localtime',
  ].filter(file => exists(file));
}
