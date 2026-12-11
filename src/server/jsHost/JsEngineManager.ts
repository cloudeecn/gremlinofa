/**
 * The server's `JsEngineRuntime`: long-lived engine hosts per V8 mode and
 * per scope, spawned on first use. `v8-isolate` runs code in `isolated-vm`
 * isolates, `v8-unsandboxed` in `node:vm` contexts on worker threads, and
 * `v8-jail` runs either of those in an OS sandbox (`jail/`).
 *
 * A scope is a project, namespace and fs options (`jsRunScope`). Runs of one
 * scope share a host; runs of different scopes never do, so a host that is
 * broken into sees only its own scope's code, files and results. Idle hosts
 * are retired after a while, and beyond a few idle ones the least recently
 * used goes first.
 *
 * A host that crashes fails its in-flight runs and is respawned on the next
 * call after a backoff. Three spawn failures in a row mark the mode
 * unsupported with the last error, until a re-check.
 *
 * `v8-jail`: a jailed host takes no lease until the server verified it from
 * outside (`checkSpawnedJail`), and a lease's layers are the verified ones.
 * Spawns enable exactly the layers the probe verified, and read the files
 * its startup trace added; the launcher refuses to start when a layer can't
 * be applied, and the manager then probes once more and spawns with the
 * layers that are left, so the javascript tool's per-call check names what
 * went missing.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  JsEngineHostLease,
  JsEngineRuntime,
  JsEngineSupport,
  JsEngineSupportMap,
  JsHostAccess,
  JsLayerId,
  JsRunRequest,
  JsRunResult,
  V8EngineMode,
} from '../../shared/services/tools/jsvm/jsEngine';
import {
  ISOLATED_VM_MISSING,
  MIN_ISOLATE_NODE_MAJOR,
  classifyHostFailure,
  hostBundleMissing,
  isIsolatedVmLoadFailure,
  nodeMajor,
  nodeTooOld,
  ptraceScopeNote,
  unsupported,
  type UnsupportedReason,
} from './engineSupport';
import {
  HostProcess,
  HostReadyTimeout,
  RUN_DEADLINE_GRACE_MS,
  errorResult,
  serverTimeZone,
  stderrSummary,
  type HostSpawnOptions,
} from './hostProcess';
import { leafCgroup, scopeCgroup, type HostCgroup } from './jail/cgroupKill';
import {
  DEFAULT_CGROUP_ROOT,
  SCOPE_UNIT_PREFIX,
  createLeaf,
  jailCgroupLimits,
  moveIntoLeaf,
  removeLeaf,
  withScopeUnit,
  type CgroupLeaf,
  type CgroupLimits,
} from './jail/cgroupLayer';
import {
  buildJailSpawnPlan,
  checkSpawnedJail,
  findJailedHostPid,
  forkedBeforeLeafMove,
  readableSetProblem,
  type JailCheck,
  type JailLayerChoice,
  type JailSpawnPlan,
} from './jail/jailPlan';
import {
  jailPrecondition,
  probeJail,
  type JailProbeContext,
  type JailProbeResult,
  type JailProbeRun,
  type JailSettings,
  type JailTraceInput,
} from './jail/jailProbe';
import type { JailLauncherReport } from './jail/jailProtocol';
import type { JailVerification } from './jail/jailVerify';
import {
  JAIL_TRACE_CONFIG_ENV,
  TIME_ZONE_PROBE_CODE,
  localTimeOffsets,
  parseJailTraceOutput,
  traceTarget,
  type JailTraceResult,
} from './jail/pathTrace';
import { DEFAULT_PROC_ROOT } from './jail/procInspect';
import {
  DEFAULT_JS_MEMORY_LIMIT_MB,
  DEFAULT_MAX_FS_ARG_BYTES,
  DEFAULT_WATCHDOG_GRACE_MS,
  MAX_CONSOLE_ENTRIES,
  type HostReadyMessage,
  type JsHostBackend,
} from './protocol';

export interface JsEngineManagerOptions {
  /** Absolute path of the engine host bundle (`dist/server/jshost/host.js`) */
  hostBundlePath: string;
  /** Absolute path of `isolated-vm`'s entry file; null when it isn't installed */
  ivmEntryPath: string | null;
  /** Absolute path of `koffi`'s entry file; null or unset when it isn't installed (no `v8-jail`) */
  koffiEntryPath?: string | null;
  /** The jail launcher; defaults to `launcher.js` next to the host bundle */
  launcherPath?: string;
  /** The jail's startup tracer; defaults to `tracer.js` next to the host bundle */
  tracerPath?: string;
  /** `v8-jail` settings from the server config; see `JailSettings` for the defaults */
  jail?: Partial<JailSettings>;
  /**
   * Test seam: argv put in front of the whole jail chain, which must exec
   * what follows in place (tests run the chain under Docker's namespace rules)
   */
  jailWrapper?: string[];
  /** Heap limit per run (isolate `memoryLimit`, worker `resourceLimits`) */
  memoryLimitMb?: number;
  /** Budget for the main code and for each library. Tests shorten it */
  timeoutMs?: number;
  /** How long a host may take to report ready */
  readyTimeoutMs?: number;
  /** Waits before respawns, indexed by consecutive failures; the last repeats */
  respawnDelaysMs?: readonly number[];
  /** Largest fs call a host may send, in bytes as stored */
  maxFsArgBytes?: number;
  /**
   * Console lines one run keeps, main code and libraries together; past it
   * each phase's output ends in a marker line naming the cap. A positive
   * integer. Tests lower it
   */
  maxConsoleEntries?: number;
  /**
   * How far past a budget a host lets a run go before it stops the engine
   * itself, for time the engine's own timeout doesn't count (a guest
   * blocked in console calls). In v8-unsandboxed it is also how long a
   * worker gets past a script's `vm` timeout to answer before it is
   * stopped: a library that misses it ends the run instead of only logging
   * its timeout. Whole ms, under the server's own 15 s backstop on a run.
   * Tests shorten it
   */
  watchdogGraceMs?: number;
  /** How long a host with no run in flight stays up */
  idleTimeoutMs?: number;
  /** Idle hosts kept up across all modes; past it the least recently used is retired */
  maxIdleHosts?: number;
  /** `TZ` the hosts run in; defaults to the server's own zone */
  timeZone?: string;
  /** Node version the checks assume; defaults to the running one */
  nodeVersion?: string;
}

type ResolvedOptions = Required<
  Omit<
    JsEngineManagerOptions,
    'ivmEntryPath' | 'koffiEntryPath' | 'jail' | 'jailWrapper' | 'launcherPath' | 'tracerPath'
  >
> & {
  ivmEntryPath: string | null;
  koffiEntryPath: string | null;
  launcherPath: string;
  tracerPath: string;
  jail: JailSettings;
  jailWrapper: string[];
};

const BACKENDS: Record<Exclude<V8EngineMode, 'v8-jail'>, JsHostBackend> = {
  'v8-isolate': 'isolate',
  'v8-unsandboxed': 'vm',
};

const MAX_SPAWN_FAILURES = 3;
/** Spawns of one start that may find unshare forked before the leaf move (it happens about 1 in 40) */
const MAX_LEAF_MOVE_TRIES = 3;
const SHUT_DOWN: UnsupportedReason = { reason: 'The JavaScript engines were shut down', fix: [] };
const PROBE_TIMEOUT_MS = 15_000;
const PROBE_RUN_TIMED_OUT = 'the probe run timed out';
/** The tracer's own margin past the traced node's deadline: its startup, `koffi`, the report */
const TRACER_MARGIN_MS = 10_000;
const TRACER_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

const DEFAULT_JAIL_SETTINGS: JailSettings = {
  stagingDir: null,
  memoryMb: 768,
  cpus: 2,
  uid: 65534,
  gid: 65534,
  secretPaths: [],
};

/** Per mode: spawn failures count against the mode, whichever scope hit them. */
interface ModeState {
  spawnFailures: number;
  /** Set after MAX_SPAWN_FAILURES; cleared by a re-check */
  failed: UnsupportedReason | null;
}

/** One scope's host of one mode. */
interface HostSlot {
  key: string;
  mode: V8EngineMode;
  host: HostProcess | null;
  starting: Promise<HostProcess> | null;
  crashes: number;
  notBefore: number;
  /** Leases out, plus runs in flight */
  leases: number;
  lastUsed: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

/** The probe answers: per mode, and for the jail what spawns enable. */
interface ProbedModes {
  'v8-jail': JailProbeResult;
  'v8-isolate': JsEngineSupport;
  'v8-unsandboxed': JsEngineSupport;
}

/** A started host and the layers verified on it. */
interface StartedHost {
  host: HostProcess;
  layers: JsLayerId[];
}

class ModeUnavailableError extends Error {
  readonly unavailable: UnsupportedReason;
  constructor(unavailable: UnsupportedReason) {
    super(unavailable.reason);
    this.unavailable = unavailable;
  }
}

/** A jailed host that didn't start, with the launcher's report when there was one. */
class JailStartError extends Error {
  readonly report: JailLauncherReport | null;
  /**
   * An enabled layer couldn't be applied: the launcher refused, the chain
   * before it failed, or the host couldn't load `isolated-vm`
   */
  readonly layerFailed: boolean;
  /** The delegated cgroup leaf couldn't be made; nothing was spawned */
  readonly cgroupFailed: boolean;
  /** The chain's stderr, whole: the message keeps only its last line */
  readonly output: string;
  /**
   * The host neither said ready nor exited in time, or it couldn't be
   * checked: no sign of a layer or a file it lacked
   */
  readonly stalled: boolean;
  constructor(
    message: string,
    report: JailLauncherReport | null,
    layerFailed: boolean,
    options: { cgroupFailed?: boolean; output?: string; stalled?: boolean } = {}
  ) {
    super(message);
    this.report = report;
    this.layerFailed = layerFailed;
    this.cgroupFailed = options.cgroupFailed ?? false;
    this.output = options.output ?? '';
    this.stalled = options.stalled ?? false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A host reads these back from its environment, and the server bounds the
 * console lines of its results by the same cap, so a value the two would
 * read differently is refused here. The grace also has to end before the
 * server's backstop on a run gives up on the host.
 */
function checkHostLimits({
  maxConsoleEntries,
  watchdogGraceMs,
}: Pick<ResolvedOptions, 'maxConsoleEntries' | 'watchdogGraceMs'>): void {
  if (!Number.isSafeInteger(maxConsoleEntries) || maxConsoleEntries < 1) {
    throw new RangeError(`maxConsoleEntries must be a positive integer, not ${maxConsoleEntries}`);
  }
  if (
    !Number.isSafeInteger(watchdogGraceMs) ||
    watchdogGraceMs < 1 ||
    watchdogGraceMs >= RUN_DEADLINE_GRACE_MS
  ) {
    throw new RangeError(
      `watchdogGraceMs must be a whole number of ms from 1 to ${RUN_DEADLINE_GRACE_MS - 1}, not ${watchdogGraceMs}`
    );
  }
}

export class JsEngineManager implements JsEngineRuntime {
  private readonly options: ResolvedOptions;
  private readonly jailLimits: CgroupLimits;
  private readonly modes: Record<V8EngineMode, ModeState>;
  private readonly slots = new Map<string, HostSlot>();
  /** Layers verified on each live host, as its leases report them */
  private readonly hostLayers = new WeakMap<HostProcess, JsLayerId[]>();
  private probe: Promise<ProbedModes> | null = null;
  /** A re-probe of the jail after a failed spawn, shared by every slot that hit one */
  private jailReprobe: Promise<void> | null = null;
  private readonly probeHosts = new Set<HostProcess>();
  /** Stops a startup trace still running when the manager is disposed */
  private readonly disposal = new AbortController();
  private disposed = false;

  constructor(options: JsEngineManagerOptions) {
    this.options = {
      hostBundlePath: options.hostBundlePath,
      ivmEntryPath: options.ivmEntryPath,
      koffiEntryPath: options.koffiEntryPath ?? null,
      launcherPath:
        options.launcherPath ?? path.join(path.dirname(options.hostBundlePath), 'launcher.js'),
      tracerPath:
        options.tracerPath ?? path.join(path.dirname(options.hostBundlePath), 'tracer.js'),
      jail: { ...DEFAULT_JAIL_SETTINGS, ...options.jail },
      jailWrapper: options.jailWrapper ?? [],
      memoryLimitMb: options.memoryLimitMb ?? DEFAULT_JS_MEMORY_LIMIT_MB,
      timeoutMs: options.timeoutMs ?? 300_000,
      readyTimeoutMs: options.readyTimeoutMs ?? 10_000,
      respawnDelaysMs: options.respawnDelaysMs ?? [250, 1000, 5000],
      maxFsArgBytes: options.maxFsArgBytes ?? DEFAULT_MAX_FS_ARG_BYTES,
      maxConsoleEntries: options.maxConsoleEntries ?? MAX_CONSOLE_ENTRIES,
      watchdogGraceMs: options.watchdogGraceMs ?? DEFAULT_WATCHDOG_GRACE_MS,
      idleTimeoutMs: options.idleTimeoutMs ?? 5 * 60_000,
      maxIdleHosts: options.maxIdleHosts ?? 4,
      timeZone: options.timeZone ?? serverTimeZone(),
      nodeVersion: options.nodeVersion ?? process.versions.node,
    };
    checkHostLimits(this.options);
    this.jailLimits = jailCgroupLimits({
      jsJailMemoryMb: this.options.jail.memoryMb,
      jsJailCpus: this.options.jail.cpus,
    });
    this.modes = {
      'v8-jail': { spawnFailures: 0, failed: null },
      'v8-isolate': { spawnFailures: 0, failed: null },
      'v8-unsandboxed': { spawnFailures: 0, failed: null },
    };
  }

  async getSupport(recheck = false): Promise<JsEngineSupportMap> {
    if (recheck) {
      for (const state of Object.values(this.modes)) {
        state.failed = null;
        state.spawnFailures = 0;
      }
    }
    if (recheck || !this.probe) this.probe = this.probeAll();
    const probed = await this.probe;
    const answer = (mode: V8EngineMode): JsEngineSupport => {
      const failed = this.modes[mode].failed;
      if (failed) return unsupported(failed);
      return mode === 'v8-jail' ? probed['v8-jail'].support : probed[mode];
    };
    return {
      'v8-jail': answer('v8-jail'),
      'v8-isolate': answer('v8-isolate'),
      'v8-unsandboxed': answer('v8-unsandboxed'),
    };
  }

  async acquireHost(mode: V8EngineMode, scope: string): Promise<JsHostAccess> {
    const slot = this.slotFor(mode, scope);
    slot.leases++;
    this.markBusy(slot);
    let host: HostProcess;
    try {
      host = await this.ensureHost(slot);
    } catch (error) {
      this.releaseLease(slot);
      const unavailable = this.unavailableReason(mode, error);
      return { ok: false, reason: unavailable.reason, fix: unavailable.fix };
    }
    let released = false;
    const lease: JsEngineHostLease = {
      layers: [...(this.hostLayers.get(host) ?? [])],
      run: req => this.runOn(slot, host, req),
      release: () => {
        if (released) return;
        released = true;
        this.releaseLease(slot);
      },
    };
    return { ok: true, lease };
  }

  /** Pid of the live engine host of `mode` for `scope`, as the server sees it (diagnostics and tests). */
  hostPid(mode: V8EngineMode, scope: string): number | undefined {
    const host = this.slots.get(slotKey(mode, scope))?.host;
    return host?.alive ? host.pid : undefined;
  }

  /** Pid of the process spawned for that host: a jail chain's first process, else the host itself. */
  spawnedPid(mode: V8EngineMode, scope: string): number | undefined {
    const host = this.slots.get(slotKey(mode, scope))?.host;
    return host?.alive ? host.spawnedPid : undefined;
  }

  /**
   * The plan a `v8-jail` spawn would use now: the probe's verified layers
   * with this manager's settings. Null when the jail is unsupported. For
   * diagnostics, and for the escape tests, which run their fixture through
   * the exact chain and config the server builds.
   */
  async jailSpawnPlan(): Promise<JailSpawnPlan | null> {
    const jail = (await this.probed())['v8-jail'];
    if (!jail.choice || !jail.context) return null;
    return this.jailPlan(jail.context, jail.choice, false);
  }

  dispose(): void {
    this.disposed = true;
    this.disposal.abort();
    for (const slot of this.slots.values()) {
      if (slot.idleTimer !== null) clearTimeout(slot.idleTimer);
      slot.host?.kill();
      slot.host = null;
    }
    this.slots.clear();
    for (const host of this.probeHosts) host.kill();
    this.probeHosts.clear();
  }

  private slotFor(mode: V8EngineMode, scope: string): HostSlot {
    const key = slotKey(mode, scope);
    let slot = this.slots.get(key);
    if (!slot) {
      slot = {
        key,
        mode,
        host: null,
        starting: null,
        crashes: 0,
        notBefore: 0,
        leases: 0,
        lastUsed: Date.now(),
        idleTimer: null,
      };
      this.slots.set(key, slot);
    }
    return slot;
  }

  /**
   * Run on exactly `host`, the one whose layers the lease reported. A host
   * that died since answers with an error; nothing is respawned here.
   */
  private async runOn(slot: HostSlot, host: HostProcess, req: JsRunRequest): Promise<JsRunResult> {
    if (req.signal?.aborted) return errorResult('Execution aborted');
    slot.leases++;
    this.markBusy(slot);
    try {
      const result = await host.run(
        {
          code: req.code,
          filename: req.filename,
          libs: req.libs,
          fs: req.fs,
          signal: req.signal,
          timeoutMs: this.options.timeoutMs,
        },
        this.options.memoryLimitMb
      );
      if (host.alive) slot.crashes = 0;
      return result;
    } finally {
      this.releaseLease(slot);
    }
  }

  private markBusy(slot: HostSlot): void {
    slot.lastUsed = Date.now();
    if (slot.idleTimer !== null) clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }

  /**
   * One lease or run fewer. With none left the slot goes idle: retired after
   * the idle timeout (a slot without a host only kept its crash backoff), or
   * sooner when too many hosts are idle.
   */
  private releaseLease(slot: HostSlot): void {
    slot.leases = Math.max(0, slot.leases - 1);
    slot.lastUsed = Date.now();
    if (slot.leases > 0 || this.disposed) return;
    this.armIdleTimer(slot);
    this.trimIdleHosts();
  }

  private armIdleTimer(slot: HostSlot): void {
    if (slot.idleTimer !== null) clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => this.retire(slot), this.options.idleTimeoutMs);
    slot.idleTimer.unref?.();
  }

  /** A live host nobody holds or is starting. */
  private isIdle(slot: HostSlot): boolean {
    return slot.leases === 0 && slot.starting === null && slot.host !== null;
  }

  /** Keep at most `maxIdleHosts` idle hosts, retiring the least recently used. */
  private trimIdleHosts(): void {
    const idle = [...this.slots.values()].filter(slot => this.isIdle(slot));
    if (idle.length <= this.options.maxIdleHosts) return;
    idle.sort((a, b) => a.lastUsed - b.lastUsed);
    for (const slot of idle.slice(0, idle.length - this.options.maxIdleHosts)) this.retire(slot);
  }

  private retire(slot: HostSlot): void {
    if (slot.leases > 0 || slot.starting !== null) return;
    if (slot.idleTimer !== null) clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
    const host = slot.host;
    // Detached first, so its exit isn't counted as a crash
    slot.host = null;
    if (this.slots.get(slot.key) === slot) this.slots.delete(slot.key);
    if (host) {
      console.debug('[JsEngineManager]', slot.mode, 'retiring an idle host, pid', host.pid);
      host.kill();
    }
  }

  private spawnOptions(backend: JsHostBackend, label: string): HostSpawnOptions {
    return {
      backend,
      hostBundlePath: this.options.hostBundlePath,
      ivmEntryPath: this.options.ivmEntryPath,
      memoryLimitMb: this.options.memoryLimitMb,
      label,
      readyTimeoutMs: this.options.readyTimeoutMs,
      maxFsArgBytes: this.options.maxFsArgBytes,
      maxConsoleEntries: this.options.maxConsoleEntries,
      watchdogGraceMs: this.options.watchdogGraceMs,
      timeZone: this.options.timeZone,
    };
  }

  /** Why a mode can't run here before anything is spawned, or null. */
  private precondition(mode: V8EngineMode): UnsupportedReason | null {
    if (mode === 'v8-isolate') {
      if (nodeMajor(this.options.nodeVersion) < MIN_ISOLATE_NODE_MAJOR) {
        return nodeTooOld(this.options.nodeVersion);
      }
      if (!this.options.ivmEntryPath) return ISOLATED_VM_MISSING;
    }
    if (!fs.existsSync(this.options.hostBundlePath)) {
      return hostBundleMissing(this.options.hostBundlePath);
    }
    if (mode === 'v8-jail') return jailPrecondition(this.options);
    return null;
  }

  private unavailableReason(mode: V8EngineMode, error: unknown): UnsupportedReason {
    if (error instanceof ModeUnavailableError) return error.unavailable;
    return classifyHostFailure(mode, errorText(error));
  }

  private respawnDelay(failures: number): number {
    const delays = this.options.respawnDelaysMs;
    if (failures <= 0 || delays.length === 0) return 0;
    return delays[Math.min(failures, delays.length) - 1];
  }

  private ensureHost(slot: HostSlot): Promise<HostProcess> {
    if (this.disposed) return Promise.reject(new ModeUnavailableError(SHUT_DOWN));
    if (slot.host?.alive && slot.host.info) return Promise.resolve(slot.host);
    const blocked = this.modes[slot.mode].failed ?? this.precondition(slot.mode);
    if (blocked) return Promise.reject(new ModeUnavailableError(blocked));
    if (!slot.starting) {
      slot.starting = this.startHost(slot).finally(() => {
        slot.starting = null;
      });
    }
    return slot.starting;
  }

  private async startHost(slot: HostSlot): Promise<HostProcess> {
    const state = this.modes[slot.mode];
    let reprobed = false;
    for (;;) {
      const wait = slot.notBefore - Date.now();
      if (wait > 0) await delay(wait);
      if (this.disposed) throw new ModeUnavailableError(SHUT_DOWN);
      if (state.failed) throw new ModeUnavailableError(state.failed);

      let started: StartedHost;
      try {
        started =
          slot.mode === 'v8-jail'
            ? await this.startJailedHost()
            : await this.startPlainHost(slot.mode);
      } catch (error) {
        if (this.disposed || error instanceof ModeUnavailableError) throw error;
        // A layer the probe verified can't be applied any more: probe once
        // more, then spawn with what's left
        if (!reprobed && error instanceof JailStartError && error.layerFailed) {
          reprobed = true;
          console.debug(
            '[JsEngineManager] v8-jail spawn lost a layer, probing again:',
            error.message
          );
          await this.reprobeJail();
          continue;
        }
        const message = errorText(error);
        state.spawnFailures++;
        console.debug('[JsEngineManager]', slot.mode, 'host failed to start:', message);
        if (state.spawnFailures >= MAX_SPAWN_FAILURES) {
          state.failed = classifyHostFailure(slot.mode, message);
          throw new ModeUnavailableError(state.failed);
        }
        slot.notBefore = Date.now() + this.respawnDelay(state.spawnFailures);
        continue;
      }

      const { host, layers } = started;
      if (this.disposed) {
        host.kill();
        throw new ModeUnavailableError(SHUT_DOWN);
      }
      console.debug('[JsEngineManager]', slot.mode, 'host ready, pid', host.pid, 'layers', layers);
      this.hostLayers.set(host, layers);
      slot.host = host;
      state.spawnFailures = 0;
      host.onExit(reason => this.onHostExit(slot, host, reason));
      return host;
    }
  }

  private async startPlainHost(mode: Exclude<V8EngineMode, 'v8-jail'>): Promise<StartedHost> {
    const host = new HostProcess(this.spawnOptions(BACKENDS[mode], mode), this.options.nodeVersion);
    try {
      const ready = await host.ready;
      return { host, layers: mode === 'v8-isolate' && ready.isolate ? ['isolate'] : [] };
    } catch (error) {
      host.kill();
      throw error;
    }
  }

  /**
   * A jailed host with the layers the probe verified, checked from outside
   * before anything runs on it. A verification that finds a fatal problem
   * fails the start; one that finds a layer off records why, so the
   * per-call check can say it.
   */
  private async startJailedHost(): Promise<StartedHost> {
    const jail = (await this.probed())['v8-jail'];
    if (!jail.choice || !jail.context) {
      throw new ModeUnavailableError({
        reason: jail.support.reason ?? 'The sandbox is unavailable',
        fix: jail.support.fix ?? [],
      });
    }
    const plan = this.jailPlan(jail.context, jail.choice, false);
    const { host, check } = await this.launchJailed(plan, 'v8-jail', this.options.readyTimeoutMs);
    if (check.verification.fatal) {
      host.kill();
      throw new Error(`the jailed host failed verification: ${check.verification.fatal}`);
    }
    this.recordVerification(check.verification);
    return { host, layers: check.verification.on };
  }

  private jailPlan(
    context: JailProbeContext,
    choice: JailLayerChoice,
    probe: boolean
  ): JailSpawnPlan {
    const plan = buildJailSpawnPlan({
      install: context.install,
      choice,
      arch: context.arch,
      probe,
      host: {
        memoryLimitMb: this.options.memoryLimitMb,
        maxFsArgBytes: this.options.maxFsArgBytes,
        maxConsoleEntries: this.options.maxConsoleEntries,
        watchdogGraceMs: this.options.watchdogGraceMs,
        timeZone: this.options.timeZone,
      },
      nodeVersion: this.options.nodeVersion,
      unsharePath: context.unsharePath,
      wrapper: this.options.jailWrapper,
      extraFiles: context.extraFiles,
    });
    // The probe refused such a set already; this guards every spawn
    const problem = readableSetProblem(plan.config, this.options.jail.secretPaths);
    if (problem) {
      throw new ModeUnavailableError({
        reason: `The sandbox would expose too much: ${problem}.`,
        fix: [],
      });
    }
    return plan;
  }

  /**
   * Spawns the chain, moves the host into its delegated leaf, and verifies
   * it once it's ready. The leaf goes when the chain exits. Throws a
   * `JailStartError` when the host doesn't come up or can't be checked.
   */
  private async launchJailed(
    plan: JailSpawnPlan,
    label: string,
    readyTimeoutMs: number,
    probeHost = false
  ): Promise<{ host: HostProcess; check: JailCheck }> {
    const { choice } = plan;
    const namespaces = choice.namespaces !== null;
    let spawned = this.spawnJailChain(plan, label, readyTimeoutMs, probeHost);
    for (let tries = 1; this.forkedOutsideLeaf(spawned, namespaces); tries++) {
      spawned.host.kill();
      if (tries >= MAX_LEAF_MOVE_TRIES) {
        throw new JailStartError(
          `unshare forked the host before it could be moved into its cgroup leaf, ${tries} times in a row`,
          null,
          false
        );
      }
      console.debug('[JsEngineManager] the host started outside its cgroup leaf; spawning again');
      spawned = this.spawnJailChain(plan, label, readyTimeoutMs, probeHost);
    }
    const { host, leaf } = spawned;

    let ready: HostReadyMessage;
    try {
      ready = await host.ready;
    } catch (error) {
      host.kill();
      const report = host.jailReport;
      const message = errorText(error);
      const chainFailed =
        report === null && (namespaces || choice.cgroup !== null || choice.identity !== null);
      const isolateLost = report !== null && !report.fatal && isIsolatedVmLoadFailure(message);
      throw new JailStartError(
        message,
        report,
        Boolean(report?.fatal) || chainFailed || isolateLost,
        { output: host.stderrOutput, stalled: error instanceof HostReadyTimeout }
      );
    }
    try {
      const check = checkSpawnedJail(
        { spawnedPid: host.spawnedPid!, report: host.jailReport!, ready },
        plan,
        {
          limits: this.jailLimits,
          leaf,
          cgroupRoot: this.options.jail.cgroupRoot ?? DEFAULT_CGROUP_ROOT,
          procRoot: this.options.jail.procRoot,
        }
      );
      host.adoptHostPid(check.hostPid);
      return { host, check };
    } catch (error) {
      host.kill();
      throw new JailStartError(
        `the jailed host can't be checked: ${errorText(error)}`,
        host.jailReport,
        false,
        { stalled: true }
      );
    }
  }

  /**
   * One spawn of the chain in a cgroup of its own, killed whole when the
   * host stops: a delegated leaf, with the spawned process moved into it
   * right away (children inherit it from then on, and cgroup v2 moves no
   * memory charges later) and the leaf removed once empty, or a
   * `systemd-run` scope named for this spawn.
   */
  private spawnJailChain(
    plan: JailSpawnPlan,
    label: string,
    readyTimeoutMs: number,
    probeHost: boolean
  ): { host: HostProcess; leaf: CgroupLeaf | null } {
    const { choice } = plan;
    const namespaces = choice.namespaces !== null;
    const procRoot = this.options.jail.procRoot;
    const cgroupOptions = { cgroupRoot: this.options.jail.cgroupRoot, procRoot };
    let leaf: CgroupLeaf | null = null;
    let argv = plan.chain.argv;
    let cgroup: HostCgroup | undefined;
    if (choice.cgroup?.kind === 'delegated') {
      try {
        leaf = createLeaf(choice.cgroup, randomUUID(), this.jailLimits);
      } catch (error) {
        throw new JailStartError(
          `The host's cgroup leaf can't be made: ${errorText(error)}`,
          null,
          true,
          { cgroupFailed: true }
        );
      }
      cgroup = leafCgroup(choice.cgroup, leaf, cgroupOptions);
    } else if (choice.cgroup?.kind === 'systemd-run') {
      const unit = `${SCOPE_UNIT_PREFIX}${randomUUID()}.scope`;
      argv = withScopeUnit(argv, choice.cgroup, unit);
      cgroup = scopeCgroup(choice.cgroup, unit, cgroupOptions);
    }
    const host = new HostProcess(
      {
        ...this.spawnOptions(choice.backend, label),
        readyTimeoutMs,
        chain: {
          ...plan.chain,
          argv,
          findHostPid: spawnedPid => findJailedHostPid(spawnedPid, namespaces, procRoot),
          cgroup,
        },
      },
      this.options.nodeVersion
    );
    if (probeHost) {
      this.probeHosts.add(host);
      host.onExit(() => this.probeHosts.delete(host));
    }
    if (leaf && cgroup) {
      const createdLeaf = leaf;
      const leafCgroupHandle = cgroup;
      host.onExit(() => {
        // HostProcess started this kill already (kill() or the exit): the
        // same promise, and the leaf can go once it's done
        leafCgroupHandle
          .kill()
          .then(() => removeLeaf(createdLeaf))
          .then(
            removed => {
              if (!removed)
                console.debug('[JsEngineManager] cgroup leaf still busy:', createdLeaf.dir);
            },
            error => console.debug('[JsEngineManager] cgroup leaf not removed:', errorText(error))
          );
      });
      // Without namespaces this is the host itself, a few ms after its exec;
      // with them unshare, which usually hasn't forked yet (forkedOutsideLeaf)
      if (host.spawnedPid !== undefined) {
        try {
          moveIntoLeaf(leaf, [host.spawnedPid]);
        } catch (error) {
          console.debug('[JsEngineManager] early cgroup move failed:', errorText(error));
        }
      }
    }
    return { host, leaf };
  }

  /** unshare forked before the early move, so the host would start charged to the server. */
  private forkedOutsideLeaf(
    spawned: { host: HostProcess; leaf: CgroupLeaf | null },
    namespaces: boolean
  ): boolean {
    const { host, leaf } = spawned;
    if (!leaf || !namespaces || host.spawnedPid === undefined) return false;
    return forkedBeforeLeafMove(
      host.spawnedPid,
      leaf,
      this.options.jail.procRoot ?? DEFAULT_PROC_ROOT
    );
  }

  /**
   * A spawn found a layer off that the cached probe answer has on: the
   * answer now says so, with the verification's reason, so the per-call
   * check explains the missing layer.
   */
  private recordVerification(verification: JailVerification): void {
    const current = this.probe;
    if (!current) return;
    this.probe = current.then(probed => {
      const support = probed['v8-jail'].support;
      const lost = support.layers.filter(layer => layer.on && !verification.on.includes(layer.id));
      if (lost.length === 0) return probed;
      const layers = support.layers.map(layer => {
        if (!lost.includes(layer)) return layer;
        const reason = verification.off.find(off => off.id === layer.id)?.reason ?? 'Off.';
        return { id: layer.id, on: false, reason, fix: [] };
      });
      return { ...probed, 'v8-jail': { ...probed['v8-jail'], support: { ...support, layers } } };
    });
  }

  private onHostExit(slot: HostSlot, host: HostProcess, reason: string): void {
    if (slot.host !== host) return;
    slot.host = null;
    if (this.disposed) return;
    slot.crashes++;
    slot.notBefore = Date.now() + this.respawnDelay(slot.crashes);
    console.debug('[JsEngineManager]', slot.mode, 'host stopped:', reason);
  }

  private probed(): Promise<ProbedModes> {
    if (!this.probe) this.probe = this.probeAll();
    return this.probe;
  }

  private async probeAll(): Promise<ProbedModes> {
    const [jail, isolate, unsandboxed] = await Promise.all([
      this.probeJailMode(),
      this.probeMode('v8-isolate'),
      this.probeMode('v8-unsandboxed'),
    ]);
    return { 'v8-jail': jail, 'v8-isolate': isolate, 'v8-unsandboxed': unsandboxed };
  }

  private reprobeJail(): Promise<void> {
    if (!this.jailReprobe) {
      const next = this.probed().then(async probed => ({
        ...probed,
        'v8-jail': await this.probeJailMode(),
      }));
      this.probe = next;
      this.jailReprobe = next
        .then(() => undefined)
        .finally(() => {
          this.jailReprobe = null;
        });
    }
    return this.jailReprobe;
  }

  /** `code` on a throwaway host, with no fs and the probe's deadline. */
  private async probeRun(host: HostProcess, code: string): Promise<JsRunResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<JsRunResult>(resolve => {
      timer = setTimeout(() => resolve(errorResult(PROBE_RUN_TIMED_OUT)), PROBE_TIMEOUT_MS);
    });
    try {
      return await Promise.race([
        host.run(
          {
            code,
            libs: [],
            fs: async () => ({ ok: false, error: 'EPERM: no fs in the probe' }),
            timeoutMs: PROBE_TIMEOUT_MS,
          },
          this.options.memoryLimitMb
        ),
        timedOut,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A throwaway host that has to start and run `1+1`. */
  private async probeMode(mode: Exclude<V8EngineMode, 'v8-jail'>): Promise<JsEngineSupport> {
    const blocked = this.precondition(mode);
    if (blocked) return unsupported(blocked);
    if (this.disposed) return unsupported(SHUT_DOWN);

    let host: HostProcess | null = null;
    try {
      host = new HostProcess(
        { ...this.spawnOptions(BACKENDS[mode], `${mode} probe`), readyTimeoutMs: PROBE_TIMEOUT_MS },
        this.options.nodeVersion
      );
      this.probeHosts.add(host);
      const ready = await host.ready;
      const result = await this.probeRun(host, '1+1');
      if (result.isError || result.value !== 2) {
        return unsupported(classifyHostFailure(mode, String(result.value)));
      }
      const ptrace = ptraceScopeNote(mode, this.options.jail.procRoot);
      return {
        supported: true,
        ...(ptrace ? { notes: [ptrace] } : {}),
        layers: mode === 'v8-isolate' && ready.isolate ? [{ id: 'isolate', on: true }] : [],
      };
    } catch (error) {
      return unsupported(classifyHostFailure(mode, errorText(error)));
    } finally {
      if (host) {
        host.kill();
        this.probeHosts.delete(host);
      }
    }
  }

  private async probeJailMode(): Promise<JailProbeResult> {
    if (!fs.existsSync(this.options.hostBundlePath)) {
      return {
        support: unsupported(hostBundleMissing(this.options.hostBundlePath)),
        choice: null,
        context: null,
      };
    }
    if (this.disposed) return { support: unsupported(SHUT_DOWN), choice: null, context: null };
    return probeJail({
      hostBundlePath: this.options.hostBundlePath,
      launcherPath: this.options.launcherPath,
      koffiEntryPath: this.options.koffiEntryPath,
      ivmEntryPath: this.options.ivmEntryPath,
      nodeVersion: this.options.nodeVersion,
      settings: this.options.jail,
      limits: this.jailLimits,
      runChain: (context, choice) => this.runJailProbe(context, choice),
      trace: input => this.traceStartup(input),
    });
  }

  /**
   * The server's node run outside the jail under the startup tracer
   * (`node tracer.js`, its config the only env). A missing tracer is an
   * unavailable trace; `readTraceRun` reads the rest.
   */
  private traceStartup(input: JailTraceInput): Promise<JailTraceResult> {
    const { tracerPath } = this.options;
    if (!fs.existsSync(tracerPath)) {
      return Promise.resolve({
        ok: false,
        unavailable: true,
        reason: `the tracer ${tracerPath} is missing`,
      });
    }
    const config = traceTarget(
      {
        ...input.install,
        ivmEntryPath: input.backend === 'isolate' ? input.install.ivmEntryPath : null,
      },
      { arch: input.arch, timeZone: this.options.timeZone }
    );
    return new Promise(resolve => {
      // spawn throws, rather than calling back, for some errors (ENOMEM, E2BIG)
      try {
        execFile(
          input.install.nodePath,
          [tracerPath],
          {
            env: { [JAIL_TRACE_CONFIG_ENV]: JSON.stringify(config) },
            timeout: config.timeoutMs + TRACER_MARGIN_MS,
            maxBuffer: TRACER_MAX_OUTPUT_BYTES,
            signal: this.disposal.signal,
          },
          (error, stdout, stderr) => resolve(readTraceRun({ stdout, stderr, error }))
        );
      } catch (error) {
        resolve({
          ok: false,
          unavailable: true,
          reason: `the tracer didn't start (${errorText(error)})`,
        });
      }
    });
  }

  /**
   * One probe-mode run of the chain: verified, then local time computed the
   * way QuickJS would, by the server's zone. A host whose answer differs
   * would print other times than QuickJS does.
   */
  private async runJailProbe(
    context: JailProbeContext,
    choice: JailLayerChoice
  ): Promise<JailProbeRun> {
    if (this.disposed) return { ok: false, report: null, error: SHUT_DOWN.reason };
    let launched: { host: HostProcess; check: JailCheck };
    try {
      launched = await this.launchJailed(
        this.jailPlan(context, choice, true),
        'v8-jail probe',
        PROBE_TIMEOUT_MS,
        true
      );
    } catch (error) {
      return {
        ok: false,
        report: error instanceof JailStartError ? error.report : null,
        error: errorText(error),
        output: error instanceof JailStartError ? error.output : undefined,
        cgroupFailed: error instanceof JailStartError && error.cgroupFailed,
        stalled: error instanceof JailStartError && error.stalled,
      };
    }
    const { host, check } = launched;
    try {
      const report = host.jailReport!;
      if (check.verification.fatal) return { ok: true, report, verification: check.verification };
      const result = await this.probeRun(host, TIME_ZONE_PROBE_CODE);
      if (result.isError) {
        return {
          ok: false,
          report,
          error: String(result.value),
          stalled: result.value === errorResult(PROBE_RUN_TIMED_OUT).value,
        };
      }
      const expected = localTimeOffsets();
      if (result.value !== expected) {
        return {
          ok: false,
          report,
          error: `Local time in the sandbox (UTC offsets ${String(result.value)}) differs from the server's (${expected}).`,
          timeZoneMismatch: true,
        };
      }
      return { ok: true, report, verification: check.verification };
    } finally {
      host.kill();
    }
  }
}

/**
 * The startup trace's result from how the tracer ran. It prints one JSON
 * line whatever happens to node, so its stdout is the answer; when node
 * itself failed, the reason gets the line of node's stderr that says why
 * (the tracer passes it through). A tracer that printed nothing and failed
 * (didn't start, crashed, timed out) is an unavailable trace.
 */
export function readTraceRun(run: {
  stdout: string;
  stderr: string;
  error: (Error & { code?: unknown; signal?: unknown }) | null;
}): JailTraceResult {
  const said = stderrSummary(run.stderr.split('\n').filter(line => line.trim() !== ''));
  if (run.stdout.trim() === '' && run.error) {
    const { code, signal } = run.error;
    const how =
      typeof signal === 'string' && signal !== ''
        ? `was killed by ${signal}`
        : typeof code === 'number'
          ? `exited with code ${code}`
          : `didn't run (${run.error.message})`;
    return { ok: false, unavailable: true, reason: `the tracer ${how}${said ? `: ${said}` : ''}` };
  }
  const result = parseJailTraceOutput(run.stdout);
  if (!result.ok && !result.unavailable && said) {
    return { ...result, reason: `${result.reason}: ${said}` };
  }
  return result;
}

function slotKey(mode: V8EngineMode, scope: string): string {
  return `${mode}\u0000${scope}`;
}
