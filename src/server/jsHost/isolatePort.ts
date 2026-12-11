/**
 * `GuestPort` on an `isolated-vm` isolate: a fresh isolate and context per
 * run, on `isolated-vm`'s thread pool. The only host object the guest gets is
 * the hook `Reference`, inside the runtime's closure (`ISOLATE_BOOT_SOURCE`).
 */

import {
  DOMEXCEPTION_POLYFILL_SOURCE,
  SHARED_POLYFILL_SOURCES,
} from '../../shared/services/tools/jsvm/polyfillSources';
import {
  DEFAULT_SCRIPT_FILENAME,
  ISOLATE_BOOT_SOURCE,
  RUNTIME_FILENAME,
  TRACK_GLOBAL,
  type GuestCommand,
} from './guestRuntime';
import { PortError, type GuestPort, type ScriptResult } from './hostRun';

/** The part of `isolated-vm`'s API this port uses (the package is an optional dependency). */
interface IvmReference {
  apply(receiver: unknown, args: unknown[], options?: object): Promise<unknown>;
}
interface IvmScript {
  run(context: IvmContext, options?: object): Promise<unknown>;
  release(): void;
}
interface IvmContext {
  evalClosure(code: string, args: unknown[], options?: object): Promise<unknown>;
  release(): void;
}
interface IvmIsolate {
  readonly isDisposed: boolean;
  createContext(): Promise<IvmContext>;
  compileScript(
    code: string,
    options?: { filename?: string; lineOffset?: number }
  ): Promise<IvmScript>;
  dispose(): void;
}
export interface IvmModule {
  Isolate: new (options: { memoryLimit: number }) => IvmIsolate;
  Reference: new (value: unknown) => IvmReference;
}

/** Time allowed for the trusted polyfills, before any user code exists. */
const BOOT_TIMEOUT_MS = 10_000;

/** `isolated-vm` puts the location after the message: `Unexpected end of input [eval.js:1:11]`. */
const LOCATION_SUFFIX = / \[([^\]]*:\d+:\d+)\]$/;

export class IsolatePort implements GuestPort {
  private readonly ivm: IvmModule;
  private readonly memoryLimitMb: number;
  private readonly onHostCall: (args: unknown[]) => void;
  private isolate: IvmIsolate | null = null;
  private context: IvmContext | null = null;
  private drive: IvmReference | null = null;
  private killed = false;

  constructor(ivm: IvmModule, memoryLimitMb: number, onHostCall: (args: unknown[]) => void) {
    this.ivm = ivm;
    this.memoryLimitMb = memoryLimitMb;
    this.onHostCall = onHostCall;
  }

  get alive(): boolean {
    return !this.killed && this.isolate !== null && !this.isolate.isDisposed;
  }

  async open(): Promise<void> {
    this.isolate = new this.ivm.Isolate({ memoryLimit: this.memoryLimitMb });
    this.context = await this.isolate.createContext();
    const onHostCall = this.onHostCall;
    const hostRef = new this.ivm.Reference((...args: unknown[]) => {
      try {
        onHostCall(args);
      } catch (error) {
        console.debug('[jsHost] host call failed:', error);
      }
    });
    this.drive = (await this.context.evalClosure(ISOLATE_BOOT_SOURCE, [hostRef], {
      filename: RUNTIME_FILENAME,
      result: { reference: true },
    })) as IvmReference;

    for (const polyfill of [{ code: DOMEXCEPTION_POLYFILL_SOURCE }, ...SHARED_POLYFILL_SOURCES]) {
      const result = await this.runScript(
        polyfill.code,
        DEFAULT_SCRIPT_FILENAME,
        false,
        BOOT_TIMEOUT_MS
      );
      if (result.kind !== 'ok') throw new Error('A polyfill failed to load');
    }
    await this.call('installFs', undefined, BOOT_TIMEOUT_MS);
  }

  /**
   * `isolated-vm` fails a task that ends with a promise rejected and still
   * unhandled, reporting that rejection instead of the task's own result.
   * QuickJS ignores such promises, so the port works around it: the main code
   * runs as `TRACK_GLOBAL()(\n<code>\n)` (line offset -1 keeps positions),
   * which hands the result promise to the guest in the same task, and other
   * failed calls re-read their return value with `lastReturn`.
   */
  async runScript(
    code: string,
    filename: string,
    track: boolean,
    timeoutMs: number
  ): Promise<ScriptResult> {
    const isolate = this.requireIsolate();
    let script: IvmScript;
    try {
      script = track
        ? await isolate.compileScript(`${TRACK_GLOBAL}()(\n${code}\n)`, {
            filename,
            lineOffset: -1,
          })
        : await isolate.compileScript(code, { filename });
    } catch (error) {
      if (!this.alive || !(error instanceof Error)) throw this.portError(error);
      const located = LOCATION_SUFFIX.exec(error.message);
      return {
        kind: 'syntax',
        name: error.name,
        message: located ? error.message.slice(0, located.index) : error.message,
        frame: located?.[1],
      };
    }
    const startedAt = Date.now();
    try {
      if (track) await this.call('armTrack', TRACK_GLOBAL, timeoutMs);
      await script.run(this.context!, { timeout: Math.ceil(timeoutMs) });
      return { kind: 'ok' };
    } catch (error) {
      const portError = this.portError(error, startedAt, timeoutMs);
      if (portError.failure !== 'crashed') throw portError;
      // Either the script threw, or it left a rejected promise unhandled
      if (track && (await this.call('tracked', undefined, timeoutMs)) === true) {
        return { kind: 'ok' };
      }
      return { kind: 'threw', error: thrownValue(error) };
    } finally {
      script.release();
    }
  }

  async call(command: GuestCommand, arg: unknown, timeoutMs: number): Promise<unknown> {
    try {
      return await this.apply(command, arg, timeoutMs);
    } catch (error) {
      const portError = this.portError(error);
      if (portError.failure !== 'crashed') throw portError;
      return this.apply('lastReturn', undefined, timeoutMs);
    }
  }

  private async apply(command: GuestCommand, arg: unknown, timeoutMs: number): Promise<unknown> {
    this.requireIsolate();
    const startedAt = Date.now();
    try {
      return await this.drive!.apply(undefined, [command, arg], {
        arguments: { copy: true },
        result: { copy: true },
        timeout: Math.ceil(timeoutMs),
      });
    } catch (error) {
      throw this.portError(error, startedAt, timeoutMs);
    }
  }

  kill(): void {
    this.killed = true;
    if (this.isolate && !this.isolate.isDisposed) this.isolate.dispose();
  }

  /** An isolate serves a single run: unlike a vm worker, a new one starts no thread and loads no bundle. */
  release(): void {
    this.kill();
  }

  private requireIsolate(): IvmIsolate {
    if (!this.alive) throw new PortError('killed', 'The isolate is gone');
    return this.isolate!;
  }

  /**
   * Classify an `isolated-vm` failure. `crashed` means the guest threw (or
   * left a rejection unhandled), not a timeout, a disposal or the memory
   * limit. The isolate's state and the elapsed time decide, since guest code
   * can throw an error with any message.
   */
  private portError(error: unknown, startedAt = 0, timeoutMs = Infinity): PortError {
    if (error instanceof PortError) return error;
    const message = error instanceof Error ? error.message : String(error);
    const disposed = this.killed || this.isolate === null || this.isolate.isDisposed;
    if (disposed && message.includes('memory limit')) return new PortError('oom', message);
    if (disposed) return new PortError('killed', message);
    if (message === 'Script execution timed out.' && Date.now() - startedAt >= timeoutMs) {
      return new PortError('timeout', message);
    }
    return new PortError('crashed', message);
  }
}

/**
 * A value a script threw, as far as `isolated-vm` passes it out: primitives
 * as they are, an `Error` as its name, message and the guest's own frames.
 * Other objects arrive as a generic `Error` it makes up.
 */
function thrownValue(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const stack = typeof error.stack === 'string' ? error.stack : '';
  const boundary = stack.indexOf('    at (<isolated-vm boundary>)');
  const frames = (boundary === -1 ? stack : stack.slice(0, boundary))
    .split('\n')
    .filter(line => line.startsWith('    at '))
    .map(line => `${line}\n`)
    .join('');
  return { name: error.name, message: error.message, stack: frames };
}
