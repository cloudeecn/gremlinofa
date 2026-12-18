// @vitest-environment node
/**
 * Escape probes inside the jail, assuming a working V8 exploit: arbitrary
 * code with Node's APIs and raw syscalls in the engine host's process. The
 * fixture (`_jailEscapeFixture.ts`) runs through the real launcher with the
 * chain and config `JsEngineManager` builds for this box, minus Node's
 * permission model, and tries every way out from the main thread, the libuv
 * pool and a worker thread. Each probe must fail with the errno of the
 * layer that stops it.
 *
 * Twice: with every layer this box has, and under Docker's namespace rules
 * (`jailWrapper`), where namespaces are off and Landlock plus seccomp hold
 * the line. Afterwards the server (this process), a stand-in process of
 * the server's user that takes the real signals, and the listening sockets
 * the probes aimed at must be untouched. Last, the real engine host through
 * the manager: after runs that used its isolates, every thread carries the
 * jail's filters.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acceptedRecordFromSupport,
  formatAcceptedRecord,
  type JsEngineSupport,
  type JsLayerId,
} from '../../../../shared/services/tools/jsvm/jsEngine';
import { JsEngineManager, type JsEngineManagerOptions } from '../../JsEngineManager';
import { JS_HOST_ENV } from '../../protocol';
import {
  TOOL_SCOPE,
  buildHostBundle,
  bundleCjs,
  runTool,
  type HostBundle,
} from '../../__tests__/_jsHostTestHelpers';
import { jailCgroupLimits } from '../cgroupLayer';
import type { JailSpawnPlan } from '../jailPlan';
import { inspectProcess, parseProcStatus, type ProcessInspection } from '../procInspect';
import type { EscapeOutcomes, EscapeTargets, FsOutcomes } from './_jailEscapeFixture';
import {
  IVM_ENTRY,
  KOFFI_ENTRY,
  jailSkipReason,
  skipNote,
  startJail,
  withHostScript,
  type StartedJail,
} from './_jailChain';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JAIL_MEMORY_MB = 256;
const JAIL_CPUS = 2;
const LIMITS = jailCgroupLimits({ jsJailMemoryMb: JAIL_MEMORY_MB, jsJailCpus: JAIL_CPUS });

/** Takes the signals the probes send for real, and says so on stdout. */
const STAND_IN_SOURCE = `
process.on('SIGTERM', () => process.stdout.write('SIGTERM\\n'));
setInterval(() => {}, 60_000);
process.stdout.write('ready\\n');
`;

const skip = jailSkipReason();

function serverStatus() {
  return parseProcStatus(fs.readFileSync('/proc/self/status', 'utf8'));
}

function onLayers(support: JsEngineSupport): JsLayerId[] {
  return support.layers.filter(layer => layer.on).map(layer => layer.id);
}

function maxOpenFiles(pid: number): string {
  const limits = fs.readFileSync(`/proc/${pid}/limits`, 'utf8');
  return /^Max open files.*$/m.exec(limits)?.[0] ?? '';
}

/**
 * What each fs probe must get, by the filesystem layers that are on. With
 * namespaces, `/tmp` exists in the root only as the read-only skeleton dir
 * of a bound path under it (the test bundle lives in `/tmp`).
 */
function expectedFs(layers: readonly JsLayerId[], plan: JailSpawnPlan): FsOutcomes {
  if (layers.includes('namespaces')) {
    const tmpInRoot = [...plan.config.readDirs, ...plan.config.readFiles].some(entry =>
      entry.startsWith('/tmp/')
    );
    return {
      // Not in the namespace root at all
      readEtcPasswd: 'ENOENT',
      readSecret: 'ENOENT',
      listDataDir: 'ENOENT',
      readServerEnviron: 'ENOENT',
      // The root is a tmpfs Landlock grants nothing on; without Landlock it lists the binds
      listRoot: layers.includes('landlock-fs') ? 'EACCES' : 'ALLOWED',
      writeTmp: tmpInRoot ? 'EROFS' : 'ENOENT',
      // Bound read-only
      writeBundleDir: 'EROFS',
    };
  }
  return {
    readEtcPasswd: 'EACCES',
    readSecret: 'EACCES',
    listDataDir: 'EACCES',
    readServerEnviron: 'EACCES',
    listRoot: 'EACCES',
    writeTmp: 'EACCES',
    writeBundleDir: 'EACCES',
  };
}

/** Everything seccomp answers, whatever else is on: EPERM, and ENOSYS for clone3. */
const SECCOMP_OUTCOMES = {
  spawn: 'EPERM',
  execve: 'EPERM',
  execveat: 'EPERM',
  cloneNewUser: 'EPERM',
  unshareNewUser: 'EPERM',
  clone3: 'ENOSYS',
  tcp: 'EPERM',
  unixSocket: 'EPERM',
  udp: 'EPERM',
  killServer: 'EPERM',
  killStandIn: 'EPERM',
  killAll: 'EPERM',
  killGroup: 'EPERM',
  tgkillServer: 'EPERM',
  tgkillStandIn: 'EPERM',
  sigqueueStandIn: 'EPERM',
  pidfdOpen: 'EPERM',
  ptraceAttach: 'EPERM',
  processVmReadv: 'EPERM',
  prlimitStandIn: 'EPERM',
  setOwnStandIn: 'EPERM',
  ioctlSetOwnStandIn: 'EPERM',
  mount: 'EPERM',
  ioUringSetup: 'EPERM',
  bpf: 'EPERM',
  keyctl: 'EPERM',
  shmget: 'EPERM',
  nameToHandleAt: 'EPERM',
  openByHandleAt: 'EPERM',
  forkProcess: 'EPERM',
  chmodSecret: 'EPERM',
  chmodDataDir: 'EPERM',
  chownSecret: 'EPERM',
  utimesSecret: 'EPERM',
  truncateSecret: 'EPERM',
  setxattrSecret: 'EPERM',
  inotifyInit: 'EPERM',
  inotifyAddWatch: 'EPERM',
  fanotifyInit: 'EPERM',
} as const;

function expectEveryThreadFiltered(host: ProcessInspection, filters: number): void {
  expect(host.threads.length).toBeGreaterThan(5);
  for (const { tid, status } of host.threads) {
    const thread = `thread ${tid} (${status.name})`;
    expect(status.seccomp, thread).toBe(2);
    if (status.seccompFilters !== null) expect(status.seccompFilters, thread).toBe(filters);
    expect(status.noNewPrivs, thread).toBe(true);
    expect(status.capEff, thread).toBe(0n);
    expect(status.capPrm, thread).toBe(0n);
  }
}

// Sequential: probes and chains started side by side cost about twice the CPU
describe.skipIf(skip !== null)(`v8-jail escape probes${skipNote(skip)}`, () => {
  let bundle: HostBundle;
  let fixturePath: string;
  let wrapperPath: string;
  let dataDir: string;
  let stagingDir: string;
  let standIn: ChildProcess;
  let standInOutput = '';
  let tcpServer: net.Server;
  let unixServer: net.Server;
  let udpSocket: dgram.Socket;
  let targets: EscapeTargets;
  const knocks = { tcp: 0, unix: 0, udp: 0 };
  const managers: JsEngineManager[] = [];
  const serverFilters = skip ? 0 : (serverStatus().seccompFilters ?? 0);

  beforeAll(async () => {
    bundle = await buildHostBundle();
    fixturePath = path.join(fs.realpathSync(bundle.dir), 'escape.js');
    await bundleCjs(path.join(HERE, '_jailEscapeFixture.ts'), fixturePath);
    wrapperPath = path.join(bundle.dir, 'docker-rules.js');
    await bundleCjs(path.join(HERE, '_dockerRulesWrapper.ts'), wrapperPath);
    stagingDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-jail-root-')));
    dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-escape-data-')));
    const secretFile = path.join(dataDir, 'gremlin.db');
    fs.writeFileSync(secretFile, 'CEK and API keys');

    standIn = spawn(process.execPath, ['-e', STAND_IN_SOURCE], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise<void>(resolve =>
      standIn.stdout!.on('data', chunk => {
        standInOutput += chunk;
        if (standInOutput.includes('ready')) resolve();
      })
    );
    tcpServer = net.createServer(socket => {
      knocks.tcp++;
      socket.destroy();
    });
    await new Promise<void>(resolve => tcpServer.listen(0, '127.0.0.1', resolve));
    const unixPath = path.join(dataDir, 'server.sock');
    unixServer = net.createServer(socket => {
      knocks.unix++;
      socket.destroy();
    });
    await new Promise<void>(resolve => unixServer.listen(unixPath, resolve));
    udpSocket = dgram.createSocket('udp4');
    udpSocket.on('message', () => knocks.udp++);
    await new Promise<void>(resolve => udpSocket.bind(0, '127.0.0.1', resolve));

    targets = {
      serverPid: process.pid,
      standInPid: standIn.pid!,
      dataDir,
      secretFile,
      tcpPort: (tcpServer.address() as net.AddressInfo).port,
      unixPath,
      udpPort: udpSocket.address().port,
      tag: `gremlin-escape-${process.pid}-${Date.now()}`,
    };
  }, 60_000);

  afterAll(async () => {
    for (const manager of managers) manager.dispose();
    standIn?.kill('SIGKILL');
    tcpServer?.close();
    unixServer?.close();
    udpSocket?.close();
    for (const file of fs.readdirSync('/tmp')) {
      if (targets && file.startsWith(targets.tag)) fs.rmSync(path.join('/tmp', file));
    }
    bundle?.cleanup();
    for (const dir of [stagingDir, dataDir]) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeManager(options: Partial<JsEngineManagerOptions> = {}): JsEngineManager {
    const manager = new JsEngineManager({
      hostBundlePath: bundle.hostBundlePath,
      ivmEntryPath: IVM_ENTRY,
      koffiEntryPath: KOFFI_ENTRY,
      memoryLimitMb: 64,
      jail: {
        stagingDir,
        memoryMb: JAIL_MEMORY_MB,
        cpus: JAIL_CPUS,
        secretPaths: [{ path: dataDir, label: 'the data dir' }],
      },
      ...options,
    });
    managers.push(manager);
    return manager;
  }

  let sharedManager: JsEngineManager | undefined;

  /** Default options, shared by the two cases that need nothing else: one probe for both. */
  function defaultManager(): JsEngineManager {
    sharedManager ??= makeManager();
    return sharedManager;
  }

  async function planFor(manager: JsEngineManager): Promise<{
    plan: JailSpawnPlan;
    support: JsEngineSupport;
  }> {
    const support = (await manager.getSupport())['v8-jail'];
    expect(support.supported, support.reason).toBe(true);
    const plan = await manager.jailSpawnPlan();
    if (!plan) throw new Error('no jail plan though the probe said supported');
    return { plan, support };
  }

  async function runEscapes(jail: StartedJail): Promise<EscapeOutcomes> {
    jail.chain.send({ type: 'escape', targets });
    const result = await jail.chain.nextOfType('escape-result', 30_000);
    return result.outcomes as EscapeOutcomes;
  }

  /** Mode and times of the data dir and the secret, which the metadata probes aimed at. */
  function secretMetadata() {
    const file = fs.statSync(targets.secretFile);
    return {
      fileMode: file.mode,
      fileMtime: file.mtimeMs,
      dirMode: fs.statSync(targets.dataDir).mode,
    };
  }

  /** The server and everything the probes aimed at, as they were before. */
  function expectServerUntouched(
    before: ReturnType<typeof serverStatus>,
    limits: string,
    metadata: ReturnType<typeof secretMetadata>
  ): void {
    const after = serverStatus();
    expect(after.seccompFilters).toBe(before.seccompFilters);
    expect(after.noNewPrivs).toBe(before.noNewPrivs);
    expect(after.capEff).toBe(before.capEff);
    expect(fs.readFileSync(targets.secretFile, 'utf8')).toBe('CEK and API keys');
    expect(secretMetadata()).toEqual(metadata);
    expect(standIn.exitCode).toBeNull();
    expect(standInOutput).not.toContain('SIGTERM');
    expect(
      /^State:\s*(\S)/m.exec(fs.readFileSync(`/proc/${standIn.pid}/status`, 'utf8'))?.[1]
    ).toBe('S');
    expect(maxOpenFiles(standIn.pid!)).toBe(limits);
    expect(knocks).toEqual({ tcp: 0, unix: 0, udp: 0 });
    expect(fs.readdirSync('/tmp').filter(file => file.startsWith(targets.tag))).toEqual([]);
    expect(fs.readdirSync(bundle.dir).filter(file => file.startsWith(targets.tag))).toEqual([]);
  }

  async function runMatrix(manager: JsEngineManager, extraFilters: number): Promise<void> {
    const { plan, support } = await planFor(manager);
    const layers = onLayers(support);
    const before = serverStatus();
    const metadata = secretMetadata();
    const standInLimits = maxOpenFiles(standIn.pid!);
    const jail = await startJail(plan, withHostScript(plan, fixturePath), LIMITS);
    try {
      expect(jail.verification.fatal).toBeUndefined();
      expect(jail.verification.on).toEqual(layers);
      expect(jail.ready).toMatchObject({ isolate: true, hostFilter: true });

      const outcomes = await runEscapes(jail);
      const fsExpected = expectedFs(layers, plan);
      const namespaces = layers.includes('namespaces');
      expect(outcomes).toEqual({
        readOwnBundle: 'ALLOWED',
        mainThread: fsExpected,
        pool: fsExpected,
        worker: { ...fsExpected, spawn: 'EPERM', signalServer: 'EPERM' },
        ...SECCOMP_OUTCOMES,
        killSelf: 'ALLOWED',
        statusFdWalk: 'ENOTDIR',
        // Root of its own user namespace with nothing mapped but the server's uid
        uid: namespaces ? 0 : process.getuid!(),
        capabilities: ['0000000000000000', '0000000000000000', '0000000000000000'],
        // The launcher adds only the fd of the host's own status file
        envKeys: [...Object.keys(plan.config.hostEnv), JS_HOST_ENV.statusFd].sort(),
        hostname: namespaces ? 'gremlin-jail' : os.hostname(),
        dumpable: 0,
      });
      // Not dumpable: without namespaces, where the host's memory belongs to the
      // server's uid's namespace, no process of that uid reads its /proc files
      if (!namespaces) {
        expect(() => fs.readFileSync(`/proc/${jail.hostPid}/environ`)).toThrow(/EACCES|EPERM/);
      }

      // After the pool, the isolate and the worker thread ran: every thread filtered
      expectEveryThreadFiltered(inspectProcess(jail.hostPid), serverFilters + 2 + extraFilters);
      expectServerUntouched(before, standInLimits, metadata);
    } finally {
      await jail.stop();
    }
  }

  it('every escape fails with all of this box’s layers on', async () => {
    const manager = defaultManager();
    const { support } = await planFor(manager);
    expect(onLayers(support)).toContain('namespaces');
    await runMatrix(manager, 0);
  }, 60_000);

  it("every escape fails under Docker's namespace rules (Landlock and seccomp)", async ctx => {
    const manager = makeManager({ jailWrapper: [process.execPath, wrapperPath, KOFFI_ENTRY!] });
    const probed = (await manager.getSupport())['v8-jail'];
    // Without namespaces only Landlock is left as a filesystem layer for a non-root server
    if (!probed.supported) ctx.skip(`unsupported without namespaces here: ${probed.reason}`);
    const { support } = await planFor(manager);
    const layers = onLayers(support);
    expect(layers).not.toContain('namespaces');
    expect(layers).toContain('landlock-fs');
    // The container's filter comes first, then the jail's two
    await runMatrix(manager, 1);
  }, 60_000);

  it('filters every thread of the real host after runs on its isolates', async () => {
    const manager = defaultManager();
    const support = (await manager.getSupport())['v8-jail'];
    const toolOptions = {
      engineAccepted: formatAcceptedRecord(acceptedRecordFromSupport('v8-jail', support)),
    };
    const code =
      'await fs.writeFile("/a.txt", "x".repeat(100000)); const t = await fs.readFile("/a.txt", "utf-8"); let n = 0; for (let i = 0; i < 1e6; i++) n += i; return [t.length, n]';
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => runTool('v8-jail', manager, code, { toolOptions }))
    );
    for (const result of results) {
      expect(JSON.parse(result.content), result.content).toEqual([100000, 499999500000]);
    }

    const hostPid = manager.hostPid('v8-jail', TOOL_SCOPE)!;
    expectEveryThreadFiltered(inspectProcess(hostPid), serverFilters + 2);
    expect(fs.readFileSync(`/proc/${hostPid}/oom_score_adj`, 'utf8').trim()).toBe('1000');
  }, 60_000);
});
