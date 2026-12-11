/**
 * The `v8-jail` support probe: which sandbox layers this server can give an
 * engine host, and for each one it can't, why and what would fix it.
 *
 * First it traces what the server's node opens at startup (`pathTrace.ts`):
 * files outside the readable base become part of the jail's file view, so
 * a distro Node that loads builtins or zone data from odd places still
 * starts. Without a trace the usual `/etc` files stand in.
 *
 * Then it runs the real launch chain in probe mode (the launcher reports a
 * layer that fails and goes on without it) in a throwaway host that has to
 * compute local time the way the server does, and verifies that host from
 * outside like any other. A chain that dies before the launcher speaks is
 * retried without the part that failed, told by the tools' own lines in its
 * stderr: `unshare` (namespaces off), `systemd-run` (cgroup off) or the
 * separate UID. A host that can't load `isolated-vm` is retried on
 * `node:vm`. One that still fails after the launcher's good report, or
 * whose local time differs from the server's, while namespaces or Landlock
 * files shape its file view, is a gap in the jail's file list: the mode is
 * unsupported with the host's error line, and nothing is retried. A run that
 * stalled (no ready message in time, a probe run that timed out) or couldn't
 * be checked says nothing about files and gets its own reason. Reasons and
 * fixes are picked from errno names and the tools' error text, best effort.
 *
 * Supported means seccomp on plus at least one filesystem layer
 * (namespaces, Landlock files or a separate UID); without one, the answer
 * keeps its layers and notes so the settings box shows why each is off.
 * Real spawns enable the layers verified here and nothing more.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  JS_LAYER_IDS,
  type JsEngineSupport,
  type JsLayerId,
  type JsLayerStatus,
} from '../../../shared/protocol/jsEngineSupport';
import {
  ISOLATED_VM_MISSING,
  KOFFI_MISSING,
  MIN_ISOLATE_NODE_MAJOR,
  PICK_ANOTHER_ENGINE,
  classifyHostFailure,
  isIsolatedVmLoadFailure,
  jailArchUnsupported,
  jailFileMissing,
  jailInstallBroken,
  jailNotLinux,
  koffiLoadFailed,
  nodeMajor,
  nodeTooOld,
  ptraceScopeNote,
  unsupported,
  type UnsupportedReason,
} from '../engineSupport';
import type { JsHostBackend } from '../protocol';
import {
  DELEGATE_FIX,
  detectCgroupLayer,
  findOnPath,
  type CgroupLayer,
  type CgroupLimits,
  type DelegatedCgroup,
  type SystemdRunCgroup,
} from './cgroupLayer';
import {
  JAIL_KOFFI_LOAD_FAILED,
  JAIL_LOCK_FAILED,
  type JailArch,
  type JailLauncherReport,
  type JailNamespaceConfig,
  type JailStepResult,
} from './jailProtocol';
import {
  JAIL_HOSTNAME,
  existingFile,
  jailReadablePaths,
  readableSetProblem,
  resolveJailInstall,
  type JailInstall,
  type JailLayerChoice,
} from './jailPlan';
import type { JailVerification } from './jailVerify';
import { fallbackEtcFiles, traceAdditions, type JailTraceResult } from './pathTrace';
import { DEFAULT_PROC_ROOT } from './procInspect';
import {
  findExposedSecrets,
  findUnreadable,
  jailIdentity,
  type JailIdentity,
  type SecretPath,
} from './separateUid';
import { jailArch } from './syscallTables';

/** Server settings for the jail (`JS_JAIL_*` and the secrets the jail must never read). */
export interface JailSettings {
  /** Empty dir the namespace root is built on (`JS_JAIL_ROOT`); null turns the namespace layer off */
  stagingDir: string | null;
  memoryMb: number;
  cpus: number;
  uid: number;
  gid: number;
  /** The data dir, env file, home and the rest: closed to the jail's uid, never readable in the jail */
  secretPaths: readonly SecretPath[];
  /** `unshare`'s absolute path; undefined looks it up on `PATH`, null turns namespaces off */
  unsharePath?: string | null;
  /** Environment the cgroup and `unshare` lookups read (`PATH`, `XDG_RUNTIME_DIR`); the server's by default */
  env?: NodeJS.ProcessEnv;
  cgroupRoot?: string;
  procRoot?: string;
}

/**
 * One probe run of the chain. `ok` means the host was verified and its
 * local time matched the server's, or it failed verification.
 * `cgroupFailed`: the delegated leaf couldn't be made, so nothing was
 * spawned. `timeZoneMismatch`: the host ran, but its local time differs
 * from the server's (`error` gives both). `stalled`: the host neither
 * exited nor answered in time, or couldn't be checked, which is no sign of a
 * file it lacked. `output`: what the chain wrote to stderr, whole, where the
 * error keeps only its last line; `unshare` and `systemd-run` are told apart
 * by their own lines in it.
 */
export type JailProbeRun =
  | { ok: true; report: JailLauncherReport; verification: JailVerification }
  | {
      ok: false;
      report: JailLauncherReport | null;
      error: string;
      output?: string;
      cgroupFailed?: boolean;
      timeZoneMismatch?: boolean;
      stalled?: boolean;
    };

/** What the startup trace runs on. */
export interface JailTraceInput {
  install: JailInstall;
  arch: JailArch;
  /** `vm` leaves `isolated-vm` out of the traced script */
  backend: JsHostBackend;
}

export interface JailProbeInput {
  hostBundlePath: string;
  launcherPath: string;
  koffiEntryPath: string | null;
  ivmEntryPath: string | null;
  nodeVersion: string;
  settings: JailSettings;
  limits: CgroupLimits;
  /** Spawns the chain in probe mode with `choice`, verifies the host and checks its local time */
  runChain(context: JailProbeContext, choice: JailLayerChoice): Promise<JailProbeRun>;
  /** Runs the server's node outside the jail under the startup tracer */
  trace(input: JailTraceInput): Promise<JailTraceResult>;
  /** Test overrides */
  platform?: string;
  arch?: JailArch | null;
  processUid?: number;
}

/** What every spawn of the chain on this server shares. */
export interface JailProbeContext {
  install: JailInstall;
  arch: JailArch;
  /** null when `unshare` isn't installed */
  unsharePath: string | null;
  /** Files the jail reads beyond its base: the startup trace's additions, or the fallback `/etc` files */
  extraFiles: string[];
}

export interface JailProbeResult {
  support: JsEngineSupport;
  /** What real spawns enable: exactly the layers verified on; null when unsupported */
  choice: JailLayerChoice | null;
  /** null when the probe stopped before it knew the install */
  context: JailProbeContext | null;
}

const FILESYSTEM_LAYERS: readonly JsLayerId[] = ['namespaces', 'landlock-fs', 'separate-uid'];

/** At most one retry per part that can be dropped, plus the first run */
const MAX_RUNS = 5;

/** Trace additions named in the note; the rest are counted */
const NOTED_TRACE_FILES = 5;

// ---------------------------------------------------------------------------
// Reasons and fixes
// ---------------------------------------------------------------------------

const NAMESPACE_TRADE =
  'The trade: unprivileged user namespaces give every local process their kernel surface, while the jail drops their capabilities before any user code runs.';

const USERNS_FIX = [
  "In Docker: a seccomp profile that allows unshare, mount, umount2, pivot_root and sethostname (the default profile keeps them for CAP_SYS_ADMIN), plus an AppArmor profile that allows mount (or apparmor=unconfined). That loosens the container's wall around the server too.",
  'In LXC or Incus: security.nesting=true (Proxmox: the nesting feature).',
  'On the host: user.max_user_namespaces above 0; kernel.unprivileged_userns_clone=1 on older Debian kernels; on Ubuntu 23.10 and newer an AppArmor profile that allows userns for node, or kernel.apparmor_restrict_unprivileged_userns=0.',
  NAMESPACE_TRADE,
];

const MOUNT_FIX = [
  "In Docker the default seccomp profile keeps mount, umount2, pivot_root and sethostname for CAP_SYS_ADMIN, and the default AppArmor profile denies mount: use profiles that allow them (or apparmor=unconfined). That loosens the container's wall around the server too.",
];

const STAGING_FIX = [
  "Point JS_JAIL_ROOT at an empty directory outside the server's install, or create the default one (jail-root next to jshost/). The server creates it at startup when its parent is writable.",
];

const UTIL_LINUX_FIX = [
  "Install util-linux (busybox's unshare applet lacks options the jail needs).",
];

export const UNSHARE_MISSING: UnsupportedReason = {
  reason: "util-linux's unshare isn't installed, so the jail can't create namespaces.",
  fix: UTIL_LINUX_FIX,
};

const CGROUP_RUN_FIX = [
  DELEGATE_FIX,
  "Or make sure the server's user has a running systemd user manager: `loginctl enable-linger <user>` keeps one up without a login.",
];

const NOT_ROOT_FIX = [
  'Only needed without namespaces and Landlock: run the server as root inside its container, and the engine host runs as JS_JAIL_UID / JS_JAIL_GID (65534 by default).',
];

const BUG_FIX = [
  'This is a bug in the sandbox, not a setting on this server. Please report it with the reason above.',
];

const FILE_VIEW_FIX = [
  "This is a gap in the sandbox's file list, not a setting here. Please report it with the line above.",
  PICK_ANOTHER_ENGINE,
];

/** `unshare`'s own error line in a chain's failure text. */
function unshareLine(text: string): string | null {
  return /unshare: [^\n]*/.exec(text)?.[0].trim() ?? null;
}

/** `systemd-run`'s own error line in a chain's failure text. */
function systemdRunLine(text: string): string | null {
  return /Failed to [^\n]*/.exec(text)?.[0].trim() ?? null;
}

/**
 * Why the `unshare` at `unsharePath` can't build the namespace layer, or
 * null when it's util-linux's. busybox's applet (Alpine's default) has no
 * `--cgroup` and no `--version`; it would fail every spawn with its usage.
 */
export function checkUnshare(unsharePath: string): Promise<UnsupportedReason | null> {
  const notUtilLinux = (seen: string): UnsupportedReason => ({
    reason: `${unsharePath} isn't util-linux's unshare (\`--version\` said: ${seen}), so the jail can't create namespaces with it.`,
    fix: UTIL_LINUX_FIX,
  });
  return new Promise(resolve => {
    // spawn throws, rather than calling back, for some errors (ENOMEM, E2BIG)
    try {
      execFile(
        unsharePath,
        ['--version'],
        { env: { LC_ALL: 'C' }, timeout: 5000, maxBuffer: 64 * 1024 },
        (error, stdout, stderr) => {
          const output = `${stdout}\n${stderr}`;
          if (/util-linux/.test(output)) {
            resolve(null);
            return;
          }
          resolve(notUtilLinux(output.trim().split('\n')[0] || error?.message || 'no output'));
        }
      );
    } catch (error) {
      resolve(notUtilLinux((error as Error).message));
    }
  });
}

/** Why `unshare` failed, by its error text. */
export function unshareFailure(text: string): UnsupportedReason {
  const line = unshareLine(text) ?? text.trim();
  if (/No space left on device/i.test(line)) {
    return {
      reason: `No user namespace can be created: user.max_user_namespaces is 0 or used up (${line}).`,
      fix: ['Set the user.max_user_namespaces sysctl above 0 on the host.', NAMESPACE_TRADE],
    };
  }
  if (/Operation not permitted|Permission denied/i.test(line)) {
    return { reason: `User namespaces are blocked here (${line}).`, fix: USERNS_FIX };
  }
  return { reason: `unshare failed: ${line}`, fix: USERNS_FIX };
}

/** Why the launcher couldn't build the namespace root, from its report. */
function namespaceStepFailure(step: Extract<JailStepResult, { step: string }>): UnsupportedReason {
  const errno = step.errno ? ` (${step.errno})` : '';
  const reason = `The namespace root failed at ${step.step}${errno}: ${step.message}.`;
  if (step.step === 'staging dir') return { reason, fix: STAGING_FIX };
  if (step.errno === 'EPERM' || step.errno === 'EACCES') return { reason, fix: MOUNT_FIX };
  return { reason, fix: [] };
}

/** Why `systemd-run` couldn't start a scope, by its error text. */
export function systemdRunFailure(text: string): UnsupportedReason {
  const line = systemdRunLine(text) ?? (text.trim() || 'no error message');
  return {
    reason: `systemd-run couldn't start a scope for the engine host (${line}).`,
    fix: CGROUP_RUN_FIX,
  };
}

/** Why Landlock is off, by the errno of `landlock_create_ruleset`. */
const LANDLOCK_FAILURES: Readonly<Record<string, UnsupportedReason>> = {
  ENOSYS: {
    reason:
      'The kernel has no Landlock: it is older than 5.13 or built without it (landlock_create_ruleset: ENOSYS).',
    fix: ['A host kernel 5.13 or newer with Landlock (`uname -r` shows the version).'],
  },
  EOPNOTSUPP: {
    reason:
      'Landlock is built into the kernel but off at boot: /sys/kernel/security/lsm lacks landlock (landlock_create_ruleset: EOPNOTSUPP).',
    fix: [
      "Add landlock to the host's lsm= kernel parameter, keeping the existing entries, then reboot the host. A container can't change this.",
    ],
  },
  EPERM: {
    reason: "The container's seccomp profile blocks Landlock (landlock_create_ruleset: EPERM).",
    fix: [
      'A Docker release whose default profile includes the landlock_* syscalls, or a custom profile that allows landlock_create_ruleset, landlock_add_rule and landlock_restrict_self.',
    ],
  },
};

export function landlockFailure(errno: string | undefined, detail: string): UnsupportedReason {
  const known = errno !== undefined && Object.hasOwn(LANDLOCK_FAILURES, errno);
  return known ? LANDLOCK_FAILURES[errno] : { reason: detail, fix: [] };
}

/**
 * Why the launcher refused to start the probe host. In probe mode only these
 * are fatal: `koffi` not loading, a config it can't read, the capability
 * drop, seccomp and its prerequisite, and the fds. Only `koffi` and seccomp
 * depend on the server's setup; the rest are bugs.
 */
export function launcherRefusal(report: JailLauncherReport): UnsupportedReason {
  const fatal = report.fatal ?? 'the launcher refused to start the host';
  if (fatal.startsWith(JAIL_KOFFI_LOAD_FAILED)) return koffiLoadFailed(fatal);
  const failed = [report.seccomp, report.noNewPrivs].find(
    (step): step is Extract<JailStepResult, { step: string }> => !step.ok && !step.skipped
  );
  if (failed?.step === 'arch') return { reason: fatal, fix: BUG_FIX };
  if (failed?.errno === 'EINVAL') {
    return {
      reason: `The kernel has no seccomp filters (CONFIG_SECCOMP_FILTER), so the sandbox can't deny syscalls: ${fatal}`,
      fix: ['A stock distro kernel: they all build seccomp filters.'],
    };
  }
  if (failed?.errno === 'EPERM' || failed?.errno === 'EACCES') {
    return {
      reason: `The container blocks seccomp, so the sandbox can't deny syscalls: ${fatal}`,
      fix: [
        "Let the container use the seccomp and prctl syscalls; Docker's default profile allows both.",
      ],
    };
  }
  return { reason: fatal, fix: BUG_FIX };
}

/**
 * A host that failed after the launcher's good report, or whose chain failed
 * with nothing left to drop. `fileView`: namespaces or Landlock files shaped
 * what it could read, so a file the view lacks is the likely cause; a stall
 * is no sign of that.
 */
function hostFailure(
  run: Extract<JailProbeRun, { ok: false }>,
  fileView: boolean
): UnsupportedReason {
  const { error } = run;
  if (error.includes(JAIL_LOCK_FAILED)) {
    return { reason: `The engine host couldn't lock itself: ${error}`, fix: BUG_FIX };
  }
  if (fileView && !run.stalled) return fileViewFailure(error);
  if (run.timeZoneMismatch) return { reason: error, fix: BUG_FIX };
  return classifyHostFailure('v8-jail', error);
}

/** A host that didn't start inside the file view namespaces or Landlock files build. */
function fileViewFailure(error: string): UnsupportedReason {
  const detail = error.trim().replace(/\.$/, '') || 'no error message';
  return {
    reason: `The engine host didn't start inside the sandbox's file view: ${detail}.`,
    fix: FILE_VIEW_FIX,
  };
}

function landlockTcpOff(abi: number): UnsupportedReason {
  return {
    reason: `Landlock ABI ${abi} has no TCP rules (they need ABI 4, Linux 6.7).`,
    fix: [
      "A host kernel 6.7 or newer. Until then seccomp's socket and connect denial blocks the network.",
    ],
  };
}

function landlockSignalsOff(abi: number): UnsupportedReason {
  return {
    reason: `Landlock ABI ${abi} has no signal scope (it needs ABI 6, Linux 6.12).`,
    fix: [
      "A host kernel 6.12 or newer. Until then seccomp's own-pid rules keep the host from signalling the server.",
    ],
  };
}

function uniqueFixes(reasons: readonly (UnsupportedReason | undefined)[]): string[] {
  return [...new Set(reasons.flatMap(reason => reason?.fix ?? []))];
}

// ---------------------------------------------------------------------------
// The probe
// ---------------------------------------------------------------------------

/** Why v8-jail can't run here before anything is spawned, or null. */
export function jailPrecondition(input: {
  launcherPath: string;
  hostBundlePath: string;
  koffiEntryPath: string | null;
  platform?: string;
  arch?: JailArch | null;
}): UnsupportedReason | null {
  const platform = input.platform ?? process.platform;
  if (platform !== 'linux') return jailNotLinux(platform);
  const arch = input.arch === undefined ? jailArch() : input.arch;
  if (!arch) return jailArchUnsupported(process.arch);
  if (!input.koffiEntryPath) return KOFFI_MISSING;
  if (!existingFile(input.launcherPath)) return jailFileMissing(input.launcherPath);
  const opensslConfig = path.join(path.dirname(input.hostBundlePath), 'empty-openssl.cnf');
  if (!existingFile(opensslConfig)) return jailFileMissing(opensslConfig);
  return null;
}

function isolatePrecondition(input: JailProbeInput): UnsupportedReason | null {
  if (nodeMajor(input.nodeVersion) < MIN_ISOLATE_NODE_MAJOR) return nodeTooOld(input.nodeVersion);
  if (!input.ivmEntryPath) return ISOLATED_VM_MISSING;
  return null;
}

/** The namespace layer's config, or why it's off before trying. */
async function namespacePrecondition(
  settings: JailSettings,
  unsharePath: string | null
): Promise<{ config: JailNamespaceConfig } | { off: UnsupportedReason }> {
  if (!unsharePath) return { off: UNSHARE_MISSING };
  if (!settings.stagingDir) {
    return {
      off: {
        reason: 'No staging dir for the namespace root is configured (JS_JAIL_ROOT).',
        fix: STAGING_FIX,
      },
    };
  }
  let stagingDir: string;
  try {
    if (!fs.statSync(settings.stagingDir).isDirectory()) throw new Error('not a directory');
    stagingDir = fs.realpathSync(settings.stagingDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const problem =
      code === 'ENOENT' ? "doesn't exist" : `can't be used (${code ?? (error as Error).message})`;
    return {
      off: {
        reason: `The staging dir for the namespace root (JS_JAIL_ROOT, ${settings.stagingDir}) ${problem}.`,
        fix: STAGING_FIX,
      },
    };
  }
  const notUtilLinux = await checkUnshare(unsharePath);
  if (notUtilLinux) return { off: notUtilLinux };
  return { config: { stagingDir, hostname: JAIL_HOSTNAME } };
}

/** The separate-UID identity, or why the layer is off. */
function identityPrecondition(
  input: JailProbeInput,
  context: JailProbeContext,
  backend: JsHostBackend,
  stagingDir: string | null
): { identity: JailIdentity } | { off: UnsupportedReason } {
  const { settings } = input;
  const identity = jailIdentity(
    { jsJailUid: settings.uid, jsJailGid: settings.gid },
    input.processUid ?? process.getuid?.() ?? -1
  );
  if (!identity) {
    return {
      off: {
        reason:
          "The server doesn't run as root, so it can't start the engine host as another user.",
        fix: NOT_ROOT_FIX,
      },
    };
  }
  const exposed = findExposedSecrets(settings.secretPaths, identity);
  if (exposed.length > 0) {
    return {
      off: {
        reason: exposed.map(problem => problem.why).join(' '),
        fix: [
          `Close each path above to uid ${identity.uid} / gid ${identity.gid} (JS_JAIL_UID / JS_JAIL_GID), then re-check.`,
        ],
      },
    };
  }
  const { install } = context;
  const paths = jailReadablePaths(install, backend, context.arch, context.extraFiles);
  const unreadable = findUnreadable(
    [
      ...paths.readDirs,
      ...paths.readFiles,
      install.launcherPath,
      ...(stagingDir ? [stagingDir] : []),
    ],
    identity,
    paths.execFiles
  );
  if (unreadable.length > 0) {
    return {
      off: {
        reason: `The engine host couldn't start as uid ${identity.uid}: ${unreadable.map(problem => problem.why).join(' ')}`,
        fix: [
          "Make the server's install readable by others (dirs 755, files 644), or set JS_JAIL_UID / JS_JAIL_GID to a user that can read it.",
        ],
      },
    };
  }
  return { identity };
}

/** Why a layer the verification found off is off, with a fix where the probe can tell one. */
function explainOffLayer(
  id: JsLayerId,
  verdictReason: string,
  report: JailLauncherReport,
  known: ReadonlyMap<JsLayerId, UnsupportedReason>
): UnsupportedReason {
  const { landlock } = report;
  switch (id) {
    case 'namespaces':
      if (!report.namespaces.ok && !report.namespaces.skipped) {
        return namespaceStepFailure(report.namespaces);
      }
      return { reason: verdictReason, fix: [] };
    case 'landlock-fs':
      if (!landlock.applied.ok && !landlock.applied.skipped) {
        return landlockFailure(landlock.errno ?? landlock.applied.errno, verdictReason);
      }
      return { reason: verdictReason, fix: [] };
    case 'landlock-tcp':
    case 'landlock-signals': {
      const fsOff = known.get('landlock-fs');
      if (fsOff) return fsOff;
      if (landlock.applied.ok) {
        return id === 'landlock-tcp'
          ? landlockTcpOff(landlock.abi)
          : landlockSignalsOff(landlock.abi);
      }
      return { reason: verdictReason, fix: [] };
    }
    case 'cgroup':
      return { reason: verdictReason, fix: CGROUP_RUN_FIX };
    case 'isolate':
    case 'seccomp':
    case 'separate-uid':
      return { reason: verdictReason, fix: [] };
  }
}

/** Notes on the host the probe ended with. */
function hostNotes(
  report: JailLauncherReport,
  identity: JailIdentity | null,
  serverUid: number,
  procRoot: string,
  traceNotes: readonly string[]
): string[] {
  const notes: string[] = [];
  const abi = report.landlock.abi;
  if (abi > 0) {
    notes.push(`Landlock ABI ${abi}.`);
    if (abi < 3) {
      notes.push(
        "No Landlock truncate rule below ABI 3: seccomp's truncate denial keeps the host from emptying files by path."
      );
    }
    if (abi < 4) {
      notes.push(
        "No Landlock TCP rules below ABI 4: seccomp's socket and connect denial is what blocks the network."
      );
    }
    if (abi < 6) {
      notes.push(
        "No Landlock signal scope below ABI 6: seccomp's own-pid rules keep the host from signalling the server."
      );
    }
  } else {
    notes.push(`No Landlock${report.landlock.errno ? ` (${report.landlock.errno})` : ''}.`);
  }
  notes.push(
    identity
      ? `The engine host runs as uid ${identity.uid} / gid ${identity.gid}.`
      : `The engine host runs as the server's own user (uid ${serverUid}).`
  );
  notes.push(...traceNotes);
  const ptrace = ptraceScopeNote('v8-jail', procRoot);
  if (ptrace) notes.push(ptrace);
  return notes;
}

/**
 * The files the jail adds from the startup trace, and what the notes say
 * about it. A failed trace falls back to the usual `/etc` files: the loader
 * cache, musl's files and the local time zone.
 */
function traceExtras(
  traced: JailTraceResult,
  context: { install: JailInstall; arch: JailArch; protectedPaths: readonly SecretPath[] }
): { extraFiles: string[]; notes: string[] } {
  if (!traced.ok) {
    console.debug('[jailProbe] startup trace failed:', traced.reason);
    return {
      extraFiles: fallbackEtcFiles(context.arch),
      notes: [
        `Couldn't trace what Node reads at startup (${traced.reason.replace(/\.$/, '')}), so the jail reads /usr, /lib and the usual /etc files.`,
      ],
    };
  }
  const additions = traceAdditions(traced.paths, {
    readable: jailReadablePaths(context.install, 'isolate', context.arch),
    protectedPaths: context.protectedPaths,
  });
  const { files } = additions;
  const notes: string[] = [];
  if (files.length === 0) {
    notes.push(
      additions.refused.length === 0
        ? 'Node read nothing outside /usr, /lib and its own code at startup.'
        : 'The startup trace adds no files to the jail: everything Node read outside /usr, /lib and its own code is off limits.'
    );
  } else {
    const named = files.slice(0, NOTED_TRACE_FILES).join(', ');
    const more =
      files.length > NOTED_TRACE_FILES ? ` and ${files.length - NOTED_TRACE_FILES} more` : '';
    notes.push(
      `Node read ${files.length} ${files.length === 1 ? 'file' : 'files'} outside /usr and /lib at startup; the jail reads ${files.length === 1 ? 'it' : 'those'} too: ${named}${more}.`
    );
  }
  for (const { path: refusedPath, why } of additions.refused.slice(0, NOTED_TRACE_FILES)) {
    notes.push(`Node read ${refusedPath}, which the jail never opens: ${why}.`);
  }
  const unnamed = additions.refused.length - NOTED_TRACE_FILES;
  if (unnamed > 0) {
    notes.push(
      `Node read ${unnamed} more ${unnamed === 1 ? 'file' : 'files'} the jail never opens.`
    );
  }
  return { extraFiles: files, notes };
}

function unsupportedResult(
  reason: UnsupportedReason,
  context: JailProbeContext | null = null
): JailProbeResult {
  return { support: unsupported(reason), choice: null, context };
}

/** Probe `v8-jail` on this server. Never throws: a failure is an unsupported answer. */
export async function probeJail(input: JailProbeInput): Promise<JailProbeResult> {
  const blocked = jailPrecondition(input);
  if (blocked) return unsupportedResult(blocked);
  const arch = (input.arch === undefined ? jailArch() : input.arch) as JailArch;
  const { settings } = input;
  const procRoot = settings.procRoot ?? DEFAULT_PROC_ROOT;
  const env = settings.env ?? process.env;

  let install: JailInstall;
  try {
    install = resolveJailInstall({
      hostBundlePath: input.hostBundlePath,
      launcherPath: input.launcherPath,
      koffiEntryPath: input.koffiEntryPath!,
      ivmEntryPath: input.ivmEntryPath,
    });
  } catch (error) {
    return unsupportedResult(jailInstallBroken((error as Error).message));
  }
  const protectedPaths = settings.secretPaths;

  let backend: JsHostBackend = 'isolate';
  const isolateBlocked = isolatePrecondition(input);
  if (isolateBlocked) backend = 'vm';

  let traced: JailTraceResult;
  try {
    traced = await input.trace({ install, arch, backend });
  } catch (error) {
    traced = {
      ok: false,
      unavailable: true,
      reason: `the tracer failed: ${(error as Error).message}`,
    };
  }
  const { extraFiles, notes: traceNotes } = traceExtras(traced, {
    install,
    arch,
    protectedPaths,
  });
  const readableProblem = readableSetProblem(
    jailReadablePaths(install, 'isolate', arch, extraFiles),
    protectedPaths
  );
  if (readableProblem) {
    return unsupportedResult({
      reason: `The sandbox would expose too much: ${readableProblem}.`,
      fix: [
        "Keep the server's data dir, env file and home out of the install's jshost/ dir, its native package dirs, /usr (other than /usr/local) and the lib dirs (the data dir is ./data where the server runs unless STORAGE_PATH points elsewhere).",
      ],
    });
  }
  const unsharePath =
    settings.unsharePath === undefined ? findOnPath('unshare', env.PATH) : settings.unsharePath;
  const context: JailProbeContext = { install, arch, unsharePath, extraFiles };

  // Why a layer is off, known before or learned while trying
  const off = new Map<JsLayerId, UnsupportedReason>();
  if (isolateBlocked) off.set('isolate', isolateBlocked);

  let namespaces: JailNamespaceConfig | null = null;
  const nsCheck = await namespacePrecondition(settings, unsharePath);
  if ('config' in nsCheck) namespaces = nsCheck.config;
  else off.set('namespaces', nsCheck.off);

  let cgroup: DelegatedCgroup | SystemdRunCgroup | null = null;
  const detected: CgroupLayer = detectCgroupLayer({
    limits: input.limits,
    cgroupRoot: settings.cgroupRoot,
    procRoot,
    env,
  });
  if (detected.kind === 'none') off.set('cgroup', { reason: detected.reason, fix: detected.fix });
  else cgroup = detected;

  let identity: JailIdentity | null = null;
  const idCheck = identityPrecondition(input, context, backend, namespaces?.stagingDir ?? null);
  if ('identity' in idCheck) identity = idCheck.identity;
  else off.set('separate-uid', idCheck.off);

  let run: JailProbeRun | null = null;
  let choice: JailLayerChoice | null = null;
  for (let attempt = 0; attempt < MAX_RUNS; attempt++) {
    choice = { backend, namespaces, landlock: true, cgroup, identity };
    run = await input.runChain(context, choice);
    if (run.ok) break;
    console.debug('[jailProbe] probe run failed:', run.error);

    if (run.cgroupFailed && cgroup) {
      off.set('cgroup', { reason: run.error, fix: CGROUP_RUN_FIX });
      cgroup = null;
      continue;
    }
    if (run.report?.fatal) return unsupportedResult(launcherRefusal(run.report), context);
    if (run.report) {
      // The launcher went fine and exec'd the host, which then failed
      if (backend === 'isolate' && isIsolatedVmLoadFailure(run.error)) {
        off.set('isolate', classifyHostFailure('v8-isolate', run.error));
        backend = 'vm';
        continue;
      }
      const fileView = run.report.namespaces.ok || run.report.landlock.applied.ok;
      return unsupportedResult(hostFailure(run, fileView), context);
    }
    // The chain died before the launcher spoke: drop the part whose own
    // error line shows in its whole stderr; with neither, unshare first,
    // since systemd-run either starts its scope or says why
    const chainText = `${run.output ?? ''}\n${run.error}`;
    if (namespaces && unshareLine(chainText)) {
      off.set('namespaces', unshareFailure(chainText));
      namespaces = null;
    } else if (cgroup?.kind === 'systemd-run' && systemdRunLine(chainText)) {
      off.set('cgroup', systemdRunFailure(chainText));
      cgroup = null;
    } else if (namespaces) {
      off.set('namespaces', unshareFailure(run.error));
      namespaces = null;
    } else if (cgroup?.kind === 'systemd-run') {
      off.set('cgroup', systemdRunFailure(run.error));
      cgroup = null;
    } else if (identity) {
      off.set('separate-uid', {
        reason: `The engine host didn't start as uid ${identity.uid}: ${run.error}`,
        fix: [],
      });
      identity = null;
    } else {
      return unsupportedResult(hostFailure(run, false), context);
    }
  }
  if (!run?.ok || !choice) {
    return unsupportedResult(
      classifyHostFailure('v8-jail', run && !run.ok ? run.error : 'the probe gave up'),
      context
    );
  }

  const { report, verification } = run;
  const isOn = (id: JsLayerId) => verification.on.includes(id);
  for (const { id, reason } of verification.off) {
    if (!off.has(id)) off.set(id, explainOffLayer(id, reason, report, off));
  }
  // A layer the verification found on needs no earlier reason
  for (const id of verification.on) off.delete(id);

  const layers: JsLayerStatus[] = JS_LAYER_IDS.map(id => {
    if (isOn(id)) return { id, on: true };
    const why = off.get(id) ?? { reason: 'Off.', fix: [] };
    return { id, on: false, reason: why.reason, fix: [...why.fix] };
  });
  const verifiedChoice: JailLayerChoice = {
    backend: choice.backend,
    namespaces: isOn('namespaces') ? choice.namespaces : null,
    landlock: isOn('landlock-fs'),
    cgroup: isOn('cgroup') ? choice.cgroup : null,
    identity: isOn('separate-uid') ? choice.identity : null,
  };
  const serverUid = input.processUid ?? process.getuid?.() ?? -1;
  const notes = hostNotes(report, verifiedChoice.identity, serverUid, procRoot, traceNotes);

  // Ahead of the verification's own verdict, which says the same without the fixes
  if (!FILESYSTEM_LAYERS.some(isOn)) {
    const noFilesystem = unsupported({
      reason:
        'No filesystem layer: no user namespaces, no Landlock, and no separate UID. Seccomp alone leaves every file the server can read open to the engine host.',
      fix: [...uniqueFixes(FILESYSTEM_LAYERS.map(id => off.get(id))), PICK_ANOTHER_ENGINE],
    });
    // The layers stay, so the box shows why each filesystem layer is off
    return { support: { ...noFilesystem, notes, layers }, choice: null, context };
  }
  if (verification.fatal) {
    return unsupportedResult({ reason: verification.fatal, fix: BUG_FIX }, context);
  }
  return { support: { supported: true, notes, layers }, choice: verifiedChoice, context };
}
