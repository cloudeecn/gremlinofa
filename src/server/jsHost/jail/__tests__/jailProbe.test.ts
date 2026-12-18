// @vitest-environment node
/**
 * The v8-jail probe's decisions, with the chain scripted: which part it
 * drops when the chain fails before the launcher speaks, which reason and fix
 * each off layer gets (by errno and by the tools' error text), when the mode
 * is supported, and what real spawns then enable. The live probe runs in
 * `jsEngineJail.test.ts`.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JsLayerId } from '../../../../shared/protocol/jsEngineSupport';
import {
  ISOLATED_VM_MISSING,
  KOFFI_MISSING,
  PICK_ANOTHER_ENGINE,
  jailFileMissing,
} from '../../engineSupport';
import { ISOLATED_VM_LOAD_FAILED } from '../../protocol';
import { jailCgroupLimits } from '../cgroupLayer';
import type { JailLayerChoice } from '../jailPlan';
import {
  UNSHARE_MISSING,
  probeJail,
  type JailProbeInput,
  type JailProbeRun,
  type JailSettings,
  type JailTraceInput,
} from '../jailProbe';
import type { JailLauncherReport } from '../jailProtocol';
import type { JailVerification } from '../jailVerify';
import { fallbackEtcFiles, type JailTraceResult } from '../pathTrace';

function resolveOrNull(specifier: string): string | null {
  try {
    return createRequire(import.meta.url).resolve(specifier);
  } catch {
    return null;
  }
}

const KOFFI_ENTRY = resolveOrNull('koffi');
const IVM_ENTRY = resolveOrNull('isolated-vm');
const skip =
  process.platform !== 'linux'
    ? `needs Linux, running on ${process.platform}`
    : !KOFFI_ENTRY
      ? 'koffi is not installed'
      : null;

const ALL_ON: JsLayerId[] = [
  'isolate',
  'namespaces',
  'landlock-fs',
  'landlock-tcp',
  'landlock-signals',
  'seccomp',
  'cgroup',
];

function report(overrides: Partial<JailLauncherReport> = {}): JailLauncherReport {
  return {
    type: 'jail-report',
    pid: 1,
    arch: 'x86_64',
    namespaces: { ok: true },
    capabilities: { ok: true },
    noNewPrivs: { ok: true },
    landlock: { abi: 7, applied: { ok: true }, fs: true, tcp: true, signals: true },
    seccomp: { ok: true },
    ...overrides,
  };
}

function verified(on: JsLayerId[], off: JailVerification['off'] = []): JailVerification {
  return { on, off };
}

function ok(
  on: JsLayerId[],
  overrides: Partial<JailLauncherReport> = {},
  off: JailVerification['off'] = []
): JailProbeRun {
  return { ok: true, report: report(overrides), verification: verified(on, off) };
}

function chainFailed(error: string): JailProbeRun {
  return { ok: false, report: null, error };
}

/** A host that died after the launcher's good report, every layer applied. */
function hostDied(error: string, overrides: Partial<JailLauncherReport> = {}): JailProbeRun {
  return { ok: false, report: report(overrides), error };
}

const NO_LANDLOCK: Partial<JailLauncherReport> = {
  landlock: {
    abi: 0,
    errno: 'ENOSYS',
    applied: { ok: false, step: 'landlock_create_ruleset', errno: 'ENOSYS', message: 'x' },
    fs: false,
    tcp: false,
    signals: false,
  },
};

/** What a launcher reports for a layer the spawn didn't enable. */
const SKIPPED = { ok: false, skipped: true } as const;

const EMPTY_TRACE: JailTraceResult = { ok: true, paths: [], exitCode: 0, signal: null };

const TRACE_NOTE_NOTHING = 'Node read nothing outside /usr, /lib and its own code at startup.';

/** The report of a spawn with no filesystem layer, Landlock missing from the kernel */
const NO_FILE_LAYERS: Partial<JailLauncherReport> = { namespaces: SKIPPED, ...NO_LANDLOCK };

describe.skipIf(skip !== null)(`probeJail${skip ? ` (skipped: ${skip})` : ''}`, () => {
  let root: string;
  let bundleDir: string;
  let procRoot: string;
  let cgroupRoot: string;
  let stagingDir: string;
  let binDir: string;
  let unsharePath: string;

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-jail-probe-')));
    bundleDir = path.join(root, 'jshost');
    procRoot = path.join(root, 'proc');
    cgroupRoot = path.join(root, 'cgroup');
    stagingDir = path.join(root, 'jail-root');
    binDir = path.join(root, 'bin');
    for (const dir of [bundleDir, cgroupRoot, stagingDir, binDir]) fs.mkdirSync(dir);
    for (const file of ['host.js', 'launcher.js', 'empty-openssl.cnf']) {
      fs.writeFileSync(path.join(bundleDir, file), '');
    }
    fs.mkdirSync(path.join(procRoot, 'sys', 'kernel', 'yama'), { recursive: true });
    fs.mkdirSync(path.join(procRoot, 'self'));
    fs.writeFileSync(path.join(procRoot, 'sys', 'kernel', 'yama', 'ptrace_scope'), '1\n');
    fs.writeFileSync(path.join(procRoot, 'self', 'cgroup'), '0::/user.slice/session-1.scope\n');
    fs.writeFileSync(path.join(cgroupRoot, 'cgroup.controllers'), 'cpu memory pids\n');
    fs.writeFileSync(path.join(binDir, 'systemd-run'), '#!/bin/sh\n', { mode: 0o755 });
    // What the probe asks util-linux's unshare before it trusts it with the namespace layer
    unsharePath = path.join(binDir, 'unshare');
    fs.writeFileSync(unsharePath, '#!/bin/sh\necho "unshare from util-linux 2.39.3"\n', {
      mode: 0o755,
    });
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /**
   * Runs the probe with `runs` answered in order and the startup trace
   * answering `traced`; returns the result, each choice tried and what the
   * trace was asked.
   */
  async function probe(
    runs: JailProbeRun[],
    overrides: Partial<JailProbeInput> = {},
    settings: Partial<JailSettings> = {},
    traced: JailTraceResult = EMPTY_TRACE
  ) {
    const choices: JailLayerChoice[] = [];
    const traces: JailTraceInput[] = [];
    const result = await probeJail({
      hostBundlePath: path.join(bundleDir, 'host.js'),
      launcherPath: path.join(bundleDir, 'launcher.js'),
      koffiEntryPath: KOFFI_ENTRY,
      ivmEntryPath: IVM_ENTRY,
      nodeVersion: '22.20.0',
      limits: jailCgroupLimits({ jsJailMemoryMb: 768, jsJailCpus: 2 }),
      processUid: 1000,
      platform: 'linux',
      arch: 'x86_64',
      settings: {
        stagingDir,
        memoryMb: 768,
        cpus: 2,
        uid: 65534,
        gid: 65534,
        secretPaths: [],
        unsharePath,
        env: { PATH: binDir, XDG_RUNTIME_DIR: '/run/user/1000' },
        cgroupRoot,
        procRoot,
        ...settings,
      },
      runChain: async (_context, choice) => {
        choices.push(choice);
        const next = runs.shift();
        if (!next) throw new Error('more probe runs than scripted');
        return next;
      },
      trace: async input => {
        traces.push(input);
        return traced;
      },
      ...overrides,
    });
    return { result, choices, traces };
  }

  function layer(result: Awaited<ReturnType<typeof probe>>['result'], id: JsLayerId) {
    return result.support.layers.find(entry => entry.id === id);
  }

  it('reports every layer in order and enables exactly the verified ones', async () => {
    const { result, choices } = await probe([ok(ALL_ON)]);
    expect(result.support.supported).toBe(true);
    expect(result.support.layers.map(entry => [entry.id, entry.on])).toEqual([
      ['isolate', true],
      ['namespaces', true],
      ['landlock-fs', true],
      ['landlock-tcp', true],
      ['landlock-signals', true],
      ['seccomp', true],
      ['separate-uid', false],
      ['cgroup', true],
    ]);
    expect(layer(result, 'separate-uid')?.reason).toMatch(/doesn't run as root/);
    expect(choices[0]).toMatchObject({ backend: 'isolate', landlock: true, identity: null });
    expect(choices[0].namespaces).toEqual({ stagingDir, hostname: 'gremlin-jail' });
    expect(choices[0].cgroup?.kind).toBe('systemd-run');
    expect(result.choice).toEqual(choices[0]);
    expect(result.support.notes).toEqual([
      'Landlock ABI 7.',
      "The engine host runs as the server's own user (uid 1000).",
      TRACE_NOTE_NOTHING,
    ]);
    expect(result.context?.extraFiles).toEqual([]);
  });

  it('adds the files the startup trace saw outside the readable set, and says so', async () => {
    // Outside the install (the temp root holds jshost/, so all of it is the install)
    const extraDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-distro-')));
    const files = ['a.res', 'b.res', 'c.res', 'd.res', 'e.res', 'f.res'].map(name =>
      path.join(extraDir, name)
    );
    for (const file of files) fs.writeFileSync(file, '');
    const traced: JailTraceResult = {
      ok: true,
      paths: [
        ...files.map(file => ({ path: file, calls: ['openat'] })),
        // Already readable, missing, a dir, a kernel interface: none of them added
        { path: path.join(bundleDir, 'host.js'), calls: ['openat'] },
        { path: path.join(extraDir, 'missing'), calls: ['newfstatat'] },
        { path: extraDir, calls: ['newfstatat'] },
        { path: '/proc/self/maps', calls: ['openat'] },
      ],
      exitCode: 0,
      signal: null,
    };
    const { result, traces } = await probe([ok(ALL_ON)], {}, {}, traced).finally(() =>
      fs.rmSync(extraDir, { recursive: true, force: true })
    );
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({ arch: 'x86_64', backend: 'isolate' });
    expect(traces[0].install.hostBundlePath).toBe(path.join(bundleDir, 'host.js'));
    expect(result.context?.extraFiles).toEqual(files);
    expect(result.support.notes).toContain(
      `Node read 6 files outside /usr and /lib at startup; the jail reads those too: ${files.slice(0, 5).join(', ')} and 1 more.`
    );
  });

  it('refuses a traced file inside a protected path, and names it in the notes', async () => {
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const secret = path.join(dataDir, 'gremlin.db');
    fs.writeFileSync(secret, '');
    const { result } = await probe(
      [ok(ALL_ON)],
      {},
      { secretPaths: [{ path: dataDir, label: 'the data dir' }] },
      { ok: true, paths: [{ path: secret, calls: ['openat'] }], exitCode: 0, signal: null }
    );
    expect(result.support.supported).toBe(true);
    expect(result.context?.extraFiles).toEqual([]);
    expect(result.support.notes).toEqual(
      expect.arrayContaining([
        'The startup trace adds no files to the jail: everything Node read outside /usr, /lib and its own code is off limits.',
        `Node read ${secret}, which the jail never opens: it lies inside the data dir (${dataDir}).`,
      ])
    );
    expect(result.support.notes).not.toContain(TRACE_NOTE_NOTHING);
  });

  it('falls back to the usual /etc files when the trace is unavailable', async () => {
    const { result } = await probe(
      [ok(ALL_ON)],
      {},
      {},
      {
        ok: false,
        unavailable: true,
        reason:
          'ptrace is restricted here (Yama ptrace_scope 2 or 3, or a container policy); pidfd_getfd: EPERM',
      }
    );
    expect(result.context?.extraFiles).toEqual(fallbackEtcFiles('x86_64'));
    expect(result.support.notes).toContain(
      "Couldn't trace what Node reads at startup (ptrace is restricted here (Yama ptrace_scope 2 or 3, or a container policy); pidfd_getfd: EPERM), so the jail reads /usr, /lib and the usual /etc files."
    );
  });

  it('falls back to the usual /etc files when the trace itself throws', async () => {
    const { result } = await probe([ok(ALL_ON)], {
      trace: async () => {
        throw new Error('spawn ENOMEM');
      },
    });
    expect(result.support.supported).toBe(true);
    expect(result.context?.extraFiles).toEqual(fallbackEtcFiles('x86_64'));
    expect(result.support.notes).toContain(
      "Couldn't trace what Node reads at startup (the tracer failed: spawn ENOMEM), so the jail reads /usr, /lib and the usual /etc files."
    );
  });

  it('traces node:vm when isolated-vm is missing', async () => {
    const { traces } = await probe(
      [
        ok(
          ALL_ON.filter(id => id !== 'isolate'),
          {},
          [{ id: 'isolate', reason: 'generic' }]
        ),
      ],
      { ivmEntryPath: null }
    );
    expect(traces[0].backend).toBe('vm');
  });

  it('drops unshare when user namespaces are blocked, naming EPERM and the nesting fixes', async () => {
    const { result, choices } = await probe([
      chainFailed('exited with code 1: unshare: unshare failed: Operation not permitted'),
      ok(
        ALL_ON.filter(id => id !== 'namespaces'),
        { namespaces: { ok: false, skipped: true } }
      ),
    ]);
    expect(choices.map(choice => choice.namespaces !== null)).toEqual([true, false]);
    expect(choices[1].cgroup?.kind).toBe('systemd-run');
    expect(result.support.supported).toBe(true);
    expect(layer(result, 'namespaces')).toMatchObject({
      on: false,
      reason:
        'User namespaces are blocked here (unshare: unshare failed: Operation not permitted).',
    });
    expect(layer(result, 'namespaces')?.fix?.join(' ')).toMatch(/security\.nesting=true/);
    // util-linux's unshare calls unshare(2) and forks plainly: no clone with namespace flags.
    expect(layer(result, 'namespaces')?.fix?.[0]).toMatch(
      /unshare, mount, umount2, pivot_root and sethostname/
    );
    expect(layer(result, 'namespaces')?.fix?.join(' ')).not.toMatch(/\bclone\b/i);
    expect(result.choice?.namespaces).toBeNull();
  });

  it('names max_user_namespaces when unshare says there is no space left', async () => {
    const { result } = await probe([
      chainFailed('exited with code 1: unshare: unshare failed: No space left on device'),
      ok(ALL_ON.filter(id => id !== 'namespaces')),
    ]);
    expect(layer(result, 'namespaces')?.reason).toMatch(/max_user_namespaces is 0/);
  });

  it('drops systemd-run when it cannot start a scope', async () => {
    const { result, choices } = await probe([
      chainFailed('exited with code 1: Failed to connect to bus: No medium found'),
      ok(ALL_ON.filter(id => id !== 'cgroup')),
    ]);
    expect(choices.map(choice => choice.cgroup?.kind ?? null)).toEqual(['systemd-run', null]);
    expect(choices[1].namespaces).not.toBeNull();
    expect(layer(result, 'cgroup')).toMatchObject({
      on: false,
      reason:
        "systemd-run couldn't start a scope for the engine host (Failed to connect to bus: No medium found).",
    });
  });

  it("blames unshare by its own line in the chain's stderr, not systemd-run, when it isn't the last line", async () => {
    const usage = [
      "unshare: unrecognized option '--cgroup'",
      'BusyBox v1.36.1 (2024-06-10 07:11:47 UTC) multi-call binary.',
      'Usage: unshare [OPTIONS] [PROG ARGS]',
      '\t--setgroups allow|deny\tControl the setgroups syscall in user namespaces',
    ];
    const { result, choices } = await probe([
      {
        ok: false,
        report: null,
        error: `exited with code 1: ${usage.at(-1)!.trim()}`,
        output: usage.join('\n'),
      },
      ok(ALL_ON.filter(id => id !== 'namespaces')),
    ]);
    expect(choices.map(choice => [choice.namespaces !== null, choice.cgroup?.kind])).toEqual([
      [true, 'systemd-run'],
      [false, 'systemd-run'],
    ]);
    expect(layer(result, 'namespaces')?.reason).toBe(
      "unshare failed: unshare: unrecognized option '--cgroup'"
    );
    expect(layer(result, 'cgroup')?.on).toBe(true);
  });

  it("drops unshare before systemd-run when neither tool's line shows", async () => {
    const { choices } = await probe([
      chainFailed('exited with code 1: something unexpected'),
      ok(ALL_ON.filter(id => id !== 'namespaces')),
    ]);
    expect(choices.map(choice => [choice.namespaces !== null, choice.cgroup?.kind])).toEqual([
      [true, 'systemd-run'],
      [false, 'systemd-run'],
    ]);
  });

  it("turns namespaces off without trying when unshare isn't util-linux's", async () => {
    const busybox = path.join(binDir, 'busybox-unshare');
    fs.writeFileSync(
      busybox,
      "#!/bin/sh\necho \"unshare: unrecognized option '--version'\" >&2\necho 'BusyBox v1.36.1 multi-call binary.' >&2\nexit 1\n",
      { mode: 0o755 }
    );
    const { result, choices } = await probe(
      [ok(ALL_ON.filter(id => id !== 'namespaces'))],
      {},
      { unsharePath: busybox }
    );
    expect(choices.map(choice => choice.namespaces)).toEqual([null]);
    expect(choices[0].cgroup?.kind).toBe('systemd-run');
    expect(layer(result, 'namespaces')?.reason).toMatch(
      /busybox-unshare isn't util-linux's unshare \(`--version` said: unshare: unrecognized option '--version'\)/
    );
    expect(layer(result, 'namespaces')?.fix).toEqual(UNSHARE_MISSING.fix);
  });

  it('drops a delegated cgroup whose leaf cannot be made, keeping the other layers', async () => {
    const unitDir = path.join(cgroupRoot, 'system.slice', 'gremlin.service');
    fs.mkdirSync(path.join(unitDir, 'server'), { recursive: true });
    // As Delegate= leaves it: available, not enabled for children yet
    fs.writeFileSync(path.join(unitDir, 'cgroup.controllers'), 'cpu memory pids\n');
    fs.writeFileSync(path.join(unitDir, 'cgroup.subtree_control'), '');
    fs.writeFileSync(path.join(unitDir, 'cgroup.procs'), '');
    const ownCgroup = path.join(procRoot, 'self', 'cgroup');
    fs.writeFileSync(ownCgroup, '0::/system.slice/gremlin.service/server\n');
    try {
      const { result, choices } = await probe([
        {
          ok: false,
          report: null,
          error: "The host's cgroup leaf can't be made: EACCES: permission denied",
          cgroupFailed: true,
        },
        ok(ALL_ON.filter(id => id !== 'cgroup')),
      ]);
      expect(choices.map(choice => choice.cgroup?.kind ?? null)).toEqual(['delegated', null]);
      expect(choices[1].namespaces).not.toBeNull();
      expect(layer(result, 'cgroup')?.reason).toMatch(/leaf can't be made: EACCES/);
      expect(result.support.supported).toBe(true);
    } finally {
      fs.writeFileSync(ownCgroup, '0::/user.slice/session-1.scope\n');
    }
  });

  it('reports a missing unshare and cgroup without trying them', async () => {
    const { result, choices } = await probe(
      [ok(['isolate', 'landlock-fs', 'landlock-tcp', 'landlock-signals', 'seccomp'])],
      {},
      { unsharePath: null, env: {} }
    );
    expect(choices[0]).toMatchObject({ namespaces: null, cgroup: null });
    expect(layer(result, 'namespaces')).toMatchObject({ on: false, ...UNSHARE_MISSING });
    expect(layer(result, 'cgroup')?.reason).toMatch(/systemd-run is not installed/);
  });

  it('turns namespaces off with the launcher step that failed', async () => {
    const { result } = await probe([
      ok(
        ALL_ON.filter(id => id !== 'namespaces'),
        {
          namespaces: {
            ok: false,
            step: 'make / private',
            errno: 'EPERM',
            message: 'operation not permitted',
          },
        },
        [{ id: 'namespaces', reason: 'from the verification' }]
      ),
    ]);
    expect(layer(result, 'namespaces')?.reason).toBe(
      'The namespace root failed at make / private (EPERM): operation not permitted.'
    );
    expect(layer(result, 'namespaces')?.fix?.[0]).toMatch(/AppArmor/);
    // Docker's seccomp profile gates the root's mount calls, not only AppArmor.
    expect(layer(result, 'namespaces')?.fix?.[0]).toMatch(
      /mount, umount2, pivot_root and sethostname/
    );
    expect(result.choice?.namespaces).toBeNull();
  });

  it.each([
    ['ENOSYS', /older than 5\.13/, /5\.13 or newer/],
    ['EOPNOTSUPP', /off at boot/, /lsm= kernel parameter/],
    ['EPERM', /seccomp profile blocks Landlock/, /landlock_restrict_self/],
  ])('explains Landlock off by %s, for all three Landlock layers', async (errno, pattern, fix) => {
    const landlockOff = ['landlock-fs', 'landlock-tcp', 'landlock-signals'] as const;
    const { result } = await probe([
      ok(
        ALL_ON.filter(id => !(landlockOff as readonly string[]).includes(id)),
        {
          landlock: {
            abi: 0,
            errno,
            applied: { ok: false, step: 'landlock_create_ruleset', errno, message: 'unavailable' },
            fs: false,
            tcp: false,
            signals: false,
          },
        },
        landlockOff.map(id => ({ id, reason: 'Landlock failed' }))
      ),
    ]);
    for (const id of landlockOff) {
      expect(layer(result, id)?.reason).toMatch(pattern);
      expect(layer(result, id)?.fix?.join(' ')).toMatch(fix);
    }
    expect(result.support.supported).toBe(true);
    expect(result.choice?.landlock).toBe(false);
    expect(result.support.notes?.[0]).toBe(`No Landlock (${errno}).`);
  });

  it('explains missing TCP and signal rules below ABI 4 and 6', async () => {
    const { result } = await probe([
      ok(
        ['isolate', 'namespaces', 'landlock-fs', 'seccomp', 'cgroup'],
        { landlock: { abi: 3, applied: { ok: true }, fs: true, tcp: false, signals: false } },
        [
          { id: 'landlock-tcp', reason: 'x' },
          { id: 'landlock-signals', reason: 'y' },
        ]
      ),
    ]);
    expect(layer(result, 'landlock-tcp')?.reason).toBe(
      'Landlock ABI 3 has no TCP rules (they need ABI 4, Linux 6.7).'
    );
    expect(layer(result, 'landlock-signals')?.reason).toMatch(/ABI 6, Linux 6\.12/);
    expect(result.support.notes).toEqual(
      expect.arrayContaining([
        'Landlock ABI 3.',
        expect.stringMatching(/No Landlock TCP rules below ABI 4/),
        expect.stringMatching(/No Landlock signal scope below ABI 6/),
      ])
    );
  });

  it.each([
    ['EINVAL', /CONFIG_SECCOMP_FILTER/, /stock distro kernel/],
    ['EPERM', /container blocks seccomp/, /seccomp and prctl/],
  ])('is unsupported when seccomp fails with %s', async (errno, reason, fix) => {
    const refused = report({
      seccomp: { ok: false, step: 'seccomp', errno, message: 'nope' },
      fatal: `Seccomp failed at seccomp (${errno}): nope`,
    });
    const { result } = await probe([{ ok: false, report: refused, error: 'exited with code 70' }]);
    expect(result.support.supported).toBe(false);
    expect(result.support.reason).toMatch(reason);
    expect(result.support.fix?.join(' ')).toMatch(fix);
    expect(result.choice).toBeNull();
  });

  it.each([
    [
      'koffi that resolved but did not load',
      "koffi didn't load: No C library found (libc.so.6: wrong ELF class)",
      /couldn't load koffi: koffi didn't load: No C library found/,
      /npm install/,
    ],
    [
      'a launch config it cannot read',
      'Bad jail launch config: readDirs[0] must be an absolute path',
      /^Bad jail launch config/,
      /bug in the sandbox/,
    ],
    [
      'fds it cannot keep',
      'Keeping the channel fds failed at clear close-on-exec on fd 3 (EBADF): bad file descriptor',
      /^Keeping the channel fds failed/,
      /bug in the sandbox/,
    ],
    [
      'capabilities it cannot drop',
      'Dropping capabilities failed at capset (EPERM): operation not permitted',
      /^Dropping capabilities failed/,
      /bug in the sandbox/,
    ],
  ])('gives a fix when the launcher refuses over %s', async (_label, fatal, reason, fix) => {
    const refused = report({
      namespaces: { ok: false, skipped: true },
      capabilities: { ok: false, skipped: true },
      noNewPrivs: { ok: false, skipped: true },
      landlock: {
        abi: 0,
        applied: { ok: false, skipped: true },
        fs: false,
        tcp: false,
        signals: false,
      },
      seccomp: { ok: false, skipped: true },
      fatal,
    });
    const { result } = await probe([{ ok: false, report: refused, error: 'exited with code 70' }]);
    expect(result.support.supported).toBe(false);
    expect(result.support.reason).toMatch(reason);
    expect(result.support.fix?.join(' ')).toMatch(fix);
  });

  it("reports a host that couldn't lock itself as a bug, not a gap in its file view", async () => {
    const { result, choices } = await probe([
      hostDied('exited with code 1: jail lock failed: TSYNC could not move thread 7 to the filter'),
    ]);
    expect(choices).toHaveLength(1);
    expect(result.support).toMatchObject({ supported: false, fix: [expect.stringMatching(/bug/)] });
    expect(result.support.reason).toMatch(/couldn't lock itself: .*TSYNC/);
  });

  const DIED_IN_VIEW =
    'exited with signal SIGSEGV: Cannot load externalized builtin: "internal/deps/cjs-module-lexer/lexer:/usr/share/nodejs/cjs-module-lexer/lexer.js".';

  it.each<[string, Partial<JailLauncherReport>]>([
    ['namespaces and Landlock files', {}],
    [
      'Landlock files alone',
      { namespaces: { ok: false, step: 'make / private', errno: 'EPERM', message: 'nope' } },
    ],
    ['namespaces alone', NO_LANDLOCK],
  ])(
    'is unsupported, without a retry, when the host dies inside the file view of %s',
    async (_label, overrides) => {
      const { result, choices } = await probe([hostDied(DIED_IN_VIEW, overrides)]);
      expect(choices).toHaveLength(1);
      expect(result.support).toEqual({
        supported: false,
        reason: `The engine host didn't start inside the sandbox's file view: ${DIED_IN_VIEW}`,
        fix: [
          "This is a gap in the sandbox's file list, not a setting here. Please report it with the line above.",
          PICK_ANOTHER_ENGINE,
        ],
        layers: [],
      });
      expect(result.choice).toBeNull();
    }
  );

  it("blames the file view when the host's local time differs inside it", async () => {
    const mismatch =
      "Local time in the sandbox (UTC offsets 0,0) differs from the server's (-60,-120).";
    const { result, choices } = await probe([
      { ok: false, report: report(), error: mismatch, timeZoneMismatch: true },
    ]);
    expect(choices).toHaveLength(1);
    expect(result.support.reason).toBe(
      `The engine host didn't start inside the sandbox's file view: ${mismatch}`
    );
    expect(result.support.fix?.[0]).toMatch(/gap in the sandbox's file list/);
  });

  it("doesn't blame the file view for a host that stalled: no retry, the real reason", async () => {
    const { result, choices } = await probe([
      { ok: false, report: report(), error: 'no ready message within 15000 ms', stalled: true },
    ]);
    expect(choices).toHaveLength(1);
    expect(result.support).toMatchObject({
      supported: false,
      reason: 'The engine host failed: no ready message within 15000 ms',
    });
    expect(result.choice).toBeNull();
  });

  it('gets through a drop of every part it can drop, one per run', async () => {
    // As root with a jail UID that can read the fixture, so the identity is tried too
    const { result, choices } = await probe(
      [
        chainFailed('exited with code 1: unshare: unshare failed: Operation not permitted'),
        chainFailed('exited with code 1: Failed to start transient scope unit: Access denied'),
        chainFailed('exited with code 1: something unexpected'),
        hostDied(`exited with code 1: ${ISOLATED_VM_LOAD_FAILED}No native build was found`, {
          namespaces: SKIPPED,
        }),
        ok(['landlock-fs', 'landlock-tcp', 'landlock-signals', 'seccomp'], {
          namespaces: SKIPPED,
        }),
      ],
      { processUid: 0 },
      { uid: process.getuid!(), gid: process.getgid!() }
    );
    expect(
      choices.map(choice => [
        choice.backend,
        choice.namespaces !== null,
        choice.cgroup?.kind ?? null,
        choice.identity !== null,
      ])
    ).toEqual([
      ['isolate', true, 'systemd-run', true],
      ['isolate', false, 'systemd-run', true],
      ['isolate', false, null, true],
      ['isolate', false, null, false],
      ['vm', false, null, false],
    ]);
    expect(choices.every(choice => choice.landlock)).toBe(true);
    expect(result.support.supported).toBe(true);
    expect(result.choice).toMatchObject({ backend: 'vm', landlock: true, identity: null });
  });

  it('tries isolated-vm on node:vm before it blames the file view', async () => {
    const { result, choices } = await probe([
      hostDied(`exited with code 1: ${ISOLATED_VM_LOAD_FAILED}No native build was found`),
      hostDied('exited with code 1: Error: boom'),
    ]);
    expect(choices.map(choice => choice.backend)).toEqual(['isolate', 'vm']);
    expect(result.support.reason).toBe(
      "The engine host didn't start inside the sandbox's file view: exited with code 1: Error: boom."
    );
  });

  it("gives the host's own reason when no file view was on", async () => {
    const { result } = await probe(
      [hostDied('exited with code 1: Error: boom', NO_FILE_LAYERS)],
      {},
      { unsharePath: null, env: {} }
    );
    expect(result.support).toMatchObject({
      supported: false,
      reason: 'The engine host failed: exited with code 1: Error: boom',
    });
  });

  it('is unsupported, as a bug, when local time differs with no file-view layer on', async () => {
    const mismatch =
      "Local time in the sandbox (UTC offsets 0,0) differs from the server's (480,420).";
    const { result } = await probe(
      [
        {
          ok: false,
          report: report(NO_FILE_LAYERS),
          error: mismatch,
          timeZoneMismatch: true,
        },
      ],
      {},
      { unsharePath: null, env: {} }
    );
    expect(result.support).toMatchObject({ supported: false, reason: mismatch });
    expect(result.support.fix?.[0]).toMatch(/bug in the sandbox/);
  });

  /** A run on a server where no filesystem layer works, nothing else in the way */
  function noFilesystemRun(): JailProbeRun {
    return ok(['isolate', 'seccomp'], NO_FILE_LAYERS, [
      { id: 'landlock-fs', reason: 'x' },
      { id: 'separate-uid', reason: 'x' },
    ]);
  }

  it("is unsupported with no filesystem layer, offering each one's fix, and keeps the layers", async () => {
    const { result } = await probe([noFilesystemRun()], {}, { unsharePath: null, env: {} });
    expect(result.support.supported).toBe(false);
    expect(result.choice).toBeNull();
    expect(result.support.reason).toBe(
      'No filesystem layer: no user namespaces, no Landlock, and no separate UID. Seccomp alone leaves every file the server can read open to the engine host.'
    );
    expect(result.support.fix).toEqual([
      ...UNSHARE_MISSING.fix,
      expect.stringMatching(/5\.13/),
      expect.stringMatching(/run the server as root/),
      PICK_ANOTHER_ENGINE,
    ]);
    // The box shows why each filesystem layer is off
    expect(layer(result, 'namespaces')).toMatchObject({ on: false, ...UNSHARE_MISSING });
    expect(layer(result, 'landlock-fs')?.reason).toMatch(/ENOSYS/);
    expect(layer(result, 'separate-uid')?.reason).toMatch(/doesn't run as root/);
    expect(result.support.layers.filter(entry => entry.on).map(entry => entry.id)).toEqual([
      'isolate',
      'seccomp',
    ]);
    expect(result.support.notes).toEqual([
      'No Landlock (ENOSYS).',
      "The engine host runs as the server's own user (uid 1000).",
      TRACE_NOTE_NOTHING,
    ]);
  });

  it("reports no filesystem layer ahead of the verification's own verdict", async () => {
    const { result } = await probe(
      [
        {
          ok: true,
          report: report(NO_FILE_LAYERS),
          verification: {
            on: ['isolate'],
            off: [{ id: 'seccomp', reason: 'x' }],
            fatal:
              "Seccomp doesn't hold: thread 7 has no filter. No filesystem layer: namespaces, Landlock files and separate UID are all off.",
          },
        },
      ],
      {},
      { unsharePath: null, env: {} }
    );
    expect(result.support.supported).toBe(false);
    expect(result.support.reason).toMatch(/^No filesystem layer: no user namespaces/);
    expect(result.choice).toBeNull();
  });

  it('runs node:vm in the jail when isolated-vm fails to load there', async () => {
    const { result, choices } = await probe([
      {
        ok: false,
        report: report(),
        error: `exited with code 1: ${ISOLATED_VM_LOAD_FAILED}No native build was found for platform=linux`,
      },
      ok(
        ALL_ON.filter(id => id !== 'isolate'),
        {},
        [{ id: 'isolate', reason: 'generic' }]
      ),
    ]);
    expect(choices.map(choice => choice.backend)).toEqual(['isolate', 'vm']);
    expect(layer(result, 'isolate')).toMatchObject({ on: false });
    expect(layer(result, 'isolate')?.reason).toMatch(/isolated-vm didn't load: .*No native build/);
    expect(result.choice?.backend).toBe('vm');
  });

  it('runs node:vm when isolated-vm fails to load for a reason only the jail has', async () => {
    // A library outside the jail's lib dirs: dlopen's own text, tagged by the host
    const dlopen = `${ISOLATED_VM_LOAD_FAILED}libfoo.so.1: cannot open shared object file: No such file or directory`;
    const { result, choices } = await probe([
      { ok: false, report: report(), error: `exited with code 1: ${dlopen}` },
      ok(
        ALL_ON.filter(id => id !== 'isolate'),
        {},
        [{ id: 'isolate', reason: 'generic' }]
      ),
    ]);
    expect(choices.map(choice => choice.backend)).toEqual(['isolate', 'vm']);
    expect(result.support.supported).toBe(true);
    expect(layer(result, 'isolate')?.reason).toBe(dlopen);
    expect(layer(result, 'isolate')?.fix?.[0]).toMatch(/npm install/);
  });

  it('starts on node:vm right away without isolated-vm', async () => {
    const { result, choices } = await probe(
      [
        ok(
          ALL_ON.filter(id => id !== 'isolate'),
          {},
          [{ id: 'isolate', reason: 'generic' }]
        ),
      ],
      { ivmEntryPath: null }
    );
    expect(choices[0].backend).toBe('vm');
    expect(layer(result, 'isolate')).toMatchObject({
      on: false,
      reason: ISOLATED_VM_MISSING.reason,
    });
  });

  it('notes that Landlock below ABI 3 has no truncate rule', async () => {
    const { result } = await probe([
      ok(
        ['isolate', 'namespaces', 'landlock-fs', 'seccomp', 'cgroup'],
        { landlock: { abi: 2, applied: { ok: true }, fs: true, tcp: false, signals: false } },
        [
          { id: 'landlock-tcp', reason: 'x' },
          { id: 'landlock-signals', reason: 'y' },
        ]
      ),
    ]);
    expect(result.support.notes).toEqual(
      expect.arrayContaining([expect.stringMatching(/No Landlock truncate rule below ABI 3/)])
    );
  });

  it('notes a kernel without Yama like a ptrace_scope of 0', async () => {
    const yama = path.join(procRoot, 'sys', 'kernel', 'yama');
    fs.rmSync(yama, { recursive: true });
    try {
      const { result } = await probe([ok(ALL_ON)]);
      expect(result.support.notes?.at(-1)).toMatch(/^The kernel has no Yama/);
    } finally {
      fs.mkdirSync(yama);
      fs.writeFileSync(path.join(yama, 'ptrace_scope'), '1\n');
    }
  });

  it('notes a ptrace_scope of 0', async () => {
    fs.writeFileSync(path.join(procRoot, 'sys', 'kernel', 'yama', 'ptrace_scope'), '0\n');
    try {
      const { result } = await probe([ok(ALL_ON)]);
      expect(result.support.notes?.at(-1)).toMatch(/ptrace_scope is 0/);
    } finally {
      fs.writeFileSync(path.join(procRoot, 'sys', 'kernel', 'yama', 'ptrace_scope'), '1\n');
    }
  });

  it('as root, keeps the server UID when a secret is open to the jail UID', async () => {
    const secretDir = path.join(root, 'secret-open');
    fs.mkdirSync(secretDir);
    fs.chmodSync(secretDir, 0o755);
    fs.chmodSync(root, 0o755);
    try {
      const { result, choices } = await probe(
        [ok(ALL_ON)],
        { processUid: 0 },
        { secretPaths: [{ path: secretDir, label: 'the data dir' }] }
      );
      expect(choices[0].identity).toBeNull();
      expect(layer(result, 'separate-uid')?.reason).toContain(secretDir);
      expect(layer(result, 'separate-uid')?.reason).toMatch(/searchable by uid 65534/);
    } finally {
      fs.chmodSync(root, 0o700);
    }
  });

  it("as root, keeps the server UID when the jail UID can't read the install", async () => {
    // The temp root is 0700, so the bundle under it is out of the jail UID's reach
    const { result, choices } = await probe([ok(ALL_ON)], { processUid: 0 });
    expect(choices[0].identity).toBeNull();
    expect(layer(result, 'separate-uid')?.reason).toMatch(
      /^The engine host couldn't start as uid 65534: .*jshost is out of reach/
    );
  });

  it.each([
    ['not Linux', { platform: 'darwin' }, /this server runs on darwin/],
    ['an arch without a table', { arch: null }, /x86_64 and arm64 only/],
    ['koffi missing', { koffiEntryPath: null }, new RegExp(KOFFI_MISSING.reason.slice(0, 20))],
  ] as const)('is unsupported, without spawning, when %s', async (_label, overrides, reason) => {
    const { result, choices } = await probe([], overrides as Partial<JailProbeInput>);
    expect(result.support.supported).toBe(false);
    expect(result.support.reason).toMatch(reason);
    expect(choices).toEqual([]);
  });

  it('is unsupported with a rebuild fix when the launcher is missing', async () => {
    const missing = path.join(bundleDir, 'gone.js');
    const { result } = await probe([], { launcherPath: missing });
    expect(result.support).toMatchObject({ supported: false, ...jailFileMissing(missing) });
  });
});
