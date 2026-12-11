/**
 * Test wrapper for `JsEngineManagerOptions.jailWrapper`: installs the
 * namespace part of Docker's default seccomp profile (as a container without
 * `CAP_SYS_ADMIN` gets it), then execs the rest of its argv in place.
 * `unshare` and `setns` fail with EPERM, `clone` with a `CLONE_NEW*` flag
 * with EPERM, `clone3` with ENOSYS. Everything after it in the jail chain
 * inherits the filter, as it would inside such a container.
 *
 * Usage: `node dockerRulesWrapper.js <koffi entry> <command> [args...]`
 * (bundled by the test with `bundleCjs`).
 */

import { loadJailFfi } from '../ffi';
import {
  BPF_OP,
  CLONE_NAMESPACE_FLAGS,
  FILTER_ERRNO,
  SECCOMP_DATA,
  SECCOMP_RET,
  argLowOffset,
  assemble,
  jump,
  seccompErrno,
  stmt,
} from '../seccompFilter';
import { AUDIT_ARCH, jailArch, syscallNumber } from '../syscallTables';

const PR_SET_NO_NEW_PRIVS = 38;
const F_SETFD = 2;
/** stdio and the jail channel: Node marks its own stdio close-on-exec */
const CHAIN_FDS = [0, 1, 2, 3];

function main(): void {
  const [koffiEntry, ...command] = process.argv.slice(2);
  const arch = jailArch();
  if (!arch || !koffiEntry || command.length === 0) {
    console.error('dockerRulesWrapper: usage: <koffi entry> <command> [args...]');
    process.exit(2);
  }
  const nr = (name: string) => syscallNumber(arch, name);
  const eperm = stmt(BPF_OP.RET_K, seccompErrno(FILTER_ERRNO.EPERM));
  const program = assemble([
    stmt(BPF_OP.LD_W_ABS, SECCOMP_DATA.ARCH),
    jump(BPF_OP.JEQ_K, AUDIT_ARCH[arch], 1, 0),
    stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW),
    stmt(BPF_OP.LD_W_ABS, SECCOMP_DATA.NR),
    jump(BPF_OP.JEQ_K, nr('unshare'), 0, 1),
    eperm,
    jump(BPF_OP.JEQ_K, nr('setns'), 0, 1),
    eperm,
    jump(BPF_OP.JEQ_K, nr('clone3'), 0, 1),
    stmt(BPF_OP.RET_K, seccompErrno(FILTER_ERRNO.ENOSYS)),
    jump(BPF_OP.JEQ_K, nr('clone'), 0, 3),
    stmt(BPF_OP.LD_W_ABS, argLowOffset(0)),
    jump(BPF_OP.JSET_K, CLONE_NAMESPACE_FLAGS, 0, 1),
    eperm,
    stmt(BPF_OP.RET_K, SECCOMP_RET.ALLOW),
  ]);

  const ffi = loadJailFfi(koffiEntry, arch);
  if (ffi.prctl(PR_SET_NO_NEW_PRIVS, 1) < 0) {
    console.error('dockerRulesWrapper: PR_SET_NO_NEW_PRIVS failed, errno', ffi.errno());
    process.exit(2);
  }
  // TSYNC (1): every thread, though only the one calling execve matters
  if (ffi.seccompSetFilter(1, program) !== 0) {
    console.error('dockerRulesWrapper: seccomp failed, errno', ffi.errno());
    process.exit(2);
  }
  for (const fd of CHAIN_FDS) ffi.fcntl(fd, F_SETFD, 0);
  const env = Object.entries(process.env).map(([key, value]) => `${key}=${value ?? ''}`);
  ffi.execve(command[0], command, env);
  console.error('dockerRulesWrapper: execve', command[0], 'failed, errno', ffi.errno());
  process.exit(2);
}

main();
