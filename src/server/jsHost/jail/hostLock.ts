/**
 * The jailed engine host's own lock: once its backend is loaded, a second
 * seccomp filter on every thread (`TSYNC`) that also denies the exec pair,
 * which the launcher's filter had to leave open for its own exec, and the
 * process marked not dumpable. Runs in the host only; `koffi` comes from
 * `JAIL_KOFFI_ENV`.
 */

import { checkCall, installSeccompFilter, loadJailFfi } from './ffi';
import { JAIL_HOST_ENV, JAIL_KOFFI_ENV, type JailHostReadyExtra } from './jailProtocol';
import { buildSeccompFilter } from './seccompFilter';
import { jailArch } from './syscallTables';

const PR_SET_DUMPABLE = 4;

/**
 * Null outside the jail (`JAIL_HOST_ENV` unset). In the jail, installs the
 * host filter and returns what the `ready` message adds; throws when it
 * can't, and the host must then exit rather than say it's ready.
 *
 * Not dumpable: the kernel then asks for `CAP_SYS_PTRACE` before anyone
 * opens this host's `/proc/<pid>/mem`, `environ`, `maps` or `fd`. Seccomp
 * denies `ptrace` and `process_vm_*`, not opening those files, and every
 * host under the separate UID shares one uid: without this, a host broken
 * into could read (and, where Yama is off, write) another project's host
 * through `/proc`. The exec reset the flag, so it's set here.
 */
export function lockJailedHost(env: NodeJS.ProcessEnv = process.env): JailHostReadyExtra | null {
  if (!env[JAIL_HOST_ENV]) return null;
  const arch = jailArch();
  if (!arch) throw new Error(`No syscall table for ${process.arch}`);
  const koffiEntry = env[JAIL_KOFFI_ENV];
  if (!koffiEntry) throw new Error(`${JAIL_KOFFI_ENV} is not set`);
  const ffi = loadJailFfi(koffiEntry, arch);
  checkCall(ffi, ffi.prctl(PR_SET_DUMPABLE, 0), 'prctl(PR_SET_DUMPABLE)');
  installSeccompFilter(ffi, buildSeccompFilter(arch, { denyExec: true, ownPid: process.pid }));
  return { hostFilter: true };
}
