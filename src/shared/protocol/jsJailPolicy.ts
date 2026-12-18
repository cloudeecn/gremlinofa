/**
 * The seccomp policy of the `v8-jail` engine host, as syscall names.
 *
 * Shared because three places must agree on it: the server's BPF compiler
 * (`server/jsHost/jail/seccompFilter.ts`, which maps names to per-arch numbers),
 * the settings UI that lists what the jail blocks, and the javascript tool's
 * notice. Names are the kernel's syscall names. A few old ones exist only on
 * x86_64 (`chmod`, `fork`, `inotify_init`, ...): arm64 uses the generic
 * table, which has only their newer forms, and the server's table says which
 * names an arch lacks.
 *
 * Only syscalls Node, libuv and V8 never make while running go on a list here:
 * a name the host needs at runtime breaks the jail on every server. The
 * original set ran the prototype host. The names added since are calls Node
 * never makes in the host (the new mount API, file handles, `syslog`,
 * `listmount` / `statmount`, `request_key`, `process_madvise`, file metadata
 * changes, file watches, `fork`), and argument rules for calls it makes only
 * in the allowed form (`prlimit64` on itself, `fcntl` / `ioctl` without the
 * owner commands, `clone` for threads).
 *
 * Calls that can only slow another process of the same user stay open
 * (`setpriority`, `sched_setaffinity`, `ioprio_set`): they can't kill, read
 * or signal it, and the namespace layer or a separate UID closes them anyway.
 */

/** One syscall the jail restricts, with a short user-facing clause saying why. */
export interface JailSyscallRule {
  name: string;
  why: string;
}

/**
 * Answered with EPERM, whatever the arguments. The exec pair is on it too:
 * see `JAIL_EXEC_SYSCALLS` for the one filter that lets it through.
 */
export const JAIL_DENIED_SYSCALLS: readonly JailSyscallRule[] = [
  // Network and local sockets. The host's only channel is the socket pair it
  // inherits on fd 3, so it never needs to open or connect a socket.
  { name: 'socket', why: 'opens network and local sockets' },
  { name: 'socketpair', why: 'opens local socket pairs, which can pass file descriptors' },
  { name: 'connect', why: 'connects a socket to a network or local address' },
  // Running programs and starting processes. The host only starts threads;
  // `clone` for anything else is an argument rule (`JAIL_CLONE_RULE`).
  { name: 'execve', why: 'runs programs' },
  { name: 'execveat', why: 'runs programs, including from an open file' },
  { name: 'fork', why: 'starts a process, which would outlive the host when it is stopped' },
  { name: 'vfork', why: 'starts a process, which would outlive the host when it is stopped' },
  // Reaching into other processes.
  { name: 'ptrace', why: 'reads and controls other processes' },
  { name: 'process_vm_readv', why: "reads another process's memory" },
  { name: 'process_vm_writev', why: "writes another process's memory" },
  { name: 'process_madvise', why: "changes how the kernel treats another process's memory" },
  { name: 'kcmp', why: "compares other processes' kernel objects" },
  { name: 'pidfd_open', why: 'opens a handle to another process' },
  { name: 'pidfd_getfd', why: "copies another process's open files" },
  { name: 'pidfd_send_signal', why: 'signals a process through its handle' },
  { name: 'tkill', why: 'signals any thread by id, with no process check' },
  // Kernel interfaces with a long exploit record, none of which Node uses.
  { name: 'io_uring_setup', why: 'starts io_uring, whose operations skip seccomp' },
  { name: 'bpf', why: 'loads BPF programs into the kernel' },
  { name: 'userfaultfd', why: 'handles page faults in user space, a common exploit aid' },
  { name: 'perf_event_open', why: 'opens performance counters, a large kernel attack surface' },
  { name: 'keyctl', why: 'manages kernel keyrings' },
  { name: 'add_key', why: 'adds keys to kernel keyrings' },
  { name: 'request_key', why: 'requests keys from kernel keyrings' },
  // Without the namespace layer the kernel log is readable when the host's
  // dmesg_restrict is 0; with it, syslog fails anyway.
  { name: 'syslog', why: 'reads the kernel log, which helps aim a kernel exploit' },
  // Namespaces and mounts. The namespace layer builds the root before the
  // filter goes on; nothing after that may change it or leave it.
  { name: 'unshare', why: 'creates namespaces' },
  { name: 'setns', why: 'joins other namespaces' },
  { name: 'mount', why: 'mounts filesystems' },
  { name: 'umount2', why: 'unmounts filesystems, which can uncover what a mount hides' },
  { name: 'pivot_root', why: 'changes the root filesystem' },
  { name: 'chroot', why: 'changes the root directory' },
  { name: 'fsopen', why: 'creates a filesystem context (new mount API)' },
  { name: 'fsconfig', why: 'configures a filesystem context (new mount API)' },
  { name: 'fsmount', why: 'turns a filesystem context into a mount (new mount API)' },
  { name: 'fspick', why: 'reconfigures a mounted filesystem (new mount API)' },
  { name: 'move_mount', why: 'attaches and moves mounts (new mount API)' },
  { name: 'open_tree', why: 'copies mount trees (new mount API)' },
  { name: 'mount_setattr', why: 'changes mount flags such as read-only (new mount API)' },
  { name: 'open_tree_attr', why: 'copies mount trees with new flags (new mount API)' },
  // listmount / statmount read the mount table by mount id, which /proc would
  // show and the jail keeps unreadable.
  { name: 'listmount', why: 'lists mounts without /proc' },
  { name: 'statmount', why: 'reads mount paths and options without /proc' },
  // File handles open a file by inode, past the path checks Landlock makes.
  { name: 'name_to_handle_at', why: 'gets a handle that opens a file without its path' },
  { name: 'open_by_handle_at', why: 'opens a file by handle, past path checks' },
  // File metadata. Landlock covers opening, writing and listing, not modes,
  // owners, times or xattrs, and truncate only from ABI 3. Without the
  // namespace layer and a separate UID, the host shares the server's uid, so
  // these would let it open up the data dir's mode or empty the database.
  // The host never needs them: the server runs every fs op of the guest.
  { name: 'truncate', why: 'empties or cuts files by path' },
  { name: 'chmod', why: 'changes file modes, such as opening up a private dir' },
  { name: 'fchmod', why: 'changes file modes' },
  { name: 'fchmodat', why: 'changes file modes' },
  { name: 'fchmodat2', why: 'changes file modes' },
  { name: 'chown', why: 'changes file owners' },
  { name: 'fchown', why: 'changes file owners' },
  { name: 'lchown', why: 'changes file owners' },
  { name: 'fchownat', why: 'changes file owners' },
  { name: 'utime', why: 'changes file times' },
  { name: 'utimes', why: 'changes file times' },
  { name: 'futimesat', why: 'changes file times' },
  { name: 'utimensat', why: 'changes file times' },
  { name: 'setxattr', why: 'sets extended file attributes' },
  { name: 'lsetxattr', why: 'sets extended file attributes' },
  { name: 'fsetxattr', why: 'sets extended file attributes' },
  { name: 'setxattrat', why: 'sets extended file attributes' },
  { name: 'removexattr', why: 'removes extended file attributes' },
  { name: 'lremovexattr', why: 'removes extended file attributes' },
  { name: 'fremovexattr', why: 'removes extended file attributes' },
  { name: 'removexattrat', why: 'removes extended file attributes' },
  { name: 'file_setattr', why: 'changes file attribute flags' },
  // Watches report the names of files created in a dir Landlock keeps
  // unlistable, the data dir included.
  { name: 'inotify_init', why: 'watches files and dirs for changes' },
  { name: 'inotify_init1', why: 'watches files and dirs for changes' },
  { name: 'inotify_add_watch', why: 'watches files and dirs for changes' },
  { name: 'fanotify_init', why: 'watches filesystems for changes' },
  { name: 'fanotify_mark', why: 'watches filesystems for changes' },
  // SysV IPC objects are shared by every process of the same user outside an
  // ipc namespace, the server's included.
  { name: 'shmget', why: 'creates or finds SysV shared memory' },
  { name: 'shmat', why: 'maps SysV shared memory' },
  { name: 'shmctl', why: 'controls SysV shared memory' },
  { name: 'msgget', why: 'creates or finds SysV message queues' },
  { name: 'msgsnd', why: 'sends to SysV message queues' },
  { name: 'msgrcv', why: 'reads SysV message queues' },
  { name: 'msgctl', why: 'controls SysV message queues' },
  { name: 'semget', why: 'creates or finds SysV semaphores' },
  { name: 'semop', why: 'operates SysV semaphores' },
  { name: 'semtimedop', why: 'operates SysV semaphores' },
  { name: 'semctl', why: 'controls SysV semaphores' },
];

/**
 * The exec pair. The launcher's filter lets it through (the launcher has to
 * exec the host, and Landlock limits execution to the node binary); the
 * host's own filter, added once it has loaded its native modules, denies it.
 */
export const JAIL_EXEC_SYSCALLS: readonly string[] = ['execve', 'execveat'];

/**
 * Callable only when the first argument (the target pid, or thread group id)
 * is the host's own pid, as the host sees it: 1 inside the pid namespace.
 * `kill(0)` and `kill(-1)` name a group, so they're refused too.
 */
export const JAIL_SIGNAL_SYSCALLS: readonly JailSyscallRule[] = [
  { name: 'kill', why: 'signals processes' },
  { name: 'tgkill', why: 'signals threads' },
  { name: 'rt_sigqueueinfo', why: 'queues signals with data to processes' },
  { name: 'rt_tgsigqueueinfo', why: 'queues signals with data to threads' },
];

/**
 * Callable only on the host itself: pid 0 (the caller, which is how glibc's
 * getrlimit / setrlimit call it) or the host's own pid. A process may change
 * the limits of any other process of its user, and a 1-second CPU limit kills
 * one as surely as `kill`. Landlock's signal scope doesn't cover this, so
 * without namespaces or a separate UID it's a way to kill the server.
 */
export const JAIL_RLIMIT_SYSCALLS: readonly JailSyscallRule[] = [
  { name: 'prlimit64', why: "changes another process's resource limits, which can kill it" },
];

/** A syscall that stays callable except with some command values. */
export interface JailCommandRule extends JailSyscallRule {
  /** Index of the argument holding the command */
  arg: number;
  /** Commands answered with EPERM, by their kernel names (values are per arch) */
  commands: readonly string[];
}

/**
 * Commands that pick which process the kernel signals when a file or socket
 * is ready (`SIGIO`, or any signal `F_SETSIG` picks, `SIGKILL` included).
 * Pointing the host's channel at the server's pid turns every message the
 * server sends into a signal to the server. Landlock's signal scope (ABI 6)
 * covers it; older kernels don't, so the filter does. Node never sets an owner.
 */
export const JAIL_DENIED_COMMANDS: readonly JailCommandRule[] = [
  {
    name: 'fcntl',
    arg: 1,
    commands: ['F_SETOWN', 'F_SETOWN_EX'],
    why: 'sets which process a file signals when ready, which can be the server',
  },
  {
    name: 'ioctl',
    arg: 1,
    commands: ['FIOSETOWN', 'SIOCSPGRP'],
    why: 'sets which process a socket signals when ready, which can be the server',
  },
];

/** The rule for `clone` / `clone3`, for the settings UI. */
export const JAIL_CLONE_RULE =
  "clone works for threads only: with any CLONE_NEW* flag, or without CLONE_THREAD, it fails with EPERM, so the host can't create namespaces or start a process that would outlive it. clone3 fails with ENOSYS, since seccomp can't read its flags, and libc falls back to clone for threads.";

/** Why a denylist is enough, and what it leaves open, for the settings UI. */
export const JAIL_DENYLIST_CAVEAT =
  "Every syscall not on the list stays callable, including ones newer kernels add, so a kernel bug in an allowed syscall is still reachable from a V8 exploit. An allowlist would close that, but it breaks whenever Node starts using a new syscall, and there's no tracking every Node release people run.";

/** Every name the policy mentions, for checks that each one has a number on every arch. */
export function jailPolicySyscallNames(): string[] {
  return [
    ...JAIL_DENIED_SYSCALLS.map(rule => rule.name),
    ...JAIL_SIGNAL_SYSCALLS.map(rule => rule.name),
    ...JAIL_RLIMIT_SYSCALLS.map(rule => rule.name),
    ...JAIL_DENIED_COMMANDS.map(rule => rule.name),
    'clone',
    'clone3',
  ];
}
