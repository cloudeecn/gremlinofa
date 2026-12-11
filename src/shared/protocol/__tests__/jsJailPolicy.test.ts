import { describe, expect, it } from 'vitest';
import {
  JAIL_CLONE_RULE,
  JAIL_DENIED_COMMANDS,
  JAIL_DENIED_SYSCALLS,
  JAIL_DENYLIST_CAVEAT,
  JAIL_EXEC_SYSCALLS,
  JAIL_RLIMIT_SYSCALLS,
  JAIL_SIGNAL_SYSCALLS,
  jailPolicySyscallNames,
} from '../jsJailPolicy';

const deniedNames = JAIL_DENIED_SYSCALLS.map(rule => rule.name);

/**
 * Syscalls the engine host makes while running (Node startup, libuv's loop and
 * thread pool, V8's threads, the launcher's own calls before exec). Denying one
 * breaks the jail everywhere.
 */
const HOST_RUNTIME_SYSCALLS = [
  'read',
  'write',
  'openat',
  'close',
  'mmap',
  'munmap',
  'mprotect',
  'madvise',
  'futex',
  'epoll_wait',
  'epoll_pwait',
  'epoll_ctl',
  'eventfd2',
  'clone',
  'clone3',
  'prctl',
  'seccomp',
  'landlock_create_ruleset',
  'landlock_add_rule',
  'landlock_restrict_self',
  'getrandom',
  'rt_sigaction',
  'rt_sigprocmask',
  'fcntl',
  'ioctl',
  'prlimit64',
  'kill',
  'tgkill',
  'sched_yield',
  'statx',
  'newfstatat',
  'getdents64',
  'pipe2',
  'dup3',
  'wait4',
  'exit_group',
];

describe('jsJailPolicy', () => {
  it('keeps the design deny set', () => {
    const designSet = [
      'socket',
      'socketpair',
      'connect',
      'execve',
      'execveat',
      'ptrace',
      'process_vm_readv',
      'process_vm_writev',
      'io_uring_setup',
      'bpf',
      'userfaultfd',
      'perf_event_open',
      'unshare',
      'setns',
      'mount',
      'keyctl',
      'add_key',
      'tkill',
      'pidfd_open',
      'pidfd_getfd',
      'pidfd_send_signal',
      'kcmp',
      'shmget',
      'shmat',
      'shmctl',
      'msgget',
      'msgsnd',
      'msgrcv',
      'msgctl',
      'semget',
      'semop',
      'semtimedop',
      'semctl',
    ];
    expect(deniedNames).toEqual(expect.arrayContaining(designSet));
  });

  it('closes the gaps a denylist of the design set leaves', () => {
    const gapClosers = [
      'request_key',
      'open_by_handle_at',
      'name_to_handle_at',
      'fsopen',
      'fsconfig',
      'fsmount',
      'fspick',
      'move_mount',
      'open_tree',
      'mount_setattr',
      'umount2',
      'pivot_root',
      'chroot',
      'process_madvise',
    ];
    expect(deniedNames).toEqual(expect.arrayContaining(gapClosers));
  });

  it('closes what Landlock leaves open when the host shares the server uid', () => {
    // Found by running the Docker setup: none of these needs a path Landlock checks
    const metadataAndWatches = [
      'truncate',
      'chmod',
      'fchmod',
      'fchmodat',
      'fchmodat2',
      'chown',
      'fchown',
      'lchown',
      'fchownat',
      'utime',
      'utimes',
      'futimesat',
      'utimensat',
      'setxattr',
      'lsetxattr',
      'fsetxattr',
      'setxattrat',
      'removexattr',
      'lremovexattr',
      'fremovexattr',
      'removexattrat',
      'file_setattr',
      'inotify_init',
      'inotify_init1',
      'inotify_add_watch',
      'fanotify_init',
      'fanotify_mark',
    ];
    expect(deniedNames).toEqual(expect.arrayContaining(metadataAndWatches));
    expect(deniedNames).toEqual(expect.arrayContaining(['fork', 'vfork', 'open_tree_attr']));
  });

  it('lists each name once, in exactly one rule', () => {
    const names = jailPolicySyscallNames();
    expect(new Set(names).size).toBe(names.length);
  });

  it('keeps the exec pair in the deny set', () => {
    expect(JAIL_EXEC_SYSCALLS).toEqual(['execve', 'execveat']);
    for (const name of JAIL_EXEC_SYSCALLS) expect(deniedNames).toContain(name);
  });

  it('limits the signal syscalls by target', () => {
    expect(JAIL_SIGNAL_SYSCALLS.map(rule => rule.name)).toEqual([
      'kill',
      'tgkill',
      'rt_sigqueueinfo',
      'rt_tgsigqueueinfo',
    ]);
    expect(JAIL_RLIMIT_SYSCALLS.map(rule => rule.name)).toEqual(['prlimit64']);
    expect(JAIL_DENIED_COMMANDS.map(rule => [rule.name, rule.commands])).toEqual([
      ['fcntl', ['F_SETOWN', 'F_SETOWN_EX']],
      ['ioctl', ['FIOSETOWN', 'SIOCSPGRP']],
    ]);
  });

  it('never denies a syscall the host needs at runtime', () => {
    for (const name of HOST_RUNTIME_SYSCALLS) expect(deniedNames).not.toContain(name);
  });

  it('says why for every rule, briefly', () => {
    const rules = [
      ...JAIL_DENIED_SYSCALLS,
      ...JAIL_SIGNAL_SYSCALLS,
      ...JAIL_RLIMIT_SYSCALLS,
      ...JAIL_DENIED_COMMANDS,
    ];
    for (const rule of rules) {
      expect(rule.name).toMatch(/^[a-z0-9_]+$/);
      expect(rule.why.length, rule.name).toBeGreaterThan(5);
      expect(rule.why.length, rule.name).toBeLessThanOrEqual(80);
    }
  });

  it('explains the clone rule and the denylist trade', () => {
    expect(JAIL_CLONE_RULE).toMatch(/CLONE_NEW\*.*without CLONE_THREAD.*EPERM/);
    expect(JAIL_CLONE_RULE).toMatch(/clone3.*ENOSYS/);
    expect(JAIL_DENYLIST_CAVEAT).toMatch(/newer kernels/);
    expect(JAIL_DENYLIST_CAVEAT).toMatch(/allowlist/);
  });
});
