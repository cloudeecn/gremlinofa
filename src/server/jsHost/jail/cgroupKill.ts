/**
 * Killing a jailed host's whole cgroup when it stops, so nothing it started
 * outlives it: not a process that ignores its channel closing, not one the
 * server never knew of. The pids the server tracks are signalled too
 * (`HostProcess.kill`); this covers the rest.
 *
 * - **Delegated leaf**: `cgroup.kill` (Linux 5.14+). On older kernels the
 *   leaf is frozen (5.2+, so nothing forks while it's emptied) and every pid
 *   in `cgroup.procs` gets SIGKILL until none is left.
 * - **`systemd-run` scope**: the scope's dir is read from
 *   `/proc/<pid>/cgroup` of the chain's first process once the launcher
 *   reported (so it's past systemd-run), and its `cgroup.kill` written. When
 *   that can't be done, `systemctl --user kill --signal=SIGKILL <unit>`.
 *
 * Only the host's own cgroup is touched: the leaf `createLeaf` made under
 * `jail/`, or the scope named for this one spawn, and never the server's own
 * cgroup or one above it.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_CGROUP_ROOT,
  JAIL_CGROUP,
  type CgroupLeaf,
  type DelegatedCgroup,
  type SystemdRunCgroup,
} from './cgroupLayer';
import { DEFAULT_PROC_ROOT, parseCgroupFile } from './procInspect';

/** The cgroup a jailed host's chain runs in, killed whole when the host stops. */
export interface HostCgroup {
  /**
   * The launcher reported, so host code may run from now on, and the
   * chain's first process (`spawnedPid`, unless it exited) is in its
   * cgroup: find a scope's dir now, while that process is listed.
   */
  started(spawnedPid: number | undefined): void;
  /**
   * SIGKILL everything in the cgroup. `spawnedPid`, when that process is
   * still the chain's, helps find a scope that wasn't located yet. Runs once;
   * later calls get the first call's promise. Never rejects.
   */
  kill(spawnedPid?: number): Promise<void>;
}

export interface HostCgroupOptions {
  cgroupRoot?: string;
  procRoot?: string;
}

/** Rounds of the `cgroup.procs` fallback, and the wait between them */
const PROCS_KILL_ROUNDS = 50;
const PROCS_KILL_DELAY_MS = 20;
const SYSTEMCTL_TIMEOUT_MS = 5000;

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The server's own cgroup path, or null when `/proc` doesn't say. */
function serverCgroupPath(procRoot: string): string | null {
  try {
    return parseCgroupFile(fs.readFileSync(path.join(procRoot, 'self', 'cgroup'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Whether killing `cgroupPath` could hit the server: the root, the server's
 * own cgroup, one above it, or any cgroup when the server's isn't known.
 */
export function reachesServer(cgroupPath: string, serverPath: string | null): boolean {
  if (serverPath === null || cgroupPath === '/' || cgroupPath === '') return true;
  return serverPath === cgroupPath || serverPath.startsWith(`${cgroupPath}/`);
}

/**
 * Writes an existing cgroup file without creating it: on a kernel without
 * the file this fails instead of leaving a stray one in a test's fake root.
 */
function writeCgroupFile(file: string, contents: string): void {
  const fd = fs.openSync(file, fs.constants.O_WRONLY);
  try {
    fs.writeSync(fd, contents);
  } finally {
    fs.closeSync(fd);
  }
}

function readPids(procsFile: string): number[] | null {
  try {
    return fs
      .readFileSync(procsFile, 'utf8')
      .split('\n')
      .filter(line => /^\d+$/.test(line))
      .map(Number);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

/**
 * SIGKILL every process in the cgroup at `dir`: one write to `cgroup.kill`,
 * or on kernels without it a freeze and rounds of SIGKILL over
 * `cgroup.procs`. Resolves true once the cgroup is gone, empty or killed
 * through `cgroup.kill`; false when processes were left or nothing could be
 * done. The caller checks `dir` is the host's.
 */
export async function killCgroupDir(
  dir: string,
  { rounds = PROCS_KILL_ROUNDS, delayMs = PROCS_KILL_DELAY_MS } = {}
): Promise<boolean> {
  try {
    writeCgroupFile(path.join(dir, 'cgroup.kill'), '1');
    return true;
  } catch (error) {
    if (!fs.existsSync(dir)) return true;
    console.debug(
      '[cgroupKill] cgroup.kill not written, signalling each process:',
      dir,
      errorCode(error)
    );
  }
  try {
    // 5.2+: a frozen process can't fork, and SIGKILL still ends it
    writeCgroupFile(path.join(dir, 'cgroup.freeze'), '1');
  } catch {
    // Older kernel: the rounds below catch what forks in between
  }
  const procsFile = path.join(dir, 'cgroup.procs');
  for (let round = 0; round < rounds; round++) {
    let pids: number[] | null;
    try {
      pids = readPids(procsFile);
    } catch (error) {
      console.debug('[cgroupKill] cgroup.procs unreadable:', dir, errorText(error));
      return false;
    }
    if (pids === null || pids.length === 0) return true;
    let signalled = 0;
    let refused = 0;
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
        signalled++;
      } catch (error) {
        // ESRCH: gone since the read
        if (errorCode(error) === 'EPERM') refused++;
      }
    }
    if (refused > 0 && signalled === 0) {
      console.debug('[cgroupKill] not allowed to signal what is left in', dir);
      return false;
    }
    // Every listed pid was gone already: the list is only lagging
    if (signalled === 0) return true;
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  return false;
}

/** Runs `kill` once and hands every caller the same promise. */
function once(kill: (spawnedPid?: number) => Promise<void>): HostCgroup['kill'] {
  let running: Promise<void> | null = null;
  return spawnedPid => {
    running ??= kill(spawnedPid).catch(error => {
      console.debug('[cgroupKill] killing the cgroup failed:', errorText(error));
    });
    return running;
  };
}

/** The delegated leaf `createLeaf` made for one host. */
export function leafCgroup(
  delegated: DelegatedCgroup,
  leaf: CgroupLeaf,
  options: HostCgroupOptions = {}
): HostCgroup {
  const procRoot = options.procRoot ?? DEFAULT_PROC_ROOT;
  if (path.dirname(leaf.dir) !== path.join(delegated.parent, JAIL_CGROUP)) {
    throw new Error(`${leaf.dir} isn't a leaf under ${delegated.parent}/${JAIL_CGROUP}`);
  }
  return {
    started: () => {},
    kill: once(async () => {
      if (reachesServer(leaf.path, serverCgroupPath(procRoot))) {
        console.debug("[cgroupKill] not killing a cgroup that holds the server's:", leaf.path);
        return;
      }
      if (!(await killCgroupDir(leaf.dir))) {
        console.debug('[cgroupKill] processes left in the leaf:', leaf.dir);
      }
    }),
  };
}

/**
 * The scope `systemd-run --unit=<unit>` starts for one host (`withScopeUnit`).
 * `unit` is the full unit name, ending in `.scope`.
 */
export function scopeCgroup(
  layer: SystemdRunCgroup,
  unit: string,
  options: HostCgroupOptions = {}
): HostCgroup {
  if (!/^[A-Za-z0-9_.-]+\.scope$/.test(unit)) throw new Error(`Not a scope unit name: ${unit}`);
  const cgroupRoot = options.cgroupRoot ?? DEFAULT_CGROUP_ROOT;
  const procRoot = options.procRoot ?? DEFAULT_PROC_ROOT;
  let dir: string | null = null;
  let reported = false;

  /** The scope's dir, if `pid` runs in it and it isn't (above) the server's cgroup. */
  const locate = (pid: number): void => {
    if (dir !== null) return;
    let cgroupPath: string | null;
    try {
      cgroupPath = parseCgroupFile(
        fs.readFileSync(path.join(procRoot, String(pid), 'cgroup'), 'utf8')
      );
    } catch {
      return;
    }
    if (cgroupPath === null || path.posix.basename(cgroupPath) !== unit) return;
    if (reachesServer(cgroupPath, serverCgroupPath(procRoot))) return;
    dir = path.join(cgroupRoot, cgroupPath);
  };

  const systemctlKill = (): Promise<void> =>
    new Promise(resolve => {
      if (!layer.systemctlPath) {
        console.debug('[cgroupKill] no systemctl to stop the scope with:', unit);
        resolve();
        return;
      }
      // spawn throws, rather than calling back, for some errors (ENOMEM)
      try {
        execFile(
          layer.systemctlPath,
          ['--user', 'kill', '--signal=SIGKILL', unit],
          { env: layer.env, timeout: SYSTEMCTL_TIMEOUT_MS },
          (error, _stdout, stderr) => {
            if (error) console.debug('[cgroupKill] systemctl kill failed:', unit, stderr.trim());
            resolve();
          }
        );
      } catch (error) {
        console.debug('[cgroupKill] systemctl kill failed:', unit, errorText(error));
        resolve();
      }
    });

  return {
    started: spawnedPid => {
      reported = true;
      if (spawnedPid !== undefined) locate(spawnedPid);
    },
    kill: once(async spawnedPid => {
      if (spawnedPid !== undefined) locate(spawnedPid);
      if (dir !== null) {
        try {
          writeCgroupFile(path.join(dir, 'cgroup.kill'), '1');
          return;
        } catch (error) {
          // --collect removed an empty scope
          if (!fs.existsSync(dir)) return;
          console.debug('[cgroupKill] scope cgroup.kill not written:', unit, errorCode(error));
        }
      } else if (!reported) {
        // No report: no host code ran yet, and unshare and the launcher,
        // which HostProcess signals by pid, are all the scope can hold
        return;
      }
      await systemctlKill();
    }),
  };
}
