// @vitest-environment node
/**
 * `HostProcess` with a jail chain: the launcher's report has to be the first
 * frame, a fatal report fails the start with its reason, and only the first
 * report counts. The chains here are fake hosts that send frames by hand;
 * the real chain runs in `jsEngineJail.test.ts`.
 *
 * Each process costs CPU to start, so a chain serves every check its script
 * allows, labelled so a failure names it, and the bystander process is
 * `sleep`, not node. The tests run side by side: their processes are light,
 * and most of the time goes to timeouts and grace periods.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, it, type TestContext } from 'vitest';
import { HostProcess, HostReadyTimeout, type HostSpawnOptions } from '../hostProcess';
import type { HostCgroup } from '../jail/cgroupKill';
import type { JailLauncherReport } from '../jail/jailProtocol';
import { DEFAULT_WATCHDOG_GRACE_MS, MAX_CONSOLE_ENTRIES } from '../protocol';
import { FAKE_HOST_PRELUDE } from './_jsHostTestHelpers';

const REPORT: JailLauncherReport = {
  type: 'jail-report',
  pid: 1,
  arch: 'x86_64',
  namespaces: { ok: true },
  capabilities: { ok: true },
  noNewPrivs: { ok: true },
  landlock: { abi: 7, applied: { ok: true }, fs: true, tcp: true, signals: true },
  seccomp: { ok: true },
};

const REPORT_THEN_READY = `send(${JSON.stringify(REPORT)}); ready('vm'); setInterval(() => {}, 1000);`;

let dir: string;
/** Numbers the chain scripts: tests side by side write theirs at the same time */
let chainCount = 0;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-chain-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A process that does nothing for a long while, killed when the test ends. */
function idleProcess(onTestFinished: TestContext['onTestFinished']) {
  const child = spawn('sleep', ['1000'], { stdio: 'ignore' });
  onTestFinished(() => {
    child.kill('SIGKILL');
  });
  return child;
}

/**
 * A fake chain whose script body runs after the frame helpers, killed when
 * the test that started it ends.
 */
function startChain(
  onTestFinished: TestContext['onTestFinished'],
  body: string,
  extra: Partial<HostSpawnOptions> & {
    findHostPid?: (spawnedPid: number) => number | null;
    cgroup?: HostCgroup;
  } = {}
): HostProcess {
  const script = path.join(dir, `chain-${chainCount++}.cjs`);
  fs.writeFileSync(script, `${FAKE_HOST_PRELUDE}\n${body}`);
  const { findHostPid, cgroup, ...overrides } = extra;
  const options: HostSpawnOptions = {
    backend: 'vm',
    hostBundlePath: script,
    ivmEntryPath: null,
    memoryLimitMb: 64,
    label: 'chain-test',
    readyTimeoutMs: 5000,
    maxFsArgBytes: 1024 * 1024,
    maxConsoleEntries: MAX_CONSOLE_ENTRIES,
    watchdogGraceMs: DEFAULT_WATCHDOG_GRACE_MS,
    timeZone: 'UTC',
    chain: {
      argv: [process.execPath, script],
      env: {},
      ...(findHostPid ? { findHostPid } : {}),
      ...(cgroup ? { cgroup } : {}),
    },
    ...overrides,
  };
  const host = new HostProcess(options);
  onTestFinished(() => host.kill());
  return host;
}

/** A cgroup handle that records what the host asked of it. */
function recordingCgroup() {
  const calls: string[] = [];
  const cgroup: HostCgroup = {
    started: pid => calls.push(`started ${pid}`),
    kill: pid => {
      calls.push(`kill ${pid ?? '-'}`);
      return Promise.resolve();
    },
  };
  return { calls, cgroup };
}

describe.concurrent('HostProcess with a jail chain', () => {
  // First: the slowest test, and tests start in file order
  it('tells a host that never said ready from one that died: a stall, typed; a chain that exits on its own has its cgroup killed', async ({
    expect,
    onTestFinished,
  }) => {
    // The budget has to cover the chain's node startup and its report, with
    // the tests beside it starting theirs: 300 ms ran out under load
    const stalled = startChain(
      onTestFinished,
      `send(${JSON.stringify(REPORT)}); setInterval(() => {}, 1000);`,
      { readyTimeoutMs: 1500 }
    );
    const { calls, cgroup } = recordingCgroup();
    const died = startChain(onTestFinished, `send(${JSON.stringify(REPORT)}); process.exit(1);`, {
      cgroup,
    });
    const diedExit = new Promise<void>(resolve => died.onExit(() => resolve()));

    const exitError = await died.ready.catch((caught: unknown) => caught);
    expect(exitError, 'a chain that died').not.toBeInstanceOf(HostReadyTimeout);
    await diedExit;
    expect(calls, 'cgroup of a chain that exited on its own').toContain('kill -');
    expect(
      calls.filter(call => call.startsWith('started')),
      'cgroup located once'
    ).toHaveLength(1);

    const error = await stalled.ready.catch((caught: unknown) => caught);
    expect(error, 'a chain that stalled').toBeInstanceOf(HostReadyTimeout);
    expect((error as Error).message).toBe('no ready message within 1500 ms');
    expect(stalled.jailReport, 'report of the stalled chain').toEqual(REPORT);
  });

  it("takes the launcher report first and ignores a later one, locates the chain's cgroup on the report and kills it with the spawned process listed, and signals the host only while the spawned process lists it as its child", async ({
    expect,
    onTestFinished,
  }) => {
    // Stands in for whatever process got the host's pid after unshare reaped the host
    const bystander = idleProcess(onTestFinished);
    const bystanderExit = new Promise<NodeJS.Signals | null>(resolve =>
      bystander.on('exit', (_code, signal) => resolve(signal))
    );
    let listed = false;
    const findHostPid = () => (listed ? bystander.pid! : null);
    const { calls, cgroup } = recordingCgroup();
    const host = startChain(
      onTestFinished,
      `send(${JSON.stringify(REPORT)}); send(${JSON.stringify({ ...REPORT, pid: 99, fatal: 'late' })}); ready('vm'); setInterval(() => {}, 1000);`,
      { cgroup, findHostPid }
    );
    const ready = await host.ready;
    expect(ready, 'ready').toMatchObject({ type: 'ready', backend: 'vm' });
    expect(host.jailReport, 'the first report, not the later one').toEqual(REPORT);
    expect(host.alive, 'alive after the later report').toBe(true);
    const spawnedPid = host.spawnedPid!;
    expect(host.pid, 'pid before the host pid is known').toBe(spawnedPid);
    expect(calls, 'cgroup located once, on the first report').toEqual([`started ${spawnedPid}`]);
    host.adoptHostPid(bystander.pid!);
    expect(host.pid, 'pid once adopted').toBe(bystander.pid);

    // Reaped: the adopted pid isn't the spawned process's child any more
    const exited = new Promise<void>(resolve => host.onExit(() => resolve()));
    host.kill();
    expect(calls, 'cgroup killed with the spawned process listed').toEqual([
      `started ${spawnedPid}`,
      `kill ${spawnedPid}`,
    ]);
    await exited;
    // The exit asks again; the handle runs its kill once
    expect(calls.at(-1), 'cgroup kill on exit').toBe('kill -');
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(bystander.exitCode, 'a pid not listed').toBeNull();
    expect(bystander.signalCode, 'a pid not listed').toBeNull();

    const second = startChain(onTestFinished, REPORT_THEN_READY, { findHostPid });
    await second.ready;
    listed = true;
    second.kill();
    expect(await bystanderExit, 'a pid listed as the child').toBe('SIGKILL');
  });

  it("fails the start with the launcher's reason when its report is fatal, even from a launcher that exits right after sending it", async ({
    expect,
    onTestFinished,
  }) => {
    const seccompFatal = {
      ...REPORT,
      seccomp: { ok: false, step: 'seccomp', errno: 'EPERM', message: 'x' },
      fatal: 'Seccomp failed',
    };
    const lingering = startChain(
      onTestFinished,
      `send(${JSON.stringify(seccompFatal)}); setTimeout(() => process.exit(70), 20);`
    );
    const exitsAtOnce = startChain(
      onTestFinished,
      `send(${JSON.stringify({ ...REPORT, fatal: 'Landlock failed' })}); process.exit(70);`
    );
    await expect(lingering.ready, 'a launcher exiting a moment later').rejects.toThrow(
      'exited with code 70: the jail launcher refused to start the host: Seccomp failed'
    );
    expect(lingering.jailReport?.fatal).toBe('Seccomp failed');
    await expect(exitsAtOnce.ready, 'a launcher exiting at once').rejects.toThrow(
      'exited with code 70: the jail launcher refused to start the host: Landlock failed'
    );
  });

  it('kills a chain whose first message is not the report', async ({ expect, onTestFinished }) => {
    const host = startChain(onTestFinished, `ready('vm'); setInterval(() => {}, 1000);`);
    await expect(host.ready).rejects.toThrow(
      /killed: it sent a bad message \(the first message wasn't the jail launcher's report\)/
    );
    expect(host.jailReport).toBeNull();
  });

  it('stops a host that outlives the spawned process, as unshare --fork leaves it', async ({
    expect,
    onTestFinished,
  }) => {
    // The spawned process forks the "host" (sharing fd 3 and stdio) and idles; the host speaks
    const hostScript = path.join(dir, `forked-host-${chainCount++}.cjs`);
    fs.writeFileSync(hostScript, `${FAKE_HOST_PRELUDE}\n${REPORT_THEN_READY}`);
    const host = startChain(
      onTestFinished,
      `require('node:child_process').spawn(process.execPath, [${JSON.stringify(hostScript)}], { stdio: [0, 1, 2, 3] }); setInterval(() => {}, 1000);`
    );
    await host.ready;
    const exited = new Promise<string>(resolve => host.onExit(resolve));

    process.kill(host.spawnedPid!, 'SIGKILL');
    expect(await exited).toMatch(/^exited with signal SIGKILL/);
    expect(host.alive).toBe(false);
  });

  it("counts the host gone when a process it started keeps the pipes open past the spawned one's exit", async ({
    expect,
    onTestFinished,
  }) => {
    // A fork the host made (or a reparented host) holds stdio and fd 3 and never reads them
    const orphanPidFile = path.join(dir, `orphan-${chainCount++}.pid`);
    const host = startChain(
      onTestFinished,
      `const orphan = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: [0, 1, 2, 3] });
       require('node:fs').writeFileSync(${JSON.stringify(orphanPidFile)}, String(orphan.pid));
       ${REPORT_THEN_READY}`,
      { exitCloseGraceMs: 300 }
    );
    await host.ready;
    const orphanPid = Number(fs.readFileSync(orphanPidFile, 'utf8'));
    try {
      const exited = new Promise<string>(resolve => host.onExit(resolve));
      const started = Date.now();
      process.kill(host.spawnedPid!, 'SIGKILL');
      expect(await exited).toMatch(/^exited with signal SIGKILL/);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(host.alive).toBe(false);
      // The orphan is still there: only the server stopped waiting on it
      expect(() => process.kill(orphanPid, 0)).not.toThrow();
    } finally {
      process.kill(orphanPid, 'SIGKILL');
    }
  });
});
