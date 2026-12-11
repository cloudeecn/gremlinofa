/**
 * Syscall numbers and argument constants for the jail's seccomp filter, the
 * startup trace's filter and the launcher's raw syscalls, per supported arch.
 *
 * Taken once from the kernel's tables, which are stable ABI: x86_64 from
 * `asm/unistd_64.h`, arm64 from `asm-generic/unistd.h` (arm64 uses the
 * generic table). Syscalls from 424 on (`pidfd_send_signal`, kernel 5.1) have
 * one number on every arch; the ones newer than this box's headers
 * (`setxattrat` 463, `removexattrat` 466, `open_tree_attr` 467,
 * `file_setattr` 469) come from the kernel's `syscall.tbl` and were checked
 * live on Linux 6.18. Every name in `shared/protocol/jsJailPolicy.ts` and
 * in `TRACED_SYSCALLS` (`seccompFilter.ts`) must be here for both arches, or
 * listed in `ABSENT_SYSCALLS` for an arch that doesn't have it; the compiler
 * refuses to build a filter otherwise.
 */

import type { JailArch } from './jailProtocol';

/** The jail's arch for a `process.arch` value, or null where there's no table. */
export function jailArch(nodeArch: string = process.arch): JailArch | null {
  if (nodeArch === 'x64') return 'x86_64';
  if (nodeArch === 'arm64') return 'arm64';
  return null;
}

/** `seccomp_data.arch` of native 64-bit little-endian syscalls (`AUDIT_ARCH_*`). */
export const AUDIT_ARCH: Readonly<Record<JailArch, number>> = {
  x86_64: 0xc000003e,
  arm64: 0xc00000b7,
};

export const SYSCALL_NR: Readonly<Record<JailArch, Readonly<Record<string, number>>>> = {
  x86_64: {
    // Deny set
    socket: 41,
    socketpair: 53,
    connect: 42,
    execve: 59,
    execveat: 322,
    ptrace: 101,
    process_vm_readv: 310,
    process_vm_writev: 311,
    process_madvise: 440,
    kcmp: 312,
    pidfd_open: 434,
    pidfd_getfd: 438,
    pidfd_send_signal: 424,
    tkill: 200,
    io_uring_setup: 425,
    bpf: 321,
    userfaultfd: 323,
    perf_event_open: 298,
    keyctl: 250,
    add_key: 248,
    request_key: 249,
    syslog: 103,
    unshare: 272,
    setns: 308,
    mount: 165,
    umount2: 166,
    pivot_root: 155,
    chroot: 161,
    fsopen: 430,
    fsconfig: 431,
    fsmount: 432,
    fspick: 433,
    move_mount: 429,
    open_tree: 428,
    mount_setattr: 442,
    listmount: 458,
    statmount: 457,
    name_to_handle_at: 303,
    open_by_handle_at: 304,
    truncate: 76,
    chmod: 90,
    fchmod: 91,
    fchmodat: 268,
    fchmodat2: 452,
    chown: 92,
    fchown: 93,
    lchown: 94,
    fchownat: 260,
    utime: 132,
    utimes: 235,
    futimesat: 261,
    utimensat: 280,
    setxattr: 188,
    lsetxattr: 189,
    fsetxattr: 190,
    setxattrat: 463,
    removexattr: 197,
    lremovexattr: 198,
    fremovexattr: 199,
    removexattrat: 466,
    file_setattr: 469,
    inotify_init: 253,
    inotify_init1: 294,
    inotify_add_watch: 254,
    fanotify_init: 300,
    fanotify_mark: 301,
    fork: 57,
    vfork: 58,
    open_tree_attr: 467,
    shmget: 29,
    shmat: 30,
    shmctl: 31,
    msgget: 68,
    msgsnd: 69,
    msgrcv: 70,
    msgctl: 71,
    semget: 64,
    semop: 65,
    semtimedop: 220,
    semctl: 66,
    // Argument rules
    kill: 62,
    tgkill: 234,
    rt_sigqueueinfo: 129,
    rt_tgsigqueueinfo: 297,
    prlimit64: 302,
    fcntl: 72,
    ioctl: 16,
    clone: 56,
    clone3: 435,
    // Launcher calls libc doesn't wrap everywhere
    seccomp: 317,
    landlock_create_ruleset: 444,
    landlock_add_rule: 445,
    landlock_restrict_self: 446,
    capset: 126,
    capget: 125,
    close_range: 436,
    // Calls the startup trace stops on (`buildTraceFilter`)
    open: 2,
    stat: 4,
    lstat: 6,
    access: 21,
    readlink: 89,
    openat: 257,
    newfstatat: 262,
    readlinkat: 267,
    faccessat: 269,
    statx: 332,
    openat2: 437,
    faccessat2: 439,
  },
  arm64: {
    // Deny set
    socket: 198,
    socketpair: 199,
    connect: 203,
    execve: 221,
    execveat: 281,
    ptrace: 117,
    process_vm_readv: 270,
    process_vm_writev: 271,
    process_madvise: 440,
    kcmp: 272,
    pidfd_open: 434,
    pidfd_getfd: 438,
    pidfd_send_signal: 424,
    tkill: 130,
    io_uring_setup: 425,
    bpf: 280,
    userfaultfd: 282,
    perf_event_open: 241,
    keyctl: 219,
    add_key: 217,
    request_key: 218,
    syslog: 116,
    unshare: 97,
    setns: 268,
    mount: 40,
    umount2: 39,
    pivot_root: 41,
    chroot: 51,
    fsopen: 430,
    fsconfig: 431,
    fsmount: 432,
    fspick: 433,
    move_mount: 429,
    open_tree: 428,
    mount_setattr: 442,
    listmount: 458,
    statmount: 457,
    name_to_handle_at: 264,
    open_by_handle_at: 265,
    truncate: 45,
    fchmod: 52,
    fchmodat: 53,
    fchmodat2: 452,
    fchown: 55,
    fchownat: 54,
    utimensat: 88,
    setxattr: 5,
    lsetxattr: 6,
    fsetxattr: 7,
    setxattrat: 463,
    removexattr: 14,
    lremovexattr: 15,
    fremovexattr: 16,
    removexattrat: 466,
    file_setattr: 469,
    inotify_init1: 26,
    inotify_add_watch: 27,
    fanotify_init: 262,
    fanotify_mark: 263,
    open_tree_attr: 467,
    shmget: 194,
    shmat: 196,
    shmctl: 195,
    msgget: 186,
    msgsnd: 189,
    msgrcv: 188,
    msgctl: 187,
    semget: 190,
    semop: 193,
    semtimedop: 192,
    semctl: 191,
    // Argument rules
    kill: 129,
    tgkill: 131,
    rt_sigqueueinfo: 138,
    rt_tgsigqueueinfo: 240,
    prlimit64: 261,
    fcntl: 25,
    ioctl: 29,
    clone: 220,
    clone3: 435,
    // Launcher calls libc doesn't wrap everywhere
    seccomp: 277,
    landlock_create_ruleset: 444,
    landlock_add_rule: 445,
    landlock_restrict_self: 446,
    capset: 91,
    capget: 90,
    close_range: 436,
    // Calls the startup trace stops on (`buildTraceFilter`)
    openat: 56,
    newfstatat: 79,
    readlinkat: 78,
    faccessat: 48,
    statx: 291,
    openat2: 437,
    faccessat2: 439,
  },
};

/**
 * Policy and traced names an arch has no syscall for: the generic table
 * arm64 uses never had these old calls, only their `*at` / `*1` forms
 * (`fchmodat`, `fchownat`, `utimensat`, `inotify_init1`, `openat`,
 * `newfstatat`, `faccessat`, `readlinkat`) and `clone` in place of `fork`.
 * The filters skip them there; nothing can call what doesn't exist.
 */
export const ABSENT_SYSCALLS: Readonly<Record<JailArch, readonly string[]>> = {
  x86_64: [],
  arm64: [
    'chmod',
    'chown',
    'lchown',
    'utime',
    'utimes',
    'futimesat',
    'inotify_init',
    'fork',
    'vfork',
    'open',
    'stat',
    'lstat',
    'access',
    'readlink',
  ],
};

/**
 * Command values `JAIL_DENIED_COMMANDS` names. Both arches take them from
 * `asm-generic/fcntl.h` and `asm-generic/sockios.h`.
 */
export const COMMAND_VALUES: Readonly<Record<JailArch, Readonly<Record<string, number>>>> = {
  x86_64: { F_SETOWN: 8, F_SETOWN_EX: 15, FIOSETOWN: 0x8901, SIOCSPGRP: 0x8902 },
  arm64: { F_SETOWN: 8, F_SETOWN_EX: 15, FIOSETOWN: 0x8901, SIOCSPGRP: 0x8902 },
};

/** The syscall's number on `arch`; throws for a name the table lacks. */
export function syscallNumber(arch: JailArch, name: string): number {
  const nr = Object.hasOwn(SYSCALL_NR[arch], name) ? SYSCALL_NR[arch][name] : undefined;
  if (nr === undefined) throw new Error(`No ${arch} syscall number for ${name}`);
  return nr;
}

/**
 * A policy or traced syscall's number on `arch`, or null when the arch has
 * no such syscall (`ABSENT_SYSCALLS`). Throws for a name neither table knows.
 */
export function policySyscallNumber(arch: JailArch, name: string): number | null {
  if (ABSENT_SYSCALLS[arch].includes(name)) return null;
  return syscallNumber(arch, name);
}

/** The command's value on `arch`; throws for a name the table lacks. */
export function commandValue(arch: JailArch, name: string): number {
  const value = Object.hasOwn(COMMAND_VALUES[arch], name) ? COMMAND_VALUES[arch][name] : undefined;
  if (value === undefined) throw new Error(`No ${arch} value for ${name}`);
  return value;
}
