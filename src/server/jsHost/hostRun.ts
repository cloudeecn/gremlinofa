/**
 * One run in the engine host: the event-loop driver that mirrors
 * `JsVMContext` over a `GuestPort` (an isolate, or a `node:vm` context in a
 * worker thread).
 *
 * Guest code only runs inside port calls, and microtasks drain before a call
 * returns. Between calls the driver does what QuickJS's drain loop does:
 * queued fs ops first (one at a time, in order, then settled in one call),
 * then, once nothing else is pending, sleeps until the earliest timer and
 * fires every due one. Halt, fatal callback errors, the 300 s budget and the
 * result shapes follow `JsVMContext.evaluate` and `loadLibScripts`.
 *
 * The returned value stays in its guest encoding (flat JSON text) for the
 * parent to decode; console lines become text as they arrive, up to the
 * per-run console cap.
 */

import type { FsOpName, FsOpResult } from '../../shared/services/tools/jsvm/fsOps';
import type { ConsoleEntry, ConsoleLevel } from '../../shared/services/tools/jsvm/jsEngine';
import {
  JS_TIMEOUT_MESSAGE,
  formatJsError,
  stringifyJsValue,
} from '../../shared/services/tools/jsvm/jsFormat';
import {
  DEFAULT_SCRIPT_FILENAME,
  decodeGuestValue,
  flatEncoding,
  readGuestStatus,
  type EncodedValue,
  type GuestCommand,
  type GuestOp,
  type GuestSettlement,
  type GuestStatus,
} from './guestRuntime';
import {
  MAX_CONSOLE_CHARS,
  consoleTruncatedMessage,
  type HostDiagLevel,
  type HostRunMessage,
  type HostRunResult,
} from './protocol';

export type ScriptResult =
  | { kind: 'ok' }
  /** Compile error; `frame` is `file:line:col` (or `file:line`) when known */
  | { kind: 'syntax'; name: string; message: string; frame?: string }
  /** The script threw synchronously; `error` is already a dumped value */
  | { kind: 'threw'; error: unknown };

export type PortFailure = 'timeout' | 'oom' | 'killed' | 'crashed';

export class PortError extends Error {
  readonly failure: PortFailure;
  constructor(failure: PortFailure, message: string) {
    super(message);
    this.name = 'PortError';
    this.failure = failure;
  }
}

/** A fresh guest context with the runtime installed, for one run. */
export interface GuestPort {
  /** False once killed, crashed or out of memory. A timed-out isolate stays usable. */
  readonly alive: boolean;
  open(): Promise<void>;
  /** Run a global script; `track` hands its completion value to the guest as the main result. */
  runScript(
    code: string,
    filename: string,
    track: boolean,
    timeoutMs: number
  ): Promise<ScriptResult>;
  call(command: GuestCommand, arg: unknown, timeoutMs: number): Promise<unknown>;
  /** Stop the guest now, mid-call if need be. */
  kill(): void;
  /**
   * The run is over, called once per run, after `kill` if the run needed
   * one. The port may serve a later run with a fresh context (`VmPort`), or
   * go (`IsolatePort`).
   */
  release(): void;
}

export interface HostRunIo {
  /** Forward one fs op to the parent */
  fsOp(op: FsOpName, args: unknown[]): Promise<FsOpResult>;
  diag(level: HostDiagLevel, message: string): void;
}

/** Why the host stopped a run from outside the guest. */
export type RunAbort = 'timeout' | 'oom';

/** The host's own limits on a run (`HostSettings`, read from its environment). */
export interface HostRunLimits {
  /** Console lines the run keeps, main code and libraries together */
  maxConsoleEntries: number;
  /**
   * How long past a phase's deadline the driver waits before it kills the
   * port. The engine's own timeout normally ends the phase first; this
   * catches time it doesn't count, such as a guest blocked in console calls.
   */
  watchdogGraceMs: number;
}

/**
 * A console line as text per argument. A promise argument holds the pending
 * text until the guest reports its state.
 */
interface PendingEntry {
  level?: ConsoleLevel;
  parts: string[];
}

type LoopEnd =
  { kind: 'done' } | { kind: 'timeout' } | { kind: 'error'; text: string } | { kind: 'stopped' };

const CONSOLE_LEVELS: readonly ConsoleLevel[] = ['LOG', 'WARN', 'ERROR', 'INFO', 'DEBUG'];
const PENDING_PROMISE_TEXT = stringifyJsValue({ type: 'pending' });

function isConsoleLevel(level: unknown): level is ConsoleLevel {
  return (CONSOLE_LEVELS as readonly unknown[]).includes(level);
}

function toConsoleEntries(entries: readonly PendingEntry[]): ConsoleEntry[] {
  return entries.map(entry =>
    entry.level === undefined
      ? { message: entry.parts.join(' ') }
      : { level: entry.level, message: entry.parts.join(' ') }
  );
}

/**
 * A console argument as text. `stringifyJsValue` hands back undefined for a
 * symbol (`JSON.stringify` does), which QuickJS's `join(' ')` prints as nothing.
 * A value nested too deep to print reads as the error QuickJS's console
 * throws: the guest runtime throws it in the call, but a logged promise's
 * value arrives here after the call returned.
 */
function argumentText(dumped: unknown): string {
  try {
    return (stringifyJsValue(dumped) as string | undefined) ?? '';
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function textValue(text: string): EncodedValue {
  return ['s', text];
}

/** Characters an encoded console argument carries, before it is decoded. */
function encodedChars(part: unknown): number {
  if (!Array.isArray(part)) return 0;
  let chars = 0;
  for (const member of part) {
    if (typeof member === 'string') chars += member.length;
    else if (Array.isArray(member)) chars += encodedChars(member);
  }
  return chars;
}

export class HostRun {
  private readonly message: HostRunMessage;
  private readonly port: GuestPort;
  private readonly io: HostRunIo;
  private readonly limits: HostRunLimits;
  private readonly truncatedMessage: string;

  private phase: 'boot' | 'lib' | 'main' = 'boot';
  /** Console of the current phase: one library's output, or the main code's */
  private output: PendingEntry[] = [];
  private mainOutput: PendingEntry[] = [];
  private libraryOutput: ConsoleEntry[] = [];
  private readonly slots = new Map<number, { parts: string[]; index: number }>();
  /** Console at the moment a timer or microtask callback threw */
  private fatalSnapshot: PendingEntry[] | null = null;
  /** fs ops a library left queued when it failed; QuickJS runs them with the main code */
  private carriedOps: GuestOp[] = [];
  private consoleChars = 0;
  private consoleEntries = 0;
  private consoleTruncated = false;
  /** The phase output that last got the truncation marker */
  private markedOutput: PendingEntry[] | null = null;

  private finished = false;
  private abortReason: RunAbort | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private resolveResult!: (result: HostRunResult) => void;
  readonly result: Promise<HostRunResult>;

  constructor(message: HostRunMessage, port: GuestPort, io: HostRunIo, limits: HostRunLimits) {
    this.message = message;
    this.port = port;
    this.io = io;
    this.limits = limits;
    this.truncatedMessage = consoleTruncatedMessage(limits.maxConsoleEntries);
    this.result = new Promise(resolve => {
      this.resolveResult = resolve;
    });
  }

  get memoryLimitMb(): number {
    return this.message.memoryLimitMb;
  }

  start(): Promise<HostRunResult> {
    this.drive().then(
      result => this.finish(result),
      error => this.finish(this.failureResult(error))
    );
    return this.result;
  }

  /** Stop without a result (the parent gave up on the run). */
  cancel(): void {
    // Once finished, the port is no longer this run's to stop
    if (this.finished) return;
    this.finished = true;
    this.disarmWatchdog();
    this.wake();
    this.port.kill();
    this.port.release();
  }

  /**
   * Stop the run from outside the guest: the port dies, so the call in
   * flight fails and the run ends with the timeout or out-of-memory text.
   */
  abort(reason: RunAbort): void {
    if (this.finished) return;
    this.abortReason ??= reason;
    this.wake();
    this.port.kill();
  }

  /** A hook call from the guest. Its arguments come from guest code: check them. */
  onHostCall(args: unknown[]): void {
    if (this.finished) return;
    switch (args[0]) {
      case 'console':
        this.onConsole(args[1], args[2]);
        return;
      case 'halt':
        this.onHalt(typeof args[1] === 'string' ? args[1] : String(args[1]));
        return;
      case 'fatal':
        if (this.fatalSnapshot === null) this.fatalSnapshot = [...this.output];
        return;
      case 'slot':
        this.onSlot(args[1], args[2]);
        return;
    }
  }

  /**
   * Room under the console cap for `chars` more characters. Past the cap
   * every later line is dropped, and each phase's output gets one marker
   * line where its first dropped line would have been.
   */
  private claimConsole(chars: number): boolean {
    if (
      !this.consoleTruncated &&
      this.consoleEntries < this.limits.maxConsoleEntries &&
      this.consoleChars + chars <= MAX_CONSOLE_CHARS
    ) {
      this.consoleChars += chars;
      return true;
    }
    this.consoleTruncated = true;
    if (this.markedOutput !== this.output) {
      this.markedOutput = this.output;
      this.output.push({ parts: [this.truncatedMessage] });
    }
    return false;
  }

  private onConsole(level: unknown, parts: unknown): void {
    if (!isConsoleLevel(level) || !Array.isArray(parts)) return;
    // Checked on the encoded size first, so an oversized line isn't decoded
    const encodedSize = parts.reduce<number>((sum, part) => sum + encodedChars(part), 0);
    if (this.consoleTruncated || this.consoleChars + encodedSize > MAX_CONSOLE_CHARS) {
      this.claimConsole(Infinity);
      return;
    }
    const entry: PendingEntry = { level, parts: [] };
    const slots: Array<[number, number]> = [];
    parts.forEach((part, index) => {
      if (Array.isArray(part) && part[0] === 'P' && typeof part[1] === 'number') {
        entry.parts.push(PENDING_PROMISE_TEXT);
        slots.push([part[1], index]);
      } else {
        entry.parts.push(argumentText(decodeGuestValue(part)));
      }
    });
    const chars = entry.parts.reduce((sum, part) => sum + part.length + 1, 0);
    if (!this.claimConsole(chars)) return;
    this.consoleEntries++;
    for (const [slotId, index] of slots) this.slots.set(slotId, { parts: entry.parts, index });
    this.output.push(entry);
  }

  private onSlot(slotId: unknown, state: unknown): void {
    if (typeof slotId !== 'number') return;
    const target = this.slots.get(slotId);
    if (!target) return;
    this.slots.delete(slotId);
    if (encodedChars(state) > MAX_CONSOLE_CHARS) {
      this.claimConsole(Infinity);
      return;
    }
    const text = argumentText(decodeGuestValue(state));
    if (this.claimConsole(text.length)) target.parts[target.index] = text;
  }

  /**
   * In the main code, halt ends the run with the console as it was, even if
   * the code catches the throw: the port is killed. In a library it's only
   * the throw, as in QuickJS, whose halt flag the main evaluation resets.
   */
  private onHalt(haltMessage: string): void {
    if (this.phase !== 'main') return;
    const snapshot = [...this.output];
    this.finish(
      {
        value: textValue('Halted'),
        consoleOutput: [...toConsoleEntries(snapshot), { level: 'ERROR', message: haltMessage }],
        libraryConsoleOutput: this.libraryOutput,
        isError: true,
      },
      true
    );
  }

  /** `stopGuest`: the guest may still be running (a halt it caught), so the port is killed. */
  private finish(result: HostRunResult, stopGuest = false): void {
    if (this.finished) return;
    this.finished = true;
    this.disarmWatchdog();
    this.wake();
    // Deferred: a halt arrives from inside a guest call, and the isolate
    // can't be disposed from its own hook
    setImmediate(() => {
      if (stopGuest) this.port.kill();
      this.port.release();
    });
    this.resolveResult(result);
  }

  private sleepTimer: ReturnType<typeof setTimeout> | null = null;
  private sleepDone: (() => void) | null = null;

  /** Wait for a timer; `finish`, `cancel` and `abort` cut it short. */
  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      this.sleepDone = resolve;
      this.sleepTimer = setTimeout(() => this.wake(), ms);
    });
  }

  private wake(): void {
    if (this.sleepTimer !== null) clearTimeout(this.sleepTimer);
    this.sleepTimer = null;
    const done = this.sleepDone;
    this.sleepDone = null;
    done?.();
  }

  /** A phase's wall-clock bound, on top of the engine's own timeout. */
  private armWatchdog(deadline: number): void {
    this.disarmWatchdog();
    this.watchdog = setTimeout(
      () => this.abort('timeout'),
      Math.max(0, deadline - Date.now()) + this.limits.watchdogGraceMs
    );
  }

  private disarmWatchdog(): void {
    if (this.watchdog !== null) clearTimeout(this.watchdog);
    this.watchdog = null;
  }

  private remaining(deadline: number): number {
    return Math.max(1, Math.ceil(deadline - Date.now()));
  }

  private mainResult(
    value: EncodedValue,
    isError: boolean,
    entries = this.mainOutput
  ): HostRunResult {
    return {
      value,
      consoleOutput: toConsoleEntries(entries),
      libraryConsoleOutput: this.libraryOutput,
      isError,
    };
  }

  private errorResult(text: string, entries = this.mainOutput): HostRunResult {
    return this.mainResult(textValue(text), true, entries);
  }

  private outOfMemoryText(): string {
    return `Error: Out of memory: the script went over its ${this.message.memoryLimitMb} MB limit`;
  }

  private failureResult(error: unknown): HostRunResult {
    if (this.abortReason === 'timeout') return this.errorResult(JS_TIMEOUT_MESSAGE);
    if (this.abortReason === 'oom') return this.errorResult(this.outOfMemoryText());
    if (error instanceof PortError) {
      if (error.failure === 'timeout') return this.errorResult(JS_TIMEOUT_MESSAGE);
      if (error.failure === 'oom') return this.errorResult(this.outOfMemoryText());
    }
    return this.errorResult(`Error: ${errorText(error)}`);
  }

  private async drive(): Promise<HostRunResult> {
    await this.port.open();
    for (const lib of this.message.libs) {
      if (this.finished) break;
      await this.runLibrary(`${lib.dir}/${lib.name}`, lib.name, lib.code);
    }
    return this.runMain();
  }

  private async runLibrary(path: string, name: string, code: string): Promise<void> {
    const output: PendingEntry[] = [];
    this.phase = 'lib';
    this.output = output;
    this.fatalSnapshot = null;
    const deadline = Date.now() + this.message.timeoutMs;
    this.armWatchdog(deadline);
    try {
      const script = await this.port.runScript(code, path, false, this.remaining(deadline));
      if (script.kind === 'syntax') {
        this.io.diag('error', `Error loading ${path}: ${script.name}: ${script.message}`);
      } else if (script.kind === 'threw') {
        this.io.diag('error', `Error loading ${path}: ${formatJsError(script.error)}`);
      }
      // QuickJS drains a library's jobs even when its script threw
      const end = await this.loop(deadline);
      if (end.kind === 'error' || end.kind === 'timeout') {
        const text = end.kind === 'error' ? end.text : JS_TIMEOUT_MESSAGE;
        this.io.diag('error', `Error draining ${path}: ${text}`);
      }
    } catch (error) {
      // A timed-out isolate stays usable; a dead port ends the run
      if (!this.port.alive) throw error;
      this.io.diag('error', `Error loading ${path}: ${errorText(error)}`);
    } finally {
      this.disarmWatchdog();
      const kept = this.fatalSnapshot ?? output;
      if (kept.length > 0) {
        this.libraryOutput.push({ message: `=== Output of library ${name} ===` });
        this.libraryOutput.push(...toConsoleEntries(kept));
      }
    }
  }

  private async runMain(): Promise<HostRunResult> {
    await this.port.call('clearTimers', undefined, this.message.timeoutMs);
    this.phase = 'main';
    this.output = this.mainOutput;
    this.fatalSnapshot = null;
    const deadline = Date.now() + this.message.timeoutMs;
    this.armWatchdog(deadline);

    const script = await this.port.runScript(
      this.message.code,
      this.message.filename ?? DEFAULT_SCRIPT_FILENAME,
      true,
      this.remaining(deadline)
    );
    if (script.kind === 'syntax') {
      const stack = script.frame ? `    at ${script.frame}\n` : '';
      return this.errorResult(formatJsError({ name: script.name, message: script.message, stack }));
    }
    if (script.kind === 'threw') {
      return this.errorResult(formatJsError(script.error));
    }

    const end = await this.loop(deadline);
    if (end.kind === 'timeout') return this.errorResult(JS_TIMEOUT_MESSAGE);
    if (end.kind === 'error') {
      return this.errorResult(end.text, this.fatalSnapshot ?? this.mainOutput);
    }
    if (end.kind === 'stopped') return this.errorResult('Error: Run stopped');

    const outcome = await this.port.call('outcome', undefined, this.remaining(deadline));
    if (!Array.isArray(outcome) || outcome[0] === 'pending') {
      return this.errorResult('Error: Promise did not resolve within timeout');
    }
    if (outcome[0] === 'rejected') {
      return this.errorResult(formatJsError(decodeGuestValue(flatEncoding(outcome[1]))));
    }
    return this.mainResult(flatEncoding(outcome[1]), false);
  }

  /**
   * Drive one phase until no fs op or timer is left. Returns early when the
   * run finished elsewhere (halt, cancel), a callback threw, or the phase ran
   * past its deadline.
   */
  private async loop(deadline: number): Promise<LoopEnd> {
    let status: GuestStatus = readGuestStatus(
      await this.port.call('status', undefined, this.remaining(deadline))
    );
    for (;;) {
      if (this.finished) return { kind: 'stopped' };
      if (status.fatal) {
        this.carriedOps = status.ops;
        return { kind: 'error', text: formatJsError(decodeGuestValue(status.fatal)) };
      }
      if (Date.now() > deadline) {
        this.carriedOps = status.ops;
        return { kind: 'timeout' };
      }

      const ops = this.carriedOps.length > 0 ? [...this.carriedOps, ...status.ops] : status.ops;
      this.carriedOps = [];
      if (ops.length > 0) {
        const settlements: GuestSettlement[] = [];
        for (const [opId, op, args] of ops) {
          if (Date.now() > deadline) return { kind: 'timeout' };
          const result = await this.io.fsOp(op, args);
          if (this.finished) return { kind: 'stopped' };
          settlements.push(result.ok ? [opId, true, result.value] : [opId, false, result.error]);
        }
        await this.port.call('settle', settlements, this.remaining(deadline));
      } else if (status.timerCount > 0) {
        const waitMs = Math.min(status.earliest, deadline) - Date.now();
        if (waitMs > 0) await this.sleep(waitMs);
        if (this.finished) return { kind: 'stopped' };
        if (Date.now() > deadline) return { kind: 'timeout' };
        await this.port.call('fire', Date.now(), this.remaining(deadline));
      } else {
        return { kind: 'done' };
      }
      status = readGuestStatus(await this.port.call('status', undefined, this.remaining(deadline)));
    }
  }
}
