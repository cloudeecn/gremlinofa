/**
 * The guest half of the V8 engine: JavaScript that runs inside every fresh
 * context (an `isolated-vm` isolate or a `node:vm` context) before user code,
 * plus the host-side decoding of what it reports.
 *
 * It rebuilds what `JsVMContext` gives QuickJS code: `console` with five
 * levels, `setTimeout` / `setInterval` (single fire, real delay) and their
 * `clear*`, `halt`, `queueMicrotask`, `performance`, `fs` / `__fs`, and the
 * QuickJS `dump` rules for console arguments and the result. Timers and fs
 * calls are queued in the guest; the host's driver (`hostRun.ts`) pulls them
 * with `status` and answers with `settle` / `fire`, so guest code only ever
 * runs inside a host call and microtasks drain before the call returns.
 *
 * The source captures every intrinsic it uses before user code runs and is
 * strict throughout, so V8 hides its frames' functions and receivers from
 * `Error.prepareStackTrace` call sites. Host hooks live in closures only.
 *
 * Everything the guest hands the host is flat: dumped values travel as their
 * JSON text (`EncodedValue`), never as object graphs, since a deep graph
 * would overflow a structured-clone decoder on the way to the server.
 */

import type { FsOpName } from '../../shared/services/tools/jsvm/fsOps';
import type { ConsoleLevel } from '../../shared/services/tools/jsvm/jsEngine';
import {
  MAX_PRINTED_DEPTH,
  TOO_DEEP_TO_PRINT_MESSAGE,
} from '../../shared/services/tools/jsvm/jsFormat';

/** Script name of the runtime; its stack frames are hidden from user code. */
export const RUNTIME_FILENAME = 'gremlin:runtime';

/** QuickJS's name for evaluated code, used for polyfills and the main code. */
export const DEFAULT_SCRIPT_FILENAME = 'eval.js';

/**
 * QuickJS `dump` output, encoded so it survives a structured-clone copy:
 * `u` undefined, `s` string, `n` number, `b` bigint (decimal text), `y` symbol
 * (key, registered), `j` the JSON text QuickJS's `QTS_Dump` produces (or its
 * `toString` fallback), `p` a promise state for console arguments (never
 * nested in another `p`).
 */
export type EncodedValue =
  | ['u']
  | ['s', string]
  | ['n', number]
  | ['b', string]
  | ['y', string, boolean]
  | ['j', string]
  | ['p', 'pending']
  | ['p', 'fulfilled' | 'rejected', EncodedValue];

/** A console argument: a value, or a promise slot the guest reports later. */
export type EncodedConsoleArg = EncodedValue | ['P', number];

export type GuestOp = [opId: number, op: FsOpName, args: unknown[]];

/** What the guest reports after each call, once its microtasks have drained. */
export interface GuestStatus {
  ops: GuestOp[];
  timerCount: number;
  /** Earliest timer wake time (ms since epoch); Infinity without timers */
  earliest: number;
  /** A timer or `queueMicrotask` callback threw: QuickJS ends the run with it */
  fatal: EncodedValue | null;
}

export type GuestOutcome = ['pending'] | ['fulfilled' | 'rejected', EncodedValue];

/** `[opId, ok, value or error message]` */
export type GuestSettlement = [opId: number, ok: boolean, payload: unknown];

export type GuestCommand =
  | 'status'
  | 'settle'
  | 'fire'
  | 'track'
  | 'armTrack'
  | 'tracked'
  | 'outcome'
  | 'clearTimers'
  | 'installFs'
  | 'encode'
  | 'lastReturn';

/** Global the isolate backend wraps the main code in; it deletes itself on first call. */
export const TRACK_GLOBAL = '__gremlinTrack';

/**
 * Host hooks the guest calls: `['console', level, args]`, `['halt', message]`,
 * `['fatal']` (snapshot point for a run-ending callback error) and
 * `['slot', slotId, promiseState]`.
 */
export type HostCall =
  | ['console', ConsoleLevel, EncodedConsoleArg[]]
  | ['halt', string]
  | ['fatal']
  | ['slot', number, EncodedValue];

/**
 * `(hostCall, runtimeFile, hostFile) => drive`. `hostFile` is the engine
 * host's own bundle in the `node:vm` backend, where host frames share the
 * stack with guest frames; stack traces stop at the first of them.
 */
export const GUEST_FACTORY_SOURCE = String.raw`(function (hostCall, runtimeFile, hostFile) {
  'use strict';
  const G = globalThis;
  const ReflectApply = Reflect.apply;
  const defineProperty = Object.defineProperty;
  const createObject = Object.create;
  const getPrototypeOf = Object.getPrototypeOf;
  const objectKeys = Object.keys;
  const objectToString = Object.prototype.toString;
  const jsonStringify = JSON.stringify;
  const jsonParse = JSON.parse;
  const dateNow = Date.now;
  const StringCtor = String;
  const ErrorCtor = Error;
  const TypeErrorCtor = TypeError;
  const symbolToStringTag = Symbol.toStringTag;
  const PromiseCtor = Promise;
  const promiseThen = Promise.prototype.then;
  const resolvedPromise = Promise.resolve();
  const symbolKeyFor = Symbol.keyFor;
  const symbolDescription = Object.getOwnPropertyDescriptor(Symbol.prototype, 'description').get;
  const ArrayBufferCtor = ArrayBuffer;
  const arrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
  const sharedByteLength = typeof SharedArrayBuffer === 'function'
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength').get
    : undefined;
  const isView = ArrayBuffer.isView;
  const Uint8ArrayCtor = Uint8Array;
  const typedArraySet = getPrototypeOf(Uint8Array.prototype).set;
  const isArray = Array.isArray;
  const arraySort = Array.prototype.sort;
  const stringSlice = String.prototype.slice;
  const stringCharCodeAt = String.prototype.charCodeAt;
  const RangeErrorCtor = RangeError;

  // --- Stack traces: QuickJS's shape (frames only, one per line, each ending
  // in a newline), without the runtime's own frames.
  function formatStack(error, sites) {
    let text = '';
    for (let i = 0; i < sites.length; i++) {
      const site = sites[i];
      const file = site.getFileName();
      if (file === runtimeFile) continue;
      if (hostFile !== null && typeof file === 'string' &&
          (file === hostFile || ReflectApply(stringSlice, file, [0, 5]) === 'node:')) break;
      text += '    at ' + site + '\n';
    }
    return text;
  }
  defineProperty(ErrorCtor, 'prepareStackTrace', { value: formatStack, writable: true, configurable: true });

  // QuickJS-ng tags its global object
  defineProperty(G, symbolToStringTag, { value: 'global', configurable: true });

  // An error the QuickJS bridge raises from host code: quickjs-emscripten's
  // newError, a plain Error whose name and message are own enumerable
  // properties, in that order. Defined rather than assigned, so a setter or a
  // read-only property on Error.prototype can't get in the way.
  function bridgeError(name, message) {
    const error = new ErrorCtor();
    if (name !== undefined) ownProperty(error, 'name', name);
    ownProperty(error, 'message', message);
    return error;
  }
  function ownProperty(target, key, value) {
    defineProperty(target, key, { value: value, writable: true, enumerable: true, configurable: true });
  }

  // --- QuickJS dump
  function toStr(value) {
    if (typeof value === 'symbol') return '';
    try { return StringCtor(value); } catch (e) { return ''; }
  }

  const COPIED_PROPS = ['name', 'message', 'stack'];

  // QTS_Dump: a JSON round trip that also copies name, message and stack
  // (own or inherited) when the round trip lost them; ToString when JSON fails.
  function dumpText(value) {
    let json;
    try { json = jsonStringify(value); } catch (e) { return toStr(value); }
    if (json === undefined) return toStr(value);
    const props = jsonParse(json);
    if (props !== null) {
      for (let i = 0; i < 3; i++) {
        const name = COPIED_PROPS[i];
        if (props[name] !== undefined) continue;
        let source;
        try { source = value[name]; } catch (e) { continue; }
        if (source === undefined) continue;
        try { props[name] = source; } catch (e) { /* a primitive takes no props */ }
      }
    }
    try {
      const text = jsonStringify(props);
      return text === undefined ? toStr(value) : text;
    } catch (e) {
      return toStr(value);
    }
  }

  function encode(value) {
    switch (typeof value) {
      case 'string': return ['s', value];
      case 'number': return ['n', value];
      case 'bigint': return ['b', toStr(value)];
      case 'undefined': return ['u'];
      case 'symbol': {
        const key = symbolKeyFor(value);
        if (key !== undefined) return ['y', key, true];
        const description = ReflectApply(symbolDescription, value, []);
        return ['y', description === undefined ? 'undefined' : description, false];
      }
    }
    return ['j', dumpText(value)];
  }

  // --- Run-ending callback errors (timers, queueMicrotask)
  let fatal = null;
  function fail(error) {
    if (fatal !== null) return;
    fatal = encode(error);
    hostCall('fatal');
  }

  // --- performance and queueMicrotask, as QuickJS-ng has them
  const timeOrigin = dateNow();
  const performance = {
    now() { return dateNow() - timeOrigin; },
  };
  defineProperty(performance, 'timeOrigin', { value: timeOrigin, enumerable: true });
  G.performance = performance;

  const microtaskHolder = {
    queueMicrotask(callback) {
      if (typeof callback !== 'function') throw new TypeErrorCtor('not a function');
      // QuickJS-ng calls it with the global object as this
      ReflectApply(promiseThen, resolvedPromise, [function () {
        try { ReflectApply(callback, G, []); } catch (e) { fail(e); }
      }]);
    },
  };
  defineProperty(G, 'queueMicrotask', {
    value: microtaskHolder.queueMicrotask, writable: true, configurable: true,
  });

  // --- console. A promise argument is dumped as its state at log time: its
  // reactions are queued before a marker queued right after, so whichever
  // runs first tells whether it had settled. The host gets a slot id first
  // and the state once a microtask has run. V8 has no side-effect-free read
  // of a promise's state, so a Promise subclass runs its species constructor
  // here; QuickJS reads the state directly.
  let nextSlot = 1;
  function watchPromise(value) {
    const slot = nextSlot;
    let reported = false;
    function report(state) {
      if (reported) return;
      reported = true;
      hostCall('slot', slot, state);
    }
    try {
      ReflectApply(promiseThen, value, [
        function (result) { report(['p', 'fulfilled', encode(result)]); },
        function (reason) { report(['p', 'rejected', encode(reason)]); },
      ]);
    } catch (e) {
      return 0;
    }
    nextSlot++;
    ReflectApply(promiseThen, resolvedPromise, [function () { report(['p', 'pending']); }]);
    return slot;
  }

  // A console argument nested past the printed depth throws where QuickJS's
  // console does: in the call. Counted on the dump's JSON text, which is what
  // the host parses and prints.
  const MAX_PRINTED_DEPTH = ${MAX_PRINTED_DEPTH};
  const TOO_DEEP_TO_PRINT_MESSAGE = ${JSON.stringify(TOO_DEEP_TO_PRINT_MESSAGE)};
  function jsonNestedTooDeep(text) {
    let depth = 0;
    let inString = false;
    for (let i = 0; i < text.length; i++) {
      const code = ReflectApply(stringCharCodeAt, text, [i]);
      if (inString) {
        if (code === 92) i++;
        else if (code === 34) inString = false;
      } else if (code === 34) {
        inString = true;
      } else if (code === 91 || code === 123) {
        if (++depth > MAX_PRINTED_DEPTH) return true;
      } else if (code === 93 || code === 125) {
        depth--;
      }
    }
    return false;
  }

  function consoleMethod(name, level) {
    const holder = {
      [name](...args) {
        const parts = [];
        for (let i = 0; i < args.length; i++) {
          const value = args[i];
          if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
            const slot = watchPromise(value);
            if (slot !== 0) {
              parts[i] = ['P', slot];
              continue;
            }
          }
          parts[i] = encode(value);
          if (parts[i][0] === 'j' && jsonNestedTooDeep(parts[i][1])) {
            throw new RangeErrorCtor(TOO_DEEP_TO_PRINT_MESSAGE);
          }
        }
        hostCall('console', level, parts);
      },
    };
    return holder[name];
  }

  const consoleObject = {
    log: consoleMethod('log', 'LOG'),
    warn: consoleMethod('warn', 'WARN'),
    error: consoleMethod('error', 'ERROR'),
    info: consoleMethod('info', 'INFO'),
    debug: consoleMethod('debug', 'DEBUG'),
  };
  delete G.console;
  G.console = consoleObject;

  // --- Timers: guest-side registry; the host fires the due ones
  const timers = createObject(null);
  let timerCount = 0;
  let nextTimerId = 1;
  let timerSeq = 0;

  // Argument handling copies JsVMContext's bridge, error objects included.
  // Numbers convert with ToNumber, which throws on a BigInt where Number()
  // wouldn't; the bridge reads NaN then.
  function schedule(args) {
    if (args.length === 0) {
      throw bridgeError('TypeError', "Cannot read properties of undefined (reading 'dup')");
    }
    const id = nextTimerId++;
    let delay = 0;
    if (args.length > 1) {
      let raw;
      try { raw = +args[1]; } catch (e) { raw = NaN; }
      delay = raw > 0 && raw !== Infinity ? raw : 0;
    }
    timers[id] = { id: id, callback: args[0], wakeAt: dateNow() + delay, seq: timerSeq++ };
    timerCount++;
    return id;
  }

  function cancel(args) {
    if (args.length === 0) {
      throw bridgeError('TypeError', "Cannot read properties of undefined (reading 'owner')");
    }
    let id;
    try { id = +args[0]; } catch (e) { return; }
    if (timers[id] !== undefined) {
      delete timers[id];
      timerCount--;
    }
  }

  function clearTimers() {
    for (const key in timers) delete timers[key];
    timerCount = 0;
  }

  // Every due timer in (wakeAt, seq) order within one call; microtasks run
  // after all of them, as in QuickJS. The first throw ends the batch.
  function fireDue(now) {
    const due = [];
    for (const key in timers) {
      const timer = timers[key];
      if (timer.wakeAt <= now) due[due.length] = timer;
    }
    ReflectApply(arraySort, due, [function (a, b) { return a.wakeAt - b.wakeAt || a.seq - b.seq; }]);
    for (let i = 0; i < due.length; i++) {
      const timer = due[i];
      if (timers[timer.id] !== timer) continue;
      delete timers[timer.id];
      timerCount--;
      if (typeof timer.callback !== 'function') {
        fail(new TypeErrorCtor('not a function'));
        return;
      }
      try {
        ReflectApply(timer.callback, undefined, []);
      } catch (e) {
        fail(e);
        return;
      }
    }
  }

  const timerHolder = {
    setTimeout(...args) { return schedule(args); },
    setInterval(...args) { return schedule(args); },
    clearTimeout(...args) { cancel(args); },
    clearInterval(...args) { cancel(args); },
    halt(...args) {
      hostCall('halt', args.length === 0 ? 'Halted' : toStr(args[0]));
      throw bridgeError('Error', '__HALT__');
    },
  };
  G.setTimeout = timerHolder.setTimeout;
  G.setInterval = timerHolder.setInterval;
  G.clearTimeout = timerHolder.clearTimeout;
  G.clearInterval = timerHolder.clearInterval;
  G.halt = timerHolder.halt;

  // --- fs: marshal like the QuickJS bridge, queue for the host
  const pendingOps = createObject(null);
  let queuedOps = [];
  let nextOpId = 1;

  function queueOp(op, args) {
    const id = nextOpId++;
    let resolve;
    let reject;
    const promise = new PromiseCtor(function (res, rej) { resolve = res; reject = rej; });
    pendingOps[id] = { resolve: resolve, reject: reject };
    queuedOps[queuedOps.length] = [id, op, args];
    return promise;
  }

  function copyBytes(view) {
    const buffer = new ArrayBufferCtor(view.length);
    ReflectApply(typedArraySet, new Uint8ArrayCtor(buffer), [view]);
    return buffer;
  }

  // A copy of an ArrayBuffer's (or SharedArrayBuffer's) bytes, or null. A
  // detached buffer passes the length check and then can't be viewed; the
  // QuickJS bridge rejects it as bad data, so null it is.
  function bufferCopy(value) {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return null;
    try {
      ReflectApply(arrayBufferByteLength, value, []);
    } catch (e) {
      if (sharedByteLength === undefined) return null;
      try { ReflectApply(sharedByteLength, value, []); } catch (e2) { return null; }
    }
    try { return copyBytes(new Uint8ArrayCtor(value)); } catch (e) { return null; }
  }

  // A buffer, the value's .buffer (a typed array sends its whole buffer), a
  // string, or null for anything else
  function writeData(data) {
    const direct = bufferCopy(data);
    if (direct !== null) return direct;
    let buffer;
    try { buffer = data.buffer; } catch (e) { buffer = undefined; }
    if (typeof buffer === 'object') {
      const viaProp = bufferCopy(buffer);
      if (viaProp !== null) return viaProp;
    }
    return typeof data === 'string' ? data : null;
  }

  // Option bags and rm targets: the dump's encoding, parsed by the server
  function optionsBag(value) {
    return typeof value === 'object' ? encode(value) : ['u'];
  }

  // Fresh guest-realm values for what the host sent back (a node:vm context
  // would otherwise get the worker realm's objects)
  function toGuest(value) {
    if (value === null || typeof value !== 'object') return value;
    if (ReflectApply(objectToString, value, []) === '[object ArrayBuffer]') {
      return copyBytes(new Uint8ArrayCtor(value));
    }
    if (isView(value)) {
      return copyBytes(new Uint8ArrayCtor(value.buffer, value.byteOffset, value.byteLength));
    }
    if (isArray(value)) {
      const list = [];
      for (let i = 0; i < value.length; i++) list[i] = toGuest(value[i]);
      return list;
    }
    const object = {};
    const keys = objectKeys(value);
    for (let i = 0; i < keys.length; i++) object[keys[i]] = toGuest(value[keys[i]]);
    return object;
  }

  function settle(results) {
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const entry = pendingOps[result[0]];
      if (entry === undefined) continue;
      delete pendingOps[result[0]];
      if (result[1]) entry.resolve(toGuest(result[2]));
      else entry.reject(bridgeError(undefined, toStr(result[2])));
    }
  }

  function installFs() {
    const fs = {};
    function defineOp(name, requiredCount, marshal) {
      const holder = {
        [name](...args) {
          // A missing required argument skips marshalling: the host rejects
          // the call before reading any argument
          for (let i = 0; i < requiredCount; i++) {
            if (i >= args.length || args[i] === undefined) {
              const presence = [];
              for (let j = 0; j < i; j++) presence[j] = null;
              presence[i] = undefined;
              return queueOp(name, presence);
            }
          }
          return queueOp(name, marshal(args));
        },
      };
      fs[name] = holder[name];
    }
    function pathOnly(args) { return [toStr(args[0])]; }

    defineOp('readFile', 1, function (args) {
      return [toStr(args[0]), args.length > 1 ? toStr(args[1]) : undefined];
    });
    defineOp('writeFile', 2, function (args) { return [toStr(args[0]), writeData(args[1])]; });
    defineOp('appendFile', 2, function (args) {
      return [toStr(args[0]), typeof args[1] === 'string' ? args[1] : null];
    });
    defineOp('exists', 1, pathOnly);
    defineOp('mkdir', 1, function (args) { return [toStr(args[0]), optionsBag(args[1])]; });
    defineOp('readdir', 1, pathOnly);
    defineOp('unlink', 1, pathOnly);
    defineOp('rmdir', 1, pathOnly);
    defineOp('rm', 1, function (args) { return [encode(args[0]), optionsBag(args[1])]; });
    defineOp('rename', 2, function (args) { return [toStr(args[0]), toStr(args[1])]; });
    defineOp('stat', 1, pathOnly);
    G.fs = fs;
    G.__fs = fs;
  }

  // --- The main script's completion value, read once the loop is done
  let mainState = null;
  function track(value) {
    mainState = ['pending'];
    try {
      ReflectApply(promiseThen, value, [
        function (result) { mainState = ['fulfilled', result]; },
        function (reason) { mainState = ['rejected', reason]; },
      ]);
    } catch (e) {
      mainState = ['fulfilled', value];
    }
    return value;
  }

  // The isolate backend runs the main code as TRACK_GLOBAL()(code), so the
  // result promise gets its handler within the same task (see isolatePort).
  // The global removes itself before any user code runs.
  function armTrack(name) {
    defineProperty(G, name, {
      value: function () { delete G[name]; return track; },
      writable: true,
      configurable: true,
    });
  }

  function status() {
    const ops = queuedOps;
    queuedOps = [];
    let earliest = Infinity;
    for (const key in timers) {
      const wakeAt = timers[key].wakeAt;
      if (wakeAt < earliest) earliest = wakeAt;
    }
    const failure = fatal;
    fatal = null;
    return [ops, timerCount, earliest, failure];
  }

  function run(command, arg) {
    switch (command) {
      case 'status': return status();
      case 'settle': settle(arg); return undefined;
      case 'fire': fireDue(arg); return undefined;
      case 'track': track(arg); return undefined;
      case 'armTrack': armTrack(arg); return undefined;
      case 'tracked': return mainState !== null;
      case 'outcome':
        if (mainState === null || mainState[0] === 'pending') return ['pending'];
        return [mainState[0], encode(mainState[1])];
      case 'clearTimers': clearTimers(); return undefined;
      case 'installFs': installFs(); return undefined;
      case 'encode': return encode(arg);
    }
    return undefined;
  }

  // lastReturn: isolated-vm fails a call that left a promise rejected
  // without a handler, after the call completed; the host then asks again.
  let lastReturn;
  return function drive(command, arg) {
    if (command === 'lastReturn') return lastReturn;
    lastReturn = undefined;
    lastReturn = run(command, arg);
    return lastReturn;
  };
})`;

/**
 * `evalClosure` body for the isolate backend: `$0` is the host hook's
 * `Reference`, kept in this closure; the guest only sees a plain function.
 */
export const ISOLATE_BOOT_SOURCE = `'use strict';
const hostRef = $0;
const callOptions = { __proto__: null, arguments: { __proto__: null, copy: true } };
return (${GUEST_FACTORY_SOURCE})(
  function (...args) { hostRef.applySync(undefined, args, callOptions); },
  ${JSON.stringify(RUNTIME_FILENAME)},
  null
);`;

// ---------------------------------------------------------------------------
// Host side
// ---------------------------------------------------------------------------

/**
 * The QuickJS `dump` result an encoded guest value stands for, or undefined
 * for anything that isn't an encoding. `JSON.parse` doesn't recurse, so deep
 * JSON text decodes without overflowing the stack.
 */
export function decodeGuestValue(encoded: unknown): unknown {
  if (Array.isArray(encoded) && encoded[0] === 'p') {
    if (encoded[1] === 'fulfilled') return { type: 'fulfilled', value: decodeScalar(encoded[2]) };
    if (encoded[1] === 'rejected') return { type: 'rejected', error: decodeScalar(encoded[2]) };
    return { type: 'pending' };
  }
  return decodeScalar(encoded);
}

/** Any encoding but a promise state. */
function decodeScalar(encoded: unknown): unknown {
  if (!Array.isArray(encoded)) return undefined;
  switch (encoded[0]) {
    case 'u':
      return undefined;
    case 's':
    case 'n':
      return encoded[1];
    case 'b':
      try {
        return BigInt(String(encoded[1]));
      } catch {
        return String(encoded[1]);
      }
    case 'y':
      return encoded[2] === true ? Symbol.for(String(encoded[1])) : Symbol(String(encoded[1]));
    case 'j': {
      const text = String(encoded[1]);
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
  }
  return undefined;
}

const ENCODING_TAGS: ReadonlySet<unknown> = new Set(['u', 's', 'n', 'b', 'y', 'j']);

function isFlatEncoding(candidate: unknown): candidate is EncodedValue {
  return (
    Array.isArray(candidate) &&
    candidate.length <= 3 &&
    ENCODING_TAGS.has(candidate[0]) &&
    candidate.every(part => part === null || typeof part !== 'object')
  );
}

/**
 * An encoding as it may cross to the server: a known tag with primitive
 * members only. Anything else (the runtime never produces it) reads as
 * undefined.
 */
export function flatEncoding(candidate: unknown): EncodedValue {
  return isFlatEncoding(candidate) ? candidate : ['u'];
}

/**
 * A dumped fs argument (`rm` target, option bag) back to the plain value
 * QuickJS's `dump` hands `fsOps`: symbols become null and JSON that doesn't
 * parse stays text. `ok: false` when `encoded` isn't a flat encoding.
 */
export function decodeDumpedArg(encoded: unknown): { ok: true; value: unknown } | { ok: false } {
  if (!isFlatEncoding(encoded)) return { ok: false };
  return { ok: true, value: encoded[0] === 'y' ? null : decodeScalar(encoded) };
}

function isGuestOp(candidate: unknown): candidate is GuestOp {
  return (
    Array.isArray(candidate) &&
    typeof candidate[0] === 'number' &&
    typeof candidate[1] === 'string' &&
    Array.isArray(candidate[2])
  );
}

/** Read the guest's `status` answer; anything malformed counts as empty. */
export function readGuestStatus(raw: unknown): GuestStatus {
  if (!Array.isArray(raw)) return { ops: [], timerCount: 0, earliest: Infinity, fatal: null };
  const [ops, timerCount, earliest, fatal] = raw as unknown[];
  return {
    ops: Array.isArray(ops) ? ops.filter(isGuestOp) : [],
    timerCount: typeof timerCount === 'number' ? timerCount : 0,
    earliest: typeof earliest === 'number' ? earliest : Infinity,
    fatal: Array.isArray(fatal) ? (fatal as EncodedValue) : null,
  };
}
