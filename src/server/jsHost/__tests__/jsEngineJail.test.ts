// @vitest-environment node
/**
 * `v8-jail` end to end on this machine, through `JsEngineManager`: the
 * probe's per-layer answer, hosts verified from outside before a lease, the
 * lease's layers equal to that verdict, code and fs calls through the
 * javascript tool, stopping by pid (retire and dispose leave no process),
 * a respawn verified again (and the call failing on a layer it lost), and
 * the chain under Docker's namespace rules (`jailWrapper`). Each suite says
 * why it's skipped when this box can't run it.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acceptedRecordFromSupport,
  formatAcceptedRecord,
  type JsEngineSupport,
  type JsLayerId,
} from '../../../shared/services/tools/jsvm/jsEngine';
import { JsEngineManager, type JsEngineManagerOptions } from '../JsEngineManager';
import { UNSHARE_ARGS } from '../jail/jailPlan';
import { isJailHostEnvKey } from '../jail/jailProtocol';
import { fallbackEtcFiles, localTimeOffsets } from '../jail/pathTrace';
import { parseCgroupFile, parseProcStatus } from '../jail/procInspect';
import { jailArch } from '../jail/syscallTables';
import { processGone, waitFor } from '../jail/__tests__/_jailChain';
import {
  TOOL_SCOPE,
  buildHostBundle,
  bundleCjs,
  runTool,
  type HostBundle,
} from './_jsHostTestHelpers';

const WRAPPER_ENTRY = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'jail',
  '__tests__',
  '_dockerRulesWrapper.ts'
);

function resolveOrNull(specifier: string): string | null {
  try {
    return createRequire(import.meta.url).resolve(specifier);
  } catch {
    return null;
  }
}

const KOFFI_ENTRY = resolveOrNull('koffi');
const IVM_ENTRY = resolveOrNull('isolated-vm');

function skipReason(): string | null {
  if (process.platform !== 'linux') return `needs Linux, running on ${process.platform}`;
  if (!jailArch()) return `no syscall table for ${process.arch}`;
  if (!KOFFI_ENTRY) return 'koffi is not installed';
  if (!IVM_ENTRY) return 'isolated-vm is not installed';
  const unshare = spawnSync('unshare', [...UNSHARE_ARGS, '--', 'true'], { encoding: 'utf8' });
  if (unshare.error) return `unshare didn't run: ${unshare.error.message}`;
  if (unshare.status !== 0) return `user namespaces are unavailable: ${unshare.stderr.trim()}`;
  return null;
}

/** Landlock ABI as the launcher would see it, from a throwaway child. */
function landlockAbiHere(): number {
  const source = String.raw`
    const koffi = require(process.argv[1]);
    const libc = koffi.load('libc.so.6');
    const syscall = libc.func('long syscall(long nr, ...)');
    process.stdout.write(String(Math.max(0, Number(syscall(444, 'void *', null, 'size_t', 0, 'uint32_t', 1)))));
  `;
  const probe = spawnSync(process.execPath, ['-e', source, KOFFI_ENTRY!], { encoding: 'utf8' });
  return Number(probe.stdout) || 0;
}

/** Whether `systemd-run --user --scope` starts a scope here, as the cgroup layer would. */
function systemdRunWorks(): boolean {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '' };
  if (!process.env.XDG_RUNTIME_DIR) return false;
  env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
  if (process.env.DBUS_SESSION_BUS_ADDRESS) {
    env.DBUS_SESSION_BUS_ADDRESS = process.env.DBUS_SESSION_BUS_ADDRESS;
  }
  const run = spawnSync(
    'systemd-run',
    ['--user', '--scope', '--quiet', '--collect', '--', process.execPath, '-e', ''],
    { env, encoding: 'utf8' }
  );
  return run.status === 0;
}

const skip = skipReason();
const LANDLOCK_ABI = skip ? 0 : landlockAbiHere();
const CGROUP = skip ? false : systemdRunWorks();
const dockerSkip = skip ?? (LANDLOCK_ABI < 1 ? 'Landlock is unavailable here' : null);

function skipNote(reason: string | null): string {
  return reason ? ` (skipped: ${reason})` : '';
}

/** What this box should give a jailed host: every layer but the separate UID, which needs root. */
function expectedLayers(withNamespaces: boolean): JsLayerId[] {
  const layers: JsLayerId[] = ['isolate'];
  if (withNamespaces) layers.push('namespaces');
  if (LANDLOCK_ABI >= 1) layers.push('landlock-fs');
  if (LANDLOCK_ABI >= 4) layers.push('landlock-tcp');
  if (LANDLOCK_ABI >= 6) layers.push('landlock-signals');
  layers.push('seccomp');
  if (process.getuid?.() === 0) layers.push('separate-uid');
  if (CGROUP) layers.push('cgroup');
  return layers;
}

function onLayers(support: JsEngineSupport): JsLayerId[] {
  return support.layers.filter(layer => layer.on).map(layer => layer.id);
}

function procStatus(pid: number) {
  return parseProcStatus(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
}

const SERVER_FILTERS = skip ? 0 : (procStatus(process.pid).seccompFilters ?? 0);

// Sequential: every case probes on a manager of its own, and probes running
// side by side only cost more CPU. Each manager is disposed in afterAll; the
// leak checks watch only their own pids and scope
describe.skipIf(skip)(`v8-jail through JsEngineManager${skipNote(skip)}`, () => {
  let bundle: HostBundle;
  let wrapperPath: string;
  const managers: JsEngineManager[] = [];
  const stagingDirs: string[] = [];

  beforeAll(async () => {
    bundle = await buildHostBundle();
    wrapperPath = path.join(bundle.dir, 'docker-rules.js');
    await bundleCjs(WRAPPER_ENTRY, wrapperPath);
  }, 60_000);

  afterAll(() => {
    for (const manager of managers) manager.dispose();
    bundle?.cleanup();
    for (const dir of stagingDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  function stagingDir(): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-jail-root-')));
    stagingDirs.push(dir);
    return dir;
  }

  function makeManager(options: Partial<JsEngineManagerOptions> = {}): JsEngineManager {
    const manager = new JsEngineManager({
      hostBundlePath: bundle.hostBundlePath,
      ivmEntryPath: IVM_ENTRY,
      koffiEntryPath: KOFFI_ENTRY,
      memoryLimitMb: 64,
      respawnDelaysMs: [0],
      jail: { stagingDir: stagingDir() },
      ...options,
    });
    managers.push(manager);
    return manager;
  }

  async function acceptedOptions(manager: JsEngineManager) {
    const support = (await manager.getSupport())['v8-jail'];
    return { engineAccepted: formatAcceptedRecord(acceptedRecordFromSupport('v8-jail', support)) };
  }

  /** The live host's pids for `scope` as the manager knows them, both set. */
  function hostPids(manager: JsEngineManager, scope: string) {
    const hostPid = manager.hostPid('v8-jail', scope);
    const spawnedPid = manager.spawnedPid('v8-jail', scope);
    if (hostPid === undefined || spawnedPid === undefined) throw new Error(`no host for ${scope}`);
    return { hostPid, spawnedPid };
  }

  // One manager from the probe to a lost layer: each step needs the host or
  // the verdict the step before left, and a probe per step would cost ~0.5 CPU-s
  it('probes every layer, verifies each host it leases (a respawned one too) and runs the tool on it, retires it leaving nothing, and names a layer lost since', async () => {
    const staging = stagingDir();
    const manager = makeManager({ idleTimeoutMs: 150, jail: { stagingDir: staging } });
    const support = (await manager.getSupport())['v8-jail'];
    expect(support.supported, support.reason).toBe(true);
    expect(onLayers(support)).toEqual(expectedLayers(true));
    for (const layer of support.layers.filter(entry => !entry.on)) {
      expect(layer.reason, layer.id).toBeTruthy();
    }
    if (process.getuid?.() !== 0) {
      expect(support.layers.find(layer => layer.id === 'separate-uid')?.reason).toMatch(
        /doesn't run as root/
      );
    }
    expect(support.notes?.[0]).toBe(`Landlock ABI ${LANDLOCK_ABI}.`);
    // The startup trace ran, or said why it couldn't
    expect(support.notes?.some(note => /^(Node read|Couldn't trace)/.test(note))).toBe(true);
    const toolOptions = await acceptedOptions(manager);

    // Held through the run and the kill below, so the idle timeout can't retire the host early
    const first = await manager.acquireHost('v8-jail', TOOL_SCOPE);
    if (!first.ok) throw new Error(first.reason);
    expect(first.lease.layers, 'leased host').toEqual(expectedLayers(true));
    // What the verification read, seen again from here
    const { hostPid, spawnedPid } = hostPids(manager, TOOL_SCOPE);
    expect(hostPid).not.toBe(spawnedPid);
    const status = procStatus(hostPid);
    expect(status.nspid.at(-1)).toBe(1);
    expect(status.capEff).toBe(0n);
    expect(status.capBnd).toBe(0n);
    expect(status.seccompFilters).toBe(SERVER_FILTERS + 2);
    const environ = fs.readFileSync(`/proc/${hostPid}/environ`, 'utf8').split('\0').filter(Boolean);
    expect(environ.map(entry => entry.split('=')[0]).every(isJailHostEnvKey)).toBe(true);

    // Code and fs calls through the javascript tool, on that host
    const ran = await runTool(
      'v8-jail',
      manager,
      'const text = await fs.readFile("/in.txt", "utf-8"); await fs.writeFile("/out.txt", text.toUpperCase()); return [1 + 1, await fs.readFile("/out.txt", "utf-8"), typeof process]',
      { seed: { '/in.txt': 'hello jail' }, toolOptions }
    );
    expect(ran.isError, ran.content).toBeFalsy();
    expect(JSON.parse(ran.content)).toEqual([2, 'HELLO JAIL', 'undefined']);
    expect(manager.hostPid('v8-jail', TOOL_SCOPE), 'ran on the leased host').toBe(hostPid);

    // Killed: respawned and verified again, a new host with the same layers
    process.kill(hostPid, 'SIGKILL');
    await waitFor(
      () => manager.hostPid('v8-jail', TOOL_SCOPE) === undefined,
      5000,
      'slot empty after SIGKILL'
    );
    const again = await manager.acquireHost('v8-jail', TOOL_SCOPE);
    if (!again.ok) throw new Error(again.reason);
    first.lease.release();
    const respawned = hostPids(manager, TOOL_SCOPE);
    expect(respawned.hostPid).not.toBe(hostPid);
    expect(again.lease.layers, 'respawned host').toEqual(expectedLayers(true));

    // Retired once idle: nothing of its chain is left
    const respawnedPids = [respawned.hostPid, respawned.spawnedPid];
    const cgroupPath = parseCgroupFile(
      fs.readFileSync(`/proc/${respawned.hostPid}/cgroup`, 'utf8')
    )!;
    // A scope named for this spawn, so stopping the host can kill all of it
    if (CGROUP) expect(path.posix.basename(cgroupPath)).toMatch(/^gremlinofa-jail-[\w-]+\.scope$/);
    again.lease.release();
    await waitFor(() => respawnedPids.every(processGone), 5000, 'retired chain gone');
    expect(manager.hostPid('v8-jail', TOOL_SCOPE), 'retired').toBeUndefined();
    // systemd-run's --collect drops the scope once its processes are gone
    if (CGROUP) {
      await waitFor(
        () => !fs.existsSync(path.join('/sys/fs/cgroup', cgroupPath)),
        5000,
        'retired scope collected'
      );
    }

    // The namespace layer can't be applied any more: the strict launcher
    // refuses, the manager probes again and spawns without it
    fs.rmSync(staging, { recursive: true });
    const lost = await runTool('v8-jail', manager, 'return 1', { toolOptions });
    expect(lost.isError).toBe(true);
    expect(lost.content).toContain(
      `Missing now: Namespaces (The staging dir for the namespace root (JS_JAIL_ROOT, ${staging}) doesn't exist)`
    );
    const reprobed = (await manager.getSupport())['v8-jail'];
    expect(reprobed.supported).toBe(true);
    expect(onLayers(reprobed)).toEqual(expectedLayers(false));
  }, 60_000);

  it('leases a host before any probe, falls back to the usual /etc files without the tracer, still runs, and dispose leaves no process behind', async () => {
    const tracerPath = path.join(bundle.dir, 'no-tracer.js');
    const manager = makeManager({ tracerPath });
    // A tool call can reach the manager before anything asked for support:
    // the spawn has to run the probe itself
    const early = await manager.acquireHost('v8-jail', TOOL_SCOPE);
    if (!early.ok) throw new Error(early.reason);
    expect(early.lease.layers, 'leased before any probe').toEqual(expectedLayers(true));
    const earlyHostPid = hostPids(manager, TOOL_SCOPE).hostPid;
    early.lease.release();
    const support = (await manager.getSupport())['v8-jail'];
    expect(support.supported, support.reason).toBe(true);
    expect(support.notes).toContain(
      `Couldn't trace what Node reads at startup (the tracer ${tracerPath} is missing), so the jail reads /usr, /lib and the usual /etc files.`
    );
    const plan = await manager.jailSpawnPlan();
    for (const file of fallbackEtcFiles(jailArch()!))
      expect(plan?.config.readFiles).toContain(file);
    const result = await runTool('v8-jail', manager, 'return 1 + 1', {
      toolOptions: await acceptedOptions(manager),
    });
    expect(result.content).toBe('2');

    // Disposed with that host still up: its whole chain goes
    const { hostPid, spawnedPid } = hostPids(manager, TOOL_SCOPE);
    expect(hostPid, 'ran on the host leased before the probe').toBe(earlyHostPid);
    expect(hostPid, 'a chain of two').not.toBe(spawnedPid);
    manager.dispose();
    await waitFor(() => [hostPid, spawnedPid].every(processGone), 5000, 'disposed chain gone');
  }, 60_000);

  it("finds a host whose local time isn't the server's, and blames its file view", async () => {
    // Any zone whose offsets differ from the server's: QuickJS follows the server's
    const timeZone = localTimeOffsets() === '-540,-540' ? 'UTC' : 'Asia/Tokyo';
    const manager = makeManager({ timeZone });
    const support = (await manager.getSupport())['v8-jail'];
    expect(support.supported).toBe(false);
    const hostOffsets = timeZone === 'UTC' ? '0,0' : '-540,-540';
    expect(support.reason).toBe(
      `The engine host didn't start inside the sandbox's file view: Local time in the sandbox (UTC offsets ${hostOffsets}) differs from the server's (${localTimeOffsets()}).`
    );
  }, 60_000);

  describe.skipIf(dockerSkip !== null)(
    `under Docker's namespace rules${skipNote(dockerSkip)}`,
    () => {
      it('turns namespaces off with the EPERM reason and runs on Landlock and seccomp', async () => {
        const manager = makeManager({ jailWrapper: [process.execPath, wrapperPath, KOFFI_ENTRY!] });
        const support = (await manager.getSupport())['v8-jail'];
        expect(support.supported, support.reason).toBe(true);
        expect(onLayers(support)).toEqual(expectedLayers(false));
        const namespaces = support.layers.find(layer => layer.id === 'namespaces');
        expect(namespaces?.reason).toBe(
          'User namespaces are blocked here (unshare: unshare failed: Operation not permitted).'
        );
        // The chain calls unshare(2) and then forks plainly, so Docker's clone rule isn't in the way.
        const fix = namespaces?.fix?.join(' ') ?? '';
        expect(fix).toMatch(/unshare, mount, umount2, pivot_root and sethostname/);
        expect(fix).not.toMatch(/\bclone\b/i);

        const result = await runTool('v8-jail', manager, 'return 1 + 1', {
          toolOptions: await acceptedOptions(manager),
        });
        expect(result.content).toBe('2');
        const hostPid = manager.hostPid('v8-jail', TOOL_SCOPE);
        expect(hostPid).toBeGreaterThan(0);
        // Without unshare the spawned process became the host
        expect(manager.spawnedPid('v8-jail', TOOL_SCOPE)).toBe(hostPid);
        // The container's rules, then the jail's two
        expect(procStatus(hostPid!).seccompFilters).toBe(SERVER_FILTERS + 3);
      }, 60_000);
    }
  );
});
