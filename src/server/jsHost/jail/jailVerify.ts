/**
 * Verifies a jailed engine host from outside before any user code runs on
 * it. What Linux shows in `/proc/<pid>` decides the namespace, seccomp,
 * separate-UID and cgroup layers; Landlock leaves no trace there, so it comes
 * from the launcher's report, and the isolate from the host's `ready`
 * message. Both are sent before the host takes any user code.
 *
 * The verdict's `on` list is what a lease reports, so a layer that was
 * enabled but didn't hold is off with a reason, never assumed. `fatal` means
 * the host must not be used at all: an effective or permitted capability
 * left, no seccomp filter on some thread, or no filesystem layer.
 */

import { JS_LAYER_IDS, type JsLayerId } from '../../../shared/protocol/jsEngineSupport';
import { describeCgroupLimits, sameCgroupLimits, type CgroupLimits } from './cgroupLayer';
import type {
  JailHostReadyExtra,
  JailLauncherReport,
  JailLayerVerdict,
  JailStepResult,
} from './jailProtocol';
import {
  NS_NAMES,
  type NamespaceIds,
  type ProcStatus,
  type ProcessInspection,
} from './procInspect';
import type { JailIdentity } from './separateUid';

/** What the spawn asked the launcher and the chain for. */
export interface JailSpawnLayers {
  namespaces: boolean;
  landlock: boolean;
  /** UID / GID the host was spawned as; null when it kept the server's */
  identity: JailIdentity | null;
  /** The leaf or scope the host should be in, and the limits it should have */
  cgroup: { path: string; limits: CgroupLimits } | null;
}

export interface JailVerifyInput {
  host: ProcessInspection;
  server: {
    namespaces: NamespaceIds;
    uid: number;
    /**
     * `Seccomp_filters` of the server itself (a container's profile, say).
     * The host inherits those, so the jail's two filters come on top.
     */
    seccompFilters: number | null;
  };
  report: JailLauncherReport;
  ready: { isolate: boolean } & JailHostReadyExtra;
  enabled: JailSpawnLayers;
  /** `readCgroupLimits` for the host's cgroup path; null when unread or unreadable */
  cgroupLimits: CgroupLimits | null;
}

export type JailVerification = JailLayerVerdict & { fatal?: string };

/** Filters the jail adds: the launcher's, then the host's own with `execve` denied. */
export const JAIL_SECCOMP_FILTERS = 2;

const FILESYSTEM_LAYERS: readonly JsLayerId[] = ['namespaces', 'landlock-fs', 'separate-uid'];

const NOT_ENABLED = 'Not enabled for this host.';

function describeStep(name: string, result: JailStepResult): string {
  if (result.ok) return `${name} applied`;
  if (result.skipped) return `${name} was skipped`;
  const errno = result.errno ? ` (${result.errno})` : '';
  return `${name} failed at ${result.step}${errno}: ${result.message}`;
}

function threadLabel(thread: { tid: number; status: ProcStatus }): string {
  return `${thread.status.name || '?'} (${thread.tid})`;
}

function listThreads(threads: { tid: number; status: ProcStatus }[]): string {
  const shown = threads.slice(0, 5).map(threadLabel).join(', ');
  return threads.length > 5 ? `${shown} and ${threads.length - 5} more` : shown;
}

function hex(mask: bigint): string {
  return mask.toString(16).padStart(16, '0');
}

const CAP_FIELDS = [
  ['CapEff', 'capEff'],
  ['CapPrm', 'capPrm'],
  ['CapBnd', 'capBnd'],
  ['CapAmb', 'capAmb'],
] as const;

/** Every capability set that isn't empty on some thread, as `CapBnd 000001ff… on node (12)`. */
function heldCapabilities(
  threads: ProcessInspection['threads'],
  fields: readonly (typeof CAP_FIELDS)[number][]
): string[] {
  const held: string[] = [];
  for (const [label, key] of fields) {
    const holders = threads.filter(thread => thread.status[key] !== 0n);
    if (holders.length > 0) {
      held.push(`${label} ${hex(holders[0].status[key])} on ${listThreads(holders)}`);
    }
  }
  return held;
}

function namespacesVerdict(input: JailVerifyInput): string | null {
  const { host, server, report, enabled } = input;
  if (!enabled.namespaces) return NOT_ENABLED;
  if (!report.namespaces.ok) {
    return `${describeStep('The namespace root', report.namespaces)}.`;
  }
  const unreadable = NS_NAMES.filter(name => host.namespaces[name] === null);
  if (unreadable.length > 0) {
    return `The host's ${unreadable.join(', ')} namespace can't be read from /proc.`;
  }
  const shared = NS_NAMES.filter(name => host.namespaces[name] === server.namespaces[name]);
  if (shared.length > 0) {
    return `The host shares the server's ${shared.join(', ')} namespace (expected its own for all of ${NS_NAMES.join(', ')}).`;
  }
  const held = heldCapabilities(host.threads, CAP_FIELDS);
  if (held.length > 0) {
    return `The host still holds capabilities: ${held.join('; ')} (expected all 0).`;
  }
  return null;
}

function landlockVerdicts(
  input: JailVerifyInput
): Record<'landlock-fs' | 'landlock-tcp' | 'landlock-signals', string | null> {
  const { landlock } = input.report;
  if (!input.enabled.landlock) {
    return {
      'landlock-fs': NOT_ENABLED,
      'landlock-tcp': NOT_ENABLED,
      'landlock-signals': NOT_ENABLED,
    };
  }
  if (!landlock.applied.ok) {
    const errno = landlock.errno ? ` (landlock_create_ruleset: ${landlock.errno})` : '';
    const reason = `${describeStep('Landlock', landlock.applied)}${errno}.`;
    return { 'landlock-fs': reason, 'landlock-tcp': reason, 'landlock-signals': reason };
  }
  return {
    'landlock-fs': landlock.fs ? null : `Landlock ABI ${landlock.abi} applied without file rules.`,
    'landlock-tcp': landlock.tcp
      ? null
      : `Landlock ABI ${landlock.abi} has no TCP rules (they need ABI 4, Linux 6.7).`,
    'landlock-signals': landlock.signals
      ? null
      : `Landlock ABI ${landlock.abi} has no signal scope (it needs ABI 6, Linux 6.12).`,
  };
}

/** Why seccomp doesn't hold, each problem separately; empty when it does. */
function seccompProblems(input: JailVerifyInput): string[] {
  const { host, server, report, ready } = input;
  const problems: string[] = [];
  if (!report.seccomp.ok)
    problems.push(`${describeStep("The launcher's filter", report.seccomp)}.`);

  const withoutNnp = host.threads.filter(thread => !thread.status.noNewPrivs);
  if (!host.status.noNewPrivs || withoutNnp.length > 0) {
    problems.push(
      `NoNewPrivs is off on ${withoutNnp.length > 0 ? listThreads(withoutNnp) : 'the host'} (expected 1).`
    );
  }
  const unfiltered = host.threads.filter(thread => thread.status.seccomp !== 2);
  if (unfiltered.length > 0) {
    problems.push(
      `Threads without a seccomp filter: ${listThreads(unfiltered)} (expected Seccomp 2 on every thread). This is a bug, not something to fix on the host.`
    );
  }
  const required = (server.seccompFilters ?? 0) + JAIL_SECCOMP_FILTERS;
  // Kernels before 5.9 don't show the count; the mode check above is all there is
  const short = host.threads.filter(
    thread =>
      thread.status.seccomp === 2 &&
      thread.status.seccompFilters !== null &&
      thread.status.seccompFilters < required
  );
  if (short.length > 0) {
    problems.push(
      `Threads with ${short[0].status.seccompFilters} seccomp filters, expected at least ${required}: ${listThreads(short)}.`
    );
  }
  if (!ready.hostFilter) problems.push("The host didn't install its own filter.");
  return problems;
}

function separateUidVerdict(input: JailVerifyInput): string | null {
  const { host, server, enabled } = input;
  const identity = enabled.identity;
  if (!identity) {
    return server.uid === 0
      ? NOT_ENABLED
      : "The server isn't root, so it can't run the host as another user.";
  }
  if (identity.uid === server.uid) {
    return `The jail's uid ${identity.uid} is the server's own.`;
  }
  for (const thread of host.threads) {
    const { uid, gid, groups } = thread.status;
    if (uid.some(id => id !== identity.uid)) {
      return `${threadLabel(thread)} runs with uids ${uid.join(' ')} (expected ${identity.uid} for all four).`;
    }
    if (gid.some(id => id !== identity.gid)) {
      return `${threadLabel(thread)} runs with gids ${gid.join(' ')} (expected ${identity.gid} for all four).`;
    }
    if (groups.length > 0) {
      return `${threadLabel(thread)} keeps supplementary groups ${groups.join(' ')} (expected none).`;
    }
  }
  return null;
}

function cgroupVerdict(input: JailVerifyInput): string | null {
  const expected = input.enabled.cgroup;
  if (!expected) return NOT_ENABLED;
  const actualPath = input.host.cgroupPath;
  if (actualPath !== expected.path) {
    return `The host is in cgroup ${actualPath ?? '(none)'}, expected ${expected.path}.`;
  }
  if (!input.cgroupLimits) return `The limits of cgroup ${expected.path} can't be read.`;
  if (!sameCgroupLimits(input.cgroupLimits, expected.limits)) {
    return `Cgroup ${expected.path} has ${describeCgroupLimits(input.cgroupLimits)}, expected ${describeCgroupLimits(expected.limits)}.`;
  }
  return null;
}

export function verifyJailHost(input: JailVerifyInput): JailVerification {
  const { host, report, ready } = input;
  const fatal: string[] = [];
  if (report.fatal) fatal.push(`The launcher refused to start the host: ${report.fatal}`);

  // The launcher reports its pid in its own pid namespace and the host keeps it across exec
  const ownPid = host.status.nspid.at(-1);
  if (ownPid !== undefined && ownPid !== report.pid) {
    fatal.push(
      `The inspected process (pid ${ownPid} in its namespace) isn't the one the launcher reported (pid ${report.pid}).`
    );
  }

  // A permitted capability can be made effective with one capset call
  const usable = heldCapabilities(host.threads, [CAP_FIELDS[0], CAP_FIELDS[1]]);
  if (usable.length > 0) fatal.push(`The host holds capabilities: ${usable.join('; ')}.`);

  const seccomp = seccompProblems(input);
  const landlock = landlockVerdicts(input);
  const reasons: Record<JsLayerId, string | null> = {
    isolate: ready.isolate
      ? null
      : "isolated-vm didn't load on the host, so code runs in node:vm inside the sandbox.",
    namespaces: namespacesVerdict(input),
    ...landlock,
    seccomp: seccomp.length > 0 ? seccomp.join(' ') : null,
    'separate-uid': separateUidVerdict(input),
    cgroup: cgroupVerdict(input),
  };

  const on = JS_LAYER_IDS.filter(id => reasons[id] === null);
  const off = JS_LAYER_IDS.flatMap(id => {
    const reason = reasons[id];
    return reason === null ? [] : [{ id, reason }];
  });

  if (seccomp.length > 0) fatal.push(`Seccomp doesn't hold: ${seccomp.join(' ')}`);
  if (!FILESYSTEM_LAYERS.some(id => on.includes(id))) {
    fatal.push('No filesystem layer: namespaces, Landlock files and separate UID are all off.');
  }

  return fatal.length > 0 ? { on, off, fatal: fatal.join(' ') } : { on, off };
}
