/**
 * Cgroup layer of `v8-jail`: memory, task and CPU caps on the engine host
 * alone, so a runaway host is killed without touching the server.
 *
 * Two ways in, tried in this order:
 * - **Delegated**: the server runs as a systemd unit whose
 *   `Delegate=memory pids cpu` and `DelegateSubgroup=server` (the shipped
 *   units) hand it the unit's cgroup with the server's process in a `server`
 *   leaf. systemd makes the controllers available in the unit's cgroup but
 *   leaves enabling them for its children to the server, which does that on
 *   first use, then makes a `jail` child beside its leaf and one leaf per
 *   host under it (cgroup v2 allows processes only in cgroups without child
 *   controllers). systemd older than 254 ignores `DelegateSubgroup=` and
 *   leaves the server in the unit's cgroup itself, where it can't nest.
 * - **systemd-run**: a systemd user manager answers, so each host's chain
 *   starts under `systemd-run --user --scope` with the limits as properties.
 *
 * Neither (Docker without systemd, OpenRC): the layer is off, and the
 * isolate's `memoryLimit` plus `oom_score_adj` are what's left.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PROC_ROOT, parseCgroupFile } from './procInspect';

export const DEFAULT_CGROUP_ROOT = '/sys/fs/cgroup';

/** The leaf `DelegateSubgroup=` puts the server's process in. */
export const DELEGATE_SUBGROUP = 'server';

/** Child of the delegated cgroup that holds one leaf per host. */
export const JAIL_CGROUP = 'jail';

/** Tasks (threads count) per host: Node's ~12 plus `isolated-vm` and worker threads. */
export const JAIL_PIDS_MAX = 64;

export const JAIL_CONTROLLERS = ['memory', 'pids', 'cpu'] as const;

const CPU_PERIOD_US = 100_000;

export interface CgroupLimits {
  /** `memory.max`; Infinity for `max` */
  memoryMaxBytes: number;
  /** `memory.swap.max`; the jail always sets 0 */
  swapMaxBytes: number;
  /** `pids.max`; Infinity for `max` */
  pidsMax: number;
  /** `cpu.max` quota over period, in percent of one CPU; Infinity for `max` */
  cpuQuotaPercent: number;
}

export function jailCgroupLimits(config: {
  jsJailMemoryMb: number;
  jsJailCpus: number;
}): CgroupLimits {
  return {
    memoryMaxBytes: config.jsJailMemoryMb * 1024 * 1024,
    swapMaxBytes: 0,
    pidsMax: JAIL_PIDS_MAX,
    cpuQuotaPercent: Math.round(config.jsJailCpus * 100),
  };
}

export interface DelegatedCgroup {
  kind: 'delegated';
  /** The delegated unit's cgroup dir, parent of the server's own leaf */
  parent: string;
  cgroupRoot: string;
}

export interface SystemdRunCgroup {
  kind: 'systemd-run';
  /**
   * argv to put before the chain's own command, ending with `--`. The command
   * after it should be an absolute path: `systemd-run --scope` execs it with
   * the env below only. `withScopeUnit` names the scope per spawn.
   */
  argsPrefix: string[];
  /** All the env `systemd-run --user` needs; pass only this, not the server's env */
  env: Record<string, string>;
  /** `systemctl`, for stopping a scope whose `cgroup.kill` can't be written; null when missing */
  systemctlPath: string | null;
}

export interface NoCgroup {
  kind: 'none';
  reason: string;
  fix: string[];
}

export type CgroupLayer = DelegatedCgroup | SystemdRunCgroup | NoCgroup;

export interface DetectCgroupOptions {
  limits: CgroupLimits;
  cgroupRoot?: string;
  procRoot?: string;
  env?: NodeJS.ProcessEnv;
  /** Absolute path of `systemd-run`; looked up on `env.PATH` when omitted */
  systemdRunPath?: string;
}

/** How to get the delegated cgroup; shared with the probe's own cgroup fixes. */
export const DELEGATE_FIX =
  'Run the server with the shipped systemd unit (gremlinofa-server.service or gremlinofa-server@.service): it carries `Delegate=memory pids cpu` and `DelegateSubgroup=server`. An older or custom unit needs both lines added to its [Service] section by hand, then `systemctl daemon-reload` and a restart. `DelegateSubgroup=` needs systemd 254 or newer (`systemctl --version`).';

/**
 * systemd older than 254 ignores `DelegateSubgroup=`; a shell in front does
 * its job. Not both: the shell would nest a second `server` inside the first.
 */
export const OLD_SYSTEMD_FIX = `On systemd older than 254, keep \`Delegate=\` and replace the \`DelegateSubgroup=\` line with a shell in front of the server that moves itself into a \`server\` subgroup: ExecStart=/bin/sh -c 'cg=/sys/fs/cgroup$(sed -n "s/^0:://p" /proc/self/cgroup); mkdir -p "$cg/server" && echo 0 > "$cg/server/cgroup.procs" && exec /usr/bin/node /opt/gremlinofa-server/server.js' (the unit's own arguments, such as --instance-env, go after server.js inside the quotes).`;

const CGROUP_FIX = [
  DELEGATE_FIX,
  'Or run it as a systemd user service (or from a login session), so `systemd-run --user --scope` can start a scope. It needs `XDG_RUNTIME_DIR`.',
  "Docker without systemd has no fix here: the container's own memory limit caps the server and the engine host together.",
];

const SUBGROUP_FIX = [DELEGATE_FIX, OLD_SYSTEMD_FIX];

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isWritable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Absolute path of `command` on `searchPath` (absolute entries only), or null. */
export function findOnPath(command: string, searchPath: string | undefined): string | null {
  for (const dir of (searchPath ?? '').split(':')) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, command);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function readTrimmed(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}

function controllerSet(file: string): Set<string> | null {
  const text = readTrimmed(file);
  return text === null ? null : new Set(text.split(/\s+/).filter(Boolean));
}

function missingControllers(available: Set<string>): string[] {
  return JAIL_CONTROLLERS.filter(controller => !available.has(controller));
}

/**
 * Whether `dir` looks like a service's cgroup handed to the server with
 * `Delegate=` but without the `server` subgroup: one the server can write,
 * with the jail's controllers available. Scopes are left out: a container
 * runtime's scope can look the same, and `DelegateSubgroup=` is a service
 * setting.
 */
function delegatedWithoutSubgroup(dir: string): boolean {
  if (!path.basename(dir).endsWith('.service')) return false;
  const available = controllerSet(path.join(dir, 'cgroup.controllers'));
  if (available === null || missingControllers(available).length > 0) return false;
  return isWritable(dir) && isWritable(path.join(dir, 'cgroup.procs'));
}

type Delegation = { parent: string } | { problem: string; fix?: string[] };

/** The delegated parent of the server's own cgroup, or why it has none. */
function delegationProblem(cgroupRoot: string, ownPath: string): Delegation {
  if (ownPath === '/') {
    return {
      problem:
        "the server sits at the root of its cgroup namespace, as in a container, whose cgroup can't be changed from inside",
    };
  }
  if (path.posix.basename(ownPath) !== DELEGATE_SUBGROUP) {
    if (delegatedWithoutSubgroup(path.join(cgroupRoot, ownPath))) {
      return {
        problem: `the server runs in its unit's own cgroup (${ownPath}) rather than a \`${DELEGATE_SUBGROUP}\` subgroup, and a cgroup that holds processes can't get limited children (the unit lacks \`DelegateSubgroup=${DELEGATE_SUBGROUP}\`, or systemd is older than 254 and ignored it)`,
        fix: SUBGROUP_FIX,
      };
    }
    return {
      problem: `its cgroup (${ownPath}) isn't a delegated \`${DELEGATE_SUBGROUP}\` subgroup`,
    };
  }
  const parent = path.join(cgroupRoot, path.posix.dirname(ownPath));
  // systemd makes the delegated controllers available here; the server
  // enables them for the unit's children itself (createLeaf)
  const available = controllerSet(path.join(parent, 'cgroup.controllers'));
  if (available === null) {
    return { problem: `${parent}/cgroup.controllers can't be read` };
  }
  const missing = missingControllers(available);
  if (missing.length > 0) {
    return {
      problem: `the unit delegates no ${missing.join(', ')} controller (${parent}/cgroup.controllers: "${[...available].join(' ')}")`,
    };
  }
  const enabled = controllerSet(path.join(parent, 'cgroup.subtree_control')) ?? new Set<string>();
  const mustEnable = missingControllers(enabled).length > 0;
  if (
    !isWritable(parent) ||
    !isWritable(path.join(parent, 'cgroup.procs')) ||
    (mustEnable && !isWritable(path.join(parent, 'cgroup.subtree_control')))
  ) {
    return { problem: `${parent} isn't writable by the server's user` };
  }
  return { parent };
}

/** Where the jail's cgroup comes from on this host, or why there's none. */
export function detectCgroupLayer(options: DetectCgroupOptions): CgroupLayer {
  const cgroupRoot = options.cgroupRoot ?? DEFAULT_CGROUP_ROOT;
  const procRoot = options.procRoot ?? DEFAULT_PROC_ROOT;
  const env = options.env ?? process.env;

  if (!fs.existsSync(path.join(cgroupRoot, 'cgroup.controllers'))) {
    return {
      kind: 'none',
      reason: `cgroup v2 isn't mounted at ${cgroupRoot}.`,
      fix: [
        'Boot with the unified cgroup hierarchy (`systemd.unified_cgroup_hierarchy=1`, the default on current distros).',
      ],
    };
  }
  const ownText = readTrimmed(path.join(procRoot, 'self', 'cgroup'));
  const ownPath = ownText === null ? null : parseCgroupFile(ownText);
  if (ownPath === null) {
    return {
      kind: 'none',
      reason: `The server's cgroup isn't on cgroup v2 (no \`0::\` line in ${procRoot}/self/cgroup).`,
      fix: CGROUP_FIX,
    };
  }

  const delegation = delegationProblem(cgroupRoot, ownPath);
  if ('parent' in delegation) {
    return { kind: 'delegated', parent: delegation.parent, cgroupRoot };
  }

  const systemdRun = options.systemdRunPath ?? findOnPath('systemd-run', env.PATH);
  const runtimeDir = env.XDG_RUNTIME_DIR;
  let runProblem: string;
  if (systemdRun === null || !isExecutable(systemdRun)) {
    runProblem = 'systemd-run is not installed';
  } else if (!runtimeDir) {
    runProblem = "XDG_RUNTIME_DIR isn't set, so there's no systemd user manager to start a scope";
  } else {
    const { limits } = options;
    const runEnv: Record<string, string> = { XDG_RUNTIME_DIR: runtimeDir };
    if (env.DBUS_SESSION_BUS_ADDRESS) {
      runEnv.DBUS_SESSION_BUS_ADDRESS = env.DBUS_SESSION_BUS_ADDRESS;
    }
    // Installed beside systemd-run wherever systemd is
    const siblingSystemctl = path.join(path.dirname(systemdRun), 'systemctl');
    return {
      kind: 'systemd-run',
      argsPrefix: [
        systemdRun,
        '--user',
        '--scope',
        '--quiet',
        '--collect',
        '-p',
        `MemoryMax=${limits.memoryMaxBytes}`,
        '-p',
        `MemorySwapMax=${limits.swapMaxBytes}`,
        '-p',
        `TasksMax=${limits.pidsMax}`,
        '-p',
        `CPUQuota=${limits.cpuQuotaPercent}%`,
        '--',
      ],
      env: runEnv,
      systemctlPath: isExecutable(siblingSystemctl)
        ? siblingSystemctl
        : findOnPath('systemctl', env.PATH),
    };
  }
  return {
    kind: 'none',
    reason: `No cgroup to put the engine host in: ${delegation.problem}, and ${runProblem}.`,
    fix: delegation.fix ?? CGROUP_FIX,
  };
}

/** Scope units the server starts are named this plus a random id. */
export const SCOPE_UNIT_PREFIX = 'gremlinofa-jail-';

/**
 * `argv` with the scope named `unit` (ending in `.scope`), so the server
 * knows which cgroup is the host's without trusting anything the chain
 * reports. Throws when `argv` doesn't hold the layer's `systemd-run` prefix.
 */
export function withScopeUnit(
  argv: readonly string[],
  layer: SystemdRunCgroup,
  unit: string
): string[] {
  if (!/^[A-Za-z0-9_.-]+\.scope$/.test(unit)) throw new Error(`Invalid scope unit name: ${unit}`);
  const prefix = layer.argsPrefix;
  for (let start = 0; start + prefix.length <= argv.length; start++) {
    if (prefix.every((arg, offset) => argv[start + offset] === arg)) {
      return [...argv.slice(0, start + 1), `--unit=${unit}`, ...argv.slice(start + 1)];
    }
  }
  throw new Error("The chain doesn't start systemd-run");
}

export interface CgroupLeaf {
  /** Directory under the cgroup root */
  dir: string;
  /** Path as `/proc/<pid>/cgroup` shows it (`/system.slice/…/jail/<id>`) */
  path: string;
}

function cgroupPathOf(cgroupRoot: string, dir: string): string {
  return `/${path.relative(cgroupRoot, dir).split(path.sep).join('/')}`;
}

function formatCpuMax(percent: number): string {
  if (!Number.isFinite(percent)) return `max ${CPU_PERIOD_US}`;
  return `${Math.round((percent * CPU_PERIOD_US) / 100)} ${CPU_PERIOD_US}`;
}

function formatLimit(value: number): string {
  return Number.isFinite(value) ? String(value) : 'max';
}

const ENABLE_CONTROLLERS = JAIL_CONTROLLERS.map(controller => `+${controller}`).join(' ');

/**
 * Make `<parent>/jail/<id>` with the limits written. On first use enables
 * the controllers for the unit's children (systemd only makes them
 * available) and for `jail`'s. A leaf left over from a crashed server is
 * reused. Throws, leaving no leaf behind, when a limit can't be written.
 */
export function createLeaf(
  delegated: DelegatedCgroup,
  id: string,
  limits: CgroupLimits
): CgroupLeaf {
  if (!/^[A-Za-z0-9_.-]+$/.test(id) || id === '.' || id === '..') {
    throw new Error(`Invalid cgroup leaf name: ${id}`);
  }
  const parentSubtree = path.join(delegated.parent, 'cgroup.subtree_control');
  const enabled = controllerSet(parentSubtree) ?? new Set<string>();
  if (missingControllers(enabled).length > 0) fs.writeFileSync(parentSubtree, ENABLE_CONTROLLERS);
  const jailDir = path.join(delegated.parent, JAIL_CGROUP);
  fs.mkdirSync(jailDir, { recursive: true });
  fs.writeFileSync(path.join(jailDir, 'cgroup.subtree_control'), ENABLE_CONTROLLERS);

  const dir = path.join(jailDir, id);
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, 'memory.max'), formatLimit(limits.memoryMaxBytes));
    // Since 6.1 the file is missing only on kernels without swap support
    const swapFile = path.join(dir, 'memory.swap.max');
    if (fs.existsSync(swapFile)) fs.writeFileSync(swapFile, formatLimit(limits.swapMaxBytes));
    fs.writeFileSync(path.join(dir, 'pids.max'), formatLimit(limits.pidsMax));
    fs.writeFileSync(path.join(dir, 'cpu.max'), formatCpuMax(limits.cpuQuotaPercent));
  } catch (error) {
    try {
      fs.rmdirSync(dir);
    } catch {
      // Already gone, or a process got in; removeLeaf retries later
    }
    throw error;
  }
  return { dir, path: cgroupPathOf(delegated.cgroupRoot, dir) };
}

/**
 * Move processes into the leaf. cgroup v2 moves a whole process (every
 * thread) per write, but not its children: move each process of the chain
 * before it forks.
 */
export function moveIntoLeaf(leaf: CgroupLeaf, pids: readonly number[]): void {
  const procsFile = path.join(leaf.dir, 'cgroup.procs');
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`Not a pid: ${pid}`);
    fs.writeFileSync(procsFile, String(pid));
  }
}

/**
 * Remove a leaf once its processes are gone. A killed process leaves the
 * cgroup a moment after it exits, so `EBUSY` is retried briefly. Resolves
 * false when the leaf still holds processes after the last attempt.
 */
export async function removeLeaf(
  leaf: CgroupLeaf,
  { attempts = 20, delayMs = 25 }: { attempts?: number; delayMs?: number } = {}
): Promise<boolean> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await fs.promises.rmdir(leaf.dir);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return true;
      if (code !== 'EBUSY') throw error;
    }
    if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  return false;
}

function parseLimit(raw: string): number | null {
  if (raw === 'max') return Number.POSITIVE_INFINITY;
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

function parseCpuMax(raw: string): number | null {
  const [quota, period] = raw.split(/\s+/);
  const periodUs = Number(period);
  if (!/^\d+$/.test(period ?? '') || periodUs <= 0) return null;
  if (quota === 'max') return Number.POSITIVE_INFINITY;
  if (!/^\d+$/.test(quota ?? '')) return null;
  return (Number(quota) * 100) / periodUs;
}

/**
 * The limits a cgroup has, by its path as `/proc/<pid>/cgroup` shows it.
 * null when the cgroup is gone or lacks a controller's files. A missing
 * `memory.swap.max` reads as 0: since Linux 6.1 that means no swap support
 * (older kernels also hide it with `swapaccount=0`).
 */
export function readCgroupLimits(cgroupRoot: string, cgroupPath: string): CgroupLimits | null {
  const dir = path.join(cgroupRoot, cgroupPath);
  const relative = path.relative(cgroupRoot, dir);
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) return null;
  const memoryRaw = readTrimmed(path.join(dir, 'memory.max'));
  const pidsRaw = readTrimmed(path.join(dir, 'pids.max'));
  const cpuRaw = readTrimmed(path.join(dir, 'cpu.max'));
  if (memoryRaw === null || pidsRaw === null || cpuRaw === null) return null;
  const swapRaw = readTrimmed(path.join(dir, 'memory.swap.max'));

  const memoryMaxBytes = parseLimit(memoryRaw);
  const swapMaxBytes = swapRaw === null ? 0 : parseLimit(swapRaw);
  const pidsMax = parseLimit(pidsRaw);
  const cpuQuotaPercent = parseCpuMax(cpuRaw);
  if (memoryMaxBytes === null || swapMaxBytes === null || pidsMax === null) return null;
  if (cpuQuotaPercent === null) return null;
  return { memoryMaxBytes, swapMaxBytes, pidsMax, cpuQuotaPercent };
}

/** Whether two limit sets match (`cpu.max` compared to a hundredth of a percent). */
export function sameCgroupLimits(a: CgroupLimits, b: CgroupLimits): boolean {
  const cpuMatch =
    a.cpuQuotaPercent === b.cpuQuotaPercent ||
    Math.abs(a.cpuQuotaPercent - b.cpuQuotaPercent) < 0.01;
  return (
    a.memoryMaxBytes === b.memoryMaxBytes &&
    a.swapMaxBytes === b.swapMaxBytes &&
    a.pidsMax === b.pidsMax &&
    cpuMatch
  );
}

export function describeCgroupLimits(limits: CgroupLimits): string {
  const mb = (bytes: number) =>
    Number.isFinite(bytes) ? `${Math.round(bytes / (1024 * 1024))} MB` : 'max';
  const cpu = Number.isFinite(limits.cpuQuotaPercent) ? `${limits.cpuQuotaPercent}%` : 'max';
  const pids = Number.isFinite(limits.pidsMax) ? String(limits.pidsMax) : 'max';
  return `memory ${mb(limits.memoryMaxBytes)}, swap ${mb(limits.swapMaxBytes)}, tasks ${pids}, CPU ${cpu}`;
}
