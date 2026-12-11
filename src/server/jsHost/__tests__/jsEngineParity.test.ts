// @vitest-environment node
/**
 * Contract parity: the same scripts through the javascript tool on QuickJS
 * and on every V8 engine must give the same tool output, stack frames aside:
 * `v8-isolate`, `v8-unsandboxed`, and `v8-jail` on `isolated-vm` and on its
 * `node:vm` fallback (a manager without `isolated-vm`), each jail variant
 * wherever its probe says supported, with the skip reason in the suite
 * titles otherwise. Engine-specific texts (V8 vs QuickJS error messages)
 * stay out of these cases; `jsEngineLimits.test.ts` pins the known
 * differences.
 *
 * Every run costs a fresh context per engine (an isolate, or a context in a
 * `node:vm` worker kept between runs), and a run that ends by halt a new
 * worker thread (about 55 ms of CPU), so most cases share a run with the
 * rest of their group: a shared run calls each case in turn and the output
 * is compared per case label (see `sectionsOf`). A case runs alone when what
 * it checks is the run itself: the final result's own formatting, an
 * uncaught throw, a callback error that ends the run, halt, a pending timer
 * after the result, a syntax error, or a scope of its own. A shared run
 * catches its cases' errors and logs them, so each source of those errors
 * keeps one case left uncaught in a run of its own: `setTimeout without
 * arguments` (timer bridge), `btoa out of range` (polyfills) and `readFile
 * missing` (fs).
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, it, type TestContext } from 'vitest';
import type { ToolResult } from '../../../shared/protocol/types';
import {
  acceptedRecordFromSupport,
  formatAcceptedRecord,
  type V8EngineMode,
} from '../../../shared/services/tools/jsvm/jsEngine';
import {
  MAX_PRINTED_DEPTH,
  RESULT_TOO_DEEP_MESSAGE,
  TOO_DEEP_TO_PRINT_MESSAGE,
} from '../../../shared/services/tools/jsvm/jsFormat';
import { JsEngineManager } from '../JsEngineManager';
import {
  TOOL_SCOPE,
  buildHostBundle,
  resolveIvmEntry,
  runTool,
  threadIds,
  withoutFrames,
  type HostBundle,
  type RunOptions,
} from './_jsHostTestHelpers';

function resolveOrNull(specifier: string): string | null {
  try {
    return createRequire(import.meta.url).resolve(specifier);
  } catch {
    return null;
  }
}

const bundle: HostBundle = await buildHostBundle();
const stagingDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-jail-root-')));
const koffiEntryPath = resolveOrNull('koffi');
const manager = new JsEngineManager({
  hostBundlePath: bundle.hostBundlePath,
  ivmEntryPath: resolveIvmEntry(),
  koffiEntryPath,
  memoryLimitMb: 128,
  jail: { stagingDir },
});
// Without isolated-vm the jail runs node:vm inside the same sandbox
const vmJailManager = new JsEngineManager({
  hostBundlePath: bundle.hostBundlePath,
  ivmEntryPath: null,
  koffiEntryPath,
  memoryLimitMb: 128,
  jail: { stagingDir },
});

/** One V8 engine the cases run on, with the record its layers are accepted under. */
interface V8Variant {
  label: string;
  mode: V8EngineMode;
  runtime: JsEngineManager;
  engineAccepted?: string;
}

const V8_VARIANTS: V8Variant[] = [
  { label: 'v8-isolate', mode: 'v8-isolate', runtime: manager },
  { label: 'v8-unsandboxed', mode: 'v8-unsandboxed', runtime: manager },
];
// v8-jail joins the comparison wherever this box can run it, on both
// backends. The two probes run at once: each spawns its own throwaway hosts.
const JAIL_BACKENDS: [label: string, runtime: JsEngineManager][] = [
  ['v8-jail', manager],
  ['v8-jail on node:vm', vmJailManager],
];
const jailSupports = await Promise.all(
  JAIL_BACKENDS.map(async ([, runtime]) => (await runtime.getSupport())['v8-jail'])
);
const jailSkips: string[] = [];
JAIL_BACKENDS.forEach(([label, runtime], index) => {
  const support = jailSupports[index];
  if (support.supported) {
    const engineAccepted = formatAcceptedRecord(acceptedRecordFromSupport('v8-jail', support));
    V8_VARIANTS.push({ label, mode: 'v8-jail', runtime, engineAccepted });
  } else {
    jailSkips.push(`${label} skipped: ${support.reason}`);
  }
});
const JAIL_NOTE = jailSkips.length > 0 ? ` (${jailSkips.join('; ')})` : '';

function withAccepted(options: RunOptions, engineAccepted: string | undefined): RunOptions {
  if (!engineAccepted) return options;
  return { ...options, toolOptions: { ...options.toolOptions, engineAccepted } };
}

afterAll(() => {
  manager.dispose();
  vmJailManager.dispose();
  bundle.cleanup();
  fs.rmSync(stagingDir, { recursive: true, force: true });
});

interface ParityCase {
  name: string;
  code: string;
  options?: RunOptions;
  /**
   * Guest statements a shared run awaits right before this case (in the
   * case's own try), for a case that needs files an earlier case removed.
   */
  before?: string;
}

/**
 * Per-test budget. On a loaded box (the full suite runs six files at once,
 * each with its hosts) a test's wall time is mostly its neighbours': 5 s ran
 * out for runs that take 50 ms alone.
 */
const TEST_TIMEOUT_MS = 20_000;

/** Whether `text` holds the `    at ` every frame match starts with. */
function hasFrameStart(text: string): boolean {
  // Found by its rare `at `: the 2 MB outputs of the 1000-deep cases are
  // mostly spaces, which a search led by four spaces crawls through
  for (let index = text.indexOf('at '); index !== -1; index = text.indexOf('at ', index + 1)) {
    if (index >= 4 && text.startsWith('    ', index - 4)) return true;
  }
  return false;
}

/**
 * `withoutFrames`, skipping its regex on a text without a frame start (it
 * would return the text as is), which crawls through the 2 MB outputs of the
 * 1000-deep cases.
 */
function stripFrames(text: string): string {
  return hasFrameStart(text) ? withoutFrames(text) : text;
}

/**
 * `code` on QuickJS and on every V8 variant at once; the V8 results come in
 * `V8_VARIANTS` order. Each variant has its own host and this file's tests
 * run one after another, so no host ever has two runs at a time: two
 * `node:vm` runs at once in one host cost about three times the CPU each.
 * The test's signal aborts the runs when it times out.
 */
function runAllEngines(signal: AbortSignal, code: string, caseOptions?: RunOptions) {
  const options = { ...caseOptions, signal };
  return Promise.all([
    runTool('quickjs', undefined, code, options),
    Promise.all(
      V8_VARIANTS.map(variant =>
        runTool(variant.mode, variant.runtime, code, withAccepted(options, variant.engineAccepted))
      )
    ),
  ]);
}

async function expectParity(
  { expect, signal }: TestContext,
  { code, options }: ParityCase
): Promise<void> {
  const [quickjs, v8Results] = await runAllEngines(signal, code, options);
  const expected = { isError: quickjs.isError ?? false, content: stripFrames(quickjs.content) };
  V8_VARIANTS.forEach((variant, index) => {
    const v8 = v8Results[index];
    expect({
      engine: variant.label,
      isError: v8.isError ?? false,
      content: stripFrames(v8.content),
    }).toEqual({ engine: variant.label, ...expected });
  });
}

// --- Shared runs

/** What a console-style shared run logs before each case. */
const CASE_MARKER = '--- case ';
const LIBRARY_HEADER = /^=== Output of library (.+) ===$/;
const CASE_LINE = /^\[LOG\] --- case (.*)$/;
/** A top-level key of a result object, as `JSON.stringify(value, null, 2)` prints it */
const RESULT_KEY_LINE = /^ {2}("(?:[^"\\]|\\.)*"): /;

type Section = [label: string, text: string];

/**
 * Tool output cut into labelled sections: each library's output, each case
 * of a console-style shared run, and each top-level key of the result. The
 * texts joined with newlines give back the output exactly, so equal sections
 * mean equal outputs; the labels only say where a difference is.
 */
function sectionsOf(content: string): Section[] {
  const sections: Section[] = [];
  let label = 'result';
  let lines: string[] = [];
  // Output without console lines is all result
  let inResult = true;
  const startSection = (next: string) => {
    if (lines.length > 0) sections.push([label, lines.join('\n')]);
    label = next;
    lines = [];
  };
  for (const line of content.split('\n')) {
    const library = LIBRARY_HEADER.exec(line);
    const caseLine = CASE_LINE.exec(line);
    const resultKey = inResult ? RESULT_KEY_LINE.exec(line) : null;
    if (library) {
      inResult = false;
      startSection(`library ${library[1]}`);
    } else if (line === '=== Console output ===') {
      inResult = false;
      startSection('console');
    } else if (line === '=== Result ===') {
      inResult = true;
      startSection('result');
    } else if (caseLine && !inResult) {
      startSection(`case ${caseLine[1]}`);
    } else if (resultKey) {
      startSection(`result ${JSON.parse(resultKey[1]) as string}`);
    }
    lines.push(line);
  }
  startSection('');
  return sections;
}

interface SharedRun {
  code: string;
  options?: RunOptions;
  /** Section labels QuickJS's output must have, one per case (and per logging library) */
  labels: string[];
}

/**
 * Cases called in turn, each after a marker line, with what it returned
 * logged (or what it threw, at error level): the same dump rules as a
 * returned or thrown value, per case. The first case starts in the run's
 * first call, before anything is awaited.
 */
function consoleRun(cases: ParityCase[], options?: RunOptions): SharedRun {
  const entries = cases.map(c => {
    const before = c.before ? `async () => {\n${c.before}\n}` : 'null';
    return `[${JSON.stringify(c.name)}, ${before}, async () => {\n${c.code}\n}]`;
  });
  const code = `const __cases = [\n${entries.join(',\n')}\n];
for (const [__label, __before, __body] of __cases) {
  console.log(${JSON.stringify(CASE_MARKER)} + __label);
  try {
    if (__before) await __before();
    console.log(await __body());
  } catch (__error) {
    console.error(__error);
  }
}
return __cases.length`;
  return { code, options, labels: cases.map(c => `case ${c.name}`) };
}

/** Cases called in turn, their values returned as one object keyed by case name. */
function containerRun(cases: ParityCase[], options?: RunOptions, labels: string[] = []): SharedRun {
  const entries = cases.map(
    c => `__values[${JSON.stringify(c.name)}] = await (async () => {\n${c.code}\n})();`
  );
  return {
    code: `const __values = {};\n${entries.join('\n')}\nreturn __values`,
    options,
    labels: [...labels, ...cases.map(c => `result ${c.name}`)],
  };
}

async function expectSharedParity(
  { expect, signal }: TestContext,
  { code, options, labels }: SharedRun
): Promise<void> {
  const [quickjs, v8Results] = await runAllEngines(signal, code, options);
  const expected = {
    isError: quickjs.isError ?? false,
    sections: sectionsOf(stripFrames(quickjs.content)),
  };
  // Every case reported on QuickJS, so the comparison can't pass on a run that stopped early
  const reported = new Set(expected.sections.map(([label]) => label));
  expect({
    isError: expected.isError,
    missing: labels.filter(label => !reported.has(label)),
  }).toEqual({ isError: false, missing: [] });
  // Section by section, with the engine and section label in each message: a
  // diff of the whole list shows a few lines around a change, which in a long
  // section leaves out its label. A section's label follows from its text and
  // the ones before it, so equal texts in order mean equal labels too. A run
  // that stopped early differs first in the section it stopped in.
  V8_VARIANTS.forEach((variant, index) => {
    const v8 = v8Results[index];
    const v8Sections = sectionsOf(stripFrames(v8.content));
    expected.sections.forEach(([label, text], sectionIndex) => {
      expect(v8Sections[sectionIndex]?.[1], `${variant.label}: ${label}`).toBe(text);
    });
    expect(
      v8Sections.slice(expected.sections.length).map(([label]) => label),
      `${variant.label}: sections QuickJS doesn't have`
    ).toEqual([]);
    expect(v8.isError ?? false, `${variant.label}: isError`).toBe(expected.isError);
  });
}

function sharedTest(title: string, run: SharedRun): void {
  it(title, async context => {
    await expectSharedParity(context, run);
  });
}

function parityTests(cases: ParityCase[]): void {
  it.for(cases.map(c => [c.name, c] as const))('%s', async ([, parityCase], context) => {
    await expectParity(context, parityCase);
  });
}

const BINARY = new Uint8Array([0xff, 0xfe, 0x00, 0x01, 0x80]);

// --- Return values

/** The result's own formatting: one run each */
const VALUE_CASES: ParityCase[] = [
  { name: 'string', code: 'return "hi"' },
  { name: 'number', code: 'return 1.5 * 2' },
  { name: 'NaN', code: 'return NaN' },
  { name: 'negative zero', code: 'return -0' },
  { name: 'bigint', code: 'return 2n ** 70n' },
  { name: 'boolean', code: 'return false' },
  { name: 'null', code: 'return null' },
  { name: 'undefined', code: 'return undefined' },
  { name: 'no return', code: 'const x = 1;' },
  { name: 'top-level Map', code: 'return new Map([[1, 2]])' },
  { name: 'Date', code: 'return new Date(0)' },
  { name: 'function', code: 'return function add(a, b) { return a + b }' },
  { name: 'arrow function', code: 'return (x) => x * 2' },
  { name: 'class', code: 'return class Foo { bar() {} }' },
  { name: 'symbol', code: 'return Symbol("tag")' },
  { name: 'registered symbol', code: 'return Symbol.for("k")' },
  {
    name: 'instance with a name getter',
    code: 'class A { get name() { return "nm" } } const a = new A(); a.v = 1; return a',
  },
  { name: 'cyclic object', code: 'const a = { x: 1 }; a.self = a; return a' },
  {
    name: 'cyclic with toString',
    code: 'const a = {}; a.a = a; a.toString = () => "42"; return a',
  },
  {
    name: 'cyclic with throwing toString',
    code: 'const a = {}; a.a = a; a.toString = () => { throw 1 }; return a',
  },
  { name: 'object holding a bigint', code: 'return { n: 1n }' },
  { name: 'toJSON to string with name', code: 'return { toJSON() { return "tj" }, name: "n" }' },
  { name: 'error object', code: 'return new TypeError("bad")' },
  { name: 'error-like prototype', code: 'return Object.create(Error.prototype)' },
  { name: 'error with extra props', code: 'const e = new Error("x"); e.code = 7; return e' },
  { name: 'resolved promise is unwrapped', code: 'return Promise.resolve(41).then(x => x + 1)' },
  { name: 'long string', code: 'return "x".repeat(5000)' },
  { name: 'unicode', code: 'return "héllo €𝄞"' },
];

/**
 * Values whose dump is the same nested in an object as at the top: no name,
 * message or stack to copy, and JSON that doesn't fail. One run returns them
 * all, keyed by case name.
 */
const NESTED_VALUE_CASES: ParityCase[] = [
  { name: 'Infinity', code: 'return [Infinity, -Infinity]' },
  { name: 'object', code: 'return { a: 1, b: "two", c: [3] }' },
  { name: 'array with holes', code: 'return [1, , undefined, () => 1, Symbol("s")]' },
  { name: 'nested', code: 'return { a: { b: { c: [{ d: null }] } } }' },
  { name: 'Map and Set', code: 'return { m: new Map([[1, 2]]), s: new Set([1]) }' },
  {
    name: 'class instance',
    code: 'class P { constructor() { this.x = 1 } get y() { return 2 } } return new P()',
  },
  { name: 'toJSON', code: 'return { toJSON() { return { replaced: true } } }' },
  { name: 'typed array', code: 'return new Uint8Array([1, 2, 3])' },
  { name: 'promise in object', code: 'return { p: Promise.resolve(1) }' },
  { name: 'null prototype object', code: 'const o = Object.create(null); o.a = 1; return o' },
  { name: 'regexp', code: 'return /ab+c/gi' },
  {
    name: 'local time',
    code: 'const d = new Date(2024, 6, 1, 12); return [new Date(0).getTimezoneOffset(), d.getTimezoneOffset(), new Date(0).getHours(), d.toISOString()]',
  },
];

// --- Errors

/** Uncaught throws and rejections: the run's own error text, one run each */
const ERROR_CASES: ParityCase[] = [
  { name: 'thrown error', code: 'throw new Error("boom")' },
  { name: 'thrown TypeError', code: 'throw new TypeError("nope")' },
  { name: 'thrown in a function', code: 'function f() { throw new RangeError("deep") } f()' },
  { name: 'thrown string', code: 'throw "str"' },
  { name: 'thrown number', code: 'throw 5' },
  { name: 'thrown null', code: 'throw null' },
  { name: 'thrown undefined', code: 'throw undefined' },
  { name: 'thrown object', code: 'throw { a: 1 }' },
  { name: 'thrown object with message', code: 'throw { name: "Custom", message: "custom thing" }' },
  { name: 'rejected promise', code: 'return Promise.reject(new Error("rejected"))' },
  { name: 'async throw', code: 'await null; throw new Error("later")' },
  { name: 'interrupted message reads as timeout', code: 'throw new Error("interrupted")' },
  { name: 'error with empty message', code: 'throw new Error("")' },
  {
    name: 'error named like an engine timeout',
    code: 'throw new Error("Script execution timed out.")',
  },
  {
    name: 'error named like an engine limit',
    code: 'throw new Error("Isolate was disposed during execution due to memory limit")',
  },
  {
    name: 'error object with a timeout code',
    code: 'throw Object.assign(new Error("x"), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" })',
  },
  { name: 'never-resolving promise', code: 'await new Promise(() => {})' },
  { name: 'DOMException', code: 'throw new DOMException("gone", "NotFoundError")' },
  {
    name: 'Error.prepareStackTrace deleted',
    code: 'delete Error.prepareStackTrace; throw new Error("x")',
  },
  {
    name: 'Error.prepareStackTrace set to undefined',
    code: 'Error.prepareStackTrace = undefined; await null; throw new RangeError("y")',
  },
];

const SHARED_ERROR_CASES: ParityCase[] = [
  // First, so its rejection is left unhandled in the run's first call, where
  // isolated-vm reports it (the port then reads the tracked result instead)
  {
    name: 'unhandled rejection is ignored',
    code: 'Promise.reject(new Error("ignored")); return 5',
  },
  {
    name: 'unawaited failing fs call is ignored',
    code: 'fs.readFile("/nope"); await new Promise(r => setTimeout(r, 5)); return 6',
  },
  {
    name: 'DOMException fields',
    code: 'const e = new DOMException("m", "NotFoundError"); return [e.name, e.message, e.code, e instanceof Error, String(e), Object.prototype.toString.call(e), JSON.stringify(e), DOMException.NOT_FOUND_ERR]',
  },
  {
    name: 'caught error fields',
    code: 'try { null.x } catch (e) { return [e.name, e instanceof TypeError] }',
  },
];

// --- Console

const CONSOLE_CASES: ParityCase[] = [
  {
    name: 'levels',
    code: 'console.log("l"); console.warn("w"); console.error("e"); console.info("i"); console.debug("d"); return 1',
  },
  {
    name: 'argument stringify',
    code: 'console.log(1, "a", null, undefined, true, { a: [1, { b: 2 }] }, [1, 2], 10n, NaN, -0, () => 1, new Map(), new Date(0))',
  },
  { name: 'empty log', code: 'console.log()' },
  { name: 'symbols log as nothing', code: 'console.log(Symbol("s"), "a", Symbol())' },
  { name: 'error argument', code: 'console.log(new Error("e"))' },
  {
    name: 'promise states',
    code: 'console.log(Promise.resolve(5), new Promise(() => {}), Promise.reject(new Error("r")))',
  },
  {
    name: 'promise of a symbol',
    code: 'console.log(Promise.resolve(Symbol("s")), Promise.resolve({ a: 1 }))',
  },
  { name: 'pending fs promise', code: 'console.log(fs.exists("/"))' },
  { name: 'cyclic argument', code: 'const a = {}; a.a = a; console.log(a)' },
  { name: 'null prototype argument', code: 'console.log(Object.create(null))' },
  {
    name: 'logging from toJSON',
    code: 'console.log({ toJSON() { console.log("inner"); return 1 } })',
  },
  {
    name: 'console shape',
    code: 'return [Object.keys(console), console.log.name, console.log.length, typeof console.table]',
  },
];

/** Console output, then the result section: the run's own layout, so a run of its own */
const CONSOLE_RESULT_CASES: ParityCase[] = [
  { name: 'console then result', code: 'console.log("before"); return { done: true }' },
];

// --- Timers

/**
 * Callback errors that end the run, a pending timer past the result, a thrown
 * error as the result, and one timer argument error left uncaught: the shared
 * run catches the others, so this one keeps the run-level error text of an
 * error the timer bridge builds (own `name` and `message`, a stack without a
 * header line)
 */
const TIMER_CASES: ParityCase[] = [
  {
    name: 'throwing timer ends the run',
    code: 'setTimeout(() => { throw new Error("tt") }, 0); await new Promise(r => setTimeout(r, 5)); return 1',
  },
  { name: 'non-function timer callback', code: 'setTimeout("1+1", 0); return 1' },
  {
    name: 'pending timer outlives the result',
    code: 'setTimeout(() => console.log("late"), 5); return "early"',
  },
  {
    name: 'queueMicrotask error ends the run',
    code: 'queueMicrotask(() => { throw new Error("qm") }); await null; return 1',
  },
  { name: 'timer argument error as a value', code: 'try { setTimeout() } catch (e) { return e }' },
  { name: 'setTimeout without arguments', code: 'setTimeout(); return 1' },
];

/**
 * One after another in one run. A case's timers either fire within its own
 * wait or are no-ops, so a later case only sees them as other wake times.
 */
const SHARED_TIMER_CASES: ParityCase[] = [
  // First, so the ids it returns are the run's first ones, as in a run of its own
  {
    name: 'timer ids',
    code: 'return [setTimeout(() => {}), setInterval(() => {}, 1), clearTimeout(1), typeof setTimeout(() => {}, 0)]',
  },
  {
    name: 'delays and order',
    code: 'const r = []; setTimeout(() => r.push("a"), 15); setTimeout(() => r.push("b"), 0); setTimeout(() => r.push("c"), 5); await new Promise(res => setTimeout(res, 25)); return r',
  },
  {
    name: 'equal delays keep insertion order',
    code: 'const r = []; for (let i = 0; i < 5; i++) setTimeout(() => r.push(i), 2); await new Promise(res => setTimeout(res, 10)); return r',
  },
  {
    name: 'clearTimeout',
    code: 'const r = []; const id = setTimeout(() => r.push("x"), 1); clearTimeout(id); setTimeout(() => r.push("y"), 2); await new Promise(res => setTimeout(res, 5)); return r',
  },
  {
    name: 'setInterval fires once',
    code: 'let n = 0; setInterval(() => n++, 1); await new Promise(res => setTimeout(res, 20)); return n',
  },
  {
    name: 'clearInterval',
    code: 'let n = 0; const id = setInterval(() => n++, 1); clearInterval(id); await new Promise(res => setTimeout(res, 5)); return n',
  },
  {
    name: 'nested timers',
    code: 'const r = []; setTimeout(() => { r.push(1); setTimeout(() => { r.push(2); setTimeout(() => r.push(3), 1) }, 1) }, 1); await new Promise(res => setTimeout(res, 100)); return r',
  },
  {
    name: 'delay coercion',
    code: 'const r = []; setTimeout(() => r.push("a"), "8"); setTimeout(() => r.push("b"), -5); setTimeout(() => r.push("c"), NaN); setTimeout(() => r.push("d"), { valueOf() { return 2 } }); await new Promise(res => setTimeout(res, 15)); return r',
  },
  {
    name: 'microtasks before timers',
    code: 'const r = []; setTimeout(() => r.push("timer"), 0); Promise.resolve().then(() => r.push("micro1")).then(() => r.push("micro2")); queueMicrotask(() => r.push("qm")); await new Promise(res => setTimeout(res, 2)); return r',
  },
  {
    name: 'due timers fire before their microtasks',
    code: 'let x = 0; setTimeout(() => x++, 0); setTimeout(() => { x++; Promise.resolve().then(() => console.log("micro", x)) }, 0); setTimeout(() => console.log("t3", x), 0); await new Promise(r => setTimeout(r, 1)); return x',
  },
  { name: 'clearTimeout without arguments', code: 'clearTimeout(); return 1' },
  {
    name: 'clearTimeout with junk',
    code: 'clearTimeout("abc"); clearTimeout({}); clearTimeout(undefined); return 1',
  },
  { name: 'queueMicrotask with junk', code: 'queueMicrotask(5)' },
  {
    name: 'timer argument errors are plain errors',
    code: 'const r = []; for (const f of [() => setTimeout(), () => clearTimeout()]) { try { f() } catch (e) { r.push([e instanceof TypeError, e.constructor.name, Object.keys(e), Object.prototype.hasOwnProperty.call(e, "name"), e.name, e.message, String(e)]) } } return r',
  },
  {
    name: 'BigInt delay reads as 0',
    code: 'const r = []; setTimeout(() => r.push("big"), 30n); setTimeout(() => r.push("zero"), 0); await new Promise(res => setTimeout(res, 50)); return r',
  },
  {
    name: 'BigInt id cancels nothing',
    code: 'const r = []; const id = setTimeout(() => r.push("a"), 1); clearTimeout(BigInt(id)); await new Promise(res => setTimeout(res, 10)); return r',
  },
  {
    name: 'queueMicrotask callback this',
    code: 'let t; queueMicrotask(function () { t = this === globalThis }); await null; return t',
  },
  {
    name: 'timer callback this',
    code: 'let t = "unset"; setTimeout(function () { t = this === undefined }, 0); await new Promise(r => setTimeout(r, 5)); return t',
  },
];

// --- Halt: each one ends its run

const HALT_CASES: ParityCase[] = [
  { name: 'sync halt', code: 'console.log("a"); halt("stop"); console.log("b")' },
  { name: 'halt without message', code: 'halt()' },
  { name: 'halt(undefined)', code: 'halt(undefined)' },
  {
    name: 'caught halt still halts',
    code: 'console.log("a"); try { halt("stop") } catch (e) { console.log("caught", e.message) } console.log("after"); return 5',
  },
  { name: 'async halt', code: 'console.log("a"); await null; halt("async")' },
  {
    name: 'halt in a timer',
    code: 'console.log(1); setTimeout(() => halt("t"), 1); await new Promise(r => setTimeout(r, 10)); return 1',
  },
  { name: 'halt drops queued fs writes', code: 'fs.writeFile("/h.txt", "x"); halt("h")' },
  {
    name: 'halt after fs',
    code: 'await fs.writeFile("/h.txt", "x"); console.log(await fs.exists("/h.txt")); halt("done")',
  },
  { name: 'halt object message', code: 'halt({ toString() { return "custom" } })' },
];

// --- Polyfills and globals

/**
 * The global object as the result, and one polyfill error left uncaught: the
 * shared run catches the others, so this one keeps the run-level error text
 * of a `DOMException` thrown inside a polyfill
 */
const POLYFILL_CASES: ParityCase[] = [
  { name: 'global object as a value', code: 'console.log(globalThis); return globalThis' },
  { name: 'btoa out of range', code: 'btoa("\\u0100")' },
];

/** With a library on disk and libraries off, so `libraries off` shares the run */
const SHARED_POLYFILL_OPTIONS: RunOptions = {
  seed: { '/lib/a.js': 'var libA = 1' },
  toolOptions: { loadLib: false },
};

const SHARED_POLYFILL_CASES: ParityCase[] = [
  { name: 'self', code: 'return [self === globalThis, typeof self.setTimeout]' },
  { name: 'TextEncoder', code: 'return Array.from(new TextEncoder().encode("héllo €𝄞"))' },
  {
    name: 'TextDecoder',
    code: 'const t = new TextEncoder().encode("héllo €𝄞"); return [new TextDecoder().decode(t), new TextDecoder("UTF8").encoding]',
  },
  { name: 'TextDecoder other encoding', code: 'new TextDecoder("latin1")' },
  {
    name: 'btoa and atob',
    code: 'return [btoa("hello"), atob("aGVsbG8="), atob(btoa("\\u00ff\\u0000"))]',
  },
  { name: 'atob invalid character', code: 'return atob("***")' },
  {
    name: 'atob invalid length',
    code: 'try { atob("*") } catch (e) { return [e.name, e.message, e.code, e instanceof Error, String(e)] }',
  },
  { name: 'enumerable globals', code: 'return Object.keys(globalThis)' },
  {
    name: 'performance',
    code: 'return [Object.keys(performance), typeof performance.now(), performance.now() >= 0, typeof performance.timeOrigin]',
  },
  {
    name: 'queueMicrotask shape',
    code: 'return [queueMicrotask.name, queueMicrotask.length, Object.getOwnPropertyDescriptor(globalThis, "queueMicrotask").enumerable]',
  },
  {
    name: 'global functions',
    code: 'return [setTimeout.name, setTimeout.length, halt.name, halt.length, fs.readFile.name, fs.readFile.length, Object.keys(fs)]',
  },
  { name: 'fs and __fs', code: 'return fs === __fs' },
  {
    name: 'Error.captureStackTrace',
    code: 'return [typeof Error.captureStackTrace, Error.stackTraceLimit]',
  },
  {
    name: 'global object tag',
    code: 'return [String(globalThis), Object.prototype.toString.call(globalThis), Object.getOwnPropertySymbols(globalThis).map(String), JSON.stringify(Object.getOwnPropertyDescriptor(globalThis, Symbol.toStringTag))]',
  },
  { name: 'libraries off', code: 'return typeof libA' },
];

// --- fs

const FS_SEED = {
  '/t.txt': 'hello',
  '/b.bin': BINARY,
  '/dir/a.txt': 'a',
  '/dir/sub/b.txt': 'b',
  '/memories/note.md': '# note',
  '/share/shared.txt': 'shared',
};

/** An uncaught fs rejection, and an fs error as the result: one run each */
const FS_CASES: ParityCase[] = [
  { name: 'readFile missing', code: 'return await fs.readFile("/nope.txt", "utf-8")' },
  {
    name: 'fs error as a value',
    code: 'try { await fs.readFile("/nope") } catch (e) { console.log(e); console.log({ e }); return e }',
  },
].map(c => ({ ...c, options: { seed: FS_SEED } }));

/** Scopes of their own: run last, so the idle hosts they push out aren't needed again */
const SCOPED_FS_CASES: ParityCase[] = [
  {
    name: 'writable memories',
    code: 'await fs.writeFile("/memories/x.md", "y"); return await fs.readFile("/memories/x.md", "utf-8")',
    options: { seed: FS_SEED, toolOptions: { memoriesWritable: true } },
  },
  {
    name: 'namespaced /share is readonly',
    code: 'const s = await fs.stat("/share/shared.txt"); let w; try { await fs.writeFile("/share/x.txt", "y") } catch (e) { w = e.message } return [s.readonly, w]',
    options: { seed: FS_SEED, namespace: 'ns1' },
  },
];

/** Seed files written back before a case that needs what an earlier case removed */
const RESTORE_T_TXT = 'await fs.writeFile("/t.txt", "hello")';
const RESTORE_T_TXT_AND_DIR = `${RESTORE_T_TXT}; await fs.writeFile("/dir/a.txt", "a"); await fs.writeFile("/dir/sub/b.txt", "b")`;

/**
 * One VFS for all of these. `writeFile object path` lists the root, so it
 * goes first; the rest keep their order, except `mkdir options nested 2000
 * deep`, which creates `/x` and so comes after `rename missing` (renames to
 * `/x`). Cases that remove or move seed files, or target them and would if
 * they misbehaved, come last; one that needs a seed file an earlier one
 * removed gets it written back first.
 */
const SHARED_FS_CASES: ParityCase[] = [
  {
    name: 'writeFile object path',
    code: 'await fs.writeFile({ toString() { return "/obj.txt" } }, "x"); return await fs.readdir("/")',
  },
  { name: 'readFile text', code: 'return await fs.readFile("/t.txt", "utf-8")' },
  {
    name: 'readFile buffer',
    code: 'return Array.from(new Uint8Array(await fs.readFile("/t.txt")))',
  },
  {
    name: 'readFile binary',
    code: 'const b = await fs.readFile("/b.bin"); return [Object.prototype.toString.call(b), b instanceof ArrayBuffer, Array.from(new Uint8Array(b))]',
  },
  {
    name: 'readFile explicit undefined encoding',
    code: 'return await fs.readFile("/t.txt", undefined)',
  },
  {
    name: 'readFile binary with undefined encoding',
    code: 'return await fs.readFile("/b.bin", undefined)',
  },
  { name: 'readFile directory', code: 'return await fs.readFile("/dir", "utf-8")' },
  { name: 'readFile no args', code: 'return await fs.readFile()' },
  {
    name: 'fs error shape',
    code: 'try { await fs.readFile("/nope") } catch (e) { return [e.name, e.message, e instanceof Error, e.constructor === Error, String(e)] }',
  },
  {
    name: 'fs error own properties',
    code: 'try { await fs.readFile("/nope") } catch (e) { return [{ ...e }, Object.keys(e), Object.getOwnPropertyNames(e), JSON.stringify(e)] }',
  },
  {
    name: 'fs errors collected with their paths',
    code: 'const r = []; for (const p of ["/nope1", "/t.txt"]) { try { await fs.readFile(p, "utf-8") } catch (e) { r.push({ p, error: e }) } } return r',
  },
  {
    name: 'writeFile string',
    code: 'await fs.writeFile("/new/deep/w.txt", "data"); return await fs.readFile("/new/deep/w.txt", "utf-8")',
  },
  {
    name: 'writeFile ArrayBuffer',
    code: 'await fs.writeFile("/w.bin", new Uint8Array([9, 8, 7]).buffer); return Array.from(new Uint8Array(await fs.readFile("/w.bin")))',
  },
  {
    name: 'writeFile typed array view writes its whole buffer',
    code: 'const u = new Uint8Array([1, 2, 3, 4]).subarray(1, 3); await fs.writeFile("/w.bin", u); return Array.from(new Uint8Array(await fs.readFile("/w.bin")))',
  },
  {
    name: 'writeFile DataView',
    code: 'await fs.writeFile("/w.bin", new DataView(new Uint8Array([5, 6]).buffer)); return Array.from(new Uint8Array(await fs.readFile("/w.bin")))',
  },
  {
    name: 'binary round trip',
    code: 'const b = await fs.readFile("/b.bin"); await fs.writeFile("/copy.bin", b); const c = await fs.readFile("/copy.bin"); const s = await fs.stat("/copy.bin"); return [Array.from(new Uint8Array(c)), s.isBinary, s.size]',
  },
  { name: 'writeFile bad data', code: 'return await fs.writeFile("/a.txt", 42)' },
  {
    name: 'writeFile detached buffer',
    code: 'const b = new ArrayBuffer(4); b.transfer(); let p; try { p = fs.writeFile("/x.bin", b) } catch (e) { return ["sync", e.message] } try { await p; return "ok" } catch (e) { return ["async", e.message] }',
  },
  {
    name: 'writeFile view of a detached buffer',
    code: 'const b = new ArrayBuffer(4); const v = new Uint8Array(b); b.transfer(); try { await fs.writeFile("/x.bin", v); return "ok" } catch (e) { return e.message }',
  },
  { name: 'writeFile null data', code: 'return await fs.writeFile("/a.txt", null)' },
  { name: 'writeFile missing data', code: 'return await fs.writeFile("/a.txt")' },
  { name: 'writeFile symbol path', code: 'return await fs.writeFile(Symbol("s"), "x")' },
  {
    name: 'appendFile',
    code: 'await fs.appendFile("/log/a.log", "1\\n"); await fs.appendFile("/log/a.log", "2\\n"); return await fs.readFile("/log/a.log", "utf-8")',
  },
  {
    name: 'appendFile non-string',
    code: 'return await fs.appendFile("/log/a.log", new Uint8Array([1]))',
  },
  {
    name: 'exists',
    code: 'return [await fs.exists("/t.txt"), await fs.exists("/dir"), await fs.exists("/nope")]',
  },
  {
    name: 'mkdir',
    code: 'await fs.mkdir("/m/n"); await fs.mkdir("/m/n", { recursive: true }); return await fs.readdir("/m")',
  },
  { name: 'mkdir existing', code: 'return await fs.mkdir("/dir")' },
  {
    name: 'mkdir options that are not objects',
    code: 'await fs.mkdir("/q", true); await fs.mkdir("/q/r", "recursive"); return await fs.readdir("/q")',
  },
  {
    name: 'mkdir options through toJSON',
    code: 'return await fs.mkdir("/dir", { recursive: true, toJSON() { return {} } })',
  },
  { name: 'readdir', code: 'return (await fs.readdir("/dir")).sort()' },
  { name: 'readdir file', code: 'return await fs.readdir("/t.txt")' },
  { name: 'unlink missing', code: 'return await fs.unlink("/gone.txt")' },
  { name: 'rm force', code: 'return await fs.rm(["/nope1", "/nope2"], { force: true })' },
  { name: 'rm failures listed', code: 'return await fs.rm(["/n1", "/n2", "/n3"])' },
  { name: 'rm bad target', code: 'return await fs.rm(["/a", 1])' },
  { name: 'rm symbol target', code: 'return await fs.rm(Symbol("x"))' },
  { name: 'rm bigint target', code: 'return await fs.rm(10n)' },
  { name: 'rename missing', code: 'return await fs.rename("/nope", "/x")' },
  {
    name: 'mkdir options nested 2000 deep',
    code: 'let o = { recursive: true }, r = o; for (let i = 0; i < 2000; i++) { o.c = {}; o = o.c } await fs.mkdir("/x", r); await fs.mkdir("/x", r); return await fs.exists("/x")',
  },
  { name: 'rename one arg', code: 'return await fs.rename("/t.txt")' },
  {
    name: 'stat file',
    code: 'const s = await fs.stat("/t.txt"); return { ...s, mtime: typeof s.mtime }',
  },
  {
    name: 'stat dir',
    code: 'const s = await fs.stat("/dir"); return [s.isFile, s.isDirectory, s.readonly]',
  },
  {
    name: 'stat binary',
    code: 'const s = await fs.stat("/b.bin"); return [s.isBinary, s.mime, s.size]',
  },
  { name: 'stat missing', code: 'return await fs.stat("/nope")' },
  { name: 'readonly memories write', code: 'return await fs.writeFile("/memories/x.md", "y")' },
  {
    name: 'readonly memories append',
    code: 'return await fs.appendFile("/memories/note.md", "y")',
  },
  { name: 'readonly memories stat', code: 'return (await fs.stat("/memories/note.md")).readonly' },
  { name: 'memories readable', code: 'return await fs.readFile("/memories/note.md", "utf-8")' },
  {
    name: 'parallel ops keep order',
    code: 'await Promise.all([fs.writeFile("/p.txt", "1"), fs.writeFile("/p.txt", "2"), fs.appendFile("/p.txt", "3")]); return await fs.readFile("/p.txt", "utf-8")',
  },
  {
    name: 'many sequential awaits',
    code: 'let n = 0; for (let i = 0; i < 200; i++) { if (await fs.exists("/t.txt")) n++ } return n',
  },
  {
    name: 'fs results are fresh objects',
    code: 'const a = await fs.readdir("/dir"); const b = await fs.readdir("/dir"); return [a === b, Array.isArray(a), a instanceof Array, Object.getPrototypeOf(await fs.stat("/t.txt")) === Object.prototype]',
  },
  { name: 'rm dir without recursive', code: 'return await fs.rm("/dir")' },
  {
    name: 'rm target nested 2000 deep',
    code: 'let a = "/t.txt"; for (let i = 0; i < 2000; i++) a = [a]; try { await fs.rm(a); return "ok" } catch (e) { return [e.message, await fs.exists("/t.txt")] }',
  },
  {
    name: 'readonly memories rename',
    code: 'return await fs.rename("/t.txt", "/memories/t.txt")',
  },
  { name: 'unlink', code: 'await fs.unlink("/t.txt"); return await fs.exists("/t.txt")' },
  {
    name: 'rm String object',
    code: 'await fs.rm(new String("/t.txt")); return await fs.exists("/t.txt")',
    before: RESTORE_T_TXT,
  },
  {
    name: 'rename',
    code: 'await fs.rename("/t.txt", "/u.txt"); return [await fs.exists("/t.txt"), await fs.readFile("/u.txt", "utf-8")]',
    before: RESTORE_T_TXT,
  },
  {
    name: 'readonly memories rm',
    code: 'return await fs.rm(["/memories/note.md", "/t.txt"])',
    before: RESTORE_T_TXT,
  },
  { name: 'rmdir', code: 'await fs.rmdir("/dir"); return await fs.exists("/dir/a.txt")' },
  {
    name: 'rm array',
    code: 'await fs.rm(["/t.txt", "/dir"], { recursive: true }); return [await fs.exists("/t.txt"), await fs.exists("/dir")]',
    before: RESTORE_T_TXT_AND_DIR,
  },
];

// --- Libraries: one run loads them all

/**
 * The library files of every case, each case's under names that keep its
 * own load order (`/share/lib` first, then `/lib` alphabetically). `a.js`
 * keeps its name because it reads itself; the halting one sorts last, so
 * only the main code runs after it, as when it was the only library.
 */
const LIBRARY_SEED = {
  // libraries load in order with headers only for logging ones
  '/lib/order-b.js': 'function libB() { return libA + 1 }',
  '/lib/order-a.js': 'var libA = 41; console.log("a loaded")',
  '/lib/order-quiet.js': 'var quiet = true',
  '/share/lib/s.js': 'var shared = 1; console.warn("shared loaded")',
  // lexical declarations are shared between scripts
  '/lib/lexical.js': 'const constLib = 1; let letLib = "let"',
  // library errors are not fatal
  '/lib/errors-a.js': 'console.log("before"); throw new Error("lib broke")',
  '/lib/errors-b.js': 'const x = ',
  '/lib/errors-c.js': 'var good = 1; console.log("c ok")',
  // library timers and fs run before the main code
  '/lib/a.js':
    'setTimeout(() => { globalThis.fromTimer = 1; console.log("timer") }, 2); fs.readFile("/lib/a.js", "utf-8").then(t => { globalThis.fromFs = t.length; console.log("fs") })',
  // halt in a library is only a throw
  '/lib/with-halt.js':
    'console.log("x"); try { halt("lib halt") } catch (e) { console.log(e.message, Object.keys(e), e.name) } var libDone = 1',
  // a library logs the global object as this
  '/lib/this.js': 'console.log(String(this), this === globalThis)',
  // a library timer that throws leaves the main code alone
  '/lib/timer-throws.js':
    'setTimeout(() => { throw new Error("lib timer") }, 1); console.log("set")',
};

/** Each case's main code, called in turn by the one run */
const LIBRARY_CASES: ParityCase[] = [
  {
    name: 'libraries load in order with headers only for logging ones',
    code: 'return [typeof libA, libB(), typeof shared]',
  },
  {
    name: 'lexical declarations are shared between scripts',
    code: 'return [typeof constLib, letLib]',
  },
  { name: 'library errors are not fatal', code: 'return [typeof afterError, typeof good]' },
  {
    name: 'library timers and fs run before the main code',
    code: 'return [globalThis.fromTimer, globalThis.fromFs]',
  },
  { name: 'halt in a library is only a throw', code: 'return [typeof libDone, "main ran"]' },
  { name: 'a library logs the global object as this', code: 'return "main"' },
  { name: 'a library timer that throws leaves the main code alone', code: 'return "main"' },
];

const LOGGING_LIBRARIES = [
  's.js',
  'a.js',
  'errors-a.js',
  'errors-c.js',
  'order-a.js',
  'this.js',
  'timer-throws.js',
  'with-halt.js',
];

const SYNTAX_CASES: ParityCase[] = [
  { name: 'syntax error class', code: 'const x = ;' },
  { name: 'syntax error in nested code', code: 'function f() { return ( }' },
];

// The tests run one after another (see `runAllEngines`), in this order.

describe(
  `V8 engines match QuickJS${JAIL_NOTE}: return values`,
  { timeout: TEST_TIMEOUT_MS },
  () => {
    parityTests(VALUE_CASES);
    sharedTest(
      `values nested in one result, keyed by case: ${NESTED_VALUE_CASES.length} cases`,
      containerRun(NESTED_VALUE_CASES)
    );
  }
);

/** Code that builds `v`, arrays nested `depth` levels deep, then runs `tail` */
const nestedArrays = (depth: number, tail: string) =>
  `let v = []; for (let i = 1; i < ${depth}; i++) v = [v]; ${tail}`;
const TOO_DEEP_THROWN = `RangeError: ${TOO_DEEP_TO_PRINT_MESSAGE}\n`;

describe(
  `V8 engines match QuickJS${JAIL_NOTE}: values nested past ${MAX_PRINTED_DEPTH} levels`,
  { timeout: TEST_TIMEOUT_MS },
  () => {
    it(`print at ${MAX_PRINTED_DEPTH} levels and fail the call at ${MAX_PRINTED_DEPTH + 1}, as a result or a console argument`, async ({
      expect,
      signal,
    }) => {
      const depth = MAX_PRINTED_DEPTH + 1;
      const checks: Array<[label: string, code: string, expected: (content: string) => void]> = [
        [
          `result ${MAX_PRINTED_DEPTH} deep`,
          nestedArrays(MAX_PRINTED_DEPTH, 'return v'),
          content => expect(content).toBe(JSON.stringify(JSON.parse(content), null, 2)),
        ],
        [
          `console argument ${MAX_PRINTED_DEPTH} deep`,
          nestedArrays(MAX_PRINTED_DEPTH, 'console.log(v); return "after"'),
          content =>
            expect(content).toMatch(
              /^=== Console output ===\n\[LOG\] \[\n[^]*\n=== Result ===\nafter$/
            ),
        ],
      ];
      for (const [label, code, check] of checks) {
        const [quickjs, v8Results] = await runAllEngines(signal, code);
        expect.soft(quickjs.isError, `quickjs: ${label}`).toBeUndefined();
        check(quickjs.content);
        V8_VARIANTS.forEach((variant, index) => {
          expect.soft(v8Results[index], `${variant.label}: ${label}`).toEqual(quickjs);
        });
      }

      const failures: Array<[label: string, code: string, expected: ToolResult]> = [
        [
          `result array ${depth} deep`,
          nestedArrays(depth, 'console.log("kept"); return v'),
          {
            content: `=== Console output ===\n[LOG] kept\n=== Result ===\n${RESULT_TOO_DEEP_MESSAGE}`,
            isError: true,
          },
        ],
        [
          `result object ${depth} deep`,
          `let o = {}, r = o; for (let i = 1; i < ${depth}; i++) { o.c = {}; o = o.c } return r`,
          { content: RESULT_TOO_DEEP_MESSAGE, isError: true },
        ],
        [
          `console argument ${depth} deep`,
          nestedArrays(depth, 'console.log("kept"); console.log(v); return "after"'),
          {
            content: `=== Console output ===\n[LOG] kept\n=== Result ===\n${TOO_DEEP_THROWN}`,
            isError: true,
          },
        ],
        [
          `console argument ${depth} deep, caught`,
          nestedArrays(depth, 'try { console.log(v) } catch (e) { return [e.name, e.message] }'),
          { content: JSON.stringify(['RangeError', TOO_DEEP_TO_PRINT_MESSAGE], null, 2) },
        ],
      ];
      for (const [label, code, expected] of failures) {
        const [quickjs, v8Results] = await runAllEngines(signal, code);
        for (const [engine, result] of [
          ['quickjs', quickjs] as const,
          ...V8_VARIANTS.map((variant, index) => [variant.label, v8Results[index]] as const),
        ]) {
          expect
            .soft({ ...result, content: stripFrames(result.content) }, `${engine}: ${label}`)
            .toEqual(expected);
        }
      }
    });
  }
);

describe(`V8 engines match QuickJS${JAIL_NOTE}: errors`, { timeout: TEST_TIMEOUT_MS }, () => {
  parityTests(ERROR_CASES);
  sharedTest(
    `errors that don't end the run, one run: ${SHARED_ERROR_CASES.length} cases`,
    consoleRun(SHARED_ERROR_CASES)
  );
});

describe(`V8 engines match QuickJS${JAIL_NOTE}: console`, { timeout: TEST_TIMEOUT_MS }, () => {
  parityTests(CONSOLE_RESULT_CASES);
  sharedTest(`one run: ${CONSOLE_CASES.length} cases`, consoleRun(CONSOLE_CASES));
});

describe(`V8 engines match QuickJS${JAIL_NOTE}: timers`, { timeout: TEST_TIMEOUT_MS }, () => {
  parityTests(TIMER_CASES);
  sharedTest(`one run: ${SHARED_TIMER_CASES.length} cases`, consoleRun(SHARED_TIMER_CASES));
});

describe(`V8 engines match QuickJS${JAIL_NOTE}: halt`, { timeout: TEST_TIMEOUT_MS }, () => {
  parityTests(HALT_CASES);
});

describe(
  `V8 engines match QuickJS${JAIL_NOTE}: polyfills and globals`,
  { timeout: TEST_TIMEOUT_MS },
  () => {
    parityTests(POLYFILL_CASES);
    sharedTest(
      `one run: ${SHARED_POLYFILL_CASES.length} cases`,
      consoleRun(SHARED_POLYFILL_CASES, SHARED_POLYFILL_OPTIONS)
    );
  }
);

describe(`V8 engines match QuickJS${JAIL_NOTE}: fs`, { timeout: TEST_TIMEOUT_MS }, () => {
  parityTests(FS_CASES);
  sharedTest(
    `one run on one VFS: ${SHARED_FS_CASES.length} cases`,
    consoleRun(SHARED_FS_CASES, { seed: FS_SEED })
  );
});

describe(`V8 engines match QuickJS${JAIL_NOTE}: libraries`, { timeout: TEST_TIMEOUT_MS }, () => {
  sharedTest(
    `every library in one run, the main code keyed by case: ${LIBRARY_CASES.length} cases`,
    containerRun(
      LIBRARY_CASES,
      { seed: LIBRARY_SEED, toolOptions: { loadLib: true, loadShareLib: true } },
      LOGGING_LIBRARIES.map(name => `library ${name}`)
    )
  );
});

describe(`V8 engines: syntax errors${JAIL_NOTE}`, { timeout: TEST_TIMEOUT_MS }, () => {
  it.for(SYNTAX_CASES.map(c => [c.name, c] as const))(
    '%s keeps the SyntaxError shape',
    async ([, c], { expect, signal }) => {
      const [quickjs, v8Results] = await runAllEngines(signal, c.code);
      expect(quickjs.isError).toBe(true);
      V8_VARIANTS.forEach((variant, index) => {
        const v8 = v8Results[index];
        expect(v8.isError, variant.label).toBe(true);
        // Messages are each engine's own; the shape is `SyntaxError: <message>` plus a location frame
        expect(v8.content).toMatch(/^SyntaxError: .+\n {4}at eval\.js:1(:\d+)?\n$/);
      });
    }
  );
});

describe(`v8-jail on node:vm${JAIL_NOTE}`, { timeout: TEST_TIMEOUT_MS }, () => {
  it('runs without the isolate layer, saying why, and serves runs in turn on the workers it has', async ({
    expect,
    skip,
  }) => {
    const support = (await vmJailManager.getSupport())['v8-jail'];
    if (!support.supported) skip(`v8-jail is unsupported here: ${support.reason}`);
    const isolate = support.layers.find(layer => layer.id === 'isolate');
    expect(isolate?.on).toBe(false);
    expect(isolate?.reason).toMatch(/isolated-vm/);

    // The host the runs above used, so nothing new is spawned
    const access = await vmJailManager.acquireHost('v8-jail', TOOL_SCOPE);
    if (!access.ok) throw new Error(access.reason);
    expect(access.lease.layers).not.toContain('isolate');
    expect(access.lease.layers).toContain('seccomp');
    access.lease.release();

    // A worker is a thread of the jailed host: no thread starts or ends for
    // runs in turn, so they reuse workers under the host's own seccomp filter
    const pid = vmJailManager.hostPid('v8-jail', TOOL_SCOPE)!;
    const variant = V8_VARIANTS.find(entry => entry.runtime === vmJailManager)!;
    const threadsBefore = threadIds(pid);
    for (const n of [1, 2, 3]) {
      const ran = await runTool(
        'v8-jail',
        vmJailManager,
        `return ${n}`,
        withAccepted({}, variant.engineAccepted)
      );
      expect(ran, `run ${n}`).toEqual({ content: String(n) });
    }
    expect(threadIds(pid), 'threads after runs in turn').toEqual(threadsBefore);
  });
});

describe(
  `V8 engines match QuickJS${JAIL_NOTE}: fs in scopes of their own`,
  { timeout: TEST_TIMEOUT_MS },
  () => {
    parityTests(SCOPED_FS_CASES);
  }
);
