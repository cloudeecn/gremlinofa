/**
 * `/proc` fixtures for the jail tests: status text in the kernel's format
 * and a fake proc root on disk with status files, namespace links and
 * cgroup files.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { NsName } from '../procInspect';

/** A jailed host's main thread as the server sees it: every layer on. */
const JAILED_STATUS: Record<string, string> = {
  Name: 'node',
  Umask: '0022',
  State: 'S (sleeping)',
  Tgid: '4242',
  Pid: '4242',
  PPid: '4241',
  TracerPid: '0',
  Uid: '65534\t65534\t65534\t65534',
  Gid: '65534\t65534\t65534\t65534',
  FDSize: '64',
  Groups: '',
  NStgid: '4242\t1',
  NSpid: '4242\t1',
  Threads: '12',
  CapInh: '0000000000000000',
  CapPrm: '0000000000000000',
  CapEff: '0000000000000000',
  CapBnd: '0000000000000000',
  CapAmb: '0000000000000000',
  NoNewPrivs: '1',
  Seccomp: '2',
  Seccomp_filters: '2',
  Speculation_Store_Bypass: 'thread vulnerable',
  x86_Thread_features: '',
};

/** Status text with fields replaced; `null` drops a line, as older kernels do. */
export function statusText(overrides: Record<string, string | null> = {}): string {
  const merged: Record<string, string | null> = { ...JAILED_STATUS, ...overrides };
  return (
    Object.entries(merged)
      .filter((entry): entry is [string, string] => entry[1] !== null)
      .map(([key, value]) => `${key}:\t${value}`)
      .join('\n') + '\n'
  );
}

export function namespaceIds(base: number): Record<NsName, string> {
  return {
    user: `user:[${base + 1}]`,
    mnt: `mnt:[${base + 2}]`,
    pid: `pid:[${base + 3}]`,
    net: `net:[${base + 4}]`,
    ipc: `ipc:[${base + 5}]`,
    uts: `uts:[${base + 6}]`,
    cgroup: `cgroup:[${base + 7}]`,
  };
}

export interface FakeProcess {
  /** Status text per thread id; the first is the main thread (tid = pid) */
  threads: Record<number, string>;
  namespaces?: Partial<Record<NsName, string>>;
  cgroup?: string;
  children?: number[];
}

/** Write `/proc/<pid>` for a fake process under `procRoot`. */
export function writeFakeProcess(
  procRoot: string,
  pid: number | 'self',
  proc: FakeProcess
): string {
  const dir = path.join(procRoot, String(pid));
  const tids = Object.keys(proc.threads).map(Number);
  const mainTid = pid === 'self' ? tids[0] : pid;
  fs.mkdirSync(path.join(dir, 'ns'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'status'), proc.threads[mainTid] ?? proc.threads[tids[0]]);
  for (const tid of tids) {
    const taskDir = path.join(dir, 'task', String(tid));
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'status'), proc.threads[tid]);
  }
  if (proc.children) {
    fs.mkdirSync(path.join(dir, 'task', String(mainTid)), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'task', String(mainTid), 'children'),
      proc.children.map(child => `${child} `).join('')
    );
  }
  for (const [name, target] of Object.entries(proc.namespaces ?? {})) {
    fs.symlinkSync(target, path.join(dir, 'ns', name));
  }
  if (proc.cgroup !== undefined) fs.writeFileSync(path.join(dir, 'cgroup'), proc.cgroup);
  return dir;
}
