/**
 * IPC between the server (parent) and a JavaScript engine host (child).
 *
 * Messages travel as length-prefixed `v8.serialize` frames over a socket
 * pair on the host's fd 3 (`channel.ts`), not Node's IPC channel: Node
 * decodes IPC frames inside its own stream handler, where a frame it can't
 * decode is an uncaught exception that takes the server down. Here the
 * parent decodes every frame itself, inside try/catch, with a size cap
 * checked before buffering, and kills a host that sends a bad one.
 *
 * The parent treats every host message as untrusted: it checks the shape,
 * the run id, the fs op name and every argument before acting on one.
 * Guest-built values cross as flat encodings (`EncodedValue`: JSON text, not
 * object graphs), so no frame carries a structure deep enough to overflow a
 * decoder.
 *
 * Imports from `src/shared` stay type-only except the dependency-free
 * `jsFormat`, so the host bundle never drags `GremlinServer` in.
 */

import type { FsOpName, FsOpResult } from '../../shared/services/tools/jsvm/fsOps';
import type { ConsoleEntry, JsLibScript } from '../../shared/services/tools/jsvm/jsEngine';
import type { EncodedValue } from './guestRuntime';

/** What runs the code: an `isolated-vm` isolate, or a `node:vm` context in a worker thread. */
export type JsHostBackend = 'isolate' | 'vm';

/** The host's end of the socket pair the messages travel on. */
export const JS_HOST_CHANNEL_FD = 3;

/** The only environment variables a host gets, besides `TZ`. */
export const JS_HOST_ENV = {
  backend: 'GREMLIN_JSHOST_BACKEND',
  /** Absolute path of `isolated-vm`'s entry file (isolate backend) */
  ivmPath: 'GREMLIN_JSHOST_IVM',
  memoryMb: 'GREMLIN_JSHOST_MEMORY_MB',
  /** Largest fs call, in bytes; also sizes the message cap */
  maxFsBytes: 'GREMLIN_JSHOST_MAX_FS_BYTES',
  /** Console lines one run keeps */
  maxConsoleEntries: 'GREMLIN_JSHOST_MAX_CONSOLE_ENTRIES',
  /** How far past a budget a run may go before the host stops its engine */
  watchdogGraceMs: 'GREMLIN_JSHOST_WATCHDOG_GRACE_MS',
  /** fd of the host's own `/proc/self/status`, opened by the jail launcher before `/proc` went away */
  statusFd: 'GREMLIN_JSHOST_STATUS_FD',
} as const;

export const JS_HOST_ENV_PREFIX = 'GREMLIN_JSHOST_';

/**
 * How a host's diag starts when `isolated-vm` didn't load, whatever the
 * loader said (a missing prebuild, an ABI mismatch, a `dlopen` error). The
 * server matches this, not the library's texts, to tell a failed load
 * from any other host failure (`v8-jail` then runs `node:vm`).
 */
export const ISOLATED_VM_LOAD_FAILED = "isolated-vm didn't load: ";

export const DEFAULT_JS_MEMORY_LIMIT_MB = 512;

export const DEFAULT_MAX_FS_ARG_BYTES = 128 * 1024 * 1024;

/** How long past a phase's deadline a run may go (`HostRunLimits.watchdogGraceMs`) by default */
export const DEFAULT_WATCHDOG_GRACE_MS = 1000;

const MIB = 1024 * 1024;

/**
 * Largest frame a host may send: an fs call at its cap plus room for the
 * rest of the message, which also bounds a run's result (console output is
 * capped well below the margin).
 */
export function messageLimitBytes(maxFsArgBytes: number): number {
  return maxFsArgBytes + 64 * MIB;
}

/** Whole MB for error texts. */
export function inMegabytes(bytes: number): number {
  return Math.round(bytes / MIB);
}

/**
 * What a run may log, main code and libraries together. QuickJS has no cap;
 * here every console line sits in the engine host until the run ends.
 */
export const MAX_CONSOLE_CHARS = 16 * MIB;
/** The default line cap, for a host started without `GREMLIN_JSHOST_MAX_CONSOLE_ENTRIES` */
export const MAX_CONSOLE_ENTRIES = 100_000;

/** The line a run's output gets where its first dropped console line would have been. */
export function consoleTruncatedMessage(maxConsoleEntries: number): string {
  return `=== Console output truncated: one run keeps at most ${MAX_CONSOLE_CHARS / MIB} MB and ${maxConsoleEntries} lines ===`;
}

export const CONSOLE_TRUNCATED_MESSAGE = consoleTruncatedMessage(MAX_CONSOLE_ENTRIES);

/** The limits a host reads from its environment. */
export interface HostSettings {
  /** Heap limit of a run that doesn't name its own */
  memoryLimitMb: number;
  maxFsArgBytes: number;
  maxConsoleEntries: number;
  watchdogGraceMs: number;
}

/** Longest delay a Node timer keeps; past it the timer fires at once */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function positiveNumber(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveInteger(raw: string | undefined, fallback: number, max: number): number {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max ? parsed : fallback;
}

/**
 * A host's limits from its environment. A variable that is missing, or not
 * a positive number, means the default; so does a line cap or grace that
 * isn't a whole number, and a grace too long for a timer.
 */
export function hostSettingsFromEnv(
  env: Readonly<Record<string, string | undefined>>
): HostSettings {
  return {
    memoryLimitMb: positiveNumber(env[JS_HOST_ENV.memoryMb], DEFAULT_JS_MEMORY_LIMIT_MB),
    maxFsArgBytes: positiveNumber(env[JS_HOST_ENV.maxFsBytes], DEFAULT_MAX_FS_ARG_BYTES),
    maxConsoleEntries: positiveInteger(
      env[JS_HOST_ENV.maxConsoleEntries],
      MAX_CONSOLE_ENTRIES,
      Number.MAX_SAFE_INTEGER
    ),
    watchdogGraceMs: positiveInteger(
      env[JS_HOST_ENV.watchdogGraceMs],
      DEFAULT_WATCHDOG_GRACE_MS,
      MAX_TIMER_DELAY_MS
    ),
  };
}

// ---------------------------------------------------------------------------
// fs arguments
// ---------------------------------------------------------------------------

/** No fs op takes more arguments than this. */
export const MAX_FS_ARGS = 2;

/**
 * Argument positions the guest sends as the encoding of its dump (`rm`
 * targets, option bags): JSON text the parent parses, the same plain value
 * the QuickJS bridge's `dump` hands `fsOps`.
 */
export const FS_DUMPED_ARGS: Partial<Record<FsOpName, readonly number[]>> = {
  rm: [0, 1],
  mkdir: [1],
};

function isArrayBuffer(candidate: unknown): candidate is ArrayBuffer {
  return Object.prototype.toString.call(candidate) === '[object ArrayBuffer]';
}

/**
 * Size of an fs call's arguments as they would land on disk: strings in
 * UTF-8, buffers by length, dumped arguments by their JSON text.
 */
export function fsArgBytes(args: readonly unknown[]): number {
  let total = 0;
  const count = (item: unknown): void => {
    if (typeof item === 'string') total += Buffer.byteLength(item, 'utf8');
    else if (isArrayBuffer(item)) total += item.byteLength;
  };
  for (const arg of args) {
    if (Array.isArray(arg)) arg.forEach(count);
    else count(arg);
  }
  return total;
}

export function fsArgsTooBigMessage(op: FsOpName, maxFsArgBytes: number): string {
  return `E2BIG: fs.${op} arguments are over the ${inMegabytes(maxFsArgBytes)} MB limit`;
}

// ---------------------------------------------------------------------------
// Parent → host
// ---------------------------------------------------------------------------

export interface HostRunMessage {
  type: 'run';
  runId: string;
  /** Already wrapped by the tool (async IIFE) */
  code: string;
  filename?: string;
  libs: JsLibScript[];
  /** Budget for the main code, and separately for each library */
  timeoutMs: number;
  memoryLimitMb: number;
}

export interface HostFsResultMessage {
  type: 'fsResult';
  runId: string;
  opId: number;
  result: FsOpResult;
}

export interface HostCancelMessage {
  type: 'cancel';
  runId: string;
}

export type ParentToHostMessage = HostRunMessage | HostFsResultMessage | HostCancelMessage;

// ---------------------------------------------------------------------------
// Host → parent
// ---------------------------------------------------------------------------

export interface HostReadyMessage {
  type: 'ready';
  backend: JsHostBackend;
  /** User code runs in an `isolated-vm` isolate */
  isolate: boolean;
  nodeVersion: string;
  pid: number;
  /** Jailed hosts only: the host's own `TSYNC` filter (exec denied too) is installed */
  hostFilter?: boolean;
}

/**
 * One fs op. `args` holds strings, `ArrayBuffer`s, `null` placeholders and
 * `undefined` (a missing argument), plus encoded dumps at `FS_DUMPED_ARGS`.
 */
export interface HostFsMessage {
  type: 'fs';
  runId: string;
  opId: number;
  op: FsOpName;
  args: unknown[];
}

/**
 * A run's outcome. `value` is the returned value as the guest encoded it
 * (the parent decodes it), or `['s', text]` with the error text when
 * `isError`. Console lines are already text.
 */
export interface HostRunResult {
  value: EncodedValue;
  consoleOutput: ConsoleEntry[];
  libraryConsoleOutput: ConsoleEntry[];
  isError: boolean;
}

export interface HostResultMessage {
  type: 'result';
  runId: string;
  result: HostRunResult;
}

export type HostDiagLevel = 'debug' | 'warn' | 'error';

/** Host-side log line; an `error` sent before `ready` is the reason the host failed to start. */
export interface HostDiagMessage {
  type: 'diag';
  level: HostDiagLevel;
  message: string;
}

export type HostToParentMessage =
  HostReadyMessage | HostFsMessage | HostResultMessage | HostDiagMessage;
