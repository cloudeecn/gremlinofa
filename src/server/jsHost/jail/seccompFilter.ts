/**
 * Compiles the jail's seccomp policy (`shared/protocol/jsJailPolicy.ts`) into
 * a classic BPF program for `seccomp(SECCOMP_SET_MODE_FILTER)`.
 *
 * Layout: check the audit arch (anything else, such as i386 through
 * `int 0x80` on x86_64, kills the process), load the syscall number, kill x32
 * calls on x86_64, then one short block per rule, each ending in returns, and
 * ALLOW at the end. A denied name the arch doesn't have (arm64 has no
 * `chmod` or `fork`) gets no block. Blocks never fall through into each other, so no jump
 * spans more than a few instructions and the number never needs reloading.
 * Rules read the low 32 bits of an argument: the kernel truncates `pid_t`,
 * `int` commands and `clone` flags to that, so the high word can't sneak a
 * different value past a compare.
 *
 * Every syscall a rule doesn't name reaches ALLOW having read only the arch
 * and the number, so the kernel's seccomp action cache (5.11+) can answer
 * ALLOW for it without running the filter.
 *
 * The startup trace's filter (`buildTraceFilter`) is a second, much
 * smaller program: it hands the path syscalls to a listener and allows the
 * rest.
 *
 * Server code, but no koffi: it builds bytes, the launcher, the host and the
 * tracer install them.
 */

import {
  JAIL_DENIED_COMMANDS,
  JAIL_DENIED_SYSCALLS,
  JAIL_EXEC_SYSCALLS,
  JAIL_RLIMIT_SYSCALLS,
  JAIL_SIGNAL_SYSCALLS,
} from '../../../shared/protocol/jsJailPolicy';
import type { JailArch } from './jailProtocol';
import { AUDIT_ARCH, commandValue, policySyscallNumber, syscallNumber } from './syscallTables';

/** One `struct sock_filter`. */
export interface SockFilterInsn {
  code: number;
  jt: number;
  jf: number;
  k: number;
}

/** The classic BPF opcodes the filter uses. */
export const BPF_OP = {
  /** A = 32-bit word at offset k of `seccomp_data` (BPF_LD | BPF_W | BPF_ABS) */
  LD_W_ABS: 0x20,
  /** A == k (BPF_JMP | BPF_JEQ | BPF_K) */
  JEQ_K: 0x15,
  /** A >= k, unsigned (BPF_JMP | BPF_JGE | BPF_K) */
  JGE_K: 0x35,
  /** A & k != 0 (BPF_JMP | BPF_JSET | BPF_K) */
  JSET_K: 0x45,
  /** Return k (BPF_RET | BPF_K) */
  RET_K: 0x06,
} as const;

export const SECCOMP_RET = {
  KILL_PROCESS: 0x80000000,
  ERRNO: 0x00050000,
  /** Stop the caller until the listener answers (`buildTraceFilter`) */
  USER_NOTIF: 0x7fc00000,
  ALLOW: 0x7fff0000,
} as const;

/** Offsets into `struct seccomp_data`. */
export const SECCOMP_DATA = {
  NR: 0,
  ARCH: 4,
  /** Size of the struct; a load must end inside it */
  SIZE: 64,
} as const;

/** Offset of the low 32 bits of `args[index]` (both jail arches are little-endian). */
export function argLowOffset(index: number): number {
  return 16 + 8 * index;
}

const BPF_CLASS_MASK = 0x07;
const BPF_CLASS_JMP = 0x05;
const BPF_CLASS_RET = 0x06;

/** The kernel's cap on a classic BPF program's length. */
export const BPF_MAXINSNS = 4096;
/** Bytes per instruction: u16 code, u8 jt, u8 jf, u32 k. */
export const SOCK_FILTER_SIZE = 8;

/** Errno values the filter returns; the same on x86_64 and arm64. */
export const FILTER_ERRNO = { EPERM: 1, ENOSYS: 38 } as const;

/** x86_64's x32 ABI: same audit arch, syscall numbers with this bit set. */
const X32_SYSCALL_BIT = 0x40000000;

/**
 * Every `CLONE_NEW*` flag `clone` accepts: NEWNS, NEWCGROUP, NEWUTS, NEWIPC,
 * NEWUSER, NEWPID, NEWNET. `CLONE_NEWTIME` (0x80) only works with `clone3`
 * and `unshare`, which the filter denies outright.
 */
export const CLONE_NAMESPACE_FLAGS = 0x7e020000;

/** A thread of the caller's process, not a process of its own. */
export const CLONE_THREAD = 0x00010000;

export function stmt(code: number, k: number): SockFilterInsn {
  return { code, jt: 0, jf: 0, k };
}

/** A conditional jump: `jt` / `jf` count instructions to skip after this one. */
export function jump(code: number, k: number, jt: number, jf: number): SockFilterInsn {
  return { code, jt, jf, k };
}

export function seccompErrno(errno: number): number {
  return SECCOMP_RET.ERRNO | (errno & 0xffff);
}

function isUint(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

/**
 * Packs a program into the `sock_filter` array the kernel takes, after the
 * checks the kernel would otherwise fail it on: length, field ranges, every
 * jump landing inside the program, and a return at the end.
 */
export function assemble(program: readonly SockFilterInsn[]): Buffer {
  if (program.length === 0 || program.length > BPF_MAXINSNS) {
    throw new Error(`BPF program has ${program.length} instructions (1 to ${BPF_MAXINSNS})`);
  }
  const bytes = Buffer.alloc(program.length * SOCK_FILTER_SIZE);
  program.forEach((insn, index) => {
    if (!isUint(insn.code, 0xffff) || !isUint(insn.k, 0xffffffff)) {
      throw new Error(`BPF instruction ${index} has a bad code or k`);
    }
    if (!isUint(insn.jt, 0xff) || !isUint(insn.jf, 0xff)) {
      throw new Error(`BPF instruction ${index} jumps more than 255 instructions`);
    }
    const isJump = (insn.code & BPF_CLASS_MASK) === BPF_CLASS_JMP;
    if (isJump && index + 1 + Math.max(insn.jt, insn.jf) >= program.length) {
      throw new Error(`BPF instruction ${index} jumps past the end`);
    }
    const offset = index * SOCK_FILTER_SIZE;
    bytes.writeUInt16LE(insn.code, offset);
    bytes.writeUInt8(insn.jt, offset + 2);
    bytes.writeUInt8(insn.jf, offset + 3);
    bytes.writeUInt32LE(insn.k, offset + 4);
  });
  if ((program[program.length - 1].code & BPF_CLASS_MASK) !== BPF_CLASS_RET) {
    throw new Error('BPF program must end with a return');
  }
  return bytes;
}

/** `nr` → `action`; anything else goes on to the next block. */
function syscallBlock(nr: number, action: number): SockFilterInsn[] {
  return [jump(BPF_OP.JEQ_K, nr, 0, 1), stmt(BPF_OP.RET_K, action)];
}

/**
 * `nr` → compare the low word of `args[argIndex]` with `values`: a match
 * returns `onMatch`, anything else `onOther`.
 */
function argumentBlock(
  nr: number,
  argIndex: number,
  values: readonly number[],
  onMatch: number,
  onOther: number
): SockFilterInsn[] {
  const count = values.length;
  return [
    jump(BPF_OP.JEQ_K, nr, 0, count + 3),
    stmt(BPF_OP.LD_W_ABS, argLowOffset(argIndex)),
    // Value i jumps over the values after it and the `onOther` return.
    ...values.map((value, i) => jump(BPF_OP.JEQ_K, value >>> 0, count - i, 0)),
    stmt(BPF_OP.RET_K, onOther),
    stmt(BPF_OP.RET_K, onMatch),
  ];
}

/**
 * `clone` → ALLOW for a thread without namespace flags, EPERM otherwise. A
 * forked process would leave the host's pid behind: without the pid
 * namespace, killing the host doesn't take it down, and it keeps the
 * host's stdio, so the server never sees the host's pipes close.
 */
function cloneBlock(nr: number): SockFilterInsn[] {
  const eperm = seccompErrno(FILTER_ERRNO.EPERM);
  return [
    jump(BPF_OP.JEQ_K, nr, 0, 5),
    stmt(BPF_OP.LD_W_ABS, argLowOffset(0)),
    jump(BPF_OP.JSET_K, CLONE_NAMESPACE_FLAGS, 2, 0),
    jump(BPF_OP.JSET_K, CLONE_THREAD, 0, 1),
    stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW),
    stmt(BPF_OP.RET_K, eperm),
  ];
}

export interface SeccompFilterOptions {
  /** Deny the exec pair too: true for the host's own filter, false for the launcher's */
  denyExec: boolean;
  /** The pid the process sees as its own (1 inside the pid namespace) */
  ownPid: number;
}

/** The program `buildSeccompFilter` assembles. */
export function buildSeccompProgram(
  arch: JailArch,
  options: SeccompFilterOptions
): SockFilterInsn[] {
  const { denyExec, ownPid } = options;
  // pid 0 and negative pids name process groups; the rules must name one process.
  if (!Number.isInteger(ownPid) || ownPid <= 0 || ownPid > 0x7fffffff) {
    throw new Error(`ownPid must be a positive pid, got ${ownPid}`);
  }
  const eperm = seccompErrno(FILTER_ERRNO.EPERM);
  const program: SockFilterInsn[] = [
    stmt(BPF_OP.LD_W_ABS, SECCOMP_DATA.ARCH),
    jump(BPF_OP.JEQ_K, AUDIT_ARCH[arch], 1, 0),
    stmt(BPF_OP.RET_K, SECCOMP_RET.KILL_PROCESS),
    stmt(BPF_OP.LD_W_ABS, SECCOMP_DATA.NR),
  ];
  if (arch === 'x86_64') {
    program.push(
      jump(BPF_OP.JGE_K, X32_SYSCALL_BIT, 0, 1),
      stmt(BPF_OP.RET_K, SECCOMP_RET.KILL_PROCESS)
    );
  }
  for (const { name } of JAIL_DENIED_SYSCALLS) {
    if (!denyExec && JAIL_EXEC_SYSCALLS.includes(name)) continue;
    const nr = policySyscallNumber(arch, name);
    if (nr !== null) program.push(...syscallBlock(nr, eperm));
  }
  // clone3 passes its flags in memory seccomp can't read; ENOSYS makes libc use clone.
  program.push(...syscallBlock(syscallNumber(arch, 'clone3'), seccompErrno(FILTER_ERRNO.ENOSYS)));
  program.push(...cloneBlock(syscallNumber(arch, 'clone')));
  for (const { name } of JAIL_SIGNAL_SYSCALLS) {
    program.push(
      ...argumentBlock(syscallNumber(arch, name), 0, [ownPid], SECCOMP_RET.ALLOW, eperm)
    );
  }
  for (const { name } of JAIL_RLIMIT_SYSCALLS) {
    program.push(
      ...argumentBlock(syscallNumber(arch, name), 0, [0, ownPid], SECCOMP_RET.ALLOW, eperm)
    );
  }
  for (const rule of JAIL_DENIED_COMMANDS) {
    const values = rule.commands.map(command => commandValue(arch, command));
    program.push(
      ...argumentBlock(syscallNumber(arch, rule.name), rule.arg, values, eperm, SECCOMP_RET.ALLOW)
    );
  }
  program.push(stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW));
  return program;
}

/**
 * The jail's filter as a `sock_filter` array, ready for
 * `seccomp(SECCOMP_SET_MODE_FILTER, flags, &{ len: bytes.length / 8, filter })`.
 */
export function buildSeccompFilter(arch: JailArch, options: SeccompFilterOptions): Buffer {
  return assemble(buildSeccompProgram(arch, options));
}

// ---------------------------------------------------------------------------
// Startup trace
// ---------------------------------------------------------------------------

/**
 * Syscalls the startup trace (`tracer.ts`) stops on, each with the index of
 * the argument that holds the path. The `*at` forms, `statx`, `openat2` and
 * `execveat` take a dirfd in argument 0 that a relative path starts from.
 */
export const TRACED_SYSCALLS: Readonly<Record<string, 0 | 1>> = {
  open: 0,
  stat: 0,
  lstat: 0,
  access: 0,
  readlink: 0,
  execve: 0,
  openat: 1,
  openat2: 1,
  newfstatat: 1,
  statx: 1,
  faccessat: 1,
  faccessat2: 1,
  readlinkat: 1,
  execveat: 1,
};

/** The traced syscalls `arch` has, by number. */
export function tracedSyscalls(arch: JailArch): Map<number, { name: string; pathArg: 0 | 1 }> {
  const byNumber = new Map<number, { name: string; pathArg: 0 | 1 }>();
  for (const [name, pathArg] of Object.entries(TRACED_SYSCALLS)) {
    const nr = policySyscallNumber(arch, name);
    if (nr !== null) byNumber.set(nr, { name, pathArg });
  }
  return byNumber;
}

/**
 * The startup trace's filter: every traced syscall goes to the listener,
 * everything else is allowed. A foreign arch and x32 calls are allowed
 * rather than killed: the trace watches a trusted Node, it doesn't confine
 * it, and a call it can't name has no path to record.
 */
export function buildTraceProgram(arch: JailArch): SockFilterInsn[] {
  const program: SockFilterInsn[] = [
    stmt(BPF_OP.LD_W_ABS, SECCOMP_DATA.ARCH),
    jump(BPF_OP.JEQ_K, AUDIT_ARCH[arch], 1, 0),
    stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW),
    stmt(BPF_OP.LD_W_ABS, SECCOMP_DATA.NR),
  ];
  if (arch === 'x86_64') {
    program.push(jump(BPF_OP.JGE_K, X32_SYSCALL_BIT, 0, 1), stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW));
  }
  for (const nr of tracedSyscalls(arch).keys()) {
    program.push(...syscallBlock(nr, SECCOMP_RET.USER_NOTIF));
  }
  program.push(stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW));
  return program;
}

/** `buildTraceProgram` as a `sock_filter` array, for `SECCOMP_FILTER_FLAG_NEW_LISTENER`. */
export function buildTraceFilter(arch: JailArch): Buffer {
  return assemble(buildTraceProgram(arch));
}
