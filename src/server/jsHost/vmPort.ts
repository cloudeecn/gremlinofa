/**
 * `GuestPort` on a `node:vm` context inside a worker thread (the
 * `v8-unsandboxed` mode). `vm` is no security boundary: the worker only gives
 * each run its own heap limit (`resourceLimits`) and a thread the host can
 * stop with `terminate()` for halt and timeouts.
 *
 * A worker takes tens of ms of CPU to boot and a fresh context in it about
 * one, so a port whose run ended cleanly goes back to the host's
 * `VmPortPool` and serves a later run with a new context. Anything that cut
 * a run short inside the worker (halt, a timeout, the memory limit, a failed
 * request) stops the worker instead, and so does a run that left work for
 * the worker's event loop (`LEFT_WORK_GUARD_SOURCE`).
 *
 * The worker runs the same engine host bundle; `startVmWorker` is its side.
 * Each command runs the guest synchronously, then waits for a `setImmediate`,
 * by which point Node has drained the microtasks it queued.
 */

import { getHeapStatistics } from 'node:v8';
import vm from 'node:vm';
import { Worker, parentPort } from 'node:worker_threads';
import {
  DOMEXCEPTION_POLYFILL_SOURCE,
  SHARED_POLYFILL_SOURCES,
} from '../../shared/services/tools/jsvm/polyfillSources';
import {
  DEFAULT_SCRIPT_FILENAME,
  GUEST_FACTORY_SOURCE,
  RUNTIME_FILENAME,
  decodeGuestValue,
  type GuestCommand,
} from './guestRuntime';
import { PortError, type GuestPort, type PortFailure, type ScriptResult } from './hostRun';

type WorkerRequest =
  | { id: number; kind: 'open' }
  /** Drop the context for a fresh one; the reply is the worker's memory in MB before the drop */
  | { id: number; kind: 'reset' }
  | {
      id: number;
      kind: 'script';
      code: string;
      filename: string;
      track: boolean;
      timeoutMs: number;
    }
  | { id: number; kind: 'call'; command: GuestCommand; arg: unknown };

type WorkerReply =
  | { type: 'reply'; id: number; ok: true; value: unknown }
  | { type: 'reply'; id: number; ok: false; failure: PortFailure; message: string };

type WorkerMessage =
  | WorkerReply
  | { type: 'hostCall'; args: unknown[] }
  /** The run's context left work for the worker's event loop: no other run on this worker */
  | { type: 'leftWork' };

const BOOT_TIMEOUT_MS = 10_000;

const MIB = 1024 * 1024;

/**
 * Memory (heap committed plus off-heap, ArrayBuffers included) a worker may
 * hold at the end of a run and still take another. A fresh one holds about
 * 14 MB. V8 collects what a dropped context held when it sees fit, not when
 * the run ends, and the host's memory budget only counts runs in flight:
 * past this, the leftovers would be charged to the next run, so the worker
 * is replaced.
 */
export const REUSABLE_WORKER_MAX_MB = 48;

const ignoreHostCall = () => {};

export class VmPort implements GuestPort {
  readonly memoryLimitMb: number;
  /** Receives the guest's hook calls; set by whoever takes the port for a run. */
  onHostCall: (args: unknown[]) => void = ignoreHostCall;
  /** Where `release` hands the port; the pool sets it, and a port of no pool is stopped. */
  onRelease: (port: VmPort) => void = port => port.kill();
  private readonly hostFile: string;
  /** Time a worker gets past a script's own `vm` timeout before it is stopped: the host's watchdog grace */
  private readonly scriptGraceMs: number;
  private worker: Worker | null = null;
  private opening: Promise<void> | null = null;
  /** Why the current worker is gone */
  private dead: PortError | null = null;
  /** `kill` was called: no worker starts again */
  private stopped = false;
  /** A request of this worker failed (its `vm` timeout, a worker error): it takes no other run */
  private failed = false;
  /** The run's context left work that runs after it (`LEFT_WORK_GUARD_SOURCE`): it takes no other run */
  private leftWork = false;
  /**
   * Hook calls reach `onHostCall` only once the context a run will use is
   * up, so none of a dropped context reaches the next run.
   */
  private contextReady = false;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: PortError) => void }
  >();

  constructor(hostFile: string, memoryLimitMb: number, scriptGraceMs: number) {
    this.hostFile = hostFile;
    this.memoryLimitMb = memoryLimitMb;
    this.scriptGraceMs = scriptGraceMs;
  }

  get alive(): boolean {
    return !this.stopped && this.worker !== null && this.dead === null;
  }

  /** Whether the worker can take another run: alive, idle, nothing failed in it and nothing left to run. */
  get reusable(): boolean {
    return this.alive && !this.failed && !this.leftWork && this.pending.size === 0;
  }

  /**
   * Starts the worker and its context, or waits for `recycle` to finish.
   * The host's pool opens ports ahead of the runs that take them.
   */
  open(): Promise<void> {
    this.opening ??= this.start();
    return this.opening;
  }

  /** The run is over: the pool keeps the port for another run, or stops it. */
  release(): void {
    this.onHostCall = ignoreHostCall;
    this.onRelease(this);
  }

  /**
   * Gives a released port a fresh context for its next run, and a fresh
   * worker when the old one holds too much memory or can't renew its
   * context. `open` waits for it, and fails only once the port is stopped
   * or no new worker boots.
   */
  recycle(): void {
    this.contextReady = false;
    const renewing = this.renew();
    // A run that takes the port sees a failure in `open`
    renewing.catch(() => {});
    this.opening = renewing;
  }

  private async renew(): Promise<void> {
    try {
      const workerMb = await this.request({ id: 0, kind: 'reset' }, BOOT_TIMEOUT_MS);
      if (typeof workerMb === 'number' && workerMb <= REUSABLE_WORKER_MAX_MB) {
        this.contextReady = true;
        return;
      }
    } catch {
      // Replaced below, like a worker that holds too much
    }
    if (this.stopped) throw this.dead ?? new PortError('killed', 'Stopped');
    this.fail(new PortError('killed', 'Replaced'));
    await this.start();
  }

  private async start(): Promise<void> {
    const worker = new Worker(this.hostFile, {
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: this.memoryLimitMb },
    });
    this.worker = worker;
    this.dead = null;
    this.failed = false;
    this.leftWork = false;
    // A replaced worker's late events concern it alone
    worker.on('message', (message: WorkerMessage) => {
      if (this.worker === worker) this.onMessage(message);
    });
    worker.on('error', (error: Error & { code?: string }) => {
      if (this.worker !== worker) return;
      const failure = error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'oom' : 'crashed';
      this.fail(new PortError(failure, error.message));
    });
    worker.on('exit', code => {
      if (this.worker === worker) this.fail(new PortError('killed', `Worker exited (${code})`));
    });
    await this.request({ id: 0, kind: 'open' }, BOOT_TIMEOUT_MS);
    this.contextReady = true;
  }

  async runScript(
    code: string,
    filename: string,
    track: boolean,
    timeoutMs: number
  ): Promise<ScriptResult> {
    const result = (await this.request(
      { id: 0, kind: 'script', code, filename, track, timeoutMs: Math.ceil(timeoutMs) },
      timeoutMs + this.scriptGraceMs
    )) as ScriptResult;
    // The worker sends a thrown value still encoded
    return result.kind === 'threw'
      ? { kind: 'threw', error: decodeGuestValue(result.error) }
      : result;
  }

  call(command: GuestCommand, arg: unknown, timeoutMs: number): Promise<unknown> {
    return this.request({ id: 0, kind: 'call', command, arg }, timeoutMs);
  }

  kill(): void {
    this.stopped = true;
    this.fail(new PortError('killed', 'Stopped'));
  }

  private request(request: WorkerRequest, timeoutMs: number): Promise<unknown> {
    if (this.dead) return Promise.reject(this.dead);
    const worker = this.worker;
    if (!worker) return Promise.reject(new PortError('killed', 'Not open'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      // No `vm` timeout covers a direct call into the context: stop the thread
      const timer = setTimeout(
        () => this.fail(new PortError('timeout', 'Script execution timed out.')),
        Math.max(1, timeoutMs)
      );
      this.pending.set(id, {
        resolve: value => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: error => {
          clearTimeout(timer);
          reject(error);
        },
      });
      worker.postMessage({ ...request, id });
    });
  }

  private onMessage(message: WorkerMessage): void {
    if (message.type === 'hostCall') {
      if (this.dead !== null || !this.contextReady) return;
      // As `IsolatePort` does: a throw here would end the host, and every run on it
      try {
        this.onHostCall(message.args);
      } catch (error) {
        console.debug('[jsHost] host call failed:', error);
      }
      return;
    }
    if (message.type === 'leftWork') {
      // It arrives before the reply of the call that left the work, so
      // before the run ends and the pool asks `reusable`
      this.leftWork = true;
      return;
    }
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.ok) {
      waiter.resolve(message.value);
    } else {
      this.failed = true;
      waiter.reject(new PortError(message.failure, message.message));
    }
  }

  private fail(error: PortError): void {
    if (this.dead === null) {
      this.dead = error;
      void this.worker?.terminate();
    }
    for (const waiter of this.pending.values()) waiter.reject(this.dead);
    this.pending.clear();
  }
}

/** Idle ports a host keeps: one for runs in turn, a second after runs at once. */
export const MAX_IDLE_VM_PORTS = 2;

/**
 * The vm backend's idle ports. Runs at once each take a port of their own (a
 * busy loop blocks its worker), and a released port that can take another
 * run waits here, while its worker renews its context. A port is booted
 * ahead of a run only at the start, and when a run's port is stopped and
 * none is left: a spare after every run would cost a boot per run.
 */
export class VmPortPool {
  private readonly createPort: (memoryLimitMb: number) => VmPort;
  /** Whether the host has room to keep a released port's leftovers (`host.ts`: its own share of memory) */
  private readonly hostHasRoom: () => boolean;
  private readonly maxIdle: number;
  /** Oldest released first: the one most likely done renewing */
  private readonly idle: VmPort[] = [];

  constructor(
    createPort: (memoryLimitMb: number) => VmPort,
    hostHasRoom: () => boolean,
    maxIdle = MAX_IDLE_VM_PORTS
  ) {
    this.createPort = createPort;
    this.hostHasRoom = hostHasRoom;
    this.maxIdle = maxIdle;
  }

  get idleCount(): number {
    return this.idle.length;
  }

  /** Opens a port for a later run. */
  warm(memoryLimitMb: number): void {
    const port = this.portOf(memoryLimitMb);
    this.idle.push(port);
    port.open().catch(() => this.drop(port));
  }

  /**
   * A port for a run of `memoryLimitMb`: an idle one, or a new one. Idle
   * ports of another limit are stopped, since the limit is their worker's.
   */
  take(memoryLimitMb: number): VmPort {
    for (const port of [...this.idle]) {
      if (port.alive && port.memoryLimitMb === memoryLimitMb) continue;
      this.drop(port);
      port.kill();
    }
    return this.idle.shift() ?? this.portOf(memoryLimitMb);
  }

  private portOf(memoryLimitMb: number): VmPort {
    const port = this.createPort(memoryLimitMb);
    port.onRelease = released => this.released(released);
    return port;
  }

  private released(port: VmPort): void {
    if (port.reusable && this.idle.length < this.maxIdle && this.hostHasRoom()) {
      port.recycle();
      this.idle.push(port);
      port.open().catch(() => this.drop(port));
      return;
    }
    port.kill();
    if (this.idle.length === 0) this.warm(port.memoryLimitMb);
  }

  private drop(port: VmPort): void {
    const index = this.idle.indexOf(port);
    if (index !== -1) this.idle.splice(index, 1);
  }
}

// ---------------------------------------------------------------------------
// Worker side
// ---------------------------------------------------------------------------

/**
 * `(reportLeftWork) => void`, run in each context before guest code. A reset
 * drops a context, not the tasks V8 queued for it on the worker's event
 * loop, and code they run would block or fill the worker with no run's
 * limit on it. Two builtins queue such tasks (WebAssembly, the third, is
 * off): an `Atomics.waitAsync` wait resolves on one, and a
 * FinalizationRegistry callback runs on one once its target is collected.
 * Both are wrapped so their first call reports it, and the port gives the
 * worker no other run. The originals stay reachable only in this closure.
 */
const LEFT_WORK_GUARD_SOURCE = String.raw`(function (reportLeftWork) {
  'use strict';
  const ReflectApply = Reflect.apply;
  const defineProperty = Object.defineProperty;
  let reported = false;
  function wrapMethod(owner, name) {
    const original = owner[name];
    const wrapped = {
      [name]() {
        // Reported before the call: if the report throws, nothing is left
        if (!reported) {
          reportLeftWork();
          reported = true;
        }
        return ReflectApply(original, this, arguments);
      },
    }[name];
    defineProperty(wrapped, 'length', { value: original.length });
    defineProperty(owner, name, { value: wrapped, writable: true, configurable: true });
  }
  wrapMethod(Atomics, 'waitAsync');
  wrapMethod(FinalizationRegistry.prototype, 'register');
})`;

function drainMicrotasks(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

/** `file:line` from Node's decorated SyntaxError stack (`eval.js:1\n<source>\n  ^`). */
function syntaxErrorFrame(error: Error, filename: string): string | undefined {
  const firstLine = error.stack?.split('\n', 1)[0] ?? '';
  return firstLine.startsWith(`${filename}:`) ? firstLine : undefined;
}

/**
 * Node formats a guest error with the worker realm's `Error.prepareStackTrace`
 * once the guest has deleted its own, and its default would print the host's
 * frames. This one keeps the guest runtime's shape for guest errors (frames
 * only, runtime frames hidden, cut at the first host frame) and V8's default
 * text for the worker's own errors.
 */
function installGuestStackFallback(hostFile: string): void {
  Error.prepareStackTrace = (error: unknown, sites: NodeJS.CallSite[]) => {
    if (error instanceof Error) {
      return `${Error.prototype.toString.call(error)}${sites.map(site => `\n    at ${site}`).join('')}`;
    }
    let text = '';
    for (const site of sites) {
      const file = site.getFileName();
      if (file === RUNTIME_FILENAME) continue;
      if (file === hostFile || file?.startsWith('node:')) break;
      text += `    at ${site}\n`;
    }
    return text;
  };
}

export function startVmWorker(hostFile: string): void {
  const port = parentPort!;
  // A rejected promise nobody handles is not an error here, as in QuickJS
  process.on('unhandledRejection', () => {});
  installGuestStackFallback(hostFile);

  let context: vm.Context;
  let drive: ((command: GuestCommand, arg?: unknown) => unknown) | null = null;
  /**
   * Counts contexts, so code of a dropped context that still runs on this
   * thread posts nothing. The builtins known to leave such code keep the
   * worker from another run (`LEFT_WORK_GUARD_SOURCE`); this covers any
   * other way.
   */
  let contextSerial = 0;

  /** `timeoutMs` undefined runs the script without a `vm` timeout (and the thread it starts). */
  const runScript = (
    code: string,
    filename: string,
    track: boolean,
    timeoutMs: number | undefined
  ): ScriptResult | { kind: 'timeout' } => {
    let script: vm.Script;
    try {
      script = new vm.Script(code, { filename });
    } catch (error) {
      const syntax = error as Error;
      return {
        kind: 'syntax',
        name: syntax.name,
        message: syntax.message,
        frame: syntaxErrorFrame(syntax, filename),
      };
    }
    const started = Date.now();
    try {
      const completion: unknown = script.runInContext(
        context,
        timeoutMs === undefined ? undefined : { timeout: timeoutMs }
      );
      if (track) drive!('track', completion);
      return { kind: 'ok' };
    } catch (error) {
      // Node's timeout error; the elapsed time keeps a guest object with the
      // same code from passing for one
      const code = (error as { code?: unknown } | null)?.code;
      if (
        code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' &&
        timeoutMs !== undefined &&
        Date.now() - started >= timeoutMs
      ) {
        return { kind: 'timeout' };
      }
      return { kind: 'threw', error: drive!('encode', error) };
    }
  };

  /** A fresh context with the guest runtime, the polyfills and `fs` installed. */
  const openContext = (): void => {
    const serial = ++contextSerial;
    const hostCall = (...args: unknown[]) => {
      if (serial === contextSerial) port.postMessage({ type: 'hostCall', args });
    };
    // A null-prototype sandbox: a plain object's prototype chain is the worker
    // realm's, so `globalThis.constructor.prototype` would be the worker's
    // Object.prototype, and a change to it would reach every later context
    context = vm.createContext(Object.create(null), {
      codeGeneration: { strings: true, wasm: true },
    });
    const factory = vm.runInContext(GUEST_FACTORY_SOURCE, context, {
      filename: RUNTIME_FILENAME,
    }) as (call: typeof hostCall, runtimeFile: string, hostFile: string) => typeof drive;
    drive = factory(hostCall, RUNTIME_FILENAME, hostFile);
    const guardLeftWork = vm.runInContext(LEFT_WORK_GUARD_SOURCE, context, {
      filename: RUNTIME_FILENAME,
    }) as (reportLeftWork: () => void) => void;
    guardLeftWork(() => {
      if (serial === contextSerial) port.postMessage({ type: 'leftWork' });
    });
    // No `vm` timeout: each would start a watchdog thread, every run. The
    // port's own timer on the open or reset request bounds them
    for (const polyfill of [{ code: DOMEXCEPTION_POLYFILL_SOURCE }, ...SHARED_POLYFILL_SOURCES]) {
      runScript(polyfill.code, DEFAULT_SCRIPT_FILENAME, false, undefined);
    }
    drive!('installFs');
  };

  const handle = async (request: WorkerRequest): Promise<WorkerReply> => {
    switch (request.kind) {
      case 'open': {
        openContext();
        await drainMicrotasks();
        return { type: 'reply', id: request.id, ok: true, value: undefined };
      }
      case 'reset': {
        // Read while the last run's context still holds what it kept: once
        // dropped, that is garbage V8 collects when it sees fit. This
        // isolate's figures only; `process.memoryUsage()` would also read
        // the process's resident memory from `/proc`, which the jail lacks
        const heap = getHeapStatistics();
        openContext();
        await drainMicrotasks();
        return {
          type: 'reply',
          id: request.id,
          ok: true,
          // ArrayBuffers count as external memory. A Node without the field
          // gives NaN, and the worker is replaced
          value: (heap.total_heap_size + heap.external_memory) / MIB,
        };
      }
      case 'script': {
        const result = runScript(request.code, request.filename, request.track, request.timeoutMs);
        await drainMicrotasks();
        if (result.kind === 'timeout') {
          return {
            type: 'reply',
            id: request.id,
            ok: false,
            failure: 'timeout',
            message: 'Script execution timed out.',
          };
        }
        return { type: 'reply', id: request.id, ok: true, value: result };
      }
      case 'call': {
        const value = drive!(request.command, request.arg);
        await drainMicrotasks();
        return { type: 'reply', id: request.id, ok: true, value };
      }
    }
  };

  port.on('message', (request: WorkerRequest) => {
    handle(request).then(
      reply => port.postMessage(reply),
      (error: unknown) =>
        port.postMessage({
          type: 'reply',
          id: request.id,
          ok: false,
          failure: 'crashed',
          message: error instanceof Error ? error.message : String(error),
        } satisfies WorkerReply)
    );
  });
}
