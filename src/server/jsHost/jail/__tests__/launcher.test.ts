// @vitest-environment node
/**
 * The jail launch chain on this machine, spawned by hand the way the server
 * will: `[unshare …] node launcher.js` with its config in the environment.
 * The exec'd program is a probe fixture (`_jailProbeFixture.ts`) that locks
 * itself like the host and tries the escapes; the test reads from outside
 * what the server will (`/proc/<host>`, through `procInspect` and
 * `verifyJailHost`). The last suite runs the real engine host through the
 * chain. Each suite says why it's skipped when this box can't run it.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FrameReader, encodeFrame, writeFrame } from '../../channel';
import { hostEnv, hostNodeArgs, type HostSpawnOptions } from '../../hostProcess';
import { DEFAULT_WATCHDOG_GRACE_MS, JS_HOST_ENV, MAX_CONSOLE_ENTRIES } from '../../protocol';
import { buildHostBundle, bundleCjs, type HostBundle } from '../../__tests__/_jsHostTestHelpers';
import { elfInterpreter } from '../elfInterpreter';
import { readableBaseDirs } from '../jailPlan';
import { TIME_ZONE_PROBE_CODE } from '../pathTrace';
import {
  JAIL_CONFIG_ENV,
  JAIL_HOST_ENV,
  JAIL_KOFFI_ENV,
  JAIL_LAUNCHER_REFUSED_EXIT,
  type JailArch,
  type JailLaunchConfig,
  type JailLauncherReport,
} from '../jailProtocol';
import { verifyJailHost, type JailSpawnLayers } from '../jailVerify';
import {
  childPids,
  inspectProcess,
  parseProcStatus,
  readNamespaceIds,
  type ProcessInspection,
} from '../procInspect';
import { jailArch } from '../syscallTables';
import type { ProbeOutcomes, ProbeReady } from './_jailProbeFixture';

const UNSHARE_ARGS = [
  '--user',
  '--map-root-user',
  '--mount',
  '--pid',
  '--net',
  '--ipc',
  '--uts',
  '--cgroup',
  '--fork',
];
const FIXTURE_ENTRY = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '_jailProbeFixture.ts'
);
const ARCH = jailArch();

function resolveOrNull(specifier: string): string | null {
  try {
    return createRequire(import.meta.url).resolve(specifier);
  } catch {
    return null;
  }
}

const KOFFI_ENTRY = resolveOrNull('koffi');
const IVM_ENTRY = resolveOrNull('isolated-vm');

function chainSkipReason(): string | null {
  if (process.platform !== 'linux') return `needs Linux, running on ${process.platform}`;
  if (!ARCH) return `no syscall table for ${process.arch}`;
  if (!KOFFI_ENTRY) return 'koffi is not installed';
  return null;
}

function namespaceSkipReason(): string | null {
  const unshare = spawnSync('unshare', [...UNSHARE_ARGS, '--', 'true'], { encoding: 'utf8' });
  if (unshare.error) return `unshare didn't run: ${unshare.error.message}`;
  if (unshare.status !== 0) return `user namespaces are unavailable: ${unshare.stderr.trim()}`;
  return null;
}

/** Landlock ABI from a throwaway child, as the launcher would see it. */
function landlockAbiHere(): number {
  if (!KOFFI_ENTRY || !ARCH) return 0;
  const source = String.raw`
    const koffi = require(process.argv[1]);
    const libc = koffi.load('libc.so.6');
    const syscall = libc.func('long syscall(long nr, ...)');
    process.stdout.write(String(Math.max(0, Number(syscall(444, 'void *', null, 'size_t', 0, 'uint32_t', 1)))));
  `;
  const probe = spawnSync(process.execPath, ['-e', source, KOFFI_ENTRY], { encoding: 'utf8' });
  return Number(probe.stdout) || 0;
}

/** Ubuntu's or Debian's own Node: `libnode`, with builtins it loads from /usr/share/nodejs */
const DISTRO_NODE = '/usr/bin/node';
const DISTRO_LEXER = '/usr/share/nodejs/cjs-module-lexer/lexer.js';
/**
 * In front of the distro Node's chain: the one that dies at startup does so
 * by SIGSEGV, and dumping its core would hold up its exit by hundreds of ms
 */
const NO_CORE_DUMPS = ['/bin/sh', '-c', 'ulimit -c 0 && exec "$@"', 'sh'];

function distroNodeSkipReason(): string | null {
  if (!fs.existsSync(DISTRO_NODE)) return `${DISTRO_NODE} doesn't exist`;
  if (fs.realpathSync(DISTRO_NODE) === fs.realpathSync(process.execPath)) {
    return `${DISTRO_NODE} is the node running the tests`;
  }
  if (!fs.existsSync(DISTRO_LEXER)) {
    return `${DISTRO_NODE} doesn't load its builtins from /usr/share/nodejs`;
  }
  return null;
}

const chainSkip = chainSkipReason();
const nsSkip = chainSkip ?? namespaceSkipReason();
const LANDLOCK_ABI = chainSkip ? 0 : landlockAbiHere();
const landlockSkip = chainSkip ?? (LANDLOCK_ABI < 1 ? 'Landlock is unavailable here' : null);
const ivmSkip = nsSkip ?? (IVM_ENTRY ? null : 'isolated-vm is not installed');
const distroSkip = nsSkip ?? distroNodeSkipReason();

function skipNote(reason: string | null): string {
  return reason ? ` (skipped: ${reason})` : '';
}

/** Real dir of the package that owns `entry` (its `package.json` dir). */
function packageDir(entry: string): string {
  let dir = path.dirname(fs.realpathSync(entry));
  while (!fs.existsSync(path.join(dir, 'package.json'))) dir = path.dirname(dir);
  return dir;
}

/** What the jail may read for the probe fixture: the bundle, koffi and its platform package, the base. */
function jailPaths(bundleDir: string, extraDirs: string[] = []) {
  const koffiDir = packageDir(KOFFI_ENTRY!);
  const platformDir = packageDir(
    createRequire(KOFFI_ENTRY!).resolve(
      `@koromix/koffi-${process.platform}-${process.arch}/package.json`
    )
  );
  const nodePath = fs.realpathSync(process.execPath);
  const interpreter = elfInterpreter(nodePath);
  return {
    nodePath,
    koffiDirs: [koffiDir, platformDir],
    readDirs: [bundleDir, koffiDir, platformDir, ...extraDirs, ...readableBaseDirs(ARCH!)],
    readFiles: ['/etc/ld.so.cache'],
    execFiles: [nodePath, ...(interpreter ? [interpreter] : [])],
  };
}

interface Chain {
  child: ChildProcess;
  channel: Duplex;
  /** The next frame from the launcher or what it exec'd */
  next(timeoutMs?: number): Promise<unknown>;
  send(message: unknown): void;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderr(): string;
}

const running: Chain[] = [];

/**
 * `viaUnshare` runs the namespace layer's `unshare`; `wrapper` puts another
 * command in front that execs the rest in place. The launcher is the one
 * beside the host's script unless given.
 */
function startChain(
  config: JailLaunchConfig,
  viaUnshare: boolean,
  wrapper: string[] = [],
  launcherPath = path.join(path.dirname(config.hostArgs.at(-1)!), 'launcher.js')
): Chain {
  const launcher = [process.execPath, launcherPath];
  const argv = [...wrapper, ...(viaUnshare ? ['unshare', ...UNSHARE_ARGS, '--'] : []), ...launcher];
  const child = spawn(argv[0], argv.slice(1), {
    env: { [JAIL_CONFIG_ENV]: JSON.stringify(config), [JAIL_KOFFI_ENV]: KOFFI_ENTRY! },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  const channel = child.stdio[3] as Duplex;
  const queue: unknown[] = [];
  const waiters: Array<(message: unknown) => void> = [];
  const reader = new FrameReader({
    maxBodyBytes: 16 * 1024 * 1024,
    onMessage: message => {
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else queue.push(message);
    },
    onBadFrame: reason => {
      throw new Error(`bad frame: ${reason}`);
    },
  });
  channel.on('data', (chunk: Buffer) => reader.push(chunk));
  channel.on('error', () => {});
  let stderr = '';
  child.stderr!.on('data', chunk => (stderr += chunk));
  child.stdout!.on('data', chunk => (stderr += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
    child.on('close', (code, signal) => resolve({ code, signal }))
  );
  const chain: Chain = {
    child,
    channel,
    next: (timeoutMs = 10_000) =>
      queue.length > 0
        ? Promise.resolve(queue.shift())
        : new Promise((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error(`no frame within ${timeoutMs} ms; output: ${stderr}`)),
              timeoutMs
            );
            waiters.push(message => {
              clearTimeout(timer);
              resolve(message);
            });
          }),
    send: message => writeFrame(channel, encodeFrame(message).buffers),
    exited,
    stderr: () => stderr,
  };
  running.push(chain);
  return chain;
}

/** The host's pid as the server sees it: unshare's child, or the launcher itself. */
function hostPid(chain: Chain, viaUnshare: boolean): number {
  if (!viaUnshare) return chain.child.pid!;
  const [pid] = childPids(chain.child.pid!);
  if (!pid) throw new Error('unshare has no child');
  return pid;
}

function serverView() {
  return {
    namespaces: readNamespaceIds('self'),
    uid: process.getuid!(),
    seccompFilters: parseProcStatus(fs.readFileSync('/proc/self/status', 'utf8')).seccompFilters,
  };
}

// Sequential: chains started side by side cost more CPU than one after another
describe.skipIf(chainSkip !== null)(`jail launcher${skipNote(chainSkip)}`, () => {
  let bundle: HostBundle;
  let stagingDir: string;
  let secretDir: string;
  let secretFile: string;

  beforeAll(async () => {
    bundle = await buildHostBundle();
    await bundleCjs(FIXTURE_ENTRY, path.join(bundle.dir, 'probe.js'));
    stagingDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-jail-root-')));
    secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-jail-secret-'));
    secretFile = path.join(secretDir, 'gremlin.db');
    fs.writeFileSync(secretFile, 'CEK and API keys');
  }, 60_000);

  afterEach(async () => {
    for (const chain of running.splice(0)) {
      chain.channel.destroy();
      chain.child.kill('SIGKILL');
      await chain.exited;
    }
  });

  afterAll(() => {
    bundle?.cleanup();
    for (const dir of [stagingDir, secretDir]) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function probeConfig(overrides: Partial<JailLaunchConfig> = {}): JailLaunchConfig {
    const paths = jailPaths(bundle.dir);
    return {
      probe: false,
      arch: ARCH!,
      nodePath: paths.nodePath,
      hostArgs: [
        '--no-node-snapshot',
        `--openssl-config=${bundle.opensslConfigPath}`,
        path.join(bundle.dir, 'probe.js'),
      ],
      hostEnv: {
        [JAIL_HOST_ENV]: '1',
        [JAIL_KOFFI_ENV]: KOFFI_ENTRY!,
        GREMLIN_JSHOST_TEST_SERVER_PID: String(process.pid),
        GREMLIN_JSHOST_TEST_SECRET: secretFile,
        TZ: 'UTC',
      },
      readDirs: paths.readDirs,
      readFiles: paths.readFiles,
      execFiles: paths.execFiles,
      namespaces: null,
      landlock: true,
      keepFds: [0, 1, 2, 3],
      ...overrides,
    };
  }

  function namespaceConfig(): JailLaunchConfig['namespaces'] {
    return { stagingDir, hostname: 'gremlin-jail' };
  }

  /** Runs the fixture to its ready message, then inspects and verifies it from outside. */
  async function startProbe(config: JailLaunchConfig, viaUnshare: boolean, wrapper: string[] = []) {
    const chain = startChain(config, viaUnshare, wrapper);
    const report = (await chain.next()) as JailLauncherReport;
    expect(report.type).toBe('jail-report');
    expect(report.fatal, chain.stderr()).toBeUndefined();
    const ready = (await chain.next()) as ProbeReady;
    expect(ready.type).toBe('probe-ready');
    expect(ready.lockError).toBeUndefined();
    const host = inspectProcess(hostPid(chain, viaUnshare));
    const enabled: JailSpawnLayers = {
      namespaces: config.namespaces !== null,
      landlock: config.landlock,
      identity: null,
      cgroup: null,
    };
    const verdict = verifyJailHost({
      host,
      server: serverView(),
      report,
      ready: { isolate: false, hostFilter: ready.hostFilter },
      enabled,
      cgroupLimits: null,
    });
    return { chain, report, ready, host, verdict };
  }

  async function runEscapes(chain: Chain): Promise<ProbeOutcomes> {
    chain.send({ type: 'go' });
    const result = (await chain.next()) as { type: string; outcomes: ProbeOutcomes };
    expect(result.type).toBe('probe-result');
    return result.outcomes;
  }

  function expectEveryThreadLocked(host: ProcessInspection, withNamespaces: boolean): void {
    const required = (serverView().seccompFilters ?? 0) + 2;
    expect(host.threads.length).toBeGreaterThan(1);
    for (const { status } of host.threads) {
      expect(status.seccomp).toBe(2);
      if (status.seccompFilters !== null) expect(status.seccompFilters).toBe(required);
      expect(status.noNewPrivs).toBe(true);
      expect(status.capEff).toBe(0n);
      expect(status.capPrm).toBe(0n);
      if (withNamespaces) {
        expect(status.capBnd).toBe(0n);
        expect(status.capAmb).toBe(0n);
      }
    }
  }

  const landlockLayers = () => [
    'landlock-fs',
    ...(LANDLOCK_ABI >= 4 ? ['landlock-tcp'] : []),
    ...(LANDLOCK_ABI >= 6 ? ['landlock-signals'] : []),
  ];

  describe.skipIf(nsSkip !== null)(`with namespaces${skipNote(nsSkip)}`, () => {
    it('applies every layer, verifies from outside, and every escape fails', async () => {
      const config = probeConfig({ namespaces: namespaceConfig(), landlock: LANDLOCK_ABI > 0 });
      const { chain, report, ready, host, verdict } = await startProbe(config, true);

      expect(report.pid).toBe(1);
      expect(report.namespaces).toEqual({ ok: true });
      expect(report.seccomp).toEqual({ ok: true });
      expect(ready.hostFilter).toBe(true);
      expectEveryThreadLocked(host, true);
      const server = serverView();
      for (const [name, id] of Object.entries(host.namespaces)) {
        expect(id, name).not.toBe(server.namespaces[name as keyof typeof server.namespaces]);
      }
      expect(verdict.fatal).toBeUndefined();
      expect(verdict.on).toEqual([
        'namespaces',
        ...(LANDLOCK_ABI > 0 ? landlockLayers() : []),
        'seccomp',
      ]);

      const outcomes = await runEscapes(chain);
      expect(outcomes).toMatchObject({
        readOwnBundle: 'ALLOWED',
        // Not in the root at all
        readEtcPasswd: 'ENOENT',
        readEtcPasswdPool: 'ENOENT',
        readSecret: 'ENOENT',
        readSecretPool: 'ENOENT',
        readServerEnviron: 'ENOENT',
        spawn: 'EPERM',
        tcp: 'EPERM',
        signalServer: 'EPERM',
        signalAll: 'EPERM',
        signalSelf: 'ALLOWED',
        hostname: 'gremlin-jail',
      });
      if (LANDLOCK_ABI > 0) expect(outcomes.listRoot).toBe('EACCES');
      expect(['EROFS', 'ENOENT', 'EACCES']).toContain(outcomes.writeTmpPool);
      expect(outcomes.envKeys).toEqual(
        [...Object.keys(config.hostEnv), JS_HOST_ENV.statusFd].sort()
      );
    }, 30_000);
  });

  describe.skipIf(landlockSkip !== null)(
    `without namespaces (Landlock and seccomp)${skipNote(landlockSkip)}`,
    () => {
      it('applies Landlock and both filters, and every escape fails', async () => {
        const config = probeConfig();
        const { chain, report, host, verdict } = await startProbe(config, false);

        expect(report.pid).toBe(chain.child.pid);
        expect(report.namespaces).toEqual({ ok: false, skipped: true });
        expect(report.landlock).toMatchObject({
          abi: LANDLOCK_ABI,
          applied: { ok: true },
          fs: true,
        });
        expectEveryThreadLocked(host, false);
        expect(verdict.fatal).toBeUndefined();
        expect(verdict.on).toEqual([...landlockLayers(), 'seccomp']);

        const outcomes = await runEscapes(chain);
        expect(outcomes).toMatchObject({
          readOwnBundle: 'ALLOWED',
          readEtcPasswd: 'EACCES',
          readEtcPasswdPool: 'EACCES',
          readSecret: 'EACCES',
          readSecretPool: 'EACCES',
          readServerEnviron: 'EACCES',
          listRoot: 'EACCES',
          writeTmpPool: 'EACCES',
          spawn: 'EPERM',
          tcp: 'EPERM',
          signalServer: 'EPERM',
          signalAll: 'EPERM',
          signalSelf: 'ALLOWED',
        });
        expect(outcomes.envKeys).toEqual(
          [...Object.keys(config.hostEnv), JS_HOST_ENV.statusFd].sort()
        );
        // Not dumpable: another process of the same uid (another project's host) can't read it
        expect(() => fs.readFileSync(`/proc/${host.pid}/environ`)).toThrow(/EACCES|EPERM/);
      }, 30_000);
    }
  );

  describe.skipIf(nsSkip ?? landlockSkip)(
    `as root without namespaces${skipNote(nsSkip ?? landlockSkip)}`,
    () => {
      // Root of a bare user namespace stands in for a root server in a container that can't nest
      it("drops root's capabilities, so the host holds none and verifies", async () => {
        const config = probeConfig();
        const { report, host, verdict } = await startProbe(config, false, [
          'unshare',
          '--user',
          '--map-root-user',
          '--',
        ]);

        expect(report.namespaces).toEqual({ ok: false, skipped: true });
        expect(report.capabilities).toEqual({ ok: true });
        // uid 0 in its user namespace, which held every capability before the drop
        const uidMap = fs.readFileSync(`/proc/${host.pid}/uid_map`, 'utf8').trim().split(/\s+/);
        expect(uidMap).toEqual(['0', String(process.getuid!()), '1']);
        expectEveryThreadLocked(host, true);
        expect(verdict.fatal).toBeUndefined();
        expect(verdict.on).toEqual([...landlockLayers(), 'seccomp']);
      }, 30_000);
    }
  );

  describe('strict and probe modes', () => {
    it('refuses to exec when the config names another arch', async () => {
      const otherArch: JailArch = ARCH === 'x86_64' ? 'arm64' : 'x86_64';
      const chain = startChain(probeConfig({ arch: otherArch, landlock: false }), false);
      const report = (await chain.next()) as JailLauncherReport;

      expect(report.seccomp).toMatchObject({ ok: false, step: 'arch' });
      expect(report.fatal).toMatch(/arch is/);
      expect((await chain.exited).code).toBe(JAIL_LAUNCHER_REFUSED_EXIT);
      // Exited and every pipe closed, the channel included: a frame would be queued by now
      await expect(chain.next(50)).rejects.toThrow(/no frame/);
    }, 30_000);

    it('refuses to exec when namespaces are enabled but it runs outside unshare', async () => {
      const chain = startChain(probeConfig({ namespaces: namespaceConfig() }), false);
      const report = (await chain.next()) as JailLauncherReport;

      expect(report.namespaces).toMatchObject({
        ok: false,
        step: 'make / private',
        errno: 'EPERM',
      });
      expect(report.noNewPrivs).toEqual({ ok: false, skipped: true });
      expect(report.seccomp).toEqual({ ok: false, skipped: true });
      expect(report.fatal).toMatch(/namespace layer failed at make \/ private \(EPERM\)/);
      expect((await chain.exited).code).toBe(JAIL_LAUNCHER_REFUSED_EXIT);
    }, 30_000);

    it('in probe mode reports the failed layer and starts the host without it', async () => {
      const config = probeConfig({
        probe: true,
        namespaces: namespaceConfig(),
        landlock: LANDLOCK_ABI > 0,
      });
      const { report, verdict } = await startProbe(config, false);

      expect(report.namespaces).toMatchObject({ ok: false, errno: 'EPERM' });
      expect(report.seccomp).toEqual({ ok: true });
      expect(verdict.off.find(layer => layer.id === 'namespaces')?.reason).toMatch(/EPERM/);
      expect(verdict.on).toContain('seccomp');
    }, 30_000);

    it('refuses a host environment variable outside GREMLIN_JSHOST_* and TZ', async () => {
      const config = probeConfig();
      const chain = startChain({ ...config, hostEnv: { ...config.hostEnv, HOME: '/root' } }, false);
      const report = (await chain.next()) as JailLauncherReport;

      expect(report.fatal).toMatch(/hostEnv\.HOME/);
      expect((await chain.exited).code).toBe(JAIL_LAUNCHER_REFUSED_EXIT);
    }, 30_000);
  });

  describe.skipIf(distroSkip !== null)(
    `a distro Node in the namespace root${skipNote(distroSkip)}`,
    () => {
      /** `/usr/bin/node -e` in the root built from `readDirs`, Landlock on where there is one. */
      async function runDistroNode(readDirs: string[]) {
        const nodePath = fs.realpathSync(DISTRO_NODE);
        const interpreter = elfInterpreter(nodePath);
        const config: JailLaunchConfig = {
          probe: true,
          arch: ARCH!,
          nodePath,
          hostArgs: ['-e', `process.stdout.write('ok ' + (${TIME_ZONE_PROBE_CODE}))`],
          hostEnv: { TZ: 'Europe/Berlin' },
          readDirs,
          readFiles: ['/etc/ld.so.cache'],
          execFiles: [nodePath, ...(interpreter ? [interpreter] : [])],
          namespaces: namespaceConfig(),
          landlock: LANDLOCK_ABI > 0,
          keepFds: [0, 1, 2, 3],
        };
        const chain = startChain(config, true, NO_CORE_DUMPS, bundle.launcherPath);
        const report = (await chain.next()) as JailLauncherReport;
        expect(report.fatal, chain.stderr()).toBeUndefined();
        expect(report.namespaces).toEqual({ ok: true });
        return { exit: await chain.exited, output: chain.stderr() };
      }

      it('starts with its builtins from /usr/share and computes local time', async () => {
        const { exit, output } = await runDistroNode(readableBaseDirs(ARCH!));
        expect(exit, output).toEqual({ code: 0, signal: null });
        // Berlin's winter and summer offsets: the zone files are in the root too
        expect(output).toBe('ok -60,-120');
      }, 30_000);

      it('dies at startup with only the lib dirs, the way the jail used to build its root', async () => {
        const libDirs = readableBaseDirs(ARCH!).filter(dir => /^\/(usr\/)?lib/.test(dir));
        const { exit, output } = await runDistroNode(libDirs);
        expect(exit.code).not.toBe(0);
        expect(output).toContain(`Cannot load externalized builtin`);
        expect(output).toContain(DISTRO_LEXER);
      }, 30_000);
    }
  );

  describe.skipIf(ivmSkip !== null)(`the engine host in the jail${skipNote(ivmSkip)}`, () => {
    it('locks itself before ready and runs code on isolated-vm', async () => {
      const options: HostSpawnOptions = {
        backend: 'isolate',
        hostBundlePath: bundle.hostBundlePath,
        ivmEntryPath: IVM_ENTRY,
        memoryLimitMb: 128,
        label: 'jail-test',
        readyTimeoutMs: 10_000,
        maxFsArgBytes: 1024 * 1024,
        maxConsoleEntries: MAX_CONSOLE_ENTRIES,
        watchdogGraceMs: DEFAULT_WATCHDOG_GRACE_MS,
        timeZone: 'UTC',
      };
      const ivmDir = packageDir(IVM_ENTRY!);
      const gypBuildDir = packageDir(createRequire(IVM_ENTRY!).resolve('node-gyp-build'));
      const paths = jailPaths(bundle.dir, [ivmDir, gypBuildDir]);
      const nodeArgs = hostNodeArgs(options, process.versions.node);
      const config: JailLaunchConfig = {
        probe: false,
        arch: ARCH!,
        nodePath: paths.nodePath,
        hostArgs: [
          `--openssl-config=${bundle.opensslConfigPath}`,
          ...nodeArgs.slice(0, -1),
          ...paths.koffiDirs.map(dir => `--allow-fs-read=${dir}`),
          nodeArgs.at(-1)!,
        ],
        hostEnv: { ...hostEnv(options), [JAIL_HOST_ENV]: '1', [JAIL_KOFFI_ENV]: KOFFI_ENTRY! },
        readDirs: paths.readDirs,
        readFiles: paths.readFiles,
        execFiles: paths.execFiles,
        namespaces: namespaceConfig(),
        landlock: LANDLOCK_ABI > 0,
        keepFds: [0, 1, 2, 3],
      };
      const chain = startChain(config, true);
      const report = (await chain.next()) as JailLauncherReport;
      expect(report.fatal, chain.stderr()).toBeUndefined();
      const ready = (await chain.next()) as Record<string, unknown>;
      expect(ready, chain.stderr()).toMatchObject({
        type: 'ready',
        backend: 'isolate',
        isolate: true,
        pid: 1,
        hostFilter: true,
      });
      expectEveryThreadLocked(inspectProcess(hostPid(chain, true)), true);

      chain.send({
        type: 'run',
        runId: 'run-1',
        code: '(async () => {"use strict"; const fib = n => n < 2 ? n : fib(n - 1) + fib(n - 2); return fib(25) })()',
        libs: [],
        timeoutMs: 10_000,
        memoryLimitMb: 64,
      });
      expect(await chain.next()).toMatchObject({
        type: 'result',
        runId: 'run-1',
        result: { value: ['n', 75025], isError: false },
      });
    }, 30_000);
  });
});
