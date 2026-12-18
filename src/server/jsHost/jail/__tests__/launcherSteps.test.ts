// @vitest-environment node
/**
 * The launcher's order and its strict / probe rules, against scripted
 * steps: which failures stop it, what the report says, and that seccomp
 * gets the filter for the configured arch with the launcher's own pid.
 */

import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { JailStepError, type JailFfi } from '../ffi';
import type { JailLandlockResult, JailLaunchConfig } from '../jailProtocol';
import { dropCapabilities, runLaunchSteps, type LaunchSteps } from '../launcher';
import { buildSeccompFilter } from '../seccompFilter';

const BASE_CONFIG: JailLaunchConfig = {
  probe: false,
  arch: 'x86_64',
  nodePath: '/usr/bin/node',
  hostArgs: ['/opt/app/jshost/host.js'],
  hostEnv: { TZ: 'UTC' },
  readDirs: ['/opt/app/jshost', '/usr/lib'],
  readFiles: ['/etc/ld.so.cache'],
  execFiles: ['/usr/bin/node'],
  namespaces: { stagingDir: '/opt/app/jail-root', hostname: 'gremlin-jail' },
  landlock: true,
  keepFds: [0, 1, 2, 3],
};

const LANDLOCK_OK: JailLandlockResult = {
  abi: 7,
  applied: { ok: true },
  fs: true,
  tcp: true,
  signals: true,
};

type StepName = keyof LaunchSteps;

/** Steps that record their order and fail where told. */
function scriptedSteps(failures: Partial<Record<StepName, JailStepError>> = {}) {
  const calls: StepName[] = [];
  const filters: Buffer[] = [];
  const failIf = (name: StepName) => {
    calls.push(name);
    const failure = failures[name];
    if (failure) throw failure;
  };
  const steps: LaunchSteps = {
    namespaces: () => failIf('namespaces'),
    capabilities: () => failIf('capabilities'),
    noNewPrivs: () => failIf('noNewPrivs'),
    landlockAbi: () => {
      calls.push('landlockAbi');
      return { abi: 7 };
    },
    landlock: () => {
      calls.push('landlock');
      return failures.landlock
        ? { ...LANDLOCK_OK, applied: { ok: false, step: 'landlock_restrict_self', message: 'no' } }
        : LANDLOCK_OK;
    },
    seccomp: filter => {
      filters.push(filter);
      failIf('seccomp');
    },
    keepFds: () => failIf('keepFds'),
  };
  return { steps, calls, filters };
}

const CONTEXT = { pid: 1, arch: 'x86_64' as const };

describe('runLaunchSteps', () => {
  it('runs every enabled layer in order and installs the exec-allowing filter for its own pid', () => {
    const { steps, calls, filters } = scriptedSteps();
    const report = runLaunchSteps(BASE_CONFIG, steps, CONTEXT);

    expect(calls).toEqual([
      'namespaces',
      'capabilities',
      'noNewPrivs',
      'landlockAbi',
      'landlock',
      'seccomp',
      'keepFds',
    ]);
    expect(report).toEqual({
      type: 'jail-report',
      pid: 1,
      arch: 'x86_64',
      namespaces: { ok: true },
      capabilities: { ok: true },
      noNewPrivs: { ok: true },
      landlock: LANDLOCK_OK,
      seccomp: { ok: true },
    });
    expect(filters).toEqual([buildSeccompFilter('x86_64', { denyExec: false, ownPid: 1 })]);
  });

  it('skips the layers the config leaves off, but never the capability drop', () => {
    const { steps, calls } = scriptedSteps();
    const report = runLaunchSteps({ ...BASE_CONFIG, namespaces: null, landlock: false }, steps, {
      pid: 4242,
      arch: 'x86_64',
    });

    // A root server without namespaces would otherwise exec the host with root's capabilities
    expect(calls).toEqual(['capabilities', 'noNewPrivs', 'seccomp', 'keepFds']);
    expect(report.capabilities).toEqual({ ok: true });
    expect(report.namespaces).toEqual({ ok: false, skipped: true });
    expect(report.landlock.applied).toEqual({ ok: false, skipped: true });
    expect(report.fatal).toBeUndefined();
  });

  it('stops at a failed namespace layer in strict mode, leaving the rest skipped', () => {
    const { steps, calls } = scriptedSteps({
      namespaces: new JailStepError('make / private', 'operation not permitted', 'EPERM'),
    });
    const report = runLaunchSteps(BASE_CONFIG, steps, CONTEXT);

    expect(calls).toEqual(['namespaces']);
    expect(report.namespaces).toEqual({
      ok: false,
      step: 'make / private',
      errno: 'EPERM',
      message: 'operation not permitted',
    });
    expect(report.seccomp).toEqual({ ok: false, skipped: true });
    expect(report.fatal).toBe(
      'The namespace layer failed at make / private (EPERM): operation not permitted'
    );
  });

  it('stops at a failed Landlock in strict mode', () => {
    const { steps, calls } = scriptedSteps({ landlock: new JailStepError('x', 'y') });
    const report = runLaunchSteps(BASE_CONFIG, steps, CONTEXT);

    expect(calls).not.toContain('seccomp');
    expect(report.fatal).toMatch(/^Landlock failed at landlock_restrict_self/);
  });

  it('in probe mode reports failed layers and goes on without them', () => {
    const { steps, calls } = scriptedSteps({
      namespaces: new JailStepError('make / private', 'operation not permitted', 'EPERM'),
      landlock: new JailStepError('x', 'y'),
    });
    const report = runLaunchSteps({ ...BASE_CONFIG, probe: true }, steps, CONTEXT);

    expect(calls).toEqual([
      'namespaces',
      'capabilities',
      'noNewPrivs',
      'landlockAbi',
      'landlock',
      'seccomp',
      'keepFds',
    ]);
    expect(report.namespaces.ok).toBe(false);
    expect(report.landlock.applied.ok).toBe(false);
    expect(report.seccomp).toEqual({ ok: true });
    expect(report.fatal).toBeUndefined();
  });

  it('never execs without seccomp or no_new_privs, even in probe mode', () => {
    const seccomp = scriptedSteps({
      seccomp: new JailStepError('seccomp', 'invalid argument', 'EINVAL'),
    });
    const seccompReport = runLaunchSteps({ ...BASE_CONFIG, probe: true }, seccomp.steps, CONTEXT);
    expect(seccompReport.fatal).toBe('Seccomp failed at seccomp (EINVAL): invalid argument');
    expect(seccomp.calls).not.toContain('keepFds');

    const nnp = scriptedSteps({
      noNewPrivs: new JailStepError('prctl(PR_SET_NO_NEW_PRIVS)', 'invalid argument', 'EINVAL'),
    });
    const nnpReport = runLaunchSteps({ ...BASE_CONFIG, probe: true }, nnp.steps, CONTEXT);
    expect(nnpReport.fatal).toMatch(/^PR_SET_NO_NEW_PRIVS failed/);
    expect(nnp.calls).not.toContain('seccomp');
  });

  it('never execs while it may hold a capability, even in probe mode', () => {
    for (const namespaces of [BASE_CONFIG.namespaces, null]) {
      const { steps, calls } = scriptedSteps({
        capabilities: new JailStepError('capset', 'operation not permitted', 'EPERM'),
      });
      const report = runLaunchSteps({ ...BASE_CONFIG, probe: true, namespaces }, steps, CONTEXT);
      expect(report.fatal).toBe(
        'Dropping capabilities failed at capset (EPERM): operation not permitted'
      );
      expect(calls).not.toContain('seccomp');
      expect(report.seccomp).toEqual({ ok: false, skipped: true });
    }
  });

  it("refuses a config whose arch isn't the machine's, before installing anything", () => {
    const { steps, filters } = scriptedSteps();
    const report = runLaunchSteps({ ...BASE_CONFIG, arch: 'arm64' }, steps, CONTEXT);

    expect(filters).toEqual([]);
    expect(report.seccomp).toEqual({
      ok: false,
      step: 'arch',
      message: "the config's arch is arm64, but this machine runs x86_64",
    });
    expect(report.fatal).toMatch(/^Seccomp failed at arch/);
  });

  it('refuses to exec when the channel fds could not be kept', () => {
    const { steps } = scriptedSteps({
      keepFds: new JailStepError('clear close-on-exec on fd 3', 'bad file descriptor', 'EBADF'),
    });
    const report = runLaunchSteps(BASE_CONFIG, steps, CONTEXT);

    expect(report.seccomp).toEqual({ ok: true });
    expect(report.fatal).toBe(
      'Keeping the channel fds failed at clear close-on-exec on fd 3 (EBADF): bad file descriptor'
    );
  });

  it('reports a bug in a step as an unexpected error', () => {
    const { steps } = scriptedSteps();
    steps.namespaces = () => {
      throw new TypeError('boom');
    };
    const report = runLaunchSteps(BASE_CONFIG, steps, CONTEXT);
    expect(report.namespaces).toEqual({ ok: false, step: 'unexpected error', message: 'boom' });
    expect(report.fatal).toBeDefined();
  });
});

/**
 * The calls `dropCapabilities` makes, against a process model: capability
 * sets as 64-bit masks, `PR_CAPBSET_*` up to the kernel's last capability.
 */
function capabilityProcess(options: {
  effective: bigint;
  lastCap?: number;
  /** capset leaves these set, as a kernel bug or a seccomp trap might */
  stuck?: bigint;
}) {
  const lastCap = options.lastCap ?? 40;
  const all = (1n << BigInt(lastCap + 1)) - 1n;
  const state = { effective: options.effective, permitted: options.effective, bounding: all };
  const calls: string[] = [];
  let errno = 0;
  const ffi = {
    capget: (data: Buffer) => {
      calls.push('capget');
      const words = [state.effective, state.permitted, 0n];
      words.forEach((mask, index) => {
        data.writeUInt32LE(Number(mask & 0xffffffffn), index * 4);
        data.writeUInt32LE(Number(mask >> 32n), 12 + index * 4);
      });
      return 0;
    },
    prctl: (option: number, cap = 0) => {
      if (option === 23 || option === 24) {
        if (cap > lastCap) {
          errno = os.constants.errno.EINVAL;
          return -1;
        }
        if (option === 23) return Number((state.bounding >> BigInt(cap)) & 1n);
        if (!(state.effective & (1n << 8n))) {
          errno = os.constants.errno.EPERM;
          return -1;
        }
        calls.push(`drop ${cap}`);
        state.bounding &= ~(1n << BigInt(cap));
        return 0;
      }
      calls.push(`prctl ${option}`);
      return 0;
    },
    capsetEmpty: () => {
      calls.push('capset');
      state.effective = options.stuck ?? 0n;
      state.permitted = options.stuck ?? 0n;
      return 0;
    },
    errno: () => errno,
  } as unknown as JailFfi;
  return { ffi, state, calls };
}

describe('dropCapabilities', () => {
  it('empties every set of a privileged launcher, the bounding set up to the last capability', () => {
    const root = (1n << 41n) - 1n;
    const { ffi, state, calls } = capabilityProcess({ effective: root });
    dropCapabilities(ffi);

    expect(state).toEqual({ effective: 0n, permitted: 0n, bounding: 0n });
    expect(calls.filter(call => call.startsWith('drop'))).toHaveLength(41);
    // Ambient cleared (PR_CAP_AMBIENT), then capset, then checked
    expect(calls.slice(-3)).toEqual(['prctl 47', 'capset', 'capget']);
  });

  it("leaves the bounding set alone without CAP_SETPCAP, which it can't change then", () => {
    const CAP_NET_BIND_SERVICE = 1n << 10n;
    const { ffi, state, calls } = capabilityProcess({ effective: CAP_NET_BIND_SERVICE });
    dropCapabilities(ffi);

    expect(calls.some(call => call.startsWith('drop'))).toBe(false);
    expect(state.effective).toBe(0n);
    expect(state.permitted).toBe(0n);
  });

  it('fails when a capability is left after capset', () => {
    const { ffi } = capabilityProcess({ effective: 1n << 21n, stuck: 1n << 21n });
    expect(() => dropCapabilities(ffi)).toThrow(/capabilities left after capset: effective 200000/);
  });
});
