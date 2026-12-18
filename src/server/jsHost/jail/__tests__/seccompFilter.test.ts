import { describe, expect, it } from 'vitest';
import {
  JAIL_DENIED_COMMANDS,
  JAIL_DENIED_SYSCALLS,
  JAIL_EXEC_SYSCALLS,
  JAIL_RLIMIT_SYSCALLS,
  JAIL_SIGNAL_SYSCALLS,
} from '../../../../shared/protocol/jsJailPolicy';
import type { JailArch } from '../jailProtocol';
import {
  BPF_MAXINSNS,
  BPF_OP,
  CLONE_NAMESPACE_FLAGS,
  SECCOMP_DATA,
  SECCOMP_RET,
  TRACED_SYSCALLS,
  assemble,
  buildSeccompFilter,
  buildTraceFilter,
  jump,
  stmt,
  tracedSyscalls,
} from '../seccompFilter';
import { ABSENT_SYSCALLS, AUDIT_ARCH, COMMAND_VALUES, SYSCALL_NR } from '../syscallTables';
import { decodeFilter, filterVerdict, runFilter } from './_bpfInterpreter';

const ARCHES: readonly JailArch[] = ['x86_64', 'arm64'];
const OWN_PID = 4242;
const OTHER_PID = 777;
const AUDIT_ARCH_I386 = 0x40000003;
const AUDIT_ARCH_ARM = 0x40000028;

/** Syscalls Node makes all the time, from the same kernel headers (arm64 has no epoll_wait). */
const EVERYDAY_NR: Record<JailArch, Record<string, number>> = {
  x86_64: { read: 0, write: 1, mmap: 9, futex: 202, epoll_wait: 232, epoll_pwait: 281 },
  arm64: { read: 63, write: 64, mmap: 222, futex: 98, epoll_pwait: 22 },
};

const CLONE_THREAD_FLAGS =
  0x00000100 | // CLONE_VM
  0x00000200 | // CLONE_FS
  0x00000400 | // CLONE_FILES
  0x00000800 | // CLONE_SIGHAND
  0x00010000 | // CLONE_THREAD
  0x00040000 | // CLONE_SYSVSEM
  0x00080000 | // CLONE_SETTLS
  0x00100000 | // CLONE_PARENT_SETTID
  0x00200000; // CLONE_CHILD_CLEARTID

const CLONE_NEW_FLAGS: Record<string, number> = {
  CLONE_NEWNS: 0x00020000,
  CLONE_NEWCGROUP: 0x02000000,
  CLONE_NEWUTS: 0x04000000,
  CLONE_NEWIPC: 0x08000000,
  CLONE_NEWUSER: 0x10000000,
  CLONE_NEWPID: 0x20000000,
  CLONE_NEWNET: 0x40000000,
};

const SIGCHLD = 17;
const HIGH_WORD = 1n << 32n;

describe.each(ARCHES)('seccomp filter on %s', arch => {
  const hostFilter = buildSeccompFilter(arch, { denyExec: true, ownPid: OWN_PID });
  const launcherFilter = buildSeccompFilter(arch, { denyExec: false, ownPid: OWN_PID });
  const nr = (name: string) => SYSCALL_NR[arch][name];
  const verdict = (name: string, args?: (number | bigint)[], filter = hostFilter) =>
    filterVerdict(filter, { nr: nr(name), arch: AUDIT_ARCH[arch], args });

  const present = (name: string) => !ABSENT_SYSCALLS[arch].includes(name);

  it.each(JAIL_DENIED_SYSCALLS.map(rule => rule.name).filter(present))(
    'denies %s with EPERM',
    name => {
      expect(verdict(name, [0, 0, 0])).toBe('EPERM');
    }
  );

  it('denies changing file metadata, watching files and forking, on every arch', () => {
    const names = [
      'truncate',
      'fchmodat',
      'fchmodat2',
      'fchownat',
      'utimensat',
      'setxattr',
      'setxattrat',
      'removexattrat',
      'file_setattr',
      'inotify_init1',
      'inotify_add_watch',
      'fanotify_init',
      'fanotify_mark',
      'open_tree_attr',
    ];
    if (arch === 'x86_64') names.push('chmod', 'chown', 'utimes', 'inotify_init', 'fork', 'vfork');
    for (const name of names) {
      expect(verdict(name, [0, 0o777, 0]), name).toBe('EPERM');
      expect(verdict(name, [0, 0o777, 0], launcherFilter), name).toBe('EPERM');
    }
  });

  it('denies the exec pair only when asked to', () => {
    for (const name of JAIL_EXEC_SYSCALLS) {
      expect(verdict(name)).toBe('EPERM');
      expect(verdict(name, [], launcherFilter)).toBe('ALLOW');
    }
    const others = JAIL_DENIED_SYSCALLS.filter(
      rule => !JAIL_EXEC_SYSCALLS.includes(rule.name) && present(rule.name)
    );
    for (const { name } of others) expect(verdict(name, [], launcherFilter)).toBe('EPERM');
  });

  it('allows the syscalls Node makes all the time', () => {
    for (const everydayNr of Object.values(EVERYDAY_NR[arch])) {
      for (const filter of [hostFilter, launcherFilter]) {
        expect(
          filterVerdict(filter, {
            nr: everydayNr,
            arch: AUDIT_ARCH[arch],
            args: [3, -1, 1n << 40n],
          })
        ).toBe('ALLOW');
      }
    }
  });

  it('allows clone for threads only', () => {
    for (const filter of [hostFilter, launcherFilter]) {
      expect(verdict('clone', [CLONE_THREAD_FLAGS], filter)).toBe('ALLOW');
      // fork() as glibc makes it, and posix_spawn's vfork-style clone
      expect(verdict('clone', [SIGCHLD | 0x01200000], filter)).toBe('EPERM');
      expect(verdict('clone', [SIGCHLD], filter)).toBe('EPERM');
      expect(verdict('clone', [0x00004100 | SIGCHLD], filter)).toBe('EPERM');
    }
  });

  it.each(Object.entries(CLONE_NEW_FLAGS))('denies clone with %s', (_flagName, flag) => {
    expect(verdict('clone', [flag])).toBe('EPERM');
    expect(verdict('clone', [CLONE_THREAD_FLAGS | flag])).toBe('EPERM');
  });

  it('covers exactly the clone namespace flags', () => {
    const union = Object.values(CLONE_NEW_FLAGS).reduce((all, flag) => all | flag, 0);
    expect(union >>> 0).toBe(CLONE_NAMESPACE_FLAGS);
  });

  it('reads only the low word of the clone flags, as the kernel does', () => {
    const highNamespaceFlags = BigInt(CLONE_NEW_FLAGS.CLONE_NEWUSER) * HIGH_WORD;
    expect(verdict('clone', [highNamespaceFlags | BigInt(CLONE_THREAD_FLAGS)])).toBe('ALLOW');
    // CLONE_THREAD in the high word only is a fork to the kernel
    expect(verdict('clone', [BigInt(CLONE_THREAD_FLAGS) * HIGH_WORD + BigInt(SIGCHLD)])).toBe(
      'EPERM'
    );
  });

  it('answers clone3 with ENOSYS so libc falls back to clone', () => {
    expect(verdict('clone3', [0, 88])).toBe('ENOSYS');
    expect(verdict('clone3', [0, 88], launcherFilter)).toBe('ENOSYS');
  });

  it.each(JAIL_SIGNAL_SYSCALLS.map(rule => rule.name))('allows %s only at its own pid', name => {
    expect(verdict(name, [OWN_PID, 9])).toBe('ALLOW');
    expect(verdict(name, [OWN_PID, OWN_PID + 1, 9])).toBe('ALLOW');
    expect(verdict(name, [0, 9])).toBe('EPERM');
    expect(verdict(name, [-1, 9])).toBe('EPERM');
    expect(verdict(name, [OTHER_PID, 9])).toBe('EPERM');
    expect(verdict(name, [-OWN_PID, 9])).toBe('EPERM');
    // The kernel truncates pid_t to 32 bits, so high bits don't change the target.
    expect(verdict(name, [HIGH_WORD * 5n + BigInt(OWN_PID), 9])).toBe('ALLOW');
    expect(verdict(name, [HIGH_WORD * 5n + BigInt(OTHER_PID), 9])).toBe('EPERM');
    expect(verdict(name, [OTHER_PID, 9], launcherFilter)).toBe('EPERM');
  });

  it.each(JAIL_RLIMIT_SYSCALLS.map(rule => rule.name))(
    'allows %s on itself (pid 0 or its own) only',
    name => {
      expect(verdict(name, [0, 7, 0, 0])).toBe('ALLOW');
      expect(verdict(name, [OWN_PID, 0, 0, 0])).toBe('ALLOW');
      expect(verdict(name, [OTHER_PID, 0, 0, 0])).toBe('EPERM');
      expect(verdict(name, [-1, 0, 0, 0])).toBe('EPERM');
      expect(verdict(name, [HIGH_WORD + BigInt(OTHER_PID), 0])).toBe('EPERM');
    }
  );

  it('denies the fd-owner commands and nothing else of fcntl and ioctl', () => {
    for (const rule of JAIL_DENIED_COMMANDS) {
      for (const command of rule.commands) {
        const args = [3, 0, OWN_PID];
        args[rule.arg] = COMMAND_VALUES[arch][command];
        expect(verdict(rule.name, args)).toBe('EPERM');
      }
    }
    const F_DUPFD_CLOEXEC = 1030;
    const F_SETSIG = 10;
    for (const command of [1, 2, 3, 4, F_DUPFD_CLOEXEC, F_SETSIG]) {
      expect(verdict('fcntl', [3, command, 0])).toBe('ALLOW');
    }
    const FIONBIO = 0x5421;
    const TIOCGWINSZ = 0x5413;
    const FIOCLEX = 0x5451;
    for (const command of [FIONBIO, TIOCGWINSZ, FIOCLEX]) {
      expect(verdict('ioctl', [1, command, 0])).toBe('ALLOW');
    }
    const fSetown = COMMAND_VALUES[arch].F_SETOWN;
    expect(verdict('fcntl', [3, HIGH_WORD * 2n + BigInt(fSetown), OWN_PID])).toBe('EPERM');
  });

  it('kills a syscall from a foreign arch', () => {
    const foreign = [
      AUDIT_ARCH_I386,
      AUDIT_ARCH_ARM,
      ...ARCHES.filter(a => a !== arch).map(a => AUDIT_ARCH[a]),
    ];
    for (const auditArch of foreign) {
      for (const filter of [hostFilter, launcherFilter]) {
        expect(filterVerdict(filter, { nr: nr('kill'), arch: auditArch })).toBe('KILL_PROCESS');
        expect(filterVerdict(filter, { nr: 0, arch: auditArch })).toBe('KILL_PROCESS');
      }
    }
  });

  it('checks the arch before anything else', () => {
    const [loadArch, compareArch, kill, loadNr] = decodeFilter(hostFilter);
    expect(loadArch).toEqual({ code: BPF_OP.LD_W_ABS, jt: 0, jf: 0, k: SECCOMP_DATA.ARCH });
    expect(compareArch).toEqual({ code: BPF_OP.JEQ_K, jt: 1, jf: 0, k: AUDIT_ARCH[arch] });
    expect(kill).toEqual({ code: BPF_OP.RET_K, jt: 0, jf: 0, k: SECCOMP_RET.KILL_PROCESS });
    expect(loadNr).toEqual({ code: BPF_OP.LD_W_ABS, jt: 0, jf: 0, k: SECCOMP_DATA.NR });
  });

  it('keeps every jump inside the program and the program under BPF_MAXINSNS', () => {
    for (const filter of [hostFilter, launcherFilter]) {
      const program = decodeFilter(filter);
      expect(program.length).toBeLessThan(BPF_MAXINSNS);
      program.forEach((insn, index) => {
        if ((insn.code & 0x07) !== 0x05) return;
        expect(index + 1 + Math.max(insn.jt, insn.jf)).toBeLessThan(program.length);
      });
      expect(program[program.length - 1]).toEqual(stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW));
    }
  });

  it('rejects a pid that would name a group or nothing', () => {
    for (const ownPid of [0, -1, 1.5, 2 ** 31, Number.NaN]) {
      expect(() => buildSeccompFilter(arch, { denyExec: true, ownPid })).toThrow(/ownPid/);
    }
  });
});

/** The traced calls without a dirfd: the path is their first argument. */
const PATH_FIRST = ['open', 'stat', 'lstat', 'access', 'readlink', 'execve'];

describe.each(ARCHES)('startup trace filter on %s', arch => {
  const filter = buildTraceFilter(arch);
  const traced = (name: string) => !ABSENT_SYSCALLS[arch].includes(name);
  const verdict = (nr: number, auditArch = AUDIT_ARCH[arch]) =>
    filterVerdict(filter, { nr, arch: auditArch, args: [-100, 0x7fff0000, 0] });

  it('hands every path syscall the arch has to the listener', () => {
    const names = Object.keys(TRACED_SYSCALLS).filter(traced);
    expect(names.length).toBeGreaterThan(8);
    for (const name of names) expect(verdict(SYSCALL_NR[arch][name]), name).toBe('USER_NOTIF');
  });

  it('allows everything else, the jail-denied calls included', () => {
    for (const everydayNr of Object.values(EVERYDAY_NR[arch])) {
      expect(verdict(everydayNr)).toBe('ALLOW');
    }
    for (const name of ['socket', 'ptrace', 'clone', 'kill', 'chdir']) {
      if (Object.hasOwn(SYSCALL_NR[arch], name))
        expect(verdict(SYSCALL_NR[arch][name])).toBe('ALLOW');
    }
  });

  it('allows a foreign arch and x32 calls instead of killing them: it watches, not confines', () => {
    for (const auditArch of [AUDIT_ARCH_I386, AUDIT_ARCH_ARM]) {
      expect(verdict(SYSCALL_NR[arch].openat, auditArch)).toBe('ALLOW');
    }
    if (arch === 'x86_64') expect(verdict(0x40000000 | SYSCALL_NR.x86_64.openat)).toBe('ALLOW');
  });

  it('says where the path is for each traced syscall: arg 1 after a dirfd, else arg 0', () => {
    const byNumber = tracedSyscalls(arch);
    for (const [nr, { name, pathArg }] of byNumber) {
      expect(SYSCALL_NR[arch][name]).toBe(nr);
      expect(pathArg).toBe(PATH_FIRST.includes(name) ? 0 : 1);
    }
    expect(byNumber.get(SYSCALL_NR[arch].openat)).toEqual({ name: 'openat', pathArg: 1 });
    expect(byNumber.get(SYSCALL_NR[arch].execve)).toEqual({ name: 'execve', pathArg: 0 });
    if (arch === 'arm64')
      expect([...byNumber.values()].map(entry => entry.name)).not.toContain('open');
  });

  it('starts with the arch check and ends in ALLOW', () => {
    const program = decodeFilter(filter);
    expect(program[0]).toEqual(stmt(BPF_OP.LD_W_ABS, SECCOMP_DATA.ARCH));
    expect(program[2]).toEqual(stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW));
    expect(program.at(-1)).toEqual(stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW));
  });
});

describe('x32 syscalls', () => {
  const X32_BIT = 0x40000000;

  it('kills them on x86_64', () => {
    const filter = buildSeccompFilter('x86_64', { denyExec: true, ownPid: OWN_PID });
    for (const x32Nr of [X32_BIT, X32_BIT | 1, X32_BIT | SYSCALL_NR.x86_64.socket, 0xffffffff]) {
      expect(filterVerdict(filter, { nr: x32Nr, arch: AUDIT_ARCH.x86_64 })).toBe('KILL_PROCESS');
    }
    expect(filterVerdict(filter, { nr: X32_BIT - 1, arch: AUDIT_ARCH.x86_64 })).toBe('ALLOW');
  });

  it('has no rule on arm64, which has no x32 ABI (the kernel answers ENOSYS)', () => {
    const filter = buildSeccompFilter('arm64', { denyExec: true, ownPid: OWN_PID });
    expect(filterVerdict(filter, { nr: X32_BIT | 1, arch: AUDIT_ARCH.arm64 })).toBe('ALLOW');
  });
});

describe('assemble', () => {
  const allow = stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW);

  it('packs little-endian sock_filter entries', () => {
    const bytes = assemble([jump(BPF_OP.JEQ_K, 0x11223344, 1, 0), allow, allow]);
    expect(bytes.length).toBe(24);
    expect([...bytes.subarray(0, 8)]).toEqual([0x15, 0x00, 0x01, 0x00, 0x44, 0x33, 0x22, 0x11]);
  });

  it('refuses jumps over 255 instructions or past the end', () => {
    expect(() => assemble([jump(BPF_OP.JEQ_K, 1, 256, 0), allow])).toThrow(/255/);
    expect(() => assemble([jump(BPF_OP.JEQ_K, 1, 0, 1), allow])).toThrow(/past the end/);
  });

  it('refuses an empty or oversized program and one that does not end in a return', () => {
    expect(() => assemble([])).toThrow(/instructions/);
    expect(() => assemble(new Array(BPF_MAXINSNS + 1).fill(allow))).toThrow(/instructions/);
    expect(() => assemble([allow, stmt(BPF_OP.LD_W_ABS, 0)])).toThrow(/return/);
  });

  it('builds filters the interpreter can run, such as a Docker-style namespace rule', () => {
    const unshareNr = SYSCALL_NR.x86_64.unshare;
    const filter = assemble([
      stmt(BPF_OP.LD_W_ABS, SECCOMP_DATA.NR),
      jump(BPF_OP.JEQ_K, unshareNr, 0, 1),
      stmt(BPF_OP.RET_K, SECCOMP_RET.ERRNO | 1),
      allow,
    ]);
    expect(filterVerdict(filter, { nr: unshareNr, arch: AUDIT_ARCH.x86_64 })).toBe('EPERM');
    expect(filterVerdict(filter, { nr: 0, arch: AUDIT_ARCH.x86_64 })).toBe('ALLOW');
  });
});

describe('the test interpreter', () => {
  it('fails on an opcode the filter never emits', () => {
    const BPF_ALU_AND_K = 0x54;
    const filter = assemble([stmt(BPF_ALU_AND_K, 1), stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW)]);
    expect(() => runFilter(filter, { nr: 0, arch: AUDIT_ARCH.x86_64 })).toThrow(/opcode 0x54/);
  });

  it('fails on a load outside seccomp_data', () => {
    const filter = assemble([stmt(BPF_OP.LD_W_ABS, 64), stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW)]);
    expect(() => runFilter(filter, { nr: 0, arch: AUDIT_ARCH.x86_64 })).toThrow(/load offset/);
  });
});
