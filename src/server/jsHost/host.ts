/**
 * JavaScript engine host: a long-lived child of the server that runs the
 * javascript tool's code on V8. Bundled on its own to CommonJS
 * (`dist/server/jshost/host.js`) and started by `JsEngineManager` with an
 * empty environment apart from `GREMLIN_JSHOST_*` and `TZ`, Node's
 * permission model, and WebAssembly off.
 *
 * It holds no keys, no database and no VFS path: it sees code, library
 * sources and fs replies, and asks the parent for every fs op. Messages are
 * frames on fd 3 (`channel.ts`). The backend comes from
 * `GREMLIN_JSHOST_BACKEND`: `isolate` (`isolated-vm`, loaded from
 * `GREMLIN_JSHOST_IVM`) or `vm` (`node:vm` contexts in worker threads, a
 * fresh context per run, the workers kept between runs). The same file is
 * that worker's entry. In `v8-jail` (`GREMLIN_JSHOST_JAIL` set) the host
 * adds its own seccomp filter before it says it's ready (`jail/hostLock.ts`).
 */

import { createRequire } from 'node:module';
import net from 'node:net';
import { isMainThread } from 'node:worker_threads';
import type { FsOpResult } from '../../shared/services/tools/jsvm/fsOps';
import { FrameReader, encodeFrame, writeFrame } from './channel';
import { HostRun, type GuestPort } from './hostRun';
import { lockJailedHost } from './jail/hostLock';
import { JAIL_LOCK_FAILED, type JailHostReadyExtra } from './jail/jailProtocol';
import { IsolatePort, type IvmModule } from './isolatePort';
import { residentMemoryReader } from './residentMemory';
import { VmPort, VmPortPool, startVmWorker } from './vmPort';
import {
  ISOLATED_VM_LOAD_FAILED,
  JS_HOST_CHANNEL_FD,
  JS_HOST_ENV,
  fsArgBytes,
  fsArgsTooBigMessage,
  hostSettingsFromEnv,
  inMegabytes,
  messageLimitBytes,
  type HostDiagLevel,
  type HostRunMessage,
  type HostRunResult,
  type HostToParentMessage,
  type ParentToHostMessage,
} from './protocol';

interface ActiveRun {
  run: HostRun;
  fsWaits: Map<number, (result: FsOpResult) => void>;
}

/** Longest diag text sent; library errors can carry user-sized messages. */
const MAX_DIAG_CHARS = 16 * 1024;

/** How often the host checks its resident memory while runs are in flight. */
const MEMORY_CHECK_MS = 200;
/** Resident memory the host itself may use, besides what each run is allowed. */
const HOST_BASELINE_MB = 256;

function isRunMessage(message: ParentToHostMessage): message is HostRunMessage {
  return (
    message.type === 'run' &&
    typeof message.runId === 'string' &&
    typeof message.code === 'string' &&
    Array.isArray(message.libs) &&
    typeof message.timeoutMs === 'number' &&
    typeof message.memoryLimitMb === 'number'
  );
}

function errorResult(text: string): HostRunResult {
  return { value: ['s', text], consoleOutput: [], libraryConsoleOutput: [], isError: true };
}

function startHost(): void {
  const backend = process.env[JS_HOST_ENV.backend];
  const settings = hostSettingsFromEnv(process.env);
  const { maxFsArgBytes } = settings;
  const maxMessageBytes = messageLimitBytes(maxFsArgBytes);

  const socket = new net.Socket({ fd: JS_HOST_CHANNEL_FD, readable: true, writable: true });
  // The server's end closing means the server is gone
  const exitWithServer = () => process.exit(0);
  socket.on('end', exitWithServer);
  socket.on('close', exitWithServer);
  socket.on('error', exitWithServer);

  /**
   * Frame and write a message. False when it can't be serialized or is over
   * the size the server accepts (it would kill a host that sent it).
   */
  const send = (message: HostToParentMessage, callback?: () => void): boolean => {
    let frame: ReturnType<typeof encodeFrame>;
    try {
      frame = encodeFrame(message);
    } catch {
      return false;
    }
    if (frame.bytes > maxMessageBytes) return false;
    writeFrame(socket, frame.buffers, callback);
    return true;
  };

  const diag = (level: HostDiagLevel, message: string): void => {
    send({ type: 'diag', level, message: message.slice(0, MAX_DIAG_CHARS) });
  };

  if (backend !== 'isolate' && backend !== 'vm') {
    send({ type: 'diag', level: 'error', message: `Unknown backend: ${backend}` }, () =>
      process.exit(1)
    );
    return;
  }

  let ivm: IvmModule | null = null;
  if (backend === 'isolate') {
    const ivmPath = process.env[JS_HOST_ENV.ivmPath] ?? '';
    try {
      ivm = createRequire(ivmPath)(ivmPath) as IvmModule;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      send({ type: 'diag', level: 'error', message: `${ISOLATED_VM_LOAD_FAILED}${message}` }, () =>
        process.exit(1)
      );
      return;
    }
  }

  const runs = new Map<string, ActiveRun>();

  // The isolate's memory limit doesn't count memory V8 commits outside the
  // ArrayBuffer allocator (resizable and growable buffers), nor does a
  // worker's heap limit count ArrayBuffers at all. A host past its budget
  // stops every run in flight, which ends them with the out-of-memory text.
  let memoryCheck: ReturnType<typeof setInterval> | null = null;
  const readResidentMb = residentMemoryReader();
  /** Set when the resident memory can't be read: no budget beats a host that crashes */
  let memoryCheckOff = false;
  const memoryBudgetMb = () => {
    let budgetMb = HOST_BASELINE_MB;
    for (const active of runs.values()) budgetMb += 2 * active.run.memoryLimitMb;
    return budgetMb;
  };
  /** The host's resident memory in MB, or null once it can't be read and the budget is off */
  const residentMb = (): number | null => {
    if (memoryCheckOff) return null;
    try {
      return readResidentMb();
    } catch (error) {
      memoryCheckOff = true;
      watchMemory();
      const message = error instanceof Error ? error.message : String(error);
      diag('warn', `resident memory can't be read (${message}); the host memory budget is off`);
      return null;
    }
  };
  const checkMemory = () => {
    const rssMb = residentMb();
    if (rssMb === null) return;
    const budgetMb = memoryBudgetMb();
    if (rssMb <= budgetMb) return;
    diag('warn', `resident memory ${Math.round(rssMb)} MB is over ${budgetMb} MB; stopping runs`);
    for (const active of runs.values()) active.run.abort('oom');
  };
  const watchMemory = () => {
    const wanted = runs.size > 0 && !memoryCheckOff;
    if (wanted && memoryCheck === null) {
      memoryCheck = setInterval(checkMemory, MEMORY_CHECK_MS);
    } else if (!wanted && memoryCheck !== null) {
      clearInterval(memoryCheck);
      memoryCheck = null;
    }
  };

  /**
   * Whether the host can keep a released vm port: its resident memory, the
   * port's leftovers and every run still in flight included, is within the
   * host's own share. The worker's own figures miss memory V8 commits
   * outside its accounting (resizable buffers), which stays resident until
   * V8 collects it. An idle port runs nothing, so what it keeps doesn't
   * grow: an idle host holds no more than its share, and a later run gets
   * all of its own. Judged against the in-flight runs' allowance instead, a
   * port released beside a heavy run would keep its leftovers once that run
   * ends. With no budget, nothing can be stopped for memory either.
   */
  const roomForIdlePort = (): boolean => {
    const rssMb = residentMb();
    return rssMb === null || rssMb <= HOST_BASELINE_MB;
  };

  const vmPorts = new VmPortPool(
    memoryLimitMb => new VmPort(__filename, memoryLimitMb, settings.watchdogGraceMs),
    roomForIdlePort
  );
  // The first port boots before the jail's lock below and every later one
  // after it: the lock's filter denies exec, not new threads
  if (backend === 'vm') vmPorts.warm(settings.memoryLimitMb);

  const createPort = (memoryLimitMb: number, onHostCall: (args: unknown[]) => void): GuestPort => {
    if (ivm) return new IsolatePort(ivm, memoryLimitMb, onHostCall);
    const port = vmPorts.take(memoryLimitMb);
    port.onHostCall = onHostCall;
    return port;
  };

  const sendResult = (runId: string, result: HostRunResult) => {
    if (send({ type: 'result', runId, result })) return;
    const fallback = errorResult(
      `Error: The result is too large to return (over the ${inMegabytes(maxMessageBytes)} MB limit)`
    );
    if (!send({ type: 'result', runId, result: fallback })) {
      diag('error', 'a run result could not be sent');
    }
  };

  const startRun = (message: HostRunMessage) => {
    if (runs.has(message.runId)) return;
    const memoryLimitMb =
      message.memoryLimitMb > 0 ? message.memoryLimitMb : settings.memoryLimitMb;
    const fsWaits = new Map<number, (result: FsOpResult) => void>();
    let nextOpId = 1;
    let run: HostRun | null = null;
    const port = createPort(memoryLimitMb, args => run?.onHostCall(args));
    run = new HostRun(
      { ...message, memoryLimitMb },
      port,
      {
        fsOp: (op, args) =>
          new Promise<FsOpResult>(resolve => {
            // Checked here too: the server kills a host whose message is over its cap
            if (fsArgBytes(args) > maxFsArgBytes) {
              resolve({ ok: false, error: fsArgsTooBigMessage(op, maxFsArgBytes) });
              return;
            }
            const opId = nextOpId++;
            fsWaits.set(opId, resolve);
            if (!send({ type: 'fs', runId: message.runId, opId, op, args })) {
              fsWaits.delete(opId);
              resolve({ ok: false, error: fsArgsTooBigMessage(op, maxFsArgBytes) });
            }
          }),
        diag,
      },
      settings
    );
    runs.set(message.runId, { run, fsWaits });
    watchMemory();
    run
      .start()
      .then(result => {
        if (runs.get(message.runId)?.run !== run) return;
        runs.delete(message.runId);
        watchMemory();
        sendResult(message.runId, result);
      })
      .catch((error: unknown) => diag('error', `run failed: ${String(error)}`));
  };

  const onMessage = (message: ParentToHostMessage) => {
    if (typeof message !== 'object' || message === null) return;
    switch (message.type) {
      case 'run':
        if (isRunMessage(message)) startRun(message);
        return;
      case 'fsResult': {
        const fsWaits = runs.get(message.runId)?.fsWaits;
        const resolve = fsWaits?.get(message.opId);
        if (!fsWaits || !resolve) return;
        fsWaits.delete(message.opId);
        resolve(message.result);
        return;
      }
      case 'cancel': {
        const active = runs.get(message.runId);
        if (!active) return;
        runs.delete(message.runId);
        watchMemory();
        active.run.cancel();
        for (const resolve of active.fsWaits.values()) {
          resolve({ ok: false, error: 'ECANCELED: operation canceled' });
        }
        return;
      }
    }
  };

  // The parent is trusted; a frame that doesn't decode is a bug, so stop
  const reader = new FrameReader({
    maxBodyBytes: Infinity,
    onMessage: message => onMessage(message as ParentToHostMessage),
    onBadFrame: reason => {
      diag('error', `bad frame from the server: ${reason}`);
      process.exit(1);
    },
  });
  socket.on('data', (chunk: Buffer) => reader.push(chunk));

  // In the jail: the second filter, now that the backend is loaded. A host
  // that can't add it must not say it's ready.
  let jailExtra: JailHostReadyExtra | null;
  try {
    jailExtra = lockJailedHost();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    send({ type: 'diag', level: 'error', message: `${JAIL_LOCK_FAILED}${message}` }, () =>
      process.exit(1)
    );
    return;
  }

  send({
    type: 'ready',
    backend,
    isolate: ivm !== null,
    nodeVersion: process.versions.node,
    pid: process.pid,
    ...jailExtra,
  });
}

if (isMainThread) {
  startHost();
} else {
  startVmWorker(__filename);
}
