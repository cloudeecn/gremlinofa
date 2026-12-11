// @vitest-environment node
/**
 * JsEngineManager lifecycle: support answers, host leases and their layers,
 * hosts per scope, idle retirement, concurrent and fresh-context runs,
 * node:vm workers kept between runs, abort, crash recovery and spawn
 * failures.
 *
 * A node:vm host costs about 0.2 CPU-s to start (it boots a worker ahead of
 * its first run), and an isolate host about 0.1. node:vm runs in turn reuse
 * a worker; a new one, for a run at once with others or after a halt, costs
 * about 0.05. So each test walks one manager through several checks, labelled
 * so a failure names its step, and `shared` serves every check that needs
 * no options of its own. Overlapping node:vm runs in one host cost the
 * most, so the only tests side by side are blocks on hosts of their own.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import type { FsOps } from '../../../shared/services/tools/jsvm/fsOps';
import type {
  JsEngineHostLease,
  JsRunRequest,
  JsRunResult,
  V8EngineMode,
} from '../../../shared/services/tools/jsvm/jsEngine';
import { ISOLATED_VM_MISSING, hostBundleMissing, nodeTooOld, unsupported } from '../engineSupport';
import { jailPrecondition } from '../jail/jailProbe';
import { JsEngineManager, readTraceRun, type JsEngineManagerOptions } from '../JsEngineManager';
import { buildHostBundle, resolveIvmEntry, threadIds, type HostBundle } from './_jsHostTestHelpers';

const V8_MODES = ['v8-isolate', 'v8-unsandboxed'] as const;
const SCOPE = 'scope-a';

/** The spawn-heavy tests below: under load a spawn can take most of a second */
const SPAWNING_TESTS = { timeout: 20_000 };
/**
 * The hosts block and each mode's block run side by side, each on hosts of
 * its own, while the hosts test waits on idle timers. Inside a block, tests
 * run in order
 */
const SIDE_BY_SIDE = { ...SPAWNING_TESTS, concurrent: true };
const IN_ORDER = { concurrent: false };

let bundle: HostBundle;
/**
 * Hosts in `SCOPE` for both modes, kept across tests. Its zone isn't the
 * server's, so the time zone check needs no manager of its own.
 */
let shared: JsEngineManager;
/** `shared`'s `/proc`, with a `ptrace_scope` of 1 */
let procRoot: string;

/** A `/proc` with only Yama's `ptrace_scope`, so the support notes don't depend on this box */
function fakeProcRoot(ptraceScope: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-manager-proc-'));
  fs.mkdirSync(path.join(root, 'sys', 'kernel', 'yama'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sys', 'kernel', 'yama', 'ptrace_scope'), `${ptraceScope}\n`);
  return root;
}

const noFs: FsOps = async () => ({ ok: false, error: 'EPERM: no fs here' });

function request(code: string, extra: Partial<JsRunRequest> = {}): JsRunRequest {
  return { code: `(async () => {"use strict"; ${code} })()`, libs: [], fs: noFs, ...extra };
}

async function lease(
  manager: JsEngineManager,
  mode: V8EngineMode,
  scope = SCOPE
): Promise<JsEngineHostLease> {
  const access = await manager.acquireHost(mode, scope);
  if (!access.ok) throw new Error(`no host: ${access.reason}`);
  return access.lease;
}

/** Acquire, run, release: what the javascript tool does. */
async function run(
  manager: JsEngineManager,
  mode: V8EngineMode,
  req: JsRunRequest,
  scope = SCOPE
): Promise<JsRunResult> {
  const host = await lease(manager, mode, scope);
  try {
    return await host.run(req);
  } finally {
    host.release();
  }
}

/** A manager of the test's own, disposed when that test ends, even when it fails midway. */
function makeManager(
  onTestFinished: TestContext['onTestFinished'],
  options: Partial<JsEngineManagerOptions> = {}
): JsEngineManager {
  const manager = new JsEngineManager({
    hostBundlePath: bundle.hostBundlePath,
    ivmEntryPath: resolveIvmEntry(),
    memoryLimitMb: 64,
    respawnDelaysMs: [0],
    ...options,
  });
  onTestFinished(() => manager.dispose());
  return manager;
}

/** `what` names the wait in its timeout error, whose stack holds no frame of the test */
function waitFor(what: string, condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (condition()) resolve();
      else if (Date.now() - started > timeoutMs) reject(new Error(`timed out waiting: ${what}`));
      else setTimeout(check, 10);
    };
    check();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Copies a file written moments ago by reading and writing it. On ZFS,
 * `copyFileSync` clones blocks and first waits for the pool to sync the
 * source (about 300 ms), with the event loop blocked.
 */
function copyFreshFile(from: string, to: string): void {
  fs.writeFileSync(to, fs.readFileSync(from));
}

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

beforeAll(async () => {
  bundle = await buildHostBundle();
  procRoot = fakeProcRoot('1');
  shared = new JsEngineManager({
    hostBundlePath: bundle.hostBundlePath,
    ivmEntryPath: resolveIvmEntry(),
    memoryLimitMb: 64,
    respawnDelaysMs: [0],
    timeZone: 'Asia/Tokyo',
    jail: { procRoot },
  });
}, 30_000);

afterAll(() => {
  shared?.dispose();
  bundle?.cleanup();
  if (procRoot) fs.rmSync(procRoot, { recursive: true, force: true });
});

/** Why the jail is unsupported for a manager without koffi (on Linux: koffi missing). */
function jailWithoutKoffi() {
  return jailPrecondition({
    launcherPath: bundle.launcherPath,
    hostBundlePath: bundle.hostBundlePath,
    koffiEntryPath: null,
  })!;
}

describe('JsEngineManager support', SPAWNING_TESTS, () => {
  it('reports both hosted modes supported and the jail unsupported without koffi, and the layers of the leased host', async () => {
    expect(await shared.getSupport(), 'support').toEqual({
      'v8-jail': unsupported(jailWithoutKoffi()),
      'v8-isolate': { supported: true, layers: [{ id: 'isolate', on: true }] },
      'v8-unsandboxed': { supported: true, layers: [] },
    });

    const isolate = await lease(shared, 'v8-isolate');
    const unsandboxed = await lease(shared, 'v8-unsandboxed');
    expect(isolate.layers, 'v8-isolate lease layers').toEqual(['isolate']);
    expect(unsandboxed.layers, 'v8-unsandboxed lease layers').toEqual([]);
    isolate.release();
    unsandboxed.release();
    expect(await shared.acquireHost('v8-jail', SCOPE), 'v8-jail lease').toEqual({
      ok: false,
      ...jailWithoutKoffi(),
    });
    expect(shared.hostPid('v8-jail', SCOPE), 'v8-jail host').toBeUndefined();
  });

  it('notes a ptrace_scope of 0 on the modes whose host runs as the server user', async ({
    onTestFinished,
  }) => {
    const zeroScopeRoot = fakeProcRoot('0');
    onTestFinished(() => fs.rmSync(zeroScopeRoot, { recursive: true, force: true }));
    const support = await makeManager(onTestFinished, {
      jail: { procRoot: zeroScopeRoot },
    }).getSupport();
    for (const mode of V8_MODES) {
      expect(support[mode].supported, mode).toBe(true);
      expect(support[mode].notes, mode).toEqual([
        expect.stringMatching(/^kernel\.yama\.ptrace_scope is 0: .*reach into the server/),
      ]);
    }
  });

  it('names a missing host bundle and the rebuild fix, and a Node older than 22 for v8-isolate, without spawning', async ({
    onTestFinished,
  }) => {
    const missing = path.join(bundle.dir, 'nowhere', 'host.js');
    const manager = makeManager(onTestFinished, { hostBundlePath: missing });
    const support = await manager.getSupport();
    for (const mode of [...V8_MODES, 'v8-jail'] as const) {
      expect(support[mode], mode).toEqual({
        supported: false,
        ...hostBundleMissing(missing),
        layers: [],
      });
    }
    expect(await manager.acquireHost('v8-unsandboxed', SCOPE), 'a lease').toEqual({
      ok: false,
      ...hostBundleMissing(missing),
    });

    // v8-isolate checks the Node version before the bundle, so this manager
    // names the old Node, and its other modes spawn no probe host
    const oldNode = makeManager(onTestFinished, {
      hostBundlePath: missing,
      nodeVersion: '20.11.0',
    });
    expect((await oldNode.getSupport())['v8-isolate'], 'v8-isolate on Node 20').toEqual({
      supported: false,
      ...nodeTooOld('20.11.0'),
      layers: [],
    });
  });

  it('refuses a console cap or watchdog grace its hosts would read back differently, or that outlasts the server waiting on a run', () => {
    const construct = (options: Partial<JsEngineManagerOptions>) => () =>
      new JsEngineManager({
        hostBundlePath: path.join(bundle.dir, 'nowhere', 'host.js'),
        ivmEntryPath: null,
        ...options,
      }).dispose();
    for (const maxConsoleEntries of [0, -1, 0.5, NaN, Infinity]) {
      expect(construct({ maxConsoleEntries }), `maxConsoleEntries ${maxConsoleEntries}`).toThrow(
        `maxConsoleEntries must be a positive integer, not ${maxConsoleEntries}`
      );
    }
    for (const watchdogGraceMs of [0, 1.5, NaN, 15_000, 2 ** 31]) {
      expect(construct({ watchdogGraceMs }), `watchdogGraceMs ${watchdogGraceMs}`).toThrow(
        `watchdogGraceMs must be a whole number of ms from 1 to 14999, not ${watchdogGraceMs}`
      );
    }
    expect(construct({ maxConsoleEntries: 1, watchdogGraceMs: 14_999 })).not.toThrow();
  });
});

describe('JsEngineManager hosts', SIDE_BY_SIDE, () => {
  it(
    'marks a mode unsupported after three failed spawns until a re-check finds it fixed; gives each scope a host, keeps held ones past the idle timeout, retires the least recently used beyond maxIdleHosts and the rest once idle, and stops on dispose',
    IN_ORDER,
    async ({ expect, onTestFinished }) => {
      const laterDir = fs.mkdtempSync(path.join(bundle.dir, 'later-'));
      const laterBundle = path.join(laterDir, 'host.js');
      fs.writeFileSync(laterBundle, 'throw new Error("broken host bundle")');
      // Without isolated-vm, v8-isolate is answered without a spawn, and only
      // v8-unsandboxed spawns hosts here
      const manager = makeManager(onTestFinished, {
        hostBundlePath: laterBundle,
        ivmEntryPath: null,
        maxIdleHosts: 1,
        idleTimeoutMs: 150,
      });

      const first = await manager.acquireHost('v8-unsandboxed', SCOPE);
      expect(first.ok, 'a lease of the broken host').toBe(false);
      if (!first.ok) {
        expect(first.reason).toMatch(/^The engine host failed: exited with code 1: .*broken host/);
      }
      const broken = await manager.getSupport();
      expect(broken['v8-unsandboxed'].supported, 'v8-unsandboxed after three failures').toBe(false);
      expect(broken['v8-isolate'], 'v8-isolate without isolated-vm').toEqual({
        supported: false,
        ...ISOLATED_VM_MISSING,
        layers: [],
      });

      // Failed state: answered without another spawn, for every scope. The answer
      // takes microtasks only: no timer or I/O of the tests beside it runs in between
      const started = Date.now();
      expect((await manager.acquireHost('v8-unsandboxed', 'other-scope')).ok).toBe(false);
      expect(Date.now() - started, 'the failed state answer').toBeLessThan(50);

      expect(
        await manager.acquireHost('v8-isolate', SCOPE),
        'a v8-isolate lease without isolated-vm'
      ).toEqual({ ok: false, ...ISOLATED_VM_MISSING });
      expect(manager.hostPid('v8-isolate', SCOPE), 'v8-isolate host').toBeUndefined();

      copyFreshFile(bundle.hostBundlePath, laterBundle);
      copyFreshFile(path.join(bundle.dir, 'package.json'), path.join(laterDir, 'package.json'));
      const fixed = await manager.getSupport(true);
      expect(fixed['v8-unsandboxed'], 'v8-unsandboxed after the re-check').toEqual({
        supported: true,
        layers: [],
      });
      expect(fixed['v8-isolate'].supported, 'v8-isolate after the re-check').toBe(false);

      // Hosts per scope. A lease is what holds a host, and its release what
      // lets a host go idle
      const heldA = await lease(manager, 'v8-unsandboxed', 'project-a');
      expect(heldA.layers, 'layers of the fixed host').toEqual([]);
      const a = manager.hostPid('v8-unsandboxed', 'project-a')!;
      expect(a, 'project-a host').toBeGreaterThan(0);
      (await lease(manager, 'v8-unsandboxed', 'project-a')).release();
      expect(manager.hostPid('v8-unsandboxed', 'project-a'), 'one scope, one host').toBe(a);
      const heldB = await lease(manager, 'v8-unsandboxed', 'project-b');
      const b = manager.hostPid('v8-unsandboxed', 'project-b')!;
      expect(b, 'project-b host').toBeGreaterThan(0);
      expect(b, 'a host per scope').not.toBe(a);

      await sleep(300);
      expect([processGone(a), processGone(b)], 'hosts held past the idle timeout').toEqual([
        false,
        false,
      ]);
      const result = await heldA.run(
        request('await new Promise(r => setTimeout(r, 300)); return 4')
      );
      expect(result.value, 'a call running past the idle timeout').toBe(4);
      expect(manager.hostPid('v8-unsandboxed', 'project-a'), 'the host after that call').toBe(a);

      // maxIdleHosts 1: project-b went idle first, so project-a going idle
      // retires project-b, though project-b's slot is the newer one: the order
      // is by use. No event loop turn between the releases, so no idle timer
      // can retire either host in between
      heldB.release();
      const releasedAt = Date.now();
      while (Date.now() === releasedAt) {
        // Spins to the next millisecond, so project-a is used more recently
      }
      expect(manager.hostPid('v8-unsandboxed', 'project-b'), 'project-b, idle').toBe(b);
      heldA.release();
      expect(manager.hostPid('v8-unsandboxed', 'project-b'), 'the older idle host').toBeUndefined();
      expect(manager.hostPid('v8-unsandboxed', 'project-a'), 'the newer idle host').toBe(a);
      await waitFor('project-b retired as the least recently used', () => processGone(b));

      // Idle timeout: project-a is retired once idle for 150 ms, and its
      // scope gets a new host on the next call
      await waitFor('project-a retired once idle', () => processGone(a));
      expect(manager.hostPid('v8-unsandboxed', 'project-a'), 'the retired host').toBeUndefined();
      const afterRetirement = await run(
        manager,
        'v8-unsandboxed',
        request('return 2'),
        'project-a'
      );
      expect(afterRetirement.value, 'a run in the retired scope').toBe(2);
      const last = manager.hostPid('v8-unsandboxed', 'project-a')!;
      expect(last, 'the new host of the retired scope').toBeGreaterThan(0);
      expect(last, 'the new host of the retired scope').not.toBe(a);

      manager.dispose();
      await waitFor('the hosts stopped on dispose', () => processGone(last));
      expect(await manager.acquireHost('v8-unsandboxed', SCOPE), 'a lease after dispose').toEqual({
        ok: false,
        reason: 'The JavaScript engines were shut down',
        fix: [],
      });
    }
  );
});

describe.each(V8_MODES)('JsEngineManager runs on %s', SIDE_BY_SIDE, mode => {
  it(
    'gives every run a fresh context, runs calls concurrently, returns symbols, forwards fs calls, runs in its time zone, and keeps the host when a run is cancelled',
    IN_ORDER,
    async ({ expect }) => {
      const symbolRun = await run(
        shared,
        mode,
        request('globalThis.leftover = 1; return Symbol.for("registered")')
      );
      expect(symbolRun.value, 'a symbol returned').toBe(Symbol.for('registered'));

      // Each run sets its global, then waits in an fs call answered once all
      // three wait in one: no wall clock that a loaded box could stretch. Runs
      // one after another never get there; the first is let go after a while,
      // and the counts show it
      let waiting = 0;
      let letGo!: () => void;
      const allWaiting = new Promise<void>(resolve => (letGo = resolve));
      const giveUp = setTimeout(() => letGo(), 4000);
      const waitingWhenAnswered: number[] = [];
      const barrierFs: FsOps = async () => {
        if (++waiting === 3) letGo();
        await allWaiting;
        waitingWhenAnswered.push(waiting);
        return { ok: true, value: true };
      };
      try {
        const results = await Promise.all(
          [1, 2, 3].map(n =>
            run(
              shared,
              mode,
              request(
                `globalThis.mine = ${n}; await fs.exists("/wait"); return { mine, leftover: typeof leftover }`,
                { fs: barrierFs }
              )
            )
          )
        );
        expect(
          results.map(result => result.value),
          'concurrent runs, none seeing the first run'
        ).toEqual([1, 2, 3].map(n => ({ mine: n, leftover: 'undefined' })));
      } finally {
        clearTimeout(giveUp);
      }
      expect(waitingWhenAnswered, 'runs in flight at once').toEqual([3, 3, 3]);

      // Cancelled while the guest sleeps on its timer, so the abort reaches a
      // run in flight and the host has to cut that sleep short. The fs call
      // says the run is up; the abort waits until well after its answer, as
      // one during the call would stop the run on the fs wait instead
      const pid = shared.hostPid(mode, SCOPE)!;
      expect(pid).toBeGreaterThan(0);
      const controller = new AbortController();
      let abortedAt = 0;
      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      const pending = run(
        shared,
        mode,
        request('await fs.exists("/sleeping"); await new Promise(r => setTimeout(r, 10_000))', {
          signal: controller.signal,
          fs: async () => {
            abortTimer = setTimeout(() => {
              abortedAt = Date.now();
              controller.abort();
            }, 100);
            return { ok: true, value: true };
          },
        })
      ).finally(() => clearTimeout(abortTimer));
      // Its time bound holds on a loaded box: the abort settles the run on the
      // server's side, without a round trip to the host
      expect(await pending, 'a cancelled run').toEqual({
        value: 'Error: Execution aborted',
        consoleOutput: [],
        libraryConsoleOutput: [],
        isError: true,
      });
      expect(Date.now() - abortedAt, 'time to settle the cancelled run').toBeLessThan(1000);

      const calls: unknown[] = [];
      const recordingFs: FsOps = async (op, args) => {
        calls.push([op, ...args]);
        if (op === 'readFile')
          return { ok: true, value: new Uint8Array([1, 2]).buffer, isArrayBuffer: true };
        return { ok: true, value: op === 'exists' ? true : undefined };
      };
      const fsRun = await run(
        shared,
        mode,
        request(
          `await Promise.all([fs.exists("/a"), fs.exists("/b")]);
        const binary = Array.from(new Uint8Array(await fs.readFile("/c")));
        await fs.rm(["/a", new String("/b")], { recursive: 1, force: Symbol() });
        await fs.mkdir("/m", { recursive: true });
        await fs.mkdir("/n", 5);
        await fs.rm(Symbol("s"));
        return { binary, timeZone: [new Date(0).getTimezoneOffset(), new Date(0).getHours()] }`,
          { fs: recordingFs }
        )
      );
      expect(fsRun.value, 'a binary fs result, and local time in Asia/Tokyo').toEqual({
        binary: [1, 2],
        timeZone: [-540, 9],
      });
      expect(calls, 'fs calls in order, dumped rm targets and option bags parsed').toEqual([
        ['exists', '/a'],
        ['exists', '/b'],
        ['readFile', '/c', undefined],
        ['rm', ['/a', '/b'], { recursive: 1 }],
        ['mkdir', '/m', { recursive: true }],
        ['mkdir', '/n', undefined],
        ['rm', null, undefined],
      ]);
      expect(shared.hostPid(mode, SCOPE), 'the host after the cancelled run').toBe(pid);
    }
  );

  it(
    'fails in-flight and leased runs when the host dies, then respawns it',
    IN_ORDER,
    async ({ expect }) => {
      const held = await lease(shared, mode);
      const pid = shared.hostPid(mode, SCOPE)!;
      expect(pid).toBeGreaterThan(0);

      let markRunning!: () => void;
      const running = new Promise<void>(resolve => (markRunning = resolve));
      const pending = run(
        shared,
        mode,
        request('await fs.exists("/running"); await new Promise(r => setTimeout(r, 10_000))', {
          fs: async () => {
            markRunning();
            return { ok: true, value: true };
          },
        })
      );
      await running;
      process.kill(pid, 'SIGKILL');
      const lost = await pending;
      expect(lost.isError, 'the in-flight run').toBe(true);
      expect(lost.value).toMatch(
        /^Error: The JavaScript engine host stopped \(exited with signal SIGKILL/
      );
      await waitFor('the killed host dropped', () => shared.hostPid(mode, SCOPE) === undefined);

      // A lease runs on its own host only: one that died fails the run instead of respawning
      const late = await held.run(request('return 1'));
      expect(late.isError, 'a run on the lease of the dead host').toBe(true);
      expect(late.value).toBe('Error: The JavaScript engine host is not running');
      expect(shared.hostPid(mode, SCOPE), 'a host after that run').toBeUndefined();
      held.release();

      // A new lease spawns a new host, whose layers are read afresh
      const next = await lease(shared, mode);
      expect(shared.hostPid(mode, SCOPE), 'the respawned host').not.toBe(pid);
      expect(next.layers, 'layers of the respawned host').toEqual(
        mode === 'v8-isolate' ? ['isolate'] : []
      );
      expect((await next.run(request('return 3'))).value, 'a run on the respawned host').toBe(3);
      next.release();
    }
  );
});

/**
 * The vm backend keeps its workers between runs, each run in a fresh
 * context. A worker is a thread of the host, so `/proc/<pid>/task` shows
 * which ones run: runs in turn that leave the thread ids as they were
 * booted no worker. A manager of each test's own, so no other run moves
 * its threads.
 */
describe('JsEngineManager node:vm workers', SIDE_BY_SIDE, () => {
  const mode = 'v8-unsandboxed';

  it(
    'reuses a worker for runs in turn, each in a fresh context that sees nothing of the last, keeps two idle after runs at once, and leaves with the host',
    IN_ORDER,
    async ({ expect, onTestFinished }) => {
      const manager = makeManager(onTestFinished);
      // The first run takes the worker booted at the host's start
      expect((await run(manager, mode, request('return 1'))).value, 'first run').toBe(1);
      const pid = manager.hostPid(mode, SCOPE)!;
      const threadsAfterFirst = threadIds(pid);

      // A top-level throw ends the run before its timer or fs call runs, so
      // both are still pending in its context when it ends, and the next run
      // sleeps past the timer's delay
      const fsCalls: unknown[] = [];
      const recordingFs: FsOps = async (op, args) => {
        fsCalls.push([op, ...args]);
        return { ok: true, value: true };
      };
      const leaving = await run(manager, mode, {
        code: `globalThis.leftover = 1;
          Object.prototype.polluted = 1;
          Array.prototype.includes = () => true;
          globalThis.constructor.prototype.viaGlobalConstructor = 1;
          Object.getPrototypeOf(globalThis).viaGlobalPrototype = 1;
          globalThis.pending = new Promise(() => {});
          setTimeout(() => console.log("stale timer"), 1);
          fs.exists("/stale").then(() => console.log("stale fs"));
          throw new Error("left behind")`,
        libs: [],
        fs: recordingFs,
      });
      expect(leaving.isError, 'the run that leaves things behind').toBe(true);
      expect(leaving.value).toMatch(/^Error: left behind/);

      const next = await run(
        manager,
        mode,
        request(
          `await new Promise(r => setTimeout(r, 20));
          return {
            leftover: typeof leftover,
            polluted: ({}).polluted,
            includes: [1].includes(2),
            viaGlobalConstructor: typeof viaGlobalConstructor,
            viaGlobalPrototype: typeof viaGlobalPrototype,
            pending: typeof pending,
          }`,
          { fs: recordingFs }
        )
      );
      expect(next, 'the run after it').toEqual({
        value: {
          leftover: 'undefined',
          polluted: undefined,
          includes: false,
          viaGlobalConstructor: 'undefined',
          viaGlobalPrototype: 'undefined',
          pending: 'undefined',
        },
        consoleOutput: [],
        libraryConsoleOutput: [],
        isError: false,
      });
      expect(fsCalls, "the first run's fs call").toEqual([]);
      expect(threadIds(pid), 'threads after runs in turn: no worker booted').toEqual(
        threadsAfterFirst
      );

      // Three runs at once, each waiting in an fs call until all three do:
      // three workers, two of them booted for it, counted while all three
      // wait. Once they end, two stay
      let waiting = 0;
      let busyThreads = 0;
      let letGo!: () => void;
      const allWaiting = new Promise<void>(resolve => (letGo = resolve));
      const giveUp = setTimeout(() => letGo(), 4000);
      const barrierFs: FsOps = async () => {
        if (++waiting === 3) {
          busyThreads = threadIds(pid).length;
          letGo();
        }
        await allWaiting;
        return { ok: true, value: true };
      };
      try {
        const results = await Promise.all(
          [1, 2, 3].map(n =>
            run(manager, mode, request(`await fs.exists("/wait"); return ${n}`, { fs: barrierFs }))
          )
        );
        expect(
          results.map(result => result.value),
          'runs at once'
        ).toEqual([1, 2, 3]);
      } finally {
        clearTimeout(giveUp);
      }
      expect(waiting, 'runs in flight at once').toBe(3);
      expect(busyThreads, 'threads while the three ran').toBe(threadsAfterFirst.length + 2);
      await waitFor(
        'one of the three workers stopped',
        () => threadIds(pid).length === threadsAfterFirst.length + 1
      );
      // The two left serve runs in turn without a boot
      const idleThreads = threadIds(pid);
      for (const n of [4, 5, 6]) {
        expect((await run(manager, mode, request(`return ${n}`))).value, `run ${n}`).toBe(n);
      }
      expect(threadIds(pid), 'threads after runs in turn on two idle workers').toEqual(idleThreads);

      manager.dispose();
      await waitFor('the host gone with its idle workers', () => processGone(pid));
    }
  );

  it(
    'replaces the worker of a halted run whose guest caught the halt and spun, of runs that left work for its event loop, of a run that left it holding too much, and of one that left the host over its own share beside a run in flight, and runs again after each',
    IN_ORDER,
    async ({ expect, onTestFinished }) => {
      // A 64 MB limit: the host's own share is 256 MB, and its budget 384 MB
      // with one run in flight. A short budget, so a run stuck behind a
      // leftover fails fast
      const manager = makeManager(onTestFinished, { timeoutMs: 5000 });
      expect((await run(manager, mode, request('return 1'))).value, 'first run').toBe(1);
      const pid = manager.hostPid(mode, SCOPE)!;

      /**
       * Runs `code`, then waits until its worker is gone and another runs
       * in its place, the host's other threads as they were.
       */
      const runReplacing = async (label: string, code: string): Promise<JsRunResult> => {
        const before = threadIds(pid);
        const result = await run(manager, mode, request(code));
        let after = before;
        await waitFor(`${label}: its worker replaced`, () => {
          after = threadIds(pid);
          return after.length === before.length && after.some(id => !before.includes(id));
        });
        expect(
          before.filter(id => !after.includes(id)),
          `${label}: threads gone`
        ).toHaveLength(1);
        return result;
      };

      const halted = await runReplacing('caught halt', 'try { halt("stop") } catch {} for (;;) {}');
      expect(halted, 'a halt the guest caught').toEqual({
        value: 'Halted',
        consoleOutput: [{ level: 'ERROR', message: 'stop' }],
        libraryConsoleOutput: [],
        isError: true,
      });
      expect((await run(manager, mode, request('return 2'))).value, 'after the halt').toBe(2);

      // A wait resolves on a task of the worker's own event loop, after its
      // run, and its callback spins: the next run, at once, must not share
      // the worker with it
      const waitStart = threadIds(pid);
      const leftWait = await run(
        manager,
        mode,
        request(
          'Atomics.waitAsync(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50).value.then(() => { for (;;) {} }); return "left"'
        )
      );
      expect(leftWait.value, 'the run that left a wait').toBe('left');
      expect(
        await run(manager, mode, request('await new Promise(r => setTimeout(r, 100)); return 5')),
        'the run right after it'
      ).toEqual({ value: 5, consoleOutput: [], libraryConsoleOutput: [], isError: false });
      expect(
        threadIds(pid).filter(id => !waitStart.includes(id)),
        'workers booted since the wait'
      ).toHaveLength(1);
      // A registry's callback runs on such a task too, once V8 collects a target
      const registered = await runReplacing(
        'registry entry',
        'new FinalizationRegistry(() => {}).register({}, 1); return "registered"'
      );
      expect(registered.value, 'the run that registered a target').toBe('registered');

      // Each heavy run keeps its buffers on its global, so they are there
      // when its port is released, whatever V8's collector does.
      // 60 MB of plain ArrayBuffers: in the worker's own figures, over
      // REUSABLE_WORKER_MAX_MB with the worker's own 14
      const heavy = await runReplacing(
        'plain buffers',
        'globalThis.keep = []; for (let i = 0; i < 3; i++) { const b = new ArrayBuffer(20 << 20); new Uint8Array(b).fill(1); keep.push(b) } return keep.length'
      );
      expect(heavy.value, 'the run holding plain buffers').toBe(3);
      expect((await run(manager, mode, request('return 3'))).value, 'after it').toBe(3);

      // 240 MB of resizable buffers: outside the worker's figures, so only
      // the host's resident memory shows them. Kept, they would stay resident
      // until V8 collects them, in an idle host or under the next run's
      // budget. Released beside a run in flight, whose allowance would make
      // room for them until that run ends
      const resizable = (count: number, mb: number) =>
        `globalThis.keep = []; for (let i = 0; i < ${count}; i++) { const b = new ArrayBuffer(0, { maxByteLength: ${mb} << 20 }); b.resize(${mb} << 20); new Uint8Array(b).fill(1); keep.push(b) }`;
      let inFlightWaiting = false;
      let letInFlightGo!: () => void;
      const inFlightGate = new Promise<void>(resolve => (letInFlightGo = resolve));
      const inFlight = run(
        manager,
        mode,
        request('await fs.exists("/wait"); return "in flight"', {
          fs: async () => {
            inFlightWaiting = true;
            await inFlightGate;
            return { ok: true, value: true };
          },
        })
      );
      const heavyWorkers: string[] = [];
      try {
        await waitFor('the run in flight waiting', () => inFlightWaiting);
        const beside = threadIds(pid);
        const outside = await run(
          manager,
          mode,
          request(`${resizable(3, 80)} await fs.exists("/held"); return keep.length`, {
            fs: async () => {
              heavyWorkers.push(...threadIds(pid).filter(id => !beside.includes(id)));
              return { ok: true, value: true };
            },
          })
        );
        expect(outside.value, 'the run holding resizable buffers').toBe(3);
        expect(heavyWorkers, 'its worker, booted beside the run in flight').toHaveLength(1);
      } finally {
        letInFlightGo();
      }
      expect((await inFlight).value, 'the run in flight').toBe('in flight');
      await waitFor(
        'the worker holding resizable buffers stopped',
        () => !threadIds(pid).includes(heavyWorkers[0])
      );
      // Held past two memory checks
      const after = await run(
        manager,
        mode,
        request(
          `${resizable(2, 60)} await new Promise(r => setTimeout(r, 450)); return keep.length`
        )
      );
      expect(after, 'a run of 120 MB after it, not stopped for memory').toEqual({
        value: 2,
        consoleOutput: [],
        libraryConsoleOutput: [],
        isError: false,
      });

      // And the worker that replaced them serves runs in turn
      const settled = threadIds(pid);
      expect((await run(manager, mode, request('return 4'))).value, 'a light run').toBe(4);
      expect(threadIds(pid), 'threads after a light run').toEqual(settled);
    }
  );
});

describe('readTraceRun', () => {
  const traceLine = JSON.stringify({
    ok: true,
    paths: [{ path: '/etc/ld.so.cache', calls: ['openat'] }],
    exitCode: 0,
    signal: null,
  });

  it("reads the tracer's line, whatever node wrote to stderr", () => {
    expect(readTraceRun({ stdout: `${traceLine}\n`, stderr: 'a warning\n', error: null })).toEqual({
      ok: true,
      paths: [{ path: '/etc/ld.so.cache', calls: ['openat'] }],
      exitCode: 0,
      signal: null,
    });
  });

  it("adds the line of node's stderr that says why node failed", () => {
    const stdout = JSON.stringify({
      ok: false,
      unavailable: false,
      reason: 'node was killed by SIGSEGV during its startup trace',
    });
    const stderr = [
      'node[1]: Cannot load externalized builtin: "internal/deps/undici/undici:/usr/share/nodejs/undici/undici-fetch.js".',
      '----- Native stack trace -----',
      '',
      ' 1: 0x7f00 node::Abort() [/lib/x86_64-linux-gnu/libnode.so.109]',
    ].join('\n');
    expect(readTraceRun({ stdout, stderr, error: null })).toEqual({
      ok: false,
      unavailable: false,
      reason:
        'node was killed by SIGSEGV during its startup trace: node[1]: Cannot load externalized builtin: "internal/deps/undici/undici:/usr/share/nodejs/undici/undici-fetch.js".',
    });
  });

  it('keeps an unavailable reason as the tracer gave it', () => {
    const stdout = JSON.stringify({ ok: false, unavailable: true, reason: 'seccomp: EPERM' });
    expect(readTraceRun({ stdout, stderr: 'noise', error: null })).toEqual({
      ok: false,
      unavailable: true,
      reason: 'seccomp: EPERM',
    });
  });

  it('says how a tracer that printed nothing ended', () => {
    const exited = Object.assign(new Error('Command failed'), { code: 1 });
    expect(
      readTraceRun({ stdout: '', stderr: 'TypeError: boom\n    at x', error: exited })
    ).toEqual({
      ok: false,
      unavailable: true,
      reason: 'the tracer exited with code 1: TypeError: boom',
    });
    const killed = Object.assign(new Error('Command failed'), { code: null, signal: 'SIGTERM' });
    expect(readTraceRun({ stdout: '', stderr: '', error: killed })).toEqual({
      ok: false,
      unavailable: true,
      reason: 'the tracer was killed by SIGTERM',
    });
    const missing = Object.assign(new Error('spawn /nope ENOENT'), { code: 'ENOENT' });
    expect(readTraceRun({ stdout: '', stderr: '', error: missing })).toEqual({
      ok: false,
      unavailable: true,
      reason: "the tracer didn't run (spawn /nope ENOENT)",
    });
  });

  it('calls a tracer that printed something else a broken trace', () => {
    expect(readTraceRun({ stdout: 'hello\n', stderr: '', error: null })).toMatchObject({
      ok: false,
      unavailable: true,
    });
  });
});
