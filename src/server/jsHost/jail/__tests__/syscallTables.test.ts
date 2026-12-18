import { describe, expect, it } from 'vitest';
import { jailPolicySyscallNames } from '../../../../shared/protocol/jsJailPolicy';
import type { JailArch } from '../jailProtocol';
import { TRACED_SYSCALLS } from '../seccompFilter';
import {
  ABSENT_SYSCALLS,
  AUDIT_ARCH,
  COMMAND_VALUES,
  SYSCALL_NR,
  commandValue,
  jailArch,
  policySyscallNumber,
  syscallNumber,
} from '../syscallTables';

const ARCHES: readonly JailArch[] = ['x86_64', 'arm64'];

/** Raw syscalls the launcher makes through koffi. */
const LAUNCHER_SYSCALLS = [
  'seccomp',
  'landlock_create_ruleset',
  'landlock_add_rule',
  'landlock_restrict_self',
  'pivot_root',
  'capset',
];

/** x86_64 numbers the working prototypes (`lock2.cjs`, `nsjail.cjs`) used. */
const PROTOTYPE_X86_64: Record<string, number> = {
  socket: 41,
  socketpair: 53,
  connect: 42,
  ptrace: 101,
  process_vm_readv: 310,
  process_vm_writev: 311,
  io_uring_setup: 425,
  bpf: 321,
  userfaultfd: 323,
  perf_event_open: 298,
  unshare: 272,
  setns: 308,
  mount: 165,
  keyctl: 250,
  add_key: 248,
  execve: 59,
  execveat: 322,
  tkill: 200,
  pidfd_send_signal: 424,
  pidfd_open: 434,
  pidfd_getfd: 438,
  kcmp: 312,
  kill: 62,
  tgkill: 234,
  rt_sigqueueinfo: 129,
  rt_tgsigqueueinfo: 297,
  clone: 56,
  clone3: 435,
  seccomp: 317,
  landlock_create_ruleset: 444,
  landlock_add_rule: 445,
  landlock_restrict_self: 446,
  pivot_root: 155,
  capset: 126,
};

/** x86_64 numbers the startup-trace prototype (`tracer.cjs`) ran with on Linux 6.18. */
const TRACE_PROTOTYPE_X86_64: Record<string, number> = {
  open: 2,
  stat: 4,
  lstat: 6,
  access: 21,
  execve: 59,
  readlink: 89,
  openat: 257,
  newfstatat: 262,
  readlinkat: 267,
  faccessat: 269,
  execveat: 322,
  statx: 332,
  openat2: 437,
  faccessat2: 439,
};

/** arm64's traced calls from `asm-generic/unistd.h` (`newfstatat` is `__NR3264_fstatat`). */
const TRACE_GENERIC_ARM64: Record<string, number> = {
  faccessat: 48,
  openat: 56,
  readlinkat: 78,
  newfstatat: 79,
  execve: 221,
  execveat: 281,
  statx: 291,
  openat2: 437,
  faccessat2: 439,
};

/** The traced calls the generic table never had; arm64 reaches them only through the `*at` forms. */
const TRACE_ABSENT_ARM64 = ['open', 'stat', 'lstat', 'access', 'readlink'];

describe('jailArch', () => {
  it('maps the Node arches that have a table', () => {
    expect(jailArch('x64')).toBe('x86_64');
    expect(jailArch('arm64')).toBe('arm64');
    for (const other of ['ia32', 'arm', 'riscv64', 'ppc64', 's390x', 'loong64']) {
      expect(jailArch(other)).toBeNull();
    }
  });

  it('defaults to the running process', () => {
    expect(jailArch()).toBe(jailArch(process.arch));
  });
});

describe('syscall tables', () => {
  it('uses the 64-bit little-endian audit arches', () => {
    expect(AUDIT_ARCH.x86_64).toBe(0xc000003e);
    expect(AUDIT_ARCH.arm64).toBe(0xc00000b7);
  });

  it.each(ARCHES)(
    'has every policy, launcher and traced syscall on %s, or lists it as absent',
    arch => {
      for (const name of [
        ...jailPolicySyscallNames(),
        ...LAUNCHER_SYSCALLS,
        ...Object.keys(TRACED_SYSCALLS),
      ]) {
        if (ABSENT_SYSCALLS[arch].includes(name)) {
          expect(SYSCALL_NR[arch], name).not.toHaveProperty(name);
          expect(policySyscallNumber(arch, name)).toBeNull();
          continue;
        }
        expect(SYSCALL_NR[arch], name).toHaveProperty(name);
        expect(syscallNumber(arch, name)).toBe(SYSCALL_NR[arch][name]);
        expect(policySyscallNumber(arch, name)).toBe(SYSCALL_NR[arch][name]);
      }
    }
  );

  it('lists as absent only policy and traced names, never the calls the filter needs to see', () => {
    const named = [...jailPolicySyscallNames(), ...Object.keys(TRACED_SYSCALLS)];
    for (const arch of ARCHES) {
      for (const name of ABSENT_SYSCALLS[arch]) expect(named, name).toContain(name);
    }
    expect(ABSENT_SYSCALLS.arm64).not.toContain('clone');
    expect(() => policySyscallNumber('arm64', 'no_such_syscall')).toThrow(/no_such_syscall/);
  });

  it('has the numbers newer than the build headers (checked live on Linux 6.18)', () => {
    for (const arch of ARCHES) {
      expect(SYSCALL_NR[arch]).toMatchObject({
        setxattrat: 463,
        removexattrat: 466,
        open_tree_attr: 467,
        file_setattr: 469,
      });
    }
  });

  it.each(ARCHES)('gives every name its own number on %s', arch => {
    const numbers = Object.values(SYSCALL_NR[arch]);
    expect(new Set(numbers).size).toBe(numbers.length);
    for (const nr of numbers) expect(Number.isInteger(nr) && nr >= 0 && nr < 1024).toBe(true);
  });

  it('matches the numbers the prototypes ran with', () => {
    for (const [name, nr] of Object.entries({ ...PROTOTYPE_X86_64, ...TRACE_PROTOTYPE_X86_64 })) {
      expect(SYSCALL_NR.x86_64[name], name).toBe(nr);
    }
  });

  it("has arm64's traced calls from the generic table, and none of the old path calls", () => {
    for (const [name, nr] of Object.entries(TRACE_GENERIC_ARM64)) {
      expect(SYSCALL_NR.arm64[name], name).toBe(nr);
    }
    for (const name of TRACE_ABSENT_ARM64) {
      expect(ABSENT_SYSCALLS.arm64).toContain(name);
      expect(policySyscallNumber('arm64', name)).toBeNull();
    }
    expect(Object.keys(TRACE_GENERIC_ARM64).sort()).toEqual(
      Object.keys(TRACED_SYSCALLS)
        .filter(name => !TRACE_ABSENT_ARM64.includes(name))
        .sort()
    );
  });

  it('shares the unified numbers (424 and up) across arches', () => {
    for (const [name, nr] of Object.entries(SYSCALL_NR.x86_64)) {
      if (nr >= 424) expect(SYSCALL_NR.arm64[name], name).toBe(nr);
    }
    for (const [name, nr] of Object.entries(SYSCALL_NR.arm64)) {
      if (nr >= 424) expect(SYSCALL_NR.x86_64[name], name).toBe(nr);
    }
  });

  it('has the same names on both arches, apart from the absent ones', () => {
    expect([...Object.keys(SYSCALL_NR.arm64), ...ABSENT_SYSCALLS.arm64].sort()).toEqual(
      [...Object.keys(SYSCALL_NR.x86_64), ...ABSENT_SYSCALLS.x86_64].sort()
    );
    expect(Object.keys(COMMAND_VALUES.arm64).sort()).toEqual(
      Object.keys(COMMAND_VALUES.x86_64).sort()
    );
  });

  it('throws for a name without a number instead of dropping the rule', () => {
    expect(() => syscallNumber('x86_64', 'no_such_syscall')).toThrow(/no_such_syscall/);
    expect(() => syscallNumber('arm64', 'toString')).toThrow(/toString/);
    expect(() => commandValue('arm64', 'F_NOPE')).toThrow(/F_NOPE/);
    expect(commandValue('x86_64', 'F_SETOWN')).toBe(8);
  });
});
