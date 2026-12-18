// @vitest-environment node
/**
 * V8-only behaviour of the engine host: the run budget, the memory limit,
 * caps on console output, fs calls and results, busy libraries, and where the engines still differ from QuickJS (each of
 * those pins the V8 side so a change shows up here). `v8-jail` runs every
 * case too wherever its probe says supported; it runs `isolated-vm`, so it
 * shares `v8-isolate`'s isolate-only behaviour.
 *
 * The file is CPU-bound, so it is built to spend little: one manager per
 * option set the cases need, probed one after the other; cases that don't
 * depend on the shape of the run's result share a run, each under a key of
 * its own; the timeouts wait out a short budget and watchdog grace, and the
 * console cap is a small one, both set through the manager's production
 * options (their defaults are pinned in `hostHelpers.test.ts`, and the
 * environment a manager without them gives its hosts in
 * `jsEngineSecurity.test.ts`). The tests run one after the other, each
 * running its modes at once on hosts of their own: more runs side by side
 * make each one dearer. Every check names its mode and case and is soft, so
 * one failure doesn't hide the checks after it.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect as globalExpect, it, type ExpectStatic } from 'vitest';
import type { ToolResult } from '../../../shared/protocol/types';
import {
  acceptedRecordFromSupport,
  formatAcceptedRecord,
  type JsEngineMode,
  type V8EngineMode,
} from '../../../shared/services/tools/jsvm/jsEngine';
import { JsEngineManager, type JsEngineManagerOptions } from '../JsEngineManager';
import {
  MAX_PRINTED_DEPTH,
  TOO_DEEP_TO_PRINT_MESSAGE,
} from '../../../shared/services/tools/jsvm/jsFormat';
import { consoleTruncatedMessage } from '../protocol';
import { vmRssMb } from '../residentMemory';
import {
  TOOL_SCOPE,
  buildHostBundle,
  resolveIvmEntry,
  runTool,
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

function makeManager(options: Partial<JsEngineManagerOptions>): JsEngineManager {
  return new JsEngineManager({
    hostBundlePath: bundle.hostBundlePath,
    ivmEntryPath: resolveIvmEntry(),
    koffiEntryPath: resolveOrNull('koffi'),
    jail: { stagingDir },
    ...options,
  });
}

/**
 * Every timeout case burns a core for the whole budget, so it is short. The
 * library cases and the runs after the timeouts still have to finish inside
 * it, which takes a few ms: at a load of 20 on 12 cores, v8-unsandboxed
 * missed a 15 ms budget one run in five and a 25 ms one once in 36.
 */
const SHORT_BUDGET_MS = 100;
/**
 * The watchdog grace on the short budget (1 s in production): how far past
 * its budget a host lets a run go before it stops the engine itself. Every
 * run the engine's timeout can't end spins that long past its budget, such
 * as a v8-unsandboxed microtask that never returns. The busy library cases
 * need the engine's timeout to end the library and answer inside it.
 */
const SHORT_GRACE_MS = 300;
/**
 * How long a run may take that spins where the engine's timeout can't stop
 * it: a v8-unsandboxed microtask that never returns. VmPort's request timer
 * or the host's watchdog ends it at the budget plus the grace, whichever
 * fires first (about 400 ms, under 600 at a load of 30 to 48). The bound
 * stays under the production grace's 1.1 s, so this case pins end to end
 * that a host uses the grace it is given; HostRun's own use of it is pinned
 * in `hostRun.test.ts`. A run that spends its budget in console calls gets
 * the same bound loosely: on an idle box the engine's own timeout ends it
 * long before the watchdog would.
 */
const PAST_BUDGET_LIMIT_MS = SHORT_BUDGET_MS + SHORT_GRACE_MS + 600;
/**
 * The line cap of the console cases (100,000 in production, pinned by the
 * host settings tests): passing it takes a fraction of the console calls.
 */
const CONSOLE_CAP_LINES = 1000;

/**
 * 1 MB fs calls, which also make results over 65 MB too large, the heap to
 * build one, and a small console cap
 */
const roomyManager = makeManager({
  memoryLimitMb: 256,
  maxFsArgBytes: 1024 * 1024,
  maxConsoleEntries: CONSOLE_CAP_LINES,
});
/**
 * A small heap, a short budget and grace, and the small console cap, for
 * the timeouts and the busy libraries
 */
const shortBudgetManager = makeManager({
  memoryLimitMb: 32,
  timeoutMs: SHORT_BUDGET_MS,
  watchdogGraceMs: SHORT_GRACE_MS,
  maxConsoleEntries: CONSOLE_CAP_LINES,
});
/** A small heap with the full budget, for the memory limits */
const smallHeapManager = makeManager({ memoryLimitMb: 32 });
const managers = [roomyManager, shortBudgetManager, smallHeapManager];

/**
 * Every manager probes v8-jail before its first jail run. One at a time:
 * probes that overlap cost several times the CPU of the same probes in turn.
 */
const acceptedJail = new Map<JsEngineManager, string>();
for (const runtime of managers) {
  const support = (await runtime.getSupport())['v8-jail'];
  acceptedJail.set(runtime, formatAcceptedRecord(acceptedRecordFromSupport('v8-jail', support)));
}

// v8-jail (on isolated-vm) joins wherever this box can run it
const jailSupport = (await roomyManager.getSupport())['v8-jail'];
const V8_MODES: readonly V8EngineMode[] = jailSupport.supported
  ? ['v8-isolate', 'v8-unsandboxed', 'v8-jail']
  : ['v8-isolate', 'v8-unsandboxed'];
const JAIL_NOTE = jailSupport.supported ? '' : ` (v8-jail skipped: ${jailSupport.reason})`;
/** The modes that run code in `isolated-vm` isolates */
const isIsolateMode = (mode: V8EngineMode) => mode !== 'v8-unsandboxed';

/** Room for a loaded machine: the default 5 s is short for the slower tests. */
const ROOMY_TIMEOUT = { timeout: 30_000 } as const;
/** What a host's memory budget allows the host itself, on top of each run's share (`host.ts`) */
const HOST_OWN_MB = 256;
const TIMED_OUT: ToolResult = { content: 'Error: Execution timeout (300s)', isError: true };

/** `runTool`, with v8-jail's layers accepted as `runtime` reports them. */
function run(
  mode: JsEngineMode,
  runtime: JsEngineManager | undefined,
  code: string,
  options: RunOptions = {}
): Promise<ToolResult> {
  if (mode !== 'v8-jail' || !runtime) return runTool(mode, runtime, code, options);
  const engineAccepted = acceptedJail.get(runtime);
  if (engineAccepted === undefined) throw new Error('a v8-jail run on a manager never probed');
  return runTool(mode, runtime, code, {
    ...options,
    toolOptions: { ...options.toolOptions, engineAccepted },
  });
}

function throwModeErrors(errors: unknown[]): void {
  if (errors.length > 0) throw new AggregateError(errors, `${errors.length} mode(s) failed`);
}

/**
 * `check` for every mode at once. All of them settle before the test ends,
 * so no run outlives its test, and a mode that throws doesn't stop the
 * others (name the mode and the case in each `expect.soft`).
 */
async function inEachMode(check: (mode: V8EngineMode) => Promise<void>): Promise<void> {
  const outcomes = await Promise.allSettled(V8_MODES.map(mode => check(mode)));
  throwModeErrors(
    outcomes.flatMap(outcome => (outcome.status === 'rejected' ? [outcome.reason as unknown] : []))
  );
}

/** `inEachMode`, one mode after the other, for runs too big to overlap. */
async function inEachModeInTurn(check: (mode: V8EngineMode) => Promise<void>): Promise<void> {
  const errors: unknown[] = [];
  for (const mode of V8_MODES) {
    try {
      await check(mode);
    } catch (error) {
      errors.push(error);
    }
  }
  throwModeErrors(errors);
}

/**
 * Five seconds per mode keeps the outside-heap case's modes, one after the
 * other, inside the test's 30 s even when every wait runs out.
 */
const MEMORY_RETURN_WAIT_MS = 5000;

/**
 * Waits for `mode`'s host on `runtime` to give back a stopped run's memory,
 * and throws if it still holds it after `MEMORY_RETURN_WAIT_MS`. A busy
 * machine takes a while to tear the run down, and until then the host's
 * memory budget charges that memory to the next run.
 */
async function untilHostMemoryReturned(
  runtime: JsEngineManager,
  mode: V8EngineMode
): Promise<void> {
  const pid = runtime.hostPid(mode, TOOL_SCOPE);
  // A host that's gone has nothing to give back; the next run starts a new one
  if (pid === undefined) return;
  const deadline = Date.now() + MEMORY_RETURN_WAIT_MS;
  for (;;) {
    let status: string;
    try {
      status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    } catch (error) {
      // Gone since
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const residentMb = vmRssMb(status);
    if (residentMb === null || residentMb < HOST_OWN_MB) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `${mode}: the host still holds ${Math.round(residentMb)} MB ${MEMORY_RETURN_WAIT_MS} ms after its run was stopped`
      );
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/**
 * Cases that can share a run: none is about the run's own result, an
 * uncaught error or the console. Each runs as the body of an async function,
 * as the tool runs the main code, and its return value lands under its key;
 * a case that throws lands as `{ threw }` and the next one still runs. The
 * stack header case goes last: it deletes `Error.prepareStackTrace` for the
 * rest of the run.
 */
const SHARED_RUN_CASES: ReadonlyArray<readonly [string, string]> = [
  [
    'pending microtasks before fs results',
    'const r = []; fs.exists("/").then(() => r.push("fs")); await null; await null; r.push("main"); await new Promise(res => setTimeout(res, 5)); return r.join()',
  ],
  [
    'builtins',
    'return [typeof Intl, typeof WebAssembly, typeof Atomics, typeof InternalError, typeof Float16Array].join()',
  ],
  [
    'lone surrogate through fs',
    'await fs.writeFile("/s.txt", "a\\ud800b"); const back = await fs.readFile("/s.txt", "utf-8"); return [back.length, back.charCodeAt(1), (await fs.stat("/s.txt")).size]',
  ],
  [
    'ICU locale data',
    'return [["b", "A", "a", "B", "é", "e"].sort((x, y) => x.localeCompare(y)).join(), "a".localeCompare("B"), (1234567.891).toLocaleString("en-US")]',
  ],
  [
    'fs call size in UTF-8 bytes',
    'const out = []; for (const text of ["a".repeat(900000), "é".repeat(600000)]) { try { await fs.writeFile("/f.txt", text); out.push((await fs.readFile("/f.txt")).byteLength) } catch (e) { out.push(e.message) } } return out',
  ],
  [
    'stack header without Error.prepareStackTrace',
    'delete Error.prepareStackTrace; try { null.x } catch (e) { return e.stack.split("\\n")[0] }',
  ],
];
const SHARED_RUN_CODE = [
  'const results = {};',
  ...SHARED_RUN_CASES.map(
    ([label, code]) =>
      `try { results[${JSON.stringify(label)}] = await (async () => { ${code} })() } catch (e) { results[${JSON.stringify(label)}] = { threw: String(e) } }`
  ),
  'return results;',
].join('\n');

/** The QuickJS side of the shared run, for comparison */
const QUICKJS_SHARED_RESULTS: Record<string, unknown> = {
  'pending microtasks before fs results': 'fs,main',
  builtins: 'undefined,undefined,undefined,function,function',
  // The QuickJS bridge turns a lone surrogate into three U+FFFD
  'lone surrogate through fs': [5, 65533, 5],
  'ICU locale data': ['A,B,a,b,e,é', 1, '1234567.891'],
  // QuickJS has no cap on fs calls
  'fs call size in UTF-8 bytes': [900000, 1200000],
  'stack header without Error.prepareStackTrace': globalExpect.stringMatching(/^ {4}at /),
};

function v8SharedResults(mode: V8EngineMode): Record<string, unknown> {
  return {
    'pending microtasks before fs results': 'main,fs',
    // WebAssembly is off: its memory would sit outside the heap limit
    builtins: 'object,undefined,object,undefined,undefined',
    'lone surrogate through fs': [3, 55296, 3],
    'ICU locale data': ['a,A,b,B,e,é', -1, '1,234,567.891'],
    'fs call size in UTF-8 bytes': [
      900000,
      'E2BIG: fs.writeFile arguments are over the 1 MB limit',
    ],
    // v8-unsandboxed falls back to the worker's formatter, which keeps QuickJS's shape
    'stack header without Error.prepareStackTrace': isIsolateMode(mode)
      ? "TypeError: Cannot read properties of null (reading 'x')"
      : globalExpect.stringMatching(/^ {4}at /),
  };
}

/**
 * Checks the shared run's result per case, and that the tool printed it as
 * 2-space JSON: the cases' own value checks, and the text they pinned.
 */
function expectSharedRun(
  expect: ExpectStatic,
  engine: JsEngineMode,
  result: ToolResult,
  expected: Record<string, unknown>
): void {
  if (result.isError) {
    expect.soft(result.isError, `${engine}: shared run: ${result.content}`).toBeUndefined();
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.content);
  } catch (error) {
    expect.soft(error, `${engine}: shared run, printed as JSON: ${result.content}`).toBeUndefined();
    return;
  }
  expect.soft(parsed, `${engine}: shared run, keyed by case`).toEqual(expected);
  expect
    .soft(result.content, `${engine}: shared run, as printed`)
    .toBe(JSON.stringify(parsed, null, 2));
}

/**
 * QuickJS reads a logged promise's state in the call, so a value too deep to
 * print throws there; V8 learns the state a microtask later, once the call
 * has returned, so the line reads as the error instead.
 */
const TOO_DEEP_PROMISE_CODE = `let v = []; for (let i = 1; i < ${MAX_PRINTED_DEPTH}; i++) v = [v]; console.log(Promise.resolve(v)); return "after"`;

const PROMISE_SUBCLASS_CODE =
  'class P extends Promise { constructor(x) { console.log("ctor"); super(x) } } const p = P.resolve(1); console.log("before"); console.log(p)';
const promiseSubclassLogged = (ctors: number) =>
  `=== Console output ===\n${'[LOG] ctor\n'.repeat(1)}[LOG] before\n${'[LOG] ctor\n'.repeat(ctors - 1)}[LOG] {\n  "type": "fulfilled",\n  "value": 1\n}\n=== Result ===\nundefined`;

const busyLibraryScript: RunOptions = {
  seed: { '/lib/a.js': 'console.log("spin"); for (;;) {}', '/lib/b.js': 'var libB = 1' },
  toolOptions: { loadLib: true },
};
const busyLibraryTimer: RunOptions = {
  seed: { '/lib/a.js': 'console.log("spin"); setTimeout(() => { for (;;) {} }, 1)' },
  toolOptions: { loadLib: true },
};

afterAll(() => {
  for (const runtime of managers) runtime.dispose();
  bundle.cleanup();
  fs.rmSync(stagingDir, { recursive: true, force: true });
});

describe(`V8 engines: limits, caps and differences from QuickJS${JAIL_NOTE}`, () => {
  // Each manager goes once its tests are over, so its hosts don't sit idle for the rest of the file
  describe('on a short budget', () => {
    afterAll(() => shortBudgetManager.dispose());

    // The main code has to finish inside the short budget after each busy library
    it(
      'interrupts a busy library script or timer, logs it and goes on; v8-unsandboxed has to stop its worker for the timer, which ends the run',
      ROOMY_TIMEOUT,
      async ({ expect }) => {
        await inEachMode(async mode => {
          expect
            .soft(
              await run(mode, shortBudgetManager, 'return typeof libB', busyLibraryScript),
              `${mode}: busy library script`
            )
            .toEqual({
              content: '=== Output of library a.js ===\n[LOG] spin\n=== Result ===\nnumber',
            });
          expect
            .soft(
              await run(mode, shortBudgetManager, 'return "main"', busyLibraryTimer),
              `${mode}: busy library timer`
            )
            .toEqual(
              isIsolateMode(mode)
                ? { content: '=== Output of library a.js ===\n[LOG] spin\n=== Result ===\nmain' }
                : {
                    content:
                      '=== Output of library a.js ===\n[LOG] spin\n=== Result ===\nError: Execution timeout (300s)',
                    isError: true,
                  }
            );
        });
      }
    );

    it(
      'stops a run at the end of its budget, however the code spends it, and runs again after',
      ROOMY_TIMEOUT,
      async ({ expect }) => {
        await inEachMode(async mode => {
          expect
            .soft(
              await run(mode, shortBudgetManager, 'console.log("before"); for (;;) {}'),
              `${mode}: busy loop, keeping earlier output`
            )
            .toEqual({
              content:
                '=== Console output ===\n[LOG] before\n=== Result ===\nError: Execution timeout (300s)',
              isError: true,
            });
          const microtaskStarted = Date.now();
          expect
            .soft(
              await run(mode, shortBudgetManager, 'await null; for (;;) {}'),
              `${mode}: busy loop inside a microtask`
            )
            .toEqual(TIMED_OUT);
          expect
            .soft(
              Date.now() - microtaskStarted,
              `${mode}: busy loop inside a microtask, time to end it`
            )
            .toBeLessThan(PAST_BUDGET_LIMIT_MS);
          expect
            .soft(
              await run(mode, shortBudgetManager, 'setTimeout(() => { for (;;) {} }, 1)'),
              `${mode}: busy loop in a timer callback`
            )
            .toEqual(TIMED_OUT);
          expect
            .soft(
              await run(mode, shortBudgetManager, 'await new Promise(r => setTimeout(r, 60_000))'),
              `${mode}: long timer`
            )
            .toEqual(TIMED_OUT);

          const started = Date.now();
          const consoleBound = await run(mode, shortBudgetManager, 'for (;;) console.log(1)');
          const elapsedMs = Date.now() - started;
          const label = `${mode}: budget spent in console calls`;
          expect.soft(consoleBound.isError, label).toBe(true);
          expect
            .soft(
              consoleBound.content.endsWith('=== Result ===\nError: Execution timeout (300s)'),
              label
            )
            .toBe(true);
          expect.soft(elapsedMs, label).toBeLessThan(PAST_BUDGET_LIMIT_MS);

          expect
            .soft(
              await run(mode, shortBudgetManager, 'return 1 + 1'),
              `${mode}: runs again after the timeouts`
            )
            .toEqual({ content: '2' });
        });
      }
    );
  });

  describe('on a 32 MB heap', () => {
    afterAll(() => smallHeapManager.dispose());

    it(
      'ends a run over its memory limit, in the heap or outside it, and runs again after each',
      ROOMY_TIMEOUT,
      async ({ expect }) => {
        await inEachMode(async mode => {
          // The full budget, so a slow garbage collector on a busy machine can't turn it into a timeout
          const result = await run(
            mode,
            smallHeapManager,
            'console.log("start"); const keep = []; for (;;) keep.push(new Array(100000).fill(1))'
          );
          const label = `${mode}: over the heap limit`;
          expect.soft(result.isError, label).toBe(true);
          expect
            .soft(result.content, label)
            .toContain('Error: Out of memory: the script went over its 32 MB limit');
          expect.soft(result.content, label).toContain('[LOG] start');
          expect
            .soft(
              await run(mode, smallHeapManager, 'return 1 + 1'),
              `${mode}: runs again after the heap limit`
            )
            .toEqual({ content: '2' });
        });

        // A host over its resident memory budget stops every run in flight: nothing else runs on
        // these. One mode at a time, as each run commits 512 MB.
        await inEachModeInTurn(async mode => {
          const result = await run(
            mode,
            smallHeapManager,
            // Resizable buffers are committed outside the isolate's ArrayBuffer accounting
            'const keep = []; for (let i = 0; i < 4; i++) { const b = new ArrayBuffer(0, { maxByteLength: 128 << 20 }); b.resize(128 << 20); new Uint8Array(b).fill(1); keep.push(b) } await new Promise(r => setTimeout(r, 5000)); return keep.length'
          );
          expect.soft(result, `${mode}: memory held outside the heap limit`).toEqual({
            content: 'Error: Out of memory: the script went over its 32 MB limit',
            isError: true,
          });
          await untilHostMemoryReturned(smallHeapManager, mode);
          expect
            .soft(
              await run(mode, smallHeapManager, 'return 1 + 1'),
              `${mode}: runs again after memory held outside the heap limit`
            )
            .toEqual({ content: '2' });
        });
      }
    );
  });

  describe('with room for a 70 MB result and 1 MB fs calls', () => {
    it(
      'differs from QuickJS where the engines still do, and caps console output, fs calls and results',
      ROOMY_TIMEOUT,
      async ({ expect }) => {
        expectSharedRun(
          expect,
          'quickjs',
          await run('quickjs', undefined, SHARED_RUN_CODE),
          QUICKJS_SHARED_RESULTS
        );
        // The QuickJS bridge cuts strings at the first NUL, and turns a lone surrogate into three U+FFFD
        expect
          .soft(await run('quickjs', undefined, 'return "a\\u0000b"'), 'quickjs: NUL')
          .toEqual({ content: 'a' });
        expect
          .soft(await run('quickjs', undefined, 'return "a\\ud800b"'), 'quickjs: lone surrogate')
          .toEqual({ content: 'a���b' });
        expect
          .soft(
            await run('quickjs', undefined, PROMISE_SUBCLASS_CODE),
            'quickjs: logged Promise subclass'
          )
          .toEqual({ content: promiseSubclassLogged(1) });
        const quickjsTooDeep = await run('quickjs', undefined, TOO_DEEP_PROMISE_CODE);
        expect
          .soft(
            { ...quickjsTooDeep, content: withoutFrames(quickjsTooDeep.content) },
            'quickjs: logged promise of a value too deep to print'
          )
          .toEqual({ content: `RangeError: ${TOO_DEEP_TO_PRINT_MESSAGE}\n`, isError: true });

        await inEachMode(async mode => {
          expectSharedRun(
            expect,
            mode,
            await run(mode, roomyManager, SHARED_RUN_CODE),
            v8SharedResults(mode)
          );
          expect
            .soft(await run(mode, roomyManager, 'return "a\\u0000b"'), `${mode}: NUL`)
            .toEqual({ content: 'a\u0000b' });
          expect
            .soft(await run(mode, roomyManager, 'return "a\\ud800b"'), `${mode}: lone surrogate`)
            .toEqual({ content: 'a\ud800b' });
          // Logging the instance runs the constructor once more
          expect
            .soft(
              await run(mode, roomyManager, PROMISE_SUBCLASS_CODE),
              `${mode}: logged Promise subclass`
            )
            .toEqual({ content: promiseSubclassLogged(2) });
          expect
            .soft(
              await run(mode, roomyManager, TOO_DEEP_PROMISE_CODE),
              `${mode}: logged promise of a value too deep to print`
            )
            .toEqual({
              content: `=== Console output ===\n[LOG] RangeError: ${TOO_DEEP_TO_PRINT_MESSAGE}\n=== Result ===\nafter`,
            });
          expect
            .soft(
              withoutFrames((await run(mode, roomyManager, 'null.x')).content),
              `${mode}: V8 error message`
            )
            .toBe("TypeError: Cannot read properties of null (reading 'x')\n");

          expect
            .soft(
              await run(mode, roomyManager, 'console.log("kept?"); return "x".repeat(70e6)'),
              `${mode}: result over the message cap`
            )
            .toEqual({
              content: 'Error: The result is too large to return (over the 65 MB limit)',
              isError: true,
            });

          const flood = await run(
            mode,
            roomyManager,
            `for (let i = 0; i < ${CONSOLE_CAP_LINES + 500}; i++) console.log(i); return "done"`
          );
          const lines = flood.content.split('\n');
          const label = `${mode}: console cap`;
          const marker = consoleTruncatedMessage(CONSOLE_CAP_LINES);
          expect
            .soft(
              lines.filter(line => line.startsWith('[LOG] ')),
              label
            )
            .toEqual(Array.from({ length: CONSOLE_CAP_LINES }, (_, i) => `[LOG] ${i}`));
          expect.soft(lines.at(-3), label).toBe(marker);
          expect
            .soft(
              lines.filter(line => line === marker),
              label
            )
            .toHaveLength(1);
          expect.soft(lines.slice(-2), label).toEqual(['=== Result ===', 'done']);
        });
      }
    );
  });
});
