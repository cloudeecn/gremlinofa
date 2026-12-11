// @vitest-environment node
/**
 * Installs the host's seccomp filter in a real Node child through koffi, the
 * way the launcher and the jailed host do, and checks what the kernel answers.
 * Linux x64 only: the other arch tables are covered by the interpreter tests.
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { buildSeccompFilter } from '../seccompFilter';
import { SYSCALL_NR } from '../syscallTables';

function liveSkipReason(): string | null {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    return `needs Linux x64, running on ${process.platform} ${process.arch}`;
  }
  try {
    createRequire(import.meta.url).resolve('koffi');
  } catch {
    return 'koffi is not installed';
  }
  return null;
}

const skipReason = liveSkipReason();

/**
 * Reads `{ filter, nr, probe }` as JSON on stdin, installs the filter on every
 * thread, then runs the probe and prints a JSON report.
 */
const CHILD_SOURCE = String.raw`
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const koffi = require(process.env.TEST_KOFFI_ENTRY);
const libc = (() => {
  for (const name of ['libc.so.6', 'libc.musl-x86_64.so.1']) {
    try { return koffi.load(name); } catch {}
  }
  throw new Error('libc not found');
})();
const syscall = libc.func('long syscall(long nr, ...)');
const prctl = libc.func('int prctl(int option, ...)');
koffi.struct('test_rlimit', { cur: 'uint64', max: 'uint64' });
const setrlimit = libc.func('int setrlimit(int resource, const test_rlimit *limit)');
koffi.struct('test_sock_filter', { code: 'uint16', jt: 'uint8', jf: 'uint8', k: 'uint32' });
koffi.struct('test_sock_fprog', { len: 'uint16', filter: 'test_sock_filter *' });

const PR_SET_NO_NEW_PRIVS = 38;
const SECCOMP_SET_MODE_FILTER = 1;
const SECCOMP_FILTER_FLAG_TSYNC = 1;
const RLIMIT_CORE = 4;

const errnoOf = rc => (Number(rc) < 0 ? koffi.errno() : 0);
const filterCounts = () =>
  fs.readdirSync('/proc/self/task').map(tid => {
    const status = fs.readFileSync('/proc/self/task/' + tid + '/status', 'utf8');
    return Number(/^Seccomp_filters:\s*(\d+)/m.exec(status)?.[1] ?? -1);
  });

async function main(input) {
  const { nr } = input;
  const bytes = Buffer.from(input.filter, 'hex');
  const filter = [];
  for (let offset = 0; offset < bytes.length; offset += 8) {
    filter.push({
      code: bytes.readUInt16LE(offset),
      jt: bytes[offset + 2],
      jf: bytes[offset + 3],
      k: bytes.readUInt32LE(offset + 4),
    });
  }
  // The x32 probe dies with SIGSYS; keep the core out of the machine's dumps.
  setrlimit(RLIMIT_CORE, { cur: 0, max: 0 });
  const filtersBefore = Math.max(...filterCounts());
  if (prctl(PR_SET_NO_NEW_PRIVS, 'unsigned long', 1, 'unsigned long', 0, 'unsigned long', 0, 'unsigned long', 0) !== 0) {
    throw new Error('PR_SET_NO_NEW_PRIVS failed, errno ' + koffi.errno());
  }
  const installed = Number(syscall(nr.seccomp, 'uint32_t', SECCOMP_SET_MODE_FILTER, 'uint32_t', SECCOMP_FILTER_FLAG_TSYNC, 'test_sock_fprog *', { len: filter.length, filter }));
  if (installed !== 0) throw new Error('seccomp failed: ' + installed + ', errno ' + koffi.errno());

  if (input.probe === 'x32') {
    syscall(0x40000000 | 39, 'long', 0);
    return { survivedX32: true };
  }

  const AF_INET = 2, SOCK_STREAM = 1, CLONE_NEWUSER = 0x10000000, RLIMIT_NOFILE = 7, F_SETOWN = 8;
  // Past the filter: CLONE_SIGHAND without CLONE_VM is EINVAL, a missing path ENOENT
  const SIGCHLD = 17, CLONE_SIGHAND = 0x800, AT_FDCWD = -100, MISSING = '/gremlin-missing-path';
  const errnos = {
    socket: errnoOf(syscall(nr.socket, 'int', AF_INET, 'int', SOCK_STREAM, 'int', 0)),
    execve: errnoOf(syscall(nr.execve, 'const char *', '/bin/true', 'void *', null, 'void *', null)),
    killParent: errnoOf(syscall(nr.kill, 'int', process.ppid, 'int', 0)),
    killGroup: errnoOf(syscall(nr.kill, 'int', 0, 'int', 0)),
    killSelf: errnoOf(syscall(nr.kill, 'int', process.pid, 'int', 0)),
    unshareUser: errnoOf(syscall(nr.unshare, 'int', CLONE_NEWUSER)),
    clone3: errnoOf(syscall(nr.clone3, 'void *', null, 'size_t', 0)),
    prlimitParent: errnoOf(syscall(nr.prlimit64, 'int', process.ppid, 'int', RLIMIT_NOFILE, 'void *', null, 'void *', null)),
    prlimitSelf: errnoOf(syscall(nr.prlimit64, 'int', 0, 'int', RLIMIT_NOFILE, 'void *', null, 'void *', null)),
    setownParent: errnoOf(syscall(nr.fcntl, 'int', 0, 'int', F_SETOWN, 'int', process.ppid)),
    cloneProcess: errnoOf(syscall(nr.clone, 'unsigned long', SIGCHLD | CLONE_SIGHAND, 'void *', null, 'void *', null, 'void *', null, 'unsigned long', 0)),
    chmod: errnoOf(syscall(nr.fchmodat, 'int', AT_FDCWD, 'const char *', MISSING, 'unsigned int', 0o777)),
    truncate: errnoOf(syscall(nr.truncate, 'const char *', MISSING, 'long', 0)),
    utimensat: errnoOf(syscall(nr.utimensat, 'int', AT_FDCWD, 'const char *', MISSING, 'void *', null, 'int', 0)),
    setxattr: errnoOf(syscall(nr.setxattr, 'const char *', MISSING, 'const char *', 'user.gremlin', 'void *', null, 'size_t', 0, 'int', 0)),
    inotify: errnoOf(syscall(nr.inotify_init1, 'int', 0x7fffffff)),
  };
  const spawnError = spawnSync('/bin/true').error?.code ?? null;
  const fib = n => (n < 2 ? n : fib(n - 1) + fib(n - 2));
  const poolStatus = await fs.promises.readFile('/proc/self/status', 'utf8');
  return {
    errnos,
    spawnError,
    fib: fib(25),
    json: JSON.parse(JSON.stringify({ list: [1, 2, 3] })),
    poolRead: /^Seccomp:\s*2$/m.test(poolStatus),
    filtersBefore,
    filtersAfter: filterCounts(),
  };
}

const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  main(JSON.parse(Buffer.concat(chunks).toString('utf8'))).then(
    report => process.stdout.write(JSON.stringify(report)),
    error => process.stdout.write(JSON.stringify({ error: String(error && error.stack || error) }))
  );
});
`;

interface ChildOutcome {
  report: Record<string, unknown> | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

function runChild(probe: 'escape' | 'x32'): Promise<ChildOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', CHILD_SOURCE], {
      env: { TEST_KOFFI_ENTRY: createRequire(import.meta.url).resolve('koffi') },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (_code, signal) => {
      resolve({ report: stdout ? JSON.parse(stdout) : null, signal, stderr });
    });
    const filter = buildSeccompFilter('x86_64', { denyExec: true, ownPid: child.pid! });
    child.stdin.end(
      JSON.stringify({ filter: filter.toString('hex'), nr: SYSCALL_NR.x86_64, probe })
    );
  });
}

const EPERM = 1;
const ENOSYS = 38;

describe.skipIf(skipReason !== null)(
  `seccomp filter in a live process${skipReason ? ` (skipped: ${skipReason})` : ''}`,
  () => {
    it('denies sockets, exec, forks, signals to others, namespaces and file metadata, and JS still runs', async () => {
      const { report, stderr } = await runChild('escape');
      expect(report, stderr).not.toBeNull();
      expect(report!.error, stderr).toBeUndefined();
      expect(report!.errnos).toEqual({
        socket: EPERM,
        execve: EPERM,
        killParent: EPERM,
        killGroup: EPERM,
        killSelf: 0,
        unshareUser: EPERM,
        clone3: ENOSYS,
        prlimitParent: EPERM,
        prlimitSelf: 0,
        setownParent: EPERM,
        cloneProcess: EPERM,
        chmod: EPERM,
        truncate: EPERM,
        utimensat: EPERM,
        setxattr: EPERM,
        inotify: EPERM,
      });
      expect(report!.spawnError).toBe('EPERM');
      expect(report!.fib).toBe(75025);
      expect(report!.json).toEqual({ list: [1, 2, 3] });
      expect(report!.poolRead).toBe(true);
      const filtersBefore = report!.filtersBefore as number;
      const filtersAfter = report!.filtersAfter as number[];
      expect(filtersAfter.length).toBeGreaterThan(1);
      for (const count of filtersAfter) expect(count).toBe(filtersBefore + 1);
    }, 20_000);

    it('kills the process on an x32 syscall', async () => {
      const { report, signal, stderr } = await runChild('x32');
      expect(report, stderr).toBeNull();
      expect(signal).toBe('SIGSYS');
    }, 20_000);
  }
);
