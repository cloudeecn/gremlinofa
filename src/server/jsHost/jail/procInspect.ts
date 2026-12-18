/**
 * Reads what Linux shows about a process from outside: `/proc/<pid>/status`
 * of every thread, its namespace inodes, its cgroup and its children. The
 * server verifies a jailed engine host from these (`jailVerify.ts`) and finds
 * the host under `unshare --fork` through `childPids`.
 *
 * Every read can race the process exiting. Failures throw `ProcReadError`
 * with a `kind`, so callers can tell a vanished process from a kernel that
 * lacks a file.
 */

import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_PROC_ROOT = '/proc';

/**
 * - `gone`: the process (or zombie) no longer exists
 * - `denied`: the kernel refused the read (ptrace access mode, hidepid)
 * - `unavailable`: the process exists but the kernel has no such file
 * - `malformed`: the file was read but didn't parse
 */
export type ProcReadFailure = 'gone' | 'denied' | 'unavailable' | 'malformed';

export class ProcReadError extends Error {
  readonly kind: ProcReadFailure;
  readonly path: string;

  constructor(kind: ProcReadFailure, path: string, message: string) {
    super(message);
    this.name = 'ProcReadError';
    this.kind = kind;
    this.path = path;
  }
}

/** The `/proc/<pid>/status` fields the jail verification reads. */
export interface ProcStatus {
  name: string;
  /** One letter: `R`, `S`, `Z`, ... */
  state: string;
  /** real, effective, saved, filesystem */
  uid: [number, number, number, number];
  gid: [number, number, number, number];
  /** Supplementary groups */
  groups: number[];
  capInh: bigint;
  capPrm: bigint;
  capEff: bigint;
  capBnd: bigint;
  capAmb: bigint;
  noNewPrivs: boolean;
  /** 0 off, 1 strict, 2 filter */
  seccomp: number;
  /** Filters attached to the thread; null on kernels before 5.9, which don't show it */
  seccompFilters: number | null;
  /** The pid in each pid namespace, outermost first */
  nspid: number[];
}

export type NsName = 'user' | 'mnt' | 'pid' | 'net' | 'ipc' | 'uts' | 'cgroup';

export const NS_NAMES: readonly NsName[] = ['user', 'mnt', 'pid', 'net', 'ipc', 'uts', 'cgroup'];

export type NamespaceIds = Record<NsName, string | null>;

export interface ProcessInspection {
  pid: number;
  status: ProcStatus;
  /** Every thread, the main one included */
  threads: { tid: number; status: ProcStatus }[];
  /** All null when not asked for */
  namespaces: NamespaceIds;
  /** The `0::` line of `/proc/<pid>/cgroup`, relative to the reader's cgroup namespace; null without cgroup v2 */
  cgroupPath: string | null;
}

function statusFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of text.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    fields.set(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  return fields;
}

function parseIdList(raw: string | undefined, field: string): number[] {
  if (raw === undefined) throw new Error(`no ${field} line`);
  if (raw === '') return [];
  const ids = raw.split(/\s+/).map(Number);
  if (ids.some(id => !Number.isInteger(id) || id < 0)) throw new Error(`bad ${field}: ${raw}`);
  return ids;
}

function parseIdQuad(raw: string | undefined, field: string): [number, number, number, number] {
  const ids = parseIdList(raw, field);
  if (ids.length !== 4) throw new Error(`bad ${field}: ${raw ?? ''}`);
  return [ids[0], ids[1], ids[2], ids[3]];
}

function parseCapMask(raw: string | undefined, field: string): bigint {
  if (raw === undefined || !/^[0-9a-f]+$/i.test(raw)) throw new Error(`bad ${field}: ${raw ?? ''}`);
  return BigInt(`0x${raw}`);
}

function parseCount(raw: string | undefined, field: string): number | null {
  if (raw === undefined) return null;
  if (!/^\d+$/.test(raw)) throw new Error(`bad ${field}: ${raw}`);
  return Number(raw);
}

/**
 * Parse `/proc/<pid>/status` (or a thread's). Throws on a missing or
 * malformed identity or capability line. Lines older kernels lack read as
 * their safe value: no `NoNewPrivs` → false, no `Seccomp` → 0, no
 * `Seccomp_filters` → null.
 */
export function parseProcStatus(text: string): ProcStatus {
  const fields = statusFields(text);
  return {
    name: fields.get('Name') ?? '',
    state: (fields.get('State') ?? '').charAt(0),
    uid: parseIdQuad(fields.get('Uid'), 'Uid'),
    gid: parseIdQuad(fields.get('Gid'), 'Gid'),
    groups: parseIdList(fields.get('Groups') ?? '', 'Groups'),
    capInh: parseCapMask(fields.get('CapInh'), 'CapInh'),
    capPrm: parseCapMask(fields.get('CapPrm'), 'CapPrm'),
    capEff: parseCapMask(fields.get('CapEff'), 'CapEff'),
    capBnd: parseCapMask(fields.get('CapBnd'), 'CapBnd'),
    capAmb: parseCapMask(fields.get('CapAmb'), 'CapAmb'),
    noNewPrivs: fields.get('NoNewPrivs') === '1',
    seccomp: parseCount(fields.get('Seccomp'), 'Seccomp') ?? 0,
    seccompFilters: parseCount(fields.get('Seccomp_filters'), 'Seccomp_filters'),
    nspid: parseIdList(fields.get('NSpid') ?? '', 'NSpid'),
  };
}

function processDir(pid: number | 'self', procRoot: string): string {
  if (pid !== 'self' && (!Number.isInteger(pid) || pid <= 0)) {
    throw new ProcReadError('malformed', String(pid), `Not a pid: ${pid}`);
  }
  return path.join(procRoot, String(pid));
}

/** Turn an fs error into a `ProcReadError`, telling a vanished process from a missing file. */
function classifyReadError(error: unknown, file: string, pidDir: string): ProcReadError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const detail = error instanceof Error ? error.message : String(error);
  if (code === 'ESRCH') return new ProcReadError('gone', file, `Process exited: ${detail}`);
  if (code === 'ENOENT') {
    return fs.existsSync(pidDir)
      ? new ProcReadError('unavailable', file, `The kernel doesn't provide ${file}`)
      : new ProcReadError('gone', file, `Process exited: ${pidDir} is gone`);
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new ProcReadError('denied', file, `Not allowed to read ${file}: ${detail}`);
  }
  return new ProcReadError('malformed', file, `Can't read ${file}: ${detail}`);
}

function readProcFile(file: string, pidDir: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw classifyReadError(error, file, pidDir);
  }
}

function readStatusFile(file: string, pidDir: string): ProcStatus {
  const text = readProcFile(file, pidDir);
  try {
    return parseProcStatus(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ProcReadError('malformed', file, `Unexpected ${file}: ${detail}`);
  }
}

/**
 * The namespace each `/proc/<pid>/ns/<name>` link points at (`mnt:[4026…]`).
 * null for a namespace type the kernel doesn't have, and for a link the
 * kernel won't show this reader: it asks for ptrace read access, which a
 * server without `CAP_SYS_PTRACE` (Docker's root among them) lacks over a
 * host under another uid or one that isn't dumpable. Null ids read as "can't
 * be checked", never as a namespace of its own.
 */
export function readNamespaceIds(
  pid: number | 'self',
  procRoot: string = DEFAULT_PROC_ROOT
): NamespaceIds {
  const pidDir = processDir(pid, procRoot);
  const ids = {} as NamespaceIds;
  for (const name of NS_NAMES) {
    const link = path.join(pidDir, 'ns', name);
    try {
      ids[name] = fs.readlinkSync(link);
    } catch (error) {
      const failure = classifyReadError(error, link, pidDir);
      if (failure.kind !== 'unavailable' && failure.kind !== 'denied') throw failure;
      ids[name] = null;
    }
  }
  return ids;
}

/** The cgroup v2 path in `/proc/<pid>/cgroup` (`0::/…`); null when there's no v2 line. */
export function parseCgroupFile(text: string): string | null {
  for (const line of text.split('\n')) {
    if (line.startsWith('0::')) return line.slice(3).trim();
  }
  return null;
}

const NO_NAMESPACE_IDS: NamespaceIds = {
  user: null,
  mnt: null,
  pid: null,
  net: null,
  ipc: null,
  uts: null,
  cgroup: null,
};

/**
 * Status of the process and every thread, its namespaces (unless
 * `namespaces` is false: only the namespace layer needs them, and they're
 * the one read that needs ptrace access) and its cgroup. A thread that
 * exits while being read is left out; a process that exits throws a `gone`
 * error, and so does a zombie (no threads left to check).
 */
export function inspectProcess(
  pid: number,
  procRoot: string = DEFAULT_PROC_ROOT,
  options: { namespaces?: boolean } = {}
): ProcessInspection {
  const pidDir = processDir(pid, procRoot);
  const status = readStatusFile(path.join(pidDir, 'status'), pidDir);
  if (status.state === 'Z') {
    throw new ProcReadError('gone', pidDir, `Process ${pid} exited (zombie)`);
  }

  const taskDir = path.join(pidDir, 'task');
  let tids: number[];
  try {
    tids = fs
      .readdirSync(taskDir)
      .map(Number)
      .filter(tid => Number.isInteger(tid) && tid > 0)
      .sort((a, b) => a - b);
  } catch (error) {
    throw classifyReadError(error, taskDir, pidDir);
  }

  const threads: ProcessInspection['threads'] = [];
  for (const tid of tids) {
    try {
      threads.push({
        tid,
        status: readStatusFile(path.join(taskDir, String(tid), 'status'), pidDir),
      });
    } catch (error) {
      // A thread exiting between readdir and read is normal; the process exiting is not
      if (
        error instanceof ProcReadError &&
        (error.kind === 'gone' || error.kind === 'unavailable')
      ) {
        if (!fs.existsSync(pidDir))
          throw new ProcReadError('gone', pidDir, `Process ${pid} exited`);
        continue;
      }
      throw error;
    }
  }
  if (threads.length === 0) {
    throw new ProcReadError('gone', taskDir, `Process ${pid} has no threads left`);
  }

  const namespaces =
    options.namespaces === false ? { ...NO_NAMESPACE_IDS } : readNamespaceIds(pid, procRoot);
  const cgroupFile = path.join(pidDir, 'cgroup');
  const cgroupPath = parseCgroupFile(readProcFile(cgroupFile, pidDir));
  return { pid, status, threads, namespaces, cgroupPath };
}

/**
 * Children of a process's main thread, from `/proc/<pid>/task/<pid>/children`
 * (needs `CONFIG_PROC_CHILDREN`, on in distro kernels). This is how the
 * server finds the process `unshare --fork` started.
 */
export function childPids(pid: number, procRoot: string = DEFAULT_PROC_ROOT): number[] {
  const pidDir = processDir(pid, procRoot);
  const file = path.join(pidDir, 'task', String(pid), 'children');
  const text = readProcFile(file, pidDir);
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
    .filter(child => Number.isInteger(child) && child > 0);
}
