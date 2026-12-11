// @vitest-environment node
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type ExpectStatic,
  type TestContext,
} from 'vitest';
import { bundleCjs } from '../../__tests__/_jsHostTestHelpers';
import { HostProcess } from '../../hostProcess';
import { DEFAULT_WATCHDOG_GRACE_MS, MAX_CONSOLE_ENTRIES } from '../../protocol';
import { killCgroupDir, leafCgroup, reachesServer, scopeCgroup } from '../cgroupKill';
import {
  DEFAULT_CGROUP_ROOT,
  OLD_SYSTEMD_FIX,
  SCOPE_UNIT_PREFIX,
  detectCgroupLayer,
  jailCgroupLimits,
  withScopeUnit,
  type CgroupLeaf,
  type DelegatedCgroup,
  type SystemdRunCgroup,
} from '../cgroupLayer';
import { parseCgroupFile } from '../procInspect';
import { processGone, processesMentioning, waitFor } from './_jailChain';

const UNIT = '/system.slice/gremlinofa-server.service';
const SCOPE_PARENT = '/user.slice/user-1000.slice/user@1000.service/app.slice';
const LIMITS = jailCgroupLimits({ jsJailMemoryMb: 256, jsJailCpus: 1 });

function sleeper(): ReturnType<typeof spawn> {
  return spawn('sleep', ['30'], { stdio: 'ignore' });
}

function exitSignal(child: ReturnType<typeof spawn>): Promise<NodeJS.Signals | null> {
  return new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve(child.signalCode);
    else child.on('exit', (_code, signal) => resolve(signal));
  });
}

describe('reachesServer', () => {
  it.each([
    ['/system.slice/x.service/jail/a', '/system.slice/x.service/server', false],
    ['/user.slice/app.slice/gremlinofa-jail-1.scope', '/user.slice/app.slice/tmux.scope', false],
    ['/system.slice/x.service/server', '/system.slice/x.service/server', true],
    ['/system.slice/x.service', '/system.slice/x.service/server', true],
    ['/system.slice/x.serv', '/system.slice/x.service/server', false],
    ['/', '/system.slice/x.service/server', true],
    ['', '/system.slice/x.service/server', true],
    ['/system.slice/x.service/jail/a', null, true],
  ])('%j against the server in %j: %j', (cgroupPath, serverPath, reaches) => {
    expect(reachesServer(cgroupPath, serverPath)).toBe(reaches);
  });
});

describe('cgroup kill on a fake cgroup root', () => {
  let tmp: string;
  let cgroupRoot: string;
  let procRoot: string;
  const children: ReturnType<typeof spawn>[] = [];

  function writeProc(pid: number | 'self', cgroupPath: string): void {
    fs.mkdirSync(path.join(procRoot, String(pid)), { recursive: true });
    fs.writeFileSync(path.join(procRoot, String(pid), 'cgroup'), `0::${cgroupPath}\n`);
  }

  /** A cgroup dir with `cgroup.kill` (Linux 5.14+) unless `kill` is false. */
  function makeCgroup(cgroupPath: string, { kill = true, procs = '' } = {}): string {
    const dir = path.join(cgroupRoot, cgroupPath);
    fs.mkdirSync(dir, { recursive: true });
    if (kill) fs.writeFileSync(path.join(dir, 'cgroup.kill'), '');
    fs.writeFileSync(path.join(dir, 'cgroup.procs'), procs);
    return dir;
  }

  function read(dir: string, file: string): string {
    return fs.readFileSync(path.join(dir, file), 'utf8');
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgroup-kill-'));
    cgroupRoot = path.join(tmp, 'cgroup');
    procRoot = path.join(tmp, 'proc');
    fs.mkdirSync(cgroupRoot);
    fs.mkdirSync(procRoot);
  });

  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe('killCgroupDir', () => {
    it('writes cgroup.kill once', async () => {
      const dir = makeCgroup('/a/jail/h1');
      expect(await killCgroupDir(dir)).toBe(true);
      expect(read(dir, 'cgroup.kill')).toBe('1');
    });

    it('freezes and SIGKILLs every listed process on a kernel without cgroup.kill', async () => {
      const first = sleeper();
      const second = sleeper();
      children.push(first, second);
      const dir = makeCgroup('/a/jail/h2', { kill: false, procs: `${first.pid}\n${second.pid}\n` });
      fs.writeFileSync(path.join(dir, 'cgroup.freeze'), '0');

      expect(await killCgroupDir(dir, { delayMs: 5 })).toBe(true);
      expect(await exitSignal(first)).toBe('SIGKILL');
      expect(await exitSignal(second)).toBe('SIGKILL');
      expect(read(dir, 'cgroup.freeze')).toBe('1');
      // Nothing written where the kernel has no such file
      expect(fs.existsSync(path.join(dir, 'cgroup.kill'))).toBe(false);
    });

    it('counts a gone or empty cgroup as done', async () => {
      expect(await killCgroupDir(path.join(cgroupRoot, 'gone'))).toBe(true);
      expect(await killCgroupDir(makeCgroup('/empty', { kill: false }))).toBe(true);
    });

    it('gives up on processes it may not signal', async () => {
      const dir = makeCgroup('/a/jail/h3', { kill: false, procs: '4242\n' });
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      });
      try {
        expect(await killCgroupDir(dir, { delayMs: 1 })).toBe(false);
        expect(kill).toHaveBeenCalledWith(4242, 'SIGKILL');
      } finally {
        kill.mockRestore();
      }
    });
  });

  describe('leafCgroup', () => {
    function delegated(): DelegatedCgroup {
      return { kind: 'delegated', parent: path.join(cgroupRoot, UNIT), cgroupRoot };
    }

    function leaf(id: string): CgroupLeaf {
      const leafPath = `${UNIT}/jail/${id}`;
      return { dir: makeCgroup(leafPath), path: leafPath };
    }

    it('kills its own leaf, once', async () => {
      writeProc('self', `${UNIT}/server`);
      const hostLeaf = leaf('h1');
      const cgroup = leafCgroup(delegated(), hostLeaf, { procRoot });
      const first = cgroup.kill();
      expect(cgroup.kill(123)).toBe(first);
      await first;
      expect(read(hostLeaf.dir, 'cgroup.kill')).toBe('1');
    });

    it('refuses a dir that is not a leaf under jail/', () => {
      const outside = { dir: path.join(cgroupRoot, UNIT, 'server'), path: `${UNIT}/server` };
      expect(() => leafCgroup(delegated(), outside, { procRoot })).toThrow("isn't a leaf under");
    });

    it("never kills a leaf that holds the server's cgroup, or when that can't be read", async () => {
      const hostLeaf = leaf('h2');
      // The server somehow inside the leaf
      writeProc('self', `${UNIT}/jail/h2/inner`);
      await leafCgroup(delegated(), hostLeaf, { procRoot }).kill();
      expect(read(hostLeaf.dir, 'cgroup.kill')).toBe('');

      fs.rmSync(path.join(procRoot, 'self'), { recursive: true });
      await leafCgroup(delegated(), hostLeaf, { procRoot }).kill();
      expect(read(hostLeaf.dir, 'cgroup.kill')).toBe('');
    });
  });

  describe('scopeCgroup', () => {
    const unit = `${SCOPE_UNIT_PREFIX}0123.scope`;
    let calls: string;
    let layer: SystemdRunCgroup;

    beforeEach(() => {
      writeProc('self', `${SCOPE_PARENT}/tmux-spawn-1.scope`);
      calls = path.join(tmp, 'systemctl-calls');
      const systemctl = path.join(tmp, 'systemctl');
      fs.writeFileSync(systemctl, `#!/bin/sh\necho "$XDG_RUNTIME_DIR $*" >> ${calls}\nexit 0\n`, {
        mode: 0o755,
      });
      layer = {
        kind: 'systemd-run',
        argsPrefix: ['/usr/bin/systemd-run', '--user', '--scope', '--'],
        env: { XDG_RUNTIME_DIR: '/run/user/1000' },
        systemctlPath: systemctl,
      };
    });

    function systemctlCalls(): string[] {
      return fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [];
    }

    it('refuses a unit name that is not a scope', () => {
      expect(() => scopeCgroup(layer, 'gremlinofa-server.service')).toThrow('Not a scope');
    });

    it('writes the cgroup.kill of the scope the spawned process landed in', async () => {
      const dir = makeCgroup(`${SCOPE_PARENT}/${unit}`);
      writeProc(100, `${SCOPE_PARENT}/${unit}`);
      const cgroup = scopeCgroup(layer, unit, { cgroupRoot, procRoot });
      cgroup.started(100);
      // The spawned process is gone by the time the host stops
      fs.rmSync(path.join(procRoot, '100'), { recursive: true });
      await cgroup.kill();
      expect(read(dir, 'cgroup.kill')).toBe('1');
      expect(systemctlCalls()).toEqual([]);
    });

    it('finds the scope through the spawned process when killed before the report', async () => {
      const dir = makeCgroup(`${SCOPE_PARENT}/${unit}`);
      writeProc(101, `${SCOPE_PARENT}/${unit}`);
      await scopeCgroup(layer, unit, { cgroupRoot, procRoot }).kill(101);
      expect(read(dir, 'cgroup.kill')).toBe('1');
    });

    it('stops the scope with systemctl when its cgroup.kill is missing', async () => {
      const dir = makeCgroup(`${SCOPE_PARENT}/${unit}`, { kill: false });
      writeProc(102, `${SCOPE_PARENT}/${unit}`);
      const cgroup = scopeCgroup(layer, unit, { cgroupRoot, procRoot });
      cgroup.started(102);
      await cgroup.kill();
      expect(systemctlCalls()).toEqual([`/run/user/1000 --user kill --signal=SIGKILL ${unit}`]);
      expect(fs.existsSync(path.join(dir, 'cgroup.kill'))).toBe(false);
    });

    it('stops the scope by name after a report when its dir is unknown', async () => {
      // Another cgroup than the one named for this spawn: not touched
      const other = makeCgroup(`${SCOPE_PARENT}/run-r1.scope`);
      writeProc(103, `${SCOPE_PARENT}/run-r1.scope`);
      const cgroup = scopeCgroup(layer, unit, { cgroupRoot, procRoot });
      cgroup.started(103);
      await cgroup.kill(103);
      expect(read(other, 'cgroup.kill')).toBe('');
      expect(systemctlCalls()).toEqual([`/run/user/1000 --user kill --signal=SIGKILL ${unit}`]);
    });

    it("refuses a scope path that holds the server's cgroup", async () => {
      writeProc('self', `${SCOPE_PARENT}/${unit}`);
      const dir = makeCgroup(`${SCOPE_PARENT}/${unit}`);
      writeProc(104, `${SCOPE_PARENT}/${unit}`);
      const cgroup = scopeCgroup(layer, unit, { cgroupRoot, procRoot });
      cgroup.started(104);
      await cgroup.kill();
      expect(read(dir, 'cgroup.kill')).toBe('');
    });

    it('does nothing before the report when the scope is not found', async () => {
      await scopeCgroup(layer, unit, { cgroupRoot, procRoot }).kill(105);
      expect(systemctlCalls()).toEqual([]);
    });

    it('treats a scope collected since as done', async () => {
      const dir = makeCgroup(`${SCOPE_PARENT}/${unit}`);
      writeProc(106, `${SCOPE_PARENT}/${unit}`);
      const cgroup = scopeCgroup(layer, unit, { cgroupRoot, procRoot });
      cgroup.started(106);
      fs.rmSync(dir, { recursive: true });
      await cgroup.kill();
      expect(systemctlCalls()).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// Live, on this box's systemd user manager
// ---------------------------------------------------------------------------

function userManagerEnv(): Record<string, string> | null {
  if (process.platform !== 'linux' || !process.env.XDG_RUNTIME_DIR) return null;
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  };
  if (process.env.DBUS_SESSION_BUS_ADDRESS) {
    env.DBUS_SESSION_BUS_ADDRESS = process.env.DBUS_SESSION_BUS_ADDRESS;
  }
  return env;
}

/** The scope layer as the probe would detect it here, or why not. */
function liveScopeLayer(): SystemdRunCgroup | string {
  const env = userManagerEnv();
  if (!env) return 'no systemd user session';
  const layer = detectCgroupLayer({ limits: LIMITS, env });
  if (layer.kind !== 'systemd-run') return `no systemd-run scope (${layer.kind})`;
  if (!layer.systemctlPath) return 'no systemctl';
  const run = spawnSync(layer.argsPrefix[0], [...layer.argsPrefix.slice(1), '/bin/true'], {
    env: layer.env,
  });
  return run.status === 0 ? layer : 'systemd-run starts no scope here';
}

const liveScope = liveScopeLayer();
const scopeSkip = typeof liveScope === 'string' ? liveScope : null;

/**
 * Under the scope: a grandchild that left its parent (double fork, own
 * session) and ignores HUP and TERM, and the spawned process itself.
 */
function orphanFixture(marker: string): string[] {
  return [
    '/bin/sh',
    '-c',
    `trap "" HUP TERM; (setsid sleep 1001.${marker} </dev/null >/dev/null 2>&1 &); exec sleep 1002.${marker}`,
  ];
}

// The live suites run after the fake-root ones, whose spy on process.kill
// would answer theirs, and concurrently: each case has its own marker, scope
// or transient service, and kills only those
describe.skipIf(scopeSkip !== null)(
  `live systemd-run scope kill${scopeSkip ? ` (skipped: ${scopeSkip})` : ''}`,
  { concurrent: true },
  () => {
    const layer = liveScope as SystemdRunCgroup;

    /** A marker for this case's processes and scope, cleaned up when the case finishes. */
    function caseMarker(context: TestContext): string {
      const marker = `${process.pid}${Math.floor(Math.random() * 1e6)}`;
      context.onTestFinished(() => {
        for (const pid of processesMentioning(marker)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Gone already
          }
        }
        // A scope whose systemd-run was killed mid-start stays active though
        // empty; --no-block, since a process that ignores TERM would hold stop
        spawnSync(
          layer.systemctlPath!,
          ['--user', 'stop', '--no-block', `${SCOPE_UNIT_PREFIX}test-${marker}.scope`],
          { env: layer.env, stdio: 'ignore' }
        );
      });
      return marker;
    }

    /** The orphan, once it's up in the named scope. */
    async function orphanIn(expect: ExpectStatic, marker: string, unit: string): Promise<number> {
      let orphan: number | undefined;
      await waitFor(
        () => {
          // The shell's own command line names it too: match the sleep's whole argv
          orphan = processesMentioning(`1001.${marker}`).find(pid => {
            try {
              return (
                fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8') === `sleep\0${'1001.'}${marker}\0`
              );
            } catch {
              return false;
            }
          });
          return orphan !== undefined;
        },
        5000,
        'the orphan up'
      );
      const cgroupPath = parseCgroupFile(fs.readFileSync(`/proc/${orphan}/cgroup`, 'utf8'));
      expect(path.posix.basename(cgroupPath ?? '')).toBe(unit);
      return orphan!;
    }

    /** The fixture in a scope named `unit`, the way `JsEngineManager` spawns a chain. */
    function hostInScope(marker: string, unit: string, withCgroup: boolean): HostProcess {
      return new HostProcess({
        backend: 'vm',
        hostBundlePath: '/nonexistent/host.js',
        ivmEntryPath: null,
        memoryLimitMb: 64,
        label: 'cgroup kill test',
        readyTimeoutMs: 30_000,
        maxFsArgBytes: 1024,
        maxConsoleEntries: MAX_CONSOLE_ENTRIES,
        watchdogGraceMs: DEFAULT_WATCHDOG_GRACE_MS,
        timeZone: 'UTC',
        exitCloseGraceMs: 200,
        chain: {
          argv: withScopeUnit([...layer.argsPrefix, ...orphanFixture(marker)], layer, unit),
          env: layer.env,
          ...(withCgroup ? { cgroup: scopeCgroup(layer, unit) } : {}),
        },
      });
    }

    it('control: without its cgroup the orphan outlives HostProcess.kill', async context => {
      const { expect } = context;
      const marker = caseMarker(context);
      const unit = `${SCOPE_UNIT_PREFIX}test-${marker}.scope`;
      const host = hostInScope(marker, unit, false);
      const exited = new Promise<void>(resolve => host.onExit(() => resolve()));
      const orphan = await orphanIn(expect, marker, unit);
      host.kill();
      await exited;
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(processGone(orphan)).toBe(false);
    }, 30_000);

    it('takes down an orphan that ignores HUP and TERM when HostProcess.kill stops the chain', async context => {
      const { expect } = context;
      const marker = caseMarker(context);
      const unit = `${SCOPE_UNIT_PREFIX}test-${marker}.scope`;
      const host = hostInScope(marker, unit, true);
      const exited = new Promise<void>(resolve => host.onExit(() => resolve()));
      const orphan = await orphanIn(expect, marker, unit);
      const ppid = Number(
        /^PPid:\s*(\d+)/m.exec(fs.readFileSync(`/proc/${orphan}/status`, 'utf8'))?.[1]
      );
      // Not the spawned process's child: signalling the pids the server knows misses it
      expect(ppid).not.toBe(host.spawnedPid);
      const scopeDir = path.join(
        DEFAULT_CGROUP_ROOT,
        parseCgroupFile(fs.readFileSync(`/proc/${orphan}/cgroup`, 'utf8'))!
      );

      host.kill();
      await exited;
      await waitFor(() => processGone(orphan), 5000, 'the orphan gone');
      expect(processesMentioning(marker)).toEqual([]);
      // --collect drops the empty scope
      await waitFor(() => !fs.existsSync(scopeDir), 5000, 'the scope gone');
    }, 30_000);

    it('stops the scope with systemctl --user kill when its dir was never found', async context => {
      const { expect } = context;
      const marker = caseMarker(context);
      const unit = `${SCOPE_UNIT_PREFIX}test-${marker}.scope`;
      const chain = spawn(
        layer.argsPrefix[0],
        withScopeUnit([...layer.argsPrefix, ...orphanFixture(marker)], layer, unit).slice(1),
        { env: layer.env, stdio: 'ignore' }
      );
      const orphan = await orphanIn(expect, marker, unit);
      // A /proc without the spawned process: the scope stays unlocated
      const emptyProc = fs.mkdtempSync(path.join(os.tmpdir(), 'cgroup-kill-proc-'));
      try {
        const cgroup = scopeCgroup(layer, unit, { procRoot: emptyProc });
        cgroup.started(chain.pid);
        const chainExit = exitSignal(chain);
        await cgroup.kill();
        await waitFor(() => processGone(orphan), 5000, 'the orphan gone');
        expect(await chainExit).toBe('SIGKILL');
      } finally {
        chain.kill('SIGKILL');
        fs.rmSync(emptyProc, { recursive: true, force: true });
      }
    }, 30_000);
  }
);

// ---------------------------------------------------------------------------
// Live delegated cgroup: a transient service of the user manager stands in
// for the shipped system unit (same Delegate= lines)
// ---------------------------------------------------------------------------

const DELEGATE_PROPS = ['-p', 'Delegate=memory pids cpu'];

/** Why a transient user service can't get a delegated `server` subgroup here, or null. */
function delegationSkipReason(): string | null {
  const env = userManagerEnv();
  if (!env) return 'no systemd user session';
  const run = spawnSync(
    'systemd-run',
    [
      '--user',
      '--quiet',
      '--collect',
      '--wait',
      ...DELEGATE_PROPS,
      '-p',
      'DelegateSubgroup=server',
      '/bin/true',
    ],
    { env, encoding: 'utf8' }
  );
  if (run.error) return `systemd-run didn't run: ${run.error.message}`;
  if (run.status !== 0)
    return `no DelegateSubgroup= here (systemd older than 254?): ${run.stderr.trim()}`;
  return null;
}

const delegationSkip = delegationSkipReason();

describe.skipIf(delegationSkip !== null)(
  `live delegated cgroup${delegationSkip ? ` (skipped: ${delegationSkip})` : ''}`,
  { concurrent: true, timeout: 60_000 },
  () => {
    let bundleDir: string;
    let fixture: string;

    beforeAll(async () => {
      bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgroup-delegated-'));
      fixture = path.join(bundleDir, 'fixture.js');
      const testDir = path.dirname(fileURLToPath(import.meta.url));
      await bundleCjs(path.join(testDir, '_delegatedCgroupFixture.ts'), fixture);
    });

    afterAll(() => {
      if (bundleDir) fs.rmSync(bundleDir, { recursive: true, force: true });
    });

    /**
     * Runs `command` as a transient service with `props`, and parses the
     * fixture's JSON line. Async, so the other live cases run meanwhile.
     */
    async function runService(
      props: string[],
      command: string[]
    ): Promise<Record<string, unknown>> {
      const run = await new Promise<{ status: unknown; stdout: string; stderr: string }>(
        resolve => {
          const child = execFile(
            'systemd-run',
            ['--user', '--quiet', '--collect', '--wait', '--pipe', ...props, '--', ...command],
            { env: userManagerEnv()!, encoding: 'utf8', timeout: 30_000 },
            (error, stdout, stderr) =>
              resolve({ status: error ? (error.code ?? error.signal) : 0, stdout, stderr })
          );
          child.stdin?.end();
        }
      );
      const line = run.stdout.trim().split('\n').at(-1) ?? '';
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw new Error(
          `no JSON from the service (status ${String(run.status)}): ${run.stdout}${run.stderr}`
        );
      }
    }

    it('makes a leaf with limits under the shipped lines and kills all of it', async ({
      expect,
    }) => {
      const outcome = await runService(
        [...DELEGATE_PROPS, '-p', 'DelegateSubgroup=server'],
        [process.execPath, fixture]
      );
      expect(outcome).toMatchObject({
        kind: 'delegated',
        ownCgroup: expect.stringMatching(/\.service\/server$/),
        leafPath: expect.stringMatching(/\.service\/jail\/fixture$/),
        subtreeControl: 'cpu memory pids',
        limitsApplied: true,
        pidsInLeaf: 2,
        // The orphan outlived the SIGKILL of the process the server knew
        survivedPidKill: 1,
        survivors: 0,
        removed: true,
      });
    });

    it('reports the layer off when systemd ignored DelegateSubgroup=, as before 254', async ({
      expect,
    }) => {
      const outcome = await runService(DELEGATE_PROPS, [process.execPath, fixture]);
      expect(outcome.kind).toBe('none');
      expect(outcome.ownCgroup).toMatch(/\.service$/);
      expect(outcome.reason).toContain("the server runs in its unit's own cgroup");
      expect(outcome.reason).toContain('systemd is older than 254');
      expect(outcome.fix).toContain(OLD_SYSTEMD_FIX);
    });

    it("gets the layer back on older systemd through the fix's own ExecStart shell", async ({
      expect,
    }) => {
      const script = /ExecStart=\/bin\/sh -c '([^']*)'/.exec(OLD_SYSTEMD_FIX)?.[1];
      expect(script).toContain('exec /usr/bin/node /opt/gremlinofa-server/server.js');
      const ours = script!.replace(
        '/usr/bin/node /opt/gremlinofa-server/server.js',
        `${process.execPath} ${fixture}`
      );
      const outcome = await runService(DELEGATE_PROPS, ['/bin/sh', '-c', ours]);
      expect(outcome).toMatchObject({ kind: 'delegated', survivors: 0, removed: true });
    });
  }
);
