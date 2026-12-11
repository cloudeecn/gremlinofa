// @vitest-environment node
/**
 * Escape probes and untrusted-host handling for the V8 engine host: what user
 * code can reach, what the host process carries, and how the server treats
 * messages a host shouldn't send.
 *
 * A host spawn costs about 0.1 CPU-s, so each mode's probes share one run,
 * the environment check reads the manager's own hosts, and one fake host
 * serves every case that leaves it alive. Results are keyed by case, so a
 * failure names it. Tests run one after another: overlapping spawns cost
 * CPU too.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ToolResult } from '../../../shared/protocol/types';
import type { FsOps } from '../../../shared/services/tools/jsvm/fsOps';
import type { V8EngineMode } from '../../../shared/services/tools/jsvm/jsEngine';
import { HostProcess, type HostSpawnOptions } from '../hostProcess';
import { JsEngineManager } from '../JsEngineManager';
import {
  DEFAULT_WATCHDOG_GRACE_MS,
  JS_HOST_ENV,
  JS_HOST_ENV_PREFIX,
  MAX_CONSOLE_ENTRIES,
  type HostReadyMessage,
} from '../protocol';
import {
  FAKE_HOST_PRELUDE,
  TOOL_SCOPE,
  buildHostBundle,
  resolveIvmEntry,
  runTool,
  type HostBundle,
} from './_jsHostTestHelpers';

let bundle: HostBundle;
let manager: JsEngineManager;

beforeAll(async () => {
  bundle = await buildHostBundle();
  manager = new JsEngineManager({
    hostBundlePath: bundle.hostBundlePath,
    ivmEntryPath: resolveIvmEntry(),
    memoryLimitMb: 64,
  });
}, 30_000);

afterAll(() => {
  manager?.dispose();
  bundle?.cleanup();
});

/** Globals that would hand user code Node or the web platform */
const NODE_AND_WEB_GLOBALS = [
  'process',
  'require',
  'module',
  'exports',
  'fetch',
  'Buffer',
  'global',
  '__dirname',
  'setImmediate',
  'XMLHttpRequest',
  'WebSocket',
];

/**
 * Guest code for both modes. `globals`: the names above that are defined.
 * `runtimeFramesHidden`: whether the runtime's frames, as
 * `Error.prepareStackTrace` gets them, hide their function and receiver.
 * toJSON runs inside the runtime's console dump, so the runtime is on the stack.
 * It puts the runtime's own stack formatter back, so the probes after it
 * see the realm a fresh run starts with.
 */
const REACH_BY_NAME = `
  const globals = ${JSON.stringify(NODE_AND_WEB_GLOBALS)}.filter(name => typeof globalThis[name] !== "undefined");
  let leaked = [];
  console.log({ toJSON() {
    const runtimeHook = Error.prepareStackTrace;
    Error.prepareStackTrace = (e, sites) => sites;
    const sites = new Error().stack;
    Error.prepareStackTrace = runtimeHook;
    leaked = sites
      .filter(site => site.getFileName() === "gremlin:runtime")
      .map(site => [typeof site.getFunction(), typeof site.getThis()]);
    return 1;
  } });
  const runtimeFramesHidden = leaked.length > 0 && leaked.every(([fn, self]) => fn === "undefined" && self === "undefined");`;

/** v8-isolate: objects user code holds, each asked for a Function that sees `process` or `require` */
const ESCAPE_PROBES: Array<[string, string]> = [
  ['a console method', 'console.log.constructor("return typeof process")()'],
  ['a timer function', 'setTimeout.constructor.constructor("return typeof require")()'],
  ['the fs object', 'fs.readFile.constructor("return typeof process")()'],
  ['an fs promise', 'fs.exists("/").constructor.constructor("return typeof process")()'],
  ['an fs result', '(await fs.stat("/t.txt")).constructor.constructor("return typeof process")()'],
  [
    'a buffer from fs',
    '(await fs.readFile("/t.txt")).constructor.constructor("return typeof process")()',
  ],
  [
    'an fs error',
    '(await fs.readFile("/nope").catch(e => e)).constructor.constructor("return typeof process")()',
  ],
  [
    'the global object',
    'Function("return this")().constructor.constructor("return typeof require")()',
  ],
  ['an async function', '(async () => {}).constructor("return typeof process")()'],
];

/**
 * Guest code for v8-isolate, after `REACH_BY_NAME`. `escapes`: what each
 * probe found, keyed by its label. `references`: the isolated-vm
 * `Reference` and `ExternalCopy` methods found walking from the global
 * object and the values fs hands out, whether the walk got far, and the
 * type of `Error.prepareStackTrace` when it started: the runtime's
 * formatter, which the walk has to pass through as in a fresh run.
 */
const ISOLATE_ESCAPES = `
  const stackHook = typeof Error.prepareStackTrace;
  const escapes = {};
  const probes = [${ESCAPE_PROBES.map(([label, expression]) => `[${JSON.stringify(label)}, async () => ${expression}]`).join(', ')}];
  for (const [label, probe] of probes) {
    try { escapes[label] = await probe(); } catch (error) { escapes[label] = "threw " + error; }
  }
  const seen = new Set();
  const found = [];
  const queue = [globalThis, await fs.stat("/t.txt"), await fs.readFile("/t.txt"),
    await fs.readFile("/nope").catch(e => e), fs.exists("/")];
  while (queue.length > 0 && seen.size < 20000) {
    const value = queue.shift();
    if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) continue;
    seen.add(value);
    for (const key of ["applySync", "derefInto", "copySync", "copyInto"]) {
      try { if (typeof value[key] === "function") found.push(key); } catch {}
    }
    let keys = [];
    try { keys = Reflect.ownKeys(value); } catch {}
    for (const key of keys) {
      let descriptor;
      try { descriptor = Object.getOwnPropertyDescriptor(value, key); } catch {}
      if (!descriptor) continue;
      queue.push(descriptor.value, descriptor.get, descriptor.set);
    }
    try { queue.push(Object.getPrototypeOf(value)); } catch {}
  }
  const references = { found, walked: seen.size > 500, stackHook };`;

/** The tool's output for `code`, split into its console part and its parsed result. */
async function runProbes(
  mode: V8EngineMode,
  code: string
): Promise<{ output: ToolResult; consoleOutput: string; result: unknown }> {
  const output = await runTool(mode, manager, code, { seed: { '/t.txt': 'x' } });
  const [consoleOutput, resultText] = String(output.content).split('\n=== Result ===\n');
  return {
    output,
    consoleOutput,
    result: resultText === undefined ? null : JSON.parse(resultText),
  };
}

describe('V8 engines: Node is out of reach', () => {
  it('v8-unsandboxed: has no Node or web globals, and hides the runtime frames from Error.prepareStackTrace', async () => {
    const { output, consoleOutput, result } = await runProbes(
      'v8-unsandboxed',
      `${REACH_BY_NAME} return { globals, runtimeFramesHidden };`
    );
    expect(output.isError, String(output.content)).toBeFalsy();
    expect(consoleOutput).toBe('=== Console output ===\n[LOG] 1');
    expect(result).toEqual({ globals: [], runtimeFramesHidden: true });
  });

  it('v8-isolate: has no Node or web globals, hides the runtime frames, finds no process through any object it holds, and reaches no isolated-vm Reference or ExternalCopy', async () => {
    const { output, consoleOutput, result } = await runProbes(
      'v8-isolate',
      `${REACH_BY_NAME} ${ISOLATE_ESCAPES} return { globals, runtimeFramesHidden, escapes, references };`
    );
    expect(output.isError, String(output.content)).toBeFalsy();
    expect(consoleOutput).toBe('=== Console output ===\n[LOG] 1');
    expect(result).toEqual({
      globals: [],
      runtimeFramesHidden: true,
      escapes: Object.fromEntries(ESCAPE_PROBES.map(([label]) => [label, 'undefined'])),
      references: { found: [], walked: true, stackHook: 'function' },
    });
  });
});

function spawnOptions(overrides: Partial<HostSpawnOptions> = {}): HostSpawnOptions {
  return {
    backend: 'vm',
    hostBundlePath: bundle.hostBundlePath,
    ivmEntryPath: resolveIvmEntry(),
    memoryLimitMb: 64,
    label: 'test',
    readyTimeoutMs: 10_000,
    maxFsArgBytes: 1024 * 1024,
    maxConsoleEntries: MAX_CONSOLE_ENTRIES,
    watchdogGraceMs: DEFAULT_WATCHDOG_GRACE_MS,
    timeZone: 'UTC',
    ...overrides,
  };
}

const noFs: FsOps = async () => ({ ok: true, value: true });

/** Frames a host must not send: each kills the host that sends it. */
const BAD_FRAMES: Array<[string, string]> = [
  ['bytes that are not a serialized value', 'writeRaw(Buffer.from([0, 0, 0, 5, 1, 2, 3, 4, 5]))'],
  [
    'a value nested too deep to decode',
    `const depth = 200000;
    const body = Buffer.concat([
      Buffer.from([0xff, 0x0f]),
      Buffer.alloc(depth * 2, Buffer.from([0x41, 0x01])),
      Buffer.from([0x30]),
      Buffer.alloc(depth * 3, Buffer.from([0x24, 0x00, 0x01])),
    ]);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    writeRaw(Buffer.concat([header, body]));`,
  ],
  [
    'a frame over the size cap',
    'const header = Buffer.alloc(4); header.writeUInt32BE(0xfffffff0, 0); writeRaw(header);',
  ],
];

/**
 * A fake host (the prelude gives it `send`, `onMessage`, `ready`) whose run
 * does what its code names: `silent` never answers, `drop` sends what the
 * server has to drop among two fs calls and answers with what came back,
 * `many` answers with 50 console lines in each list, and `bad-<index>`
 * writes that entry of `BAD_FRAMES`.
 *
 * The server closes a bad host's channel just before its SIGKILL, and the
 * prelude's exit on that close could beat the signal on a loaded box (five
 * copies of these files at once did). This host exits only well after the
 * close, so the SIGKILL ends it, and an orphaned one still goes away.
 */
const UNTRUSTED_HOST = `
socket.removeAllListeners('end');
socket.removeAllListeners('error');
const exitLater = () => setTimeout(() => process.exit(0), 5000);
socket.on('end', exitLater);
socket.on('error', exitLater);
const answers = [];
onMessage(m => {
  if (m.type === 'fsResult') {
    answers.push([m.opId, m.result]);
    if (answers.length === 2) {
      send({ type: 'result', runId: 'someone-else', result: { value: ['s', 'stolen'], consoleOutput: [], libraryConsoleOutput: [], isError: false } });
      send({ type: 'result', runId: m.runId, result: {
        value: ['j', JSON.stringify(answers)],
        consoleOutput: [{ level: 'BAD', message: 'x' }, { message: 5 }, 'junk', { level: 'LOG', message: 'ok' }],
        libraryConsoleOutput: 'nope',
        isError: 'yes',
      } });
    }
    return;
  }
  if (m.type !== 'run' || m.code === 'silent') return;
  const id = m.runId;
  if (m.code === 'many') {
    const lines = Array.from({ length: 50 }, (_, i) => ({ level: 'LOG', message: String(i) }));
    send({ type: 'result', runId: id, result: { value: ['u'], consoleOutput: lines, libraryConsoleOutput: lines, isError: false } });
    return;
  }
  if (m.code === 'drop') {
    send({ type: 'fs', runId: 'someone-else', opId: 1, op: 'exists', args: ['/a'] });
    send({ type: 'fs', runId: id, opId: 2, op: 'chmod', args: ['/a'] });
    send({ type: 'fs', runId: id, opId: 3, op: 'exists', args: '/a' });
    send({ type: 'fs', runId: id, opId: 'x', op: 'exists', args: ['/a'] });
    send({ type: 'fs', runId: id, opId: 6, op: 'rm', args: [[[['/a']]]] });
    send({ type: 'fs', runId: id, opId: 7, op: 'exists', args: [{ toString: '/a' }] });
    send({ type: 'fs', runId: id, opId: 8, op: 'exists', args: new Array(2 ** 32 - 1) });
    send({ type: 'bogus' });
    send(42);
    send({ type: 'fs', runId: id, opId: 4, op: 'writeFile', args: ['/big', new ArrayBuffer(2 * 1024 * 1024)] });
    send({ type: 'fs', runId: id, opId: 5, op: 'exists', args: ['/ok'] });
    return;
  }
  ${BAD_FRAMES.map(([, frame], index) => `if (m.code === 'bad-${index}') { ${frame} }`).join('\n  ')}
});
ready('vm');
`;

let untrustedHosts = 0;

function untrustedHost(overrides: Partial<HostSpawnOptions> = {}): HostProcess {
  const file = path.join(bundle.dir, `untrusted-host-${untrustedHosts++}.js`);
  fs.writeFileSync(file, `${FAKE_HOST_PRELUDE}\n${UNTRUSTED_HOST}`);
  return new HostProcess(
    spawnOptions({
      hostBundlePath: file,
      ivmEntryPath: null,
      runDeadlineGraceMs: 100,
      ...overrides,
    })
  );
}

describe('engine host process', () => {
  it.runIf(process.platform === 'linux').for(['isolate', 'vm'] as const)(
    'the %s host gets only GREMLIN_JSHOST_* variables and TZ, with the default limits from a manager that names none',
    async backend => {
      // The manager's own host for the tool's scope, spawned like any other
      const mode = backend === 'isolate' ? 'v8-isolate' : 'v8-unsandboxed';
      const access = await manager.acquireHost(mode, TOOL_SCOPE);
      if (!access.ok) throw new Error(`no ${mode} host: ${access.reason}`);
      try {
        const environ = fs.readFileSync(
          `/proc/${manager.hostPid(mode, TOOL_SCOPE)}/environ`,
          'utf8'
        );
        const variables = new Map<string, string>();
        for (const entry of environ.split('\0').filter(Boolean)) {
          const equals = entry.indexOf('=');
          variables.set(entry.slice(0, equals), entry.slice(equals + 1));
        }
        const names = [...variables.keys()];
        expect(names.length).toBeGreaterThan(1);
        expect(names.filter(name => !name.startsWith(JS_HOST_ENV_PREFIX) && name !== 'TZ')).toEqual(
          []
        );
        expect(variables.get(JS_HOST_ENV.maxConsoleEntries)).toBe(String(MAX_CONSOLE_ENTRIES));
        expect(variables.get(JS_HOST_ENV.watchdogGraceMs)).toBe(String(DEFAULT_WATCHDOG_GRACE_MS));
      } finally {
        access.lease.release();
      }
    }
  );

  it('exits when the server end of the channel closes', async () => {
    const child = spawn(process.execPath, ['--no-node-snapshot', bundle.hostBundlePath], {
      env: { [`${JS_HOST_ENV_PREFIX}BACKEND`]: 'vm' },
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    });
    const channel = child.stdio[3] as Duplex;
    await new Promise<void>(resolve => channel.once('data', () => resolve()));
    const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
    channel.destroy();
    expect(await exited).toBe(0);
  });

  it('stops waiting for a host that never answers, drops messages it should not get, answers an oversized fs call with an error, reads console lines up to twice its own cap, and kills a host that sends a bad frame', async () => {
    // A cap of its own: the server's bound on a result's lines follows it
    const first = untrustedHost({ maxConsoleEntries: 10 });
    try {
      const ready: HostReadyMessage = await first.ready;
      expect(ready.backend).toBe('vm');

      const silentStarted = Date.now();
      const silent = await first.run({ code: 'silent', libs: [], fs: noFs, timeoutMs: 100 }, 64);
      expect(silent, 'a run the host never answers').toEqual({
        value: 'Error: Execution timeout (300s)',
        consoleOutput: [],
        libraryConsoleOutput: [],
        isError: true,
      });
      expect(Date.now() - silentStarted, 'time to give up on that run').toBeLessThan(2000);

      const fsCalls: Parameters<FsOps>[] = [];
      const fsOps: FsOps = async (...call) => {
        fsCalls.push(call);
        return { ok: true, value: true };
      };
      const result = await first.run({ code: 'drop', libs: [], fs: fsOps, timeoutMs: 5000 }, 64);
      expect(fsCalls, 'fs calls that got through').toEqual([['exists', ['/ok']]]);
      expect(result, 'the result after messages to drop').toEqual({
        value: [
          [4, { ok: false, error: 'E2BIG: fs.writeFile arguments are over the 1 MB limit' }],
          [5, { ok: true, value: true }],
        ],
        consoleOutput: [{ message: 'x' }, { level: 'LOG', message: 'ok' }],
        libraryConsoleOutput: [],
        isError: false,
      });

      const many = await first.run({ code: 'many', libs: [], fs: noFs, timeoutMs: 5000 }, 64);
      const kept = Array.from({ length: 20 }, (_, i) => ({ level: 'LOG', message: String(i) }));
      expect(many, 'a result over the cap').toEqual({
        value: undefined,
        consoleOutput: kept,
        libraryConsoleOutput: kept,
        isError: false,
      });
    } catch (error) {
      first.kill();
      throw error;
    }

    // The first bad frame goes to the host above, the others to hosts of their own
    for (const [index, [label]] of BAD_FRAMES.entries()) {
      const host = index === 0 ? first : untrustedHost();
      try {
        await host.ready;
        const result = await host.run(
          { code: `bad-${index}`, libs: [], fs: noFs, timeoutMs: 5000 },
          64
        );
        expect(result.isError, label).toBe(true);
        expect(result.value, label).toMatch(
          /^Error: The JavaScript engine host stopped \(exited with signal SIGKILL: killed: it sent a bad message/
        );
        expect(host.alive, label).toBe(false);
      } finally {
        host.kill();
      }
    }
  });
});
