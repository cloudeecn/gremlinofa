// @vitest-environment node
/**
 * The engine host's run driver against a scripted port: what it sends back
 * (the value still in its guest encoding), the console caps, and the ways a
 * run is stopped from outside the guest, `VmPort`'s own stop past a
 * script's budget among them.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { FsOpResult } from '../../../shared/services/tools/jsvm/fsOps';
import type { GuestCommand } from '../guestRuntime';
import {
  HostRun,
  PortError,
  type GuestPort,
  type HostRunLimits,
  type ScriptResult,
} from '../hostRun';
import {
  CONSOLE_TRUNCATED_MESSAGE,
  DEFAULT_WATCHDOG_GRACE_MS,
  MAX_CONSOLE_CHARS,
  MAX_CONSOLE_ENTRIES,
  consoleTruncatedMessage,
  type HostRunMessage,
} from '../protocol';
import { VmPort } from '../vmPort';

const IDLE_STATUS = [[], 0, Infinity, null];

/**
 * A port whose scripts do what the test says. `script` runs inside
 * `runScript` and may call the run's hook; returning a never-settling
 * promise makes the call hang until the port is killed.
 */
type Script = (filename: string) => Promise<void> | void;

class ScriptedPort implements GuestPort {
  alive = true;
  outcome: unknown = ['fulfilled', ['u']];
  /** `kill` and `release` calls, in order */
  readonly ends: Array<'kill' | 'release'> = [];
  private readonly script: Script;
  private hung: Array<(error: Error) => void> = [];

  constructor(script: Script) {
    this.script = script;
  }

  async open(): Promise<void> {}

  async runScript(_code: string, filename: string): Promise<ScriptResult> {
    await this.script(filename);
    return { kind: 'ok' };
  }

  async call(command: GuestCommand): Promise<unknown> {
    if (!this.alive) throw new PortError('killed', 'The isolate is gone');
    if (command === 'status') return IDLE_STATUS;
    if (command === 'outcome') return this.outcome;
    return undefined;
  }

  hang(): Promise<void> {
    return new Promise((_resolve, reject) => this.hung.push(reject));
  }

  kill(): void {
    this.ends.push('kill');
    this.alive = false;
    for (const reject of this.hung.splice(0)) reject(new PortError('killed', 'Stopped'));
  }

  release(): void {
    this.ends.push('release');
  }
}

/** Past the `setImmediate` a finished run hands its port back on */
function afterRelease(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function runMessage(overrides: Partial<HostRunMessage> = {}): HostRunMessage {
  return {
    type: 'run',
    runId: 'run-1',
    code: 'main',
    libs: [],
    timeoutMs: 5000,
    memoryLimitMb: 64,
    ...overrides,
  };
}

const io = {
  fsOp: async (): Promise<FsOpResult> => ({ ok: true, value: undefined }),
  diag: () => {},
};

/** What a host started without limit variables runs with */
const DEFAULT_LIMITS: HostRunLimits = {
  maxConsoleEntries: MAX_CONSOLE_ENTRIES,
  watchdogGraceMs: DEFAULT_WATCHDOG_GRACE_MS,
};

function start(port: ScriptedPort, message = runMessage(), limits = DEFAULT_LIMITS): HostRun {
  const run = new HostRun(message, port, io, limits);
  // What host.ts wires up: the port's hook calls go to the run
  void run.start();
  return run;
}

describe('HostRun', () => {
  it('hands back the returned value in its guest encoding', async () => {
    const port = new ScriptedPort(() => {});
    port.outcome = ['fulfilled', ['j', '{"a":[1]}']];
    const result = await start(port).result;
    expect(result).toEqual({
      value: ['j', '{"a":[1]}'],
      consoleOutput: [],
      libraryConsoleOutput: [],
      isError: false,
    });
  });

  it('lets only a flat encoding through', async () => {
    const port = new ScriptedPort(() => {});
    port.outcome = ['fulfilled', ['j', { deep: ['object'] }]];
    expect((await start(port).result).value).toEqual(['u']);
  });

  it('logs console lines as text, and fills in a promise once its state arrives', async () => {
    let run!: HostRun;
    const port = new ScriptedPort(() => {
      run.onHostCall([
        'console',
        'LOG',
        [
          ['s', 'a'],
          ['P', 1],
          ['y', 's', false],
        ],
      ]);
      run.onHostCall(['slot', 1, ['p', 'fulfilled', ['n', 5]]]);
    });
    run = start(port);
    expect((await run.result).consoleOutput).toEqual([
      { level: 'LOG', message: 'a {\n  "type": "fulfilled",\n  "value": 5\n} ' },
    ]);
  });

  it('keeps console output under the cap and marks where each phase lost lines', async () => {
    const line = 'x'.repeat(Math.floor(MAX_CONSOLE_CHARS / 3));
    let run!: HostRun;
    const port = new ScriptedPort(filename => {
      const count = filename === '/lib/a.js' ? 4 : 1;
      for (let i = 0; i < count; i++) run.onHostCall(['console', 'LOG', [['s', line]]]);
    });
    run = start(port, runMessage({ libs: [{ dir: '/lib', name: 'a.js', code: 'lib' }] }));
    const result = await run.result;
    expect(result.libraryConsoleOutput.map(entry => entry.message.length)).toEqual([
      '=== Output of library a.js ==='.length,
      line.length,
      line.length,
      CONSOLE_TRUNCATED_MESSAGE.length,
    ]);
    expect(result.libraryConsoleOutput.at(-1)).toEqual({ message: CONSOLE_TRUNCATED_MESSAGE });
    expect(result.consoleOutput).toEqual([{ message: CONSOLE_TRUNCATED_MESSAGE }]);
  });

  it("keeps the host's line cap across libraries and main code, and names it in the marker", async () => {
    let run!: HostRun;
    const port = new ScriptedPort(filename => {
      const prefix = filename === '/lib/a.js' ? 'lib' : 'main';
      for (let i = 0; i < 2; i++) run.onHostCall(['console', 'LOG', [['s', `${prefix} ${i}`]]]);
    });
    run = start(port, runMessage({ libs: [{ dir: '/lib', name: 'a.js', code: 'lib' }] }), {
      ...DEFAULT_LIMITS,
      maxConsoleEntries: 3,
    });
    const result = await run.result;
    expect(result.libraryConsoleOutput).toEqual([
      { message: '=== Output of library a.js ===' },
      { level: 'LOG', message: 'lib 0' },
      { level: 'LOG', message: 'lib 1' },
    ]);
    expect(result.consoleOutput).toEqual([
      { level: 'LOG', message: 'main 0' },
      { message: consoleTruncatedMessage(3) },
    ]);
  });

  it.each([
    ['the default', DEFAULT_WATCHDOG_GRACE_MS],
    ['a shorter', 200],
  ])(
    'ends a call the engine never returns from at the budget plus %s grace, with the timeout text',
    async (_label, watchdogGraceMs) => {
      // Fake time runs the grace out instead of waiting
      vi.useFakeTimers();
      try {
        let run!: HostRun;
        const port: ScriptedPort = new ScriptedPort(() => {
          run.onHostCall(['console', 'LOG', [['s', 'before']]]);
          return port.hang();
        });
        const started = Date.now();
        run = start(port, runMessage({ timeoutMs: 50 }), { ...DEFAULT_LIMITS, watchdogGraceMs });
        // Read when the run ends: after runAllTimersAsync the clock stands at the
        // last timer, which a run ended early with its watchdog still armed passes
        const settledAt = run.result.then(() => Date.now());
        await vi.runAllTimersAsync();
        expect(await run.result).toEqual({
          value: ['s', 'Error: Execution timeout (300s)'],
          consoleOutput: [{ level: 'LOG', message: 'before' }],
          libraryConsoleOutput: [],
          isError: true,
        });
        // The 50 ms budget plus the watchdog's grace. runAllTimersAsync
        // would run a late watchdog too, however late, so bound it from above
        const settledAfter = (await settledAt) - started;
        expect(settledAfter, 'settled after the budget and the grace').toBeGreaterThanOrEqual(
          50 + watchdogGraceMs
        );
        expect(settledAfter, 'a watchdog that fired late').toBeLessThan(100 + watchdogGraceMs);
        expect(port.alive).toBe(false);
        expect(port.ends, 'stopped, then handed back').toEqual(['kill', 'release']);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('ends a run stopped for memory with the out-of-memory text, and hands back the killed port', async () => {
    const port: ScriptedPort = new ScriptedPort(() => port.hang());
    const run = start(port);
    await new Promise(resolve => setTimeout(resolve, 10));
    run.abort('oom');
    expect((await run.result).value).toEqual([
      's',
      'Error: Out of memory: the script went over its 64 MB limit',
    ]);
    await afterRelease();
    expect(port.ends).toEqual(['kill', 'release']);
  });

  it('hands back the port of a run that ended by itself without killing it, an error result included', async () => {
    const finished = new ScriptedPort(() => {});
    await start(finished).result;
    const threw = new ScriptedPort(() => {});
    threw.outcome = ['rejected', ['s', 'boom']];
    expect((await start(threw).result).isError).toBe(true);
    await afterRelease();
    expect(finished.ends, 'a run that returned').toEqual(['release']);
    expect(threw.ends, 'a run that threw').toEqual(['release']);
  });

  it('kills the port of a halted run before handing it back, as the guest may have caught the halt', async () => {
    let run!: HostRun;
    const port: ScriptedPort = new ScriptedPort(() => {
      run.onHostCall(['halt', 'stop']);
      return port.hang();
    });
    run = start(port);
    expect((await run.result).value).toEqual(['s', 'Halted']);
    expect(port.ends, 'before the deferred kill').toEqual([]);
    await afterRelease();
    expect(port.ends).toEqual(['kill', 'release']);
  });

  it("kills and hands back the port of a cancelled run once, and leaves a finished run's port alone", async () => {
    const hung: ScriptedPort = new ScriptedPort(() => hung.hang());
    const cancelled = start(hung);
    await new Promise(resolve => setTimeout(resolve, 10));
    cancelled.cancel();
    await afterRelease();
    expect(hung.ends, 'cancelled in flight').toEqual(['kill', 'release']);

    // The released port may serve another run by now: a late cancel must not stop it
    const done = new ScriptedPort(() => {});
    const finished = start(done);
    await finished.result;
    finished.cancel();
    await afterRelease();
    expect(done.ends, 'cancelled after it finished').toEqual(['release']);
  });
});

/**
 * A worker that opens, then never answers a script, like one stuck where no
 * `vm` timeout reaches: only the port's own timer past the script's budget
 * ends the call.
 */
const SILENT_WORKER = `
const { parentPort } = require('node:worker_threads');
parentPort.on('message', request => {
  if (request.kind === 'open') {
    parentPort.postMessage({ type: 'reply', id: request.id, ok: true, value: undefined });
  }
});
`;

describe('VmPort', () => {
  it.each([
    ['the default', DEFAULT_WATCHDOG_GRACE_MS],
    ['a shorter', 200],
  ])(
    'stops a worker that never answers a script at its budget plus %s grace',
    async (_label, scriptGraceMs) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-vmport-'));
      const workerFile = path.join(dir, 'silent-worker.cjs');
      fs.writeFileSync(workerFile, SILENT_WORKER);
      const port = new VmPort(workerFile, 16, scriptGraceMs);
      try {
        await port.open();
        // Only the port's timer is faked: the worker's messages stay real
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const failure = port.runScript('for (;;) {}', 'main.js', true, 50).catch(error => error);
        vi.advanceTimersByTime(49 + scriptGraceMs);
        expect(port.alive, 'just before the budget and the grace ran out').toBe(true);
        vi.advanceTimersByTime(1);
        expect(port.alive, 'once they ran out').toBe(false);
        expect(await failure).toMatchObject({ failure: 'timeout' });
      } finally {
        vi.useRealTimers();
        port.kill();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});
