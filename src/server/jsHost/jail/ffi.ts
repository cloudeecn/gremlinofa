/**
 * The libc and raw syscalls the jail launcher and the jailed host make,
 * through `koffi`. Runs only in those two processes: `koffi` comes from the
 * entry file named in `JAIL_KOFFI_ENV`, loaded at runtime, and the server
 * bundle never imports this module.
 *
 * Every call returns the libc return value (-1 or a negative number on
 * failure); read `errno()` right after a failed call, before anything else
 * can touch errno.
 */

import { createRequire } from 'node:module';
import os from 'node:os';
import util from 'node:util';
import type { JailArch, JailStepResult } from './jailProtocol';
import { SOCK_FILTER_SIZE } from './seccompFilter';
import { syscallNumber } from './syscallTables';

/** The part of `koffi`'s API used here. */
interface KoffiFunction {
  (...args: unknown[]): unknown;
}
interface KoffiLibrary {
  func(signature: string): KoffiFunction;
}
interface KoffiModule {
  load(path: string): KoffiLibrary;
  struct(name: string, members: Record<string, string>): unknown;
  pack(name: string, members: Record<string, string>): unknown;
  errno(): number;
}

/** `struct landlock_ruleset_attr`; the kernel reads only the fields the given size covers. */
export interface LandlockRulesetAttr {
  handledAccessFs: bigint;
  handledAccessNet: bigint;
  scoped: bigint;
}

export interface JailFfi {
  readonly arch: JailArch;
  prctl(option: number, arg2?: number, arg3?: number, arg4?: number, arg5?: number): number;
  mount(
    source: string | null,
    target: string,
    fsType: string | null,
    flags: number,
    data: string | null
  ): number;
  umount2(target: string, flags: number): number;
  sethostname(name: string): number;
  chdir(path: string): number;
  fcntl(fd: number, command: number, arg: number): number;
  /** Returns only on failure */
  execve(path: string, argv: readonly string[], env: readonly string[]): number;
  /** `seccomp(SECCOMP_SET_MODE_FILTER, flags, &{ len, filter })` */
  seccompSetFilter(flags: number, filter: Buffer): number;
  /** `attr` null with `size` 0 asks for the ABI version (flag `LANDLOCK_CREATE_RULESET_VERSION`) */
  landlockCreateRuleset(attr: LandlockRulesetAttr | null, size: number, flags: number): number;
  landlockAddPathRule(rulesetFd: number, allowedAccess: bigint, parentFd: number): number;
  landlockRestrictSelf(rulesetFd: number): number;
  pivotRoot(newRoot: string, putOld: string): number;
  /** `capset` (v3) with the effective, permitted and inheritable sets all empty */
  capsetEmpty(): number;
  /** `capget` (v3) into `data`: two 12-byte entries (effective, permitted, inheritable), low word first */
  capget(data: Buffer): number;
  /** `close_range(first, last, CLOSE_RANGE_CLOEXEC)`: marks the range close-on-exec */
  closeRangeCloexec(first: number, last: number): number;
  errno(): number;
}

const SECCOMP_SET_MODE_FILTER = 1;
const SECCOMP_FILTER_FLAG_TSYNC = 1;
const LANDLOCK_RULE_PATH_BENEATH = 1;
const LINUX_CAPABILITY_VERSION_3 = 0x20080522;
/** Two `__user_cap_data_struct` entries, as version 3 takes them */
export const CAP_DATA_BYTES = 24;
const CLOSE_RANGE_CLOEXEC = 1 << 2;

/** sonames of the C library on glibc and musl, by arch */
const LIBC_NAMES: Record<JailArch, readonly string[]> = {
  x86_64: ['libc.so.6', 'libc.musl-x86_64.so.1'],
  arm64: ['libc.so.6', 'libc.musl-aarch64.so.1'],
};

function loadLibc(koffi: KoffiModule, arch: JailArch): KoffiLibrary {
  const failures: string[] = [];
  for (const name of LIBC_NAMES[arch]) {
    try {
      return koffi.load(name);
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`No C library found (${failures.join('; ')})`);
}

/**
 * Loads `koffi` from its entry file and binds the calls for `arch` (the
 * running one). Once per process: the struct names it registers are global
 * to the `koffi` instance.
 */
export function loadJailFfi(koffiEntry: string, arch: JailArch): JailFfi {
  const koffi = createRequire(koffiEntry)(koffiEntry) as KoffiModule;
  const libc = loadLibc(koffi, arch);
  const nr = (name: string) => syscallNumber(arch, name);

  // Type names are global to a koffi instance; the prefix keeps them apart from a caller's
  koffi.struct('gremlin_landlock_ruleset_attr', {
    handled_access_fs: 'uint64',
    handled_access_net: 'uint64',
    scoped: 'uint64',
  });
  koffi.pack('gremlin_landlock_path_beneath_attr', {
    allowed_access: 'uint64',
    parent_fd: 'int32',
  });
  koffi.struct('gremlin_sock_fprog', { len: 'uint16', filter: 'void *' });
  koffi.struct('gremlin_cap_header', { version: 'uint32', pid: 'int32' });
  koffi.struct('gremlin_cap_data', {
    effective: 'uint32',
    permitted: 'uint32',
    inheritable: 'uint32',
  });

  const syscall = libc.func('long syscall(long nr, ...)');
  const prctl = libc.func('int prctl(int option, ...)');
  const mount = libc.func(
    'int mount(const char *source, const char *target, const char *fstype, unsigned long flags, const char *data)'
  );
  const umount2 = libc.func('int umount2(const char *target, int flags)');
  const sethostname = libc.func('int sethostname(const char *name, size_t len)');
  const chdir = libc.func('int chdir(const char *path)');
  const fcntl = libc.func('int fcntl(int fd, int cmd, ...)');
  const execve = libc.func('int execve(const char *path, const char **argv, const char **envp)');
  const call = (fn: KoffiFunction, ...args: unknown[]) => Number(fn(...args));

  return {
    arch,
    prctl: (option, arg2 = 0, arg3 = 0, arg4 = 0, arg5 = 0) =>
      call(
        prctl,
        option,
        'unsigned long',
        arg2,
        'unsigned long',
        arg3,
        'unsigned long',
        arg4,
        'unsigned long',
        arg5
      ),
    mount: (source, target, fsType, flags, data) =>
      call(mount, source, target, fsType, flags, data),
    umount2: (target, flags) => call(umount2, target, flags),
    sethostname: name => call(sethostname, name, Buffer.byteLength(name)),
    chdir: path => call(chdir, path),
    fcntl: (fd, command, arg) => call(fcntl, fd, command, 'int', arg),
    execve: (path, argv, env) => call(execve, path, [...argv, null], [...env, null]),
    seccompSetFilter: (flags, filter) =>
      call(
        syscall,
        nr('seccomp'),
        'unsigned int',
        SECCOMP_SET_MODE_FILTER,
        'unsigned int',
        flags,
        'gremlin_sock_fprog *',
        { len: filter.length / SOCK_FILTER_SIZE, filter }
      ),
    landlockCreateRuleset: (attr, size, flags) =>
      call(
        syscall,
        nr('landlock_create_ruleset'),
        'gremlin_landlock_ruleset_attr *',
        attr && {
          handled_access_fs: attr.handledAccessFs,
          handled_access_net: attr.handledAccessNet,
          scoped: attr.scoped,
        },
        'size_t',
        size,
        'uint32_t',
        flags
      ),
    landlockAddPathRule: (rulesetFd, allowedAccess, parentFd) =>
      call(
        syscall,
        nr('landlock_add_rule'),
        'int',
        rulesetFd,
        'int',
        LANDLOCK_RULE_PATH_BENEATH,
        'gremlin_landlock_path_beneath_attr *',
        { allowed_access: allowedAccess, parent_fd: parentFd },
        'uint32_t',
        0
      ),
    landlockRestrictSelf: rulesetFd =>
      call(syscall, nr('landlock_restrict_self'), 'int', rulesetFd, 'uint32_t', 0),
    pivotRoot: (newRoot, putOld) =>
      call(syscall, nr('pivot_root'), 'const char *', newRoot, 'const char *', putOld),
    capsetEmpty: () => {
      const empty = { effective: 0, permitted: 0, inheritable: 0 };
      return call(
        syscall,
        nr('capset'),
        'gremlin_cap_header *',
        { version: LINUX_CAPABILITY_VERSION_3, pid: 0 },
        'gremlin_cap_data *',
        [empty, empty]
      );
    },
    capget: data => {
      if (data.length < CAP_DATA_BYTES) throw new Error(`capget needs ${CAP_DATA_BYTES} bytes`);
      return call(
        syscall,
        nr('capget'),
        'gremlin_cap_header *',
        { version: LINUX_CAPABILITY_VERSION_3, pid: 0 },
        'void *',
        data
      );
    },
    closeRangeCloexec: (first, last) =>
      call(
        syscall,
        nr('close_range'),
        'unsigned int',
        first,
        'unsigned int',
        last,
        'unsigned int',
        CLOSE_RANGE_CLOEXEC
      ),
    errno: () => koffi.errno(),
  };
}

/** Code names by number. Where two names share one, the first listed wins. */
const ERRNO_NAMES = new Map<number, string>();
for (const preferred of ['EAGAIN', 'EOPNOTSUPP']) {
  ERRNO_NAMES.set(os.constants.errno[preferred as keyof typeof os.constants.errno], preferred);
}
for (const [name, value] of Object.entries(os.constants.errno)) {
  if (!ERRNO_NAMES.has(value)) ERRNO_NAMES.set(value, name);
}

/** `EPERM` for 1; `errno 4242` for a number Node has no name for. */
export function errnoName(errno: number): string {
  return ERRNO_NAMES.get(errno) ?? `errno ${errno}`;
}

/** The C library's text for `errno`, as libuv words it (`operation not permitted`). */
export function errnoMessage(errno: number): string {
  return util.getSystemErrorMap().get(-errno)?.[1] ?? `errno ${errno}`;
}

/**
 * A failed step: `step` names what was being done, the message says what
 * went wrong (without repeating the step), `errno` is the code name when a
 * syscall failed.
 */
export class JailStepError extends Error {
  readonly step: string;
  readonly errno?: string;

  constructor(step: string, message: string, errno?: string) {
    super(message);
    this.name = 'JailStepError';
    this.step = step;
    this.errno = errno;
  }
}

/** Throws a `JailStepError` naming `step` when `rc` is negative. Returns `rc`. */
export function checkCall(ffi: JailFfi, rc: number, step: string): number {
  if (rc >= 0) return rc;
  const errno = ffi.errno();
  throw new JailStepError(step, errnoMessage(errno), errnoName(errno));
}

/** A caught error as a failed step; anything but a `JailStepError` is a bug, reported as such. */
export function failedStep(error: unknown): JailStepResult {
  if (error instanceof JailStepError) {
    return {
      ok: false,
      step: error.step,
      ...(error.errno ? { errno: error.errno } : {}),
      message: error.message,
    };
  }
  return {
    ok: false,
    step: 'unexpected error',
    message: error instanceof Error ? error.message : String(error),
  };
}

/** Installs `filter` on every thread of the process (`TSYNC`); throws a `JailStepError`. */
export function installSeccompFilter(ffi: JailFfi, filter: Buffer): void {
  const rc = ffi.seccompSetFilter(SECCOMP_FILTER_FLAG_TSYNC, filter);
  // A positive result is the thread TSYNC couldn't move to the new filter
  if (rc > 0) throw new JailStepError('seccomp', `TSYNC could not move thread ${rc} to the filter`);
  checkCall(ffi, rc, 'seccomp');
}
