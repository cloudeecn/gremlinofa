/**
 * The server's handle on one engine host child: spawn flags, the ready
 * handshake, and run bookkeeping. A `v8-jail` host is started through its
 * launch chain instead (`HostSpawnOptions.chain`): the launcher's report
 * comes first, then the host's `ready`.
 *
 * Every message from the child is untrusted. Frames are decoded here, inside
 * try/catch and under a size cap checked before buffering; a frame that
 * fails either kills the host. A decoded message is checked for shape, run
 * id, op name and every fs argument before anything acts on it, and one that
 * fails the check is dropped. Nothing walks a host-sent value recursively.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { isFsOpName, type FsOpName, type FsOps } from '../../shared/services/tools/jsvm/fsOps';
import type {
  ConsoleEntry,
  ConsoleLevel,
  JsLibScript,
  JsRunResult,
} from '../../shared/services/tools/jsvm/jsEngine';
import { JS_TIMEOUT_MESSAGE } from '../../shared/services/tools/jsvm/jsFormat';
import { FrameReader, encodeFrame, writeFrame } from './channel';
import { decodeDumpedArg, decodeGuestValue } from './guestRuntime';
import type { HostCgroup } from './jail/cgroupKill';
import { parseJailLauncherReport, type JailLauncherReport } from './jail/jailProtocol';
import {
  FS_DUMPED_ARGS,
  JS_HOST_CHANNEL_FD,
  JS_HOST_ENV,
  MAX_CONSOLE_ENTRIES,
  MAX_FS_ARGS,
  fsArgBytes,
  fsArgsTooBigMessage,
  messageLimitBytes,
  type HostReadyMessage,
  type JsHostBackend,
  type ParentToHostMessage,
} from './protocol';

export interface HostSpawnOptions {
  backend: JsHostBackend;
  hostBundlePath: string;
  /** `isolated-vm`'s entry file; required for the isolate backend */
  ivmEntryPath: string | null;
  memoryLimitMb: number;
  /** Label for log lines */
  label: string;
  readyTimeoutMs: number;
  /** Largest fs call the host may send, in bytes as stored (strings in UTF-8) */
  maxFsArgBytes: number;
  /** Console lines one run keeps */
  maxConsoleEntries: number;
  /** How far past a budget the host lets a run go before it stops the engine itself */
  watchdogGraceMs: number;
  /** `TZ` for the host, so local-time dates match the server's */
  timeZone: string;
  /** Time a run may take past its budgets before the parent stops waiting (tests shorten it) */
  runDeadlineGraceMs?: number;
  /** Time the stdio pipes get to close after the spawned process exited (tests shorten it) */
  exitCloseGraceMs?: number;
  /** Start the host through the `v8-jail` launch chain instead of running node directly */
  chain?: JailChainSpawn;
}

/**
 * A `v8-jail` launch chain: `argv` ends with `node launcher.js`, which sends
 * a `JailLauncherReport` before it execs the host. `env` is the chain's
 * whole environment; the host never sees it.
 */
export interface JailChainSpawn {
  argv: string[];
  env: Record<string, string>;
  /** Run the chain as this user (the server is root and the separate-UID layer is on) */
  uid?: number;
  gid?: number;
  /**
   * The host's pid as the server sees it, when the chain doesn't exec in
   * place (`unshare --fork`): the spawned process's child, or null once
   * that child is reaped
   */
  findHostPid?: (spawnedPid: number) => number | null;
  /** The chain's own cgroup (delegated leaf or scope), killed whole when the host stops */
  cgroup?: HostCgroup;
}

/** Node flags a jailed host needs on top of `hostNodeArgs`' own. */
export interface ExtraHostFlags {
  /** More `--allow-fs-read` paths (`koffi` and its platform package) */
  readable?: readonly string[];
  /** `--allow-addons` for the vm backend too (a jailed host loads `koffi`) */
  addons?: boolean;
}

export interface HostRunRequest {
  code: string;
  filename?: string;
  libs: JsLibScript[];
  fs: FsOps;
  signal?: AbortSignal;
  timeoutMs: number;
}

interface ActiveRun {
  fs: FsOps;
  /** fs ops of one run execute one at a time, in arrival order */
  chain: Promise<void>;
  resolve: (result: JsRunResult) => void;
  detach: () => void;
}

const CONSOLE_LEVELS: readonly ConsoleLevel[] = ['LOG', 'WARN', 'ERROR', 'INFO', 'DEBUG'];

/** stderr lines kept for explaining a failed start */
const STDERR_KEPT = 40;
/** Longest host text logged (output lines, diag messages); the rest is dropped */
const OUTPUT_LINE_CHARS = 4096;

/**
 * Time a run may take on top of its budgets (the main code's and each
 * library's) before the parent gives up on the host's answer: context
 * startup and the host's own watchdog grace.
 */
export const RUN_DEADLINE_GRACE_MS = 15_000;

/**
 * How long the pipes may stay open after the spawned process exited.
 * Node reports 'close' only once every stdio pipe has closed, and a process
 * that inherited them (a fork the host made, a host reparented when
 * `unshare` was killed) keeps them open; past this the server stops
 * waiting and counts the host as gone, so a later run doesn't wait on it.
 */
const EXIT_CLOSE_GRACE_MS = 2000;

/** The header Node prints between a fatal error's message and its native frames */
const NATIVE_STACK_HEADER = '----- Native stack trace -----';
/** A native trace's first frame (` 1: 0x7f65… node::Abort()`); Node 18 prints no header above it */
const FIRST_NATIVE_FRAME = /^1: 0x[0-9a-f]+\b/;

/** A line of V8's fatal error banner that carries no message (`#`, `#FailureMessage Object: 0x…`) */
function isBannerFiller(text: string): boolean {
  return text === '#' || text.startsWith('#FailureMessage');
}

/**
 * One line saying why a host died. A fatal error in Node or V8 (a builtin it
 * can't load, `FATAL ERROR: …`, `# Check failed: …`, `#  Assertion failed:
 * …`) prints its message above a native stack trace whose frames say
 * nothing, so with a trace the summary is the last line above it. Otherwise
 * the `SomeError: message` line of a JavaScript crash, else the last line.
 */
export function stderrSummary(lines: readonly string[]): string {
  const traceStart = lines.findIndex(line => {
    const text = line.trim();
    return text === NATIVE_STACK_HEADER || FIRST_NATIVE_FRAME.test(text);
  });
  if (traceStart > 0) {
    const message = lines
      .slice(0, traceStart)
      .reverse()
      .map(line => line.trim())
      .find(text => text !== '' && !isBannerFiller(text));
    if (message) return message;
  }
  const errorLine = [...lines].reverse().find(line => /^[A-Za-z]*Error\b/.test(line.trim()));
  return (errorLine ?? lines.at(-1) ?? '').trim();
}

/** Node ≥ 22.13 / 23.5 takes `--permission`; older releases only the experimental flag. */
export function permissionFlag(nodeVersion: string): string {
  const [major, minor] = nodeVersion
    .replace(/^v/, '')
    .split('.')
    .map(part => Number.parseInt(part, 10));
  const stable = major > 23 || (major === 23 && minor >= 5) || (major === 22 && minor >= 13);
  return stable ? '--permission' : '--experimental-permission';
}

/**
 * The host's own V8 heap: room for a run's values passing through it (a
 * string as large as an isolate can hold, on its way in or out) twice over.
 */
export function hostHeapLimitMb(memoryLimitMb: number): number {
  return 2 * memoryLimitMb + 256;
}

/**
 * Node flags for a host: no snapshot (`isolated-vm` needs that), no
 * WebAssembly (its memory is outside the isolate's limit, and QuickJS has
 * none), a fixed heap limit, the permission model with reads limited to the
 * host bundle, `isolated-vm` and its loader, and addons (isolate) or worker
 * threads (`node:vm`) allowed. `/etc/alpine-release` is where
 * `node-gyp-build` checks for musl; reading a missing file without
 * permission throws instead of answering false.
 */
export function hostNodeArgs(
  options: HostSpawnOptions,
  nodeVersion: string,
  extra: ExtraHostFlags = {}
): string[] {
  const readable = [path.dirname(options.hostBundlePath)];
  if (options.backend === 'isolate' && options.ivmEntryPath) {
    readable.push(path.dirname(options.ivmEntryPath));
    try {
      const loader = createRequire(options.ivmEntryPath).resolve('node-gyp-build');
      readable.push(path.dirname(loader));
    } catch {
      // isolated-vm will report the missing loader itself
    }
  }
  if (process.platform === 'linux') readable.push('/etc/alpine-release');
  readable.push(...(extra.readable ?? []));
  const addons = options.backend === 'isolate' || extra.addons === true;
  return [
    '--no-node-snapshot',
    '--no-expose-wasm',
    `--max-old-space-size=${hostHeapLimitMb(options.memoryLimitMb)}`,
    '--disable-warning=SecurityWarning',
    '--disable-warning=ExperimentalWarning',
    permissionFlag(nodeVersion),
    ...readable.map(entry => `--allow-fs-read=${entry}`),
    ...(addons ? ['--allow-addons'] : []),
    ...(options.backend === 'vm' ? ['--allow-worker'] : []),
    options.hostBundlePath,
  ];
}

export function hostEnv(options: HostSpawnOptions): Record<string, string> {
  const env: Record<string, string> = {
    [JS_HOST_ENV.backend]: options.backend,
    [JS_HOST_ENV.memoryMb]: String(options.memoryLimitMb),
    [JS_HOST_ENV.maxFsBytes]: String(options.maxFsArgBytes),
    [JS_HOST_ENV.maxConsoleEntries]: String(options.maxConsoleEntries),
    [JS_HOST_ENV.watchdogGraceMs]: String(options.watchdogGraceMs),
  };
  if (options.backend === 'isolate' && options.ivmEntryPath) {
    env[JS_HOST_ENV.ivmPath] = options.ivmEntryPath;
  }
  if (options.timeZone) env.TZ = options.timeZone;
  return env;
}

/**
 * The server's zone as the host should see it: its `TZ` if set, else the one
 * ICU resolved. An empty `TZ` is UTC to glibc and V8 alike, so it's passed
 * on as `UTC`: a host without `TZ` would read `/etc/localtime` instead.
 */
export function serverTimeZone(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TZ === '') return 'UTC';
  return env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
}

function isArrayBuffer(candidate: unknown): candidate is ArrayBuffer {
  return Object.prototype.toString.call(candidate) === '[object ArrayBuffer]';
}

/**
 * fs arguments as `fsOps` takes them, or null when the host sent something
 * the guest runtime never sends: more than `MAX_FS_ARGS` arguments, a value
 * other than a string, `ArrayBuffer`, `null` or `undefined`, or a dumped
 * argument that isn't a flat encoding. Dumped arguments are parsed here.
 */
export function readFsArgs(op: FsOpName, raw: unknown): unknown[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_FS_ARGS) return null;
  const dumped = FS_DUMPED_ARGS[op] ?? [];
  const args: unknown[] = [];
  for (let index = 0; index < raw.length; index++) {
    const arg: unknown = raw[index];
    if (arg === undefined || arg === null) {
      args.push(arg);
    } else if (dumped.includes(index)) {
      const decoded = decodeDumpedArg(arg);
      if (!decoded.ok) return null;
      args.push(decoded.value);
    } else if (typeof arg === 'string' || isArrayBuffer(arg)) {
      args.push(arg);
    } else {
      return null;
    }
  }
  return args;
}

/**
 * Console lines read from one result list, `maxEntries` at most. A host
 * can send a sparse array of any length, which would cost a pass over
 * every index.
 */
function sanitizeEntries(entries: unknown, maxEntries: number): ConsoleEntry[] {
  if (!Array.isArray(entries)) return [];
  const bounded = entries.length > maxEntries ? entries.slice(0, maxEntries) : entries;
  return bounded.flatMap(entry => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { level, message } = entry as { level?: unknown; message?: unknown };
    if (typeof message !== 'string') return [];
    return CONSOLE_LEVELS.includes(level as ConsoleLevel)
      ? [{ level: level as ConsoleLevel, message }]
      : [{ message }];
  });
}

/**
 * The host's result in the tool's shape, with the value decoded from its
 * guest encoding. A run keeps at most `maxConsoleEntries` lines, plus
 * library headers and truncation markers: each list is read up to twice that.
 */
export function sanitizeRunResult(
  raw: unknown,
  maxConsoleEntries = MAX_CONSOLE_ENTRIES
): JsRunResult {
  const maxEntries = 2 * maxConsoleEntries;
  const result = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const isError = result.isError === true;
  // A promise-state encoding is for console arguments only
  const isPromiseState = Array.isArray(result.value) && result.value[0] === 'p';
  let value = isPromiseState ? undefined : decodeGuestValue(result.value);
  if (isError && typeof value !== 'string') value = String(value);
  return {
    value,
    consoleOutput: sanitizeEntries(result.consoleOutput, maxEntries),
    libraryConsoleOutput: sanitizeEntries(result.libraryConsoleOutput, maxEntries),
    isError,
  };
}

export function errorResult(message: string): JsRunResult {
  return { value: `Error: ${message}`, consoleOutput: [], libraryConsoleOutput: [], isError: true };
}

function timeoutResult(): JsRunResult {
  return { value: JS_TIMEOUT_MESSAGE, consoleOutput: [], libraryConsoleOutput: [], isError: true };
}

/**
 * `ready` rejected because the host neither said ready nor exited in time:
 * a stall, not a crash, so no sign of a file or layer it lacked.
 */
export class HostReadyTimeout extends Error {}

export class HostProcess {
  readonly ready: Promise<HostReadyMessage>;
  private readonly child: ChildProcess;
  private readonly channel: Duplex | null;
  private readonly options: HostSpawnOptions;
  private readonly runs = new Map<string, ActiveRun>();
  private readyInfo: HostReadyMessage | null = null;
  /** Chain spawns: the launcher's report, which must be the first frame */
  private launcherReport: JailLauncherReport | null = null;
  private awaitingReport: boolean;
  /** Why the launcher refused to exec the host */
  private launcherFatal = '';
  /** The jailed host's pid as the server sees it, once verified */
  private outerHostPid: number | null = null;
  /** The spawned process was reaped: its children are no longer found through it */
  private spawnedExited = false;
  /** Settles `ready`; set up by the constructor */
  private onReady: (message: HostReadyMessage) => void = () => {};
  private lastDiagError = '';
  /** Why the parent killed the host, when it did so over a bad message */
  private killReason = '';
  private stderrTail: string[] = [];
  private exited = false;
  private exitListeners: Array<(reason: string) => void> = [];

  constructor(options: HostSpawnOptions, nodeVersion = process.versions.node) {
    this.options = options;
    const chain = options.chain;
    this.awaitingReport = chain !== undefined;
    this.child = chain
      ? spawn(chain.argv[0], chain.argv.slice(1), {
          env: chain.env,
          stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
          ...(chain.uid !== undefined ? { uid: chain.uid } : {}),
          ...(chain.gid !== undefined ? { gid: chain.gid } : {}),
        })
      : spawn(process.execPath, hostNodeArgs(options, nodeVersion), {
          env: hostEnv(options),
          stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
        });
    this.forwardOutput(this.child.stdout, 'stdout');
    this.forwardOutput(this.child.stderr, 'stderr');
    this.channel = (this.child.stdio[JS_HOST_CHANNEL_FD] as Duplex | null) ?? null;

    this.ready = new Promise<HostReadyMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new HostReadyTimeout(`no ready message within ${options.readyTimeoutMs} ms`));
        this.kill();
      }, options.readyTimeoutMs);
      this.onReady = message => {
        clearTimeout(timer);
        resolve(message);
      };
      this.onExit(reason => {
        clearTimeout(timer);
        reject(new Error(reason));
      });
    });
    // Ready failures are read through `ready`; keep Node from flagging the early rejection
    this.ready.catch(() => {});

    if (this.channel) {
      const reader = new FrameReader({
        maxBodyBytes: messageLimitBytes(options.maxFsArgBytes),
        onMessage: message => this.receive(message),
        onBadFrame: reason => this.killForMessage(reason),
      });
      this.channel.on('data', (chunk: Buffer) => reader.push(chunk));
      // Closing ends are reported through the child's exit
      this.channel.on('error', (error: Error) =>
        console.debug('[jsHost]', options.label, 'channel error:', error.message)
      );
    }

    this.child.on('error', error => this.handleExit(`spawn failed: ${error.message}`));
    this.child.on('exit', () => {
      this.spawnedExited = true;
      // With `unshare --fork` the host outlives a spawned process that was
      // killed: it's reparented, not stopped. Ending our side of the channel
      // stops it (it exits on EOF) while frames it already sent, a launcher
      // report among them, are still read; its cgroup goes too, with
      // whatever ignores the end.
      if (chain && this.channel && !this.channel.destroyed) this.channel.end();
      void chain?.cgroup?.kill();
      const closeGrace = setTimeout(() => {
        if (this.exited) return;
        console.debug('[jsHost]', options.label, 'pipes still open after exit; closing them');
        for (const stream of this.child.stdio) stream?.destroy();
      }, options.exitCloseGraceMs ?? EXIT_CLOSE_GRACE_MS);
      closeGrace.unref?.();
    });
    // 'close' rather than 'exit': by then stderr has been read to the end
    this.child.on('close', (code, signal) => {
      const status = signal ? `signal ${signal}` : `code ${code}`;
      const detail =
        this.killReason ||
        this.launcherFatal ||
        this.lastDiagError ||
        stderrSummary(this.stderrTail);
      this.handleExit(detail ? `exited with ${status}: ${detail}` : `exited with ${status}`);
    });
  }

  /** The engine host's pid as the server sees it: the jailed host once known, else the child */
  get pid(): number | undefined {
    return this.outerHostPid ?? this.child.pid;
  }

  /** The process the server spawned: the host itself, or the first process of a jail chain */
  get spawnedPid(): number | undefined {
    return this.child.pid;
  }

  /** The launcher's report (chain spawns), once it arrived */
  get jailReport(): JailLauncherReport | null {
    return this.launcherReport;
  }

  /** The last lines the process chain wrote to stderr (exit reasons keep only one) */
  get stderrOutput(): string {
    return this.stderrTail.join('\n');
  }

  /** Where the jailed host runs, found from outside, for `pid`; `kill` looks it up afresh. */
  adoptHostPid(pid: number): void {
    this.outerHostPid = pid;
  }

  get alive(): boolean {
    return !this.exited;
  }

  get info(): HostReadyMessage | null {
    return this.readyInfo;
  }

  /** Called once when the child is gone, with what it said last. */
  onExit(listener: (reason: string) => void): void {
    if (this.exited) listener('exited');
    else this.exitListeners.push(listener);
  }

  run(request: HostRunRequest, memoryLimitMb: number): Promise<JsRunResult> {
    if (this.exited) {
      return Promise.resolve(errorResult('The JavaScript engine host is not running'));
    }
    if (request.signal?.aborted) return Promise.resolve(errorResult('Execution aborted'));
    const runId = randomUUID();
    return new Promise<JsRunResult>(resolve => {
      const signal = request.signal;
      const onAbort = () => {
        this.send({ type: 'cancel', runId });
        this.finishRun(runId, errorResult('Execution aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      // The host's own watchdogs end a run near its budget; this one covers a
      // host that stopped answering
      const deadline = setTimeout(
        () => {
          console.debug('[jsHost]', this.options.label, 'no result by the deadline:', runId);
          this.send({ type: 'cancel', runId });
          this.finishRun(runId, timeoutResult());
        },
        request.timeoutMs * (request.libs.length + 1) +
          (this.options.runDeadlineGraceMs ?? RUN_DEADLINE_GRACE_MS)
      );
      this.runs.set(runId, {
        fs: request.fs,
        chain: Promise.resolve(),
        resolve,
        detach: () => {
          clearTimeout(deadline);
          signal?.removeEventListener('abort', onAbort);
        },
      });
      this.send({
        type: 'run',
        runId,
        code: request.code,
        filename: request.filename,
        libs: request.libs,
        timeoutMs: request.timeoutMs,
        memoryLimitMb,
      });
    });
  }

  /**
   * SIGKILL the host. A jailed host's cgroup is killed whole first, so what
   * the host started goes too; then the host is stopped by its own pid,
   * since under `unshare --fork` it isn't the spawned process, and the
   * channel is closed as well: a host whose pid wasn't found yet exits when
   * it reads its end.
   *
   * The pid is read again right before the signal, as the spawned
   * process's child: `unshare` reaps the host itself before it exits, and
   * from then on the pid is free for any process while `unshare` waits to
   * be reaped. A reaped host is no longer listed, so only the microseconds
   * between the read and the signal are left for the pid to be reused.
   */
  kill(): void {
    if (this.exited) return;
    const spawnedPid = this.child.pid;
    // Before any signal: a scope not located yet is found through the
    // spawned process, which has to be still listed
    void this.options.chain?.cgroup?.kill(this.spawnedExited ? undefined : spawnedPid);
    const findHostPid = this.options.chain?.findHostPid;
    if (findHostPid && spawnedPid !== undefined && !this.spawnedExited) {
      let hostPid: number | null;
      try {
        hostPid = findHostPid(spawnedPid);
      } catch {
        hostPid = null;
      }
      if (hostPid !== null && hostPid !== spawnedPid) {
        try {
          process.kill(hostPid, 'SIGKILL');
        } catch {
          // Already gone
        }
      }
    }
    this.child.kill('SIGKILL');
    if (this.options.chain) this.channel?.destroy();
  }

  private finishRun(runId: string, result: JsRunResult): void {
    const run = this.runs.get(runId);
    if (!run) return;
    this.runs.delete(runId);
    run.detach();
    run.resolve(result);
  }

  private send(message: ParentToHostMessage): void {
    if (this.exited || !this.channel || this.channel.destroyed) return;
    try {
      writeFrame(this.channel, encodeFrame(message).buffers);
    } catch (error) {
      // A value v8.serialize can't copy
      console.debug(
        '[jsHost]',
        this.options.label,
        'send failed:',
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /** The host sent a frame that doesn't decode or is over the cap: it can't be trusted further. */
  private killForMessage(reason: string): void {
    console.debug('[jsHost]', this.options.label, 'killing the host:', reason);
    this.killReason ||= `killed: it sent a bad message (${reason})`;
    this.channel?.destroy();
    this.kill();
  }

  private receive(message: unknown): void {
    try {
      this.onMessage(message);
    } catch (error) {
      console.debug('[jsHost]', this.options.label, 'message handling failed:', error);
    }
  }

  private onMessage(message: unknown): void {
    if (this.awaitingReport) {
      this.receiveReport(message);
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const fields = message as Record<string, unknown>;
    switch (fields.type) {
      case 'ready':
        // Only the first one counts
        if (this.readyInfo === null && isReady(fields, this.options.backend)) {
          this.readyInfo = fields;
          this.onReady(fields);
        }
        return;
      case 'diag': {
        if (typeof fields.message !== 'string') return;
        const text = fields.message.slice(0, OUTPUT_LINE_CHARS);
        if (fields.level === 'error' && this.readyInfo === null) this.lastDiagError = text;
        console.debug('[jsHost]', this.options.label, String(fields.level).slice(0, 8), text);
        return;
      }
      case 'fs':
        this.onFs(fields.runId, fields.opId, fields.op, fields.args);
        return;
      case 'result': {
        if (typeof fields.runId !== 'string' || !this.runs.has(fields.runId)) return;
        this.finishRun(
          fields.runId,
          sanitizeRunResult(fields.result, this.options.maxConsoleEntries)
        );
        return;
      }
    }
  }

  /**
   * A chain's first frame. Anything else first (a `ready` included) means
   * the chain isn't what the server started, and kills it.
   */
  private receiveReport(message: unknown): void {
    this.awaitingReport = false;
    const report = parseJailLauncherReport(message);
    if (!report) {
      this.killForMessage("the first message wasn't the jail launcher's report");
      return;
    }
    this.launcherReport = report;
    this.options.chain?.cgroup?.started(this.spawnedExited ? undefined : this.child.pid);
    if (report.fatal) {
      this.launcherFatal = `the jail launcher refused to start the host: ${report.fatal}`;
      console.debug('[jsHost]', this.options.label, this.launcherFatal);
    }
  }

  private onFs(runId: unknown, opId: unknown, op: unknown, rawArgs: unknown): void {
    if (typeof runId !== 'string' || !Number.isInteger(opId)) return;
    const run = this.runs.get(runId);
    const args = run && isFsOpName(op) ? readFsArgs(op, rawArgs) : null;
    if (!run || !isFsOpName(op) || !args) {
      console.debug(
        '[jsHost]',
        this.options.label,
        'dropped an fs message:',
        runId.slice(0, 64),
        String(op).slice(0, 64)
      );
      return;
    }
    const limit = this.options.maxFsArgBytes;
    const tooBig = fsArgBytes(Array.isArray(rawArgs) ? rawArgs : []) > limit;
    run.chain = run.chain.then(async () => {
      const result = tooBig
        ? { ok: false as const, error: fsArgsTooBigMessage(op, limit) }
        : await run.fs(op, args).catch((error: unknown) => ({
            ok: false as const,
            error: error instanceof Error ? error.message : String(error),
          }));
      if (this.runs.get(runId) !== run) return;
      this.send({ type: 'fsResult', runId, opId: opId as number, result });
    });
  }

  private handleExit(reason: string): void {
    if (this.exited) return;
    this.exited = true;
    for (const runId of [...this.runs.keys()]) {
      this.finishRun(runId, errorResult(`The JavaScript engine host stopped (${reason})`));
    }
    const listeners = this.exitListeners;
    this.exitListeners = [];
    for (const listener of listeners) listener(reason);
  }

  private forwardOutput(stream: NodeJS.ReadableStream | null, name: string): void {
    if (!stream) return;
    let buffered = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      buffered += chunk;
      const lines = buffered.split('\n');
      // Only the start of an unfinished line is kept: a host could write
      // without ever ending one
      buffered = (lines.pop() ?? '').slice(0, OUTPUT_LINE_CHARS);
      for (const fullLine of lines) {
        if (!fullLine) continue;
        const line = fullLine.slice(0, OUTPUT_LINE_CHARS);
        if (name === 'stderr')
          this.stderrTail = [...this.stderrTail.slice(-(STDERR_KEPT - 1)), line];
        console.debug('[jsHost]', this.options.label, name, line);
      }
    });
  }
}

function isReady(
  message: Record<string, unknown>,
  backend: JsHostBackend
): message is Record<string, unknown> & HostReadyMessage {
  return (
    message.type === 'ready' &&
    message.backend === backend &&
    typeof message.isolate === 'boolean' &&
    typeof message.nodeVersion === 'string' &&
    typeof message.pid === 'number' &&
    (message.hostFilter === undefined || typeof message.hostFilter === 'boolean')
  );
}
