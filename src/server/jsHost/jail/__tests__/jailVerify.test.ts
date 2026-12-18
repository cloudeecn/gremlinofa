import { describe, expect, it } from 'vitest';
import { JS_LAYER_IDS, type JsLayerId } from '../../../../shared/protocol/jsEngineSupport';
import type { CgroupLimits } from '../cgroupLayer';
import type { JailLauncherReport } from '../jailProtocol';
import { verifyJailHost, type JailVerifyInput } from '../jailVerify';
import {
  inspectProcess,
  parseProcStatus,
  readNamespaceIds,
  type ProcessInspection,
} from '../procInspect';
import { namespaceIds, statusText } from './_procFixtures';

const SERVER_NS = namespaceIds(1000);
const HOST_NS = namespaceIds(2000);
const LEAF = '/system.slice/gremlinofa-server.service/jail/h1';
const LIMITS: CgroupLimits = {
  memoryMaxBytes: 768 * 1024 * 1024,
  swapMaxBytes: 0,
  pidsMax: 64,
  cpuQuotaPercent: 200,
};

/** A host whose threads are the given status overrides, main thread first. */
function host(
  threads: Record<string, string | null>[] = [{}, { Name: 'libuv-worker' }, { Name: 'v8' }],
  extra: Partial<ProcessInspection> = {}
): ProcessInspection {
  const parsed = threads.map((overrides, index) => ({
    tid: 4242 + index,
    status: parseProcStatus(statusText(overrides)),
  }));
  return {
    pid: 4242,
    status: parsed[0].status,
    threads: parsed,
    namespaces: HOST_NS,
    cgroupPath: LEAF,
    ...extra,
  };
}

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

/** Every layer on: a root server, namespaces, Landlock ABI 7, the jail uid, a leaf. */
function input(overrides: Partial<JailVerifyInput> = {}): JailVerifyInput {
  return {
    host: host(),
    server: { namespaces: SERVER_NS, uid: 0, seccompFilters: 0 },
    report: report(),
    ready: { isolate: true, hostFilter: true },
    enabled: {
      namespaces: true,
      landlock: true,
      identity: { uid: 65534, gid: 65534 },
      cgroup: { path: LEAF, limits: LIMITS },
    },
    cgroupLimits: LIMITS,
    ...overrides,
  };
}

function reasonFor(verdict: ReturnType<typeof verifyJailHost>, id: JsLayerId): string | undefined {
  return verdict.off.find(layer => layer.id === id)?.reason;
}

const LANDLOCK_IDS: JsLayerId[] = ['landlock-fs', 'landlock-tcp', 'landlock-signals'];

describe('verifyJailHost', () => {
  it('turns every layer on for a fully jailed host', () => {
    expect(verifyJailHost(input())).toEqual({ on: [...JS_LAYER_IDS], off: [] });
  });

  it('reports node:vm as the isolate being off, without failing the host', () => {
    const verdict = verifyJailHost(input({ ready: { isolate: false, hostFilter: true } }));
    expect(reasonFor(verdict, 'isolate')).toContain('node:vm');
    expect(verdict.fatal).toBeUndefined();
  });

  describe('namespaces', () => {
    it('stays off when the spawn did not enable it', () => {
      const base = input();
      const verdict = verifyJailHost({
        ...base,
        enabled: { ...base.enabled, namespaces: false },
        report: report({ namespaces: { ok: false, skipped: true } }),
      });
      expect(reasonFor(verdict, 'namespaces')).toBe('Not enabled for this host.');
      expect(verdict.fatal).toBeUndefined();
    });

    it("carries the launcher's failure", () => {
      const verdict = verifyJailHost(
        input({
          report: report({
            namespaces: { ok: false, step: 'pivot_root', errno: 'EPERM', message: 'denied' },
          }),
        })
      );
      expect(reasonFor(verdict, 'namespaces')).toBe(
        'The namespace root failed at pivot_root (EPERM): denied.'
      );
    });

    it("names a namespace shared with the server's", () => {
      const verdict = verifyJailHost(
        input({ host: host(undefined, { namespaces: { ...HOST_NS, net: SERVER_NS.net } }) })
      );
      expect(reasonFor(verdict, 'namespaces')).toContain("shares the server's net namespace");
    });

    it('names a namespace that cannot be read', () => {
      const verdict = verifyJailHost(
        input({ host: host(undefined, { namespaces: { ...HOST_NS, cgroup: null } }) })
      );
      expect(reasonFor(verdict, 'namespaces')).toContain('cgroup namespace');
    });

    it('needs every capability set empty on every thread', () => {
      const verdict = verifyJailHost(
        input({ host: host([{}, { Name: 'worker', CapBnd: '000001ffffffffff' }]) })
      );
      expect(reasonFor(verdict, 'namespaces')).toBe(
        'The host still holds capabilities: CapBnd 000001ffffffffff on worker (4243) (expected all 0).'
      );
      expect(verdict.fatal).toBeUndefined();
    });
  });

  describe('landlock', () => {
    it('stays off when not enabled', () => {
      const base = input();
      const verdict = verifyJailHost({ ...base, enabled: { ...base.enabled, landlock: false } });
      for (const id of LANDLOCK_IDS)
        expect(reasonFor(verdict, id)).toBe('Not enabled for this host.');
    });

    it('turns all three off with the errno when it failed', () => {
      const verdict = verifyJailHost(
        input({
          report: report({
            landlock: {
              abi: 0,
              errno: 'EOPNOTSUPP',
              applied: {
                ok: false,
                step: 'landlock_create_ruleset',
                errno: 'EOPNOTSUPP',
                message: 'off at boot',
              },
              fs: false,
              tcp: false,
              signals: false,
            },
          }),
        })
      );
      for (const id of LANDLOCK_IDS) {
        expect(reasonFor(verdict, id)).toContain('(landlock_create_ruleset: EOPNOTSUPP)');
      }
    });

    it('turns TCP and signals off by ABI', () => {
      const abi3 = verifyJailHost(
        input({
          report: report({
            landlock: { abi: 3, applied: { ok: true }, fs: true, tcp: false, signals: false },
          }),
        })
      );
      expect(abi3.on).toContain('landlock-fs');
      expect(reasonFor(abi3, 'landlock-tcp')).toContain('ABI 3 has no TCP rules');
      expect(reasonFor(abi3, 'landlock-signals')).toContain('ABI 3 has no signal scope');

      const abi5 = verifyJailHost(
        input({
          report: report({
            landlock: { abi: 5, applied: { ok: true }, fs: true, tcp: true, signals: false },
          }),
        })
      );
      expect(abi5.on).toEqual(expect.arrayContaining(['landlock-fs', 'landlock-tcp']));
      expect(abi5.off.map(layer => layer.id)).toEqual(['landlock-signals']);
    });
  });

  describe('seccomp', () => {
    it('is fatal when NoNewPrivs is off', () => {
      const verdict = verifyJailHost(input({ host: host([{ NoNewPrivs: '0' }]) }));
      expect(reasonFor(verdict, 'seccomp')).toContain('NoNewPrivs is off');
      expect(verdict.fatal).toContain("Seccomp doesn't hold");
    });

    it('is fatal when a thread has no filter, naming it', () => {
      const verdict = verifyJailHost(
        input({ host: host([{}, { Name: 'escaped', Seccomp: '0', Seccomp_filters: '0' }]) })
      );
      expect(reasonFor(verdict, 'seccomp')).toContain('Threads without a seccomp filter: escaped');
      expect(verdict.fatal).toBeDefined();
    });

    it("is fatal when a thread misses the host's own filter", () => {
      const verdict = verifyJailHost(input({ host: host([{}, { Seccomp_filters: '1' }]) }));
      expect(reasonFor(verdict, 'seccomp')).toContain('1 seccomp filters, expected at least 2');
      expect(verdict.fatal).toBeDefined();
    });

    it("counts the server's own filters as inherited", () => {
      const base = input();
      const inContainer = { ...base.server, seccompFilters: 1 };
      expect(verifyJailHost({ ...base, server: inContainer }).fatal).toContain(
        'expected at least 3'
      );
      const verdict = verifyJailHost({
        ...base,
        server: inContainer,
        host: host([{ Seccomp_filters: '3' }]),
      });
      expect(verdict.on).toContain('seccomp');
    });

    it('checks only the mode on kernels without a filter count', () => {
      const verdict = verifyJailHost(input({ host: host([{ Seccomp_filters: null }]) }));
      expect(verdict.on).toContain('seccomp');
    });

    it("is fatal without the host's own filter or the launcher's", () => {
      expect(
        verifyJailHost(input({ ready: { isolate: true, hostFilter: false } })).fatal
      ).toContain("didn't install its own filter");
      const verdict = verifyJailHost(
        input({
          report: report({
            seccomp: { ok: false, step: 'seccomp', errno: 'EINVAL', message: 'no filter support' },
          }),
        })
      );
      expect(reasonFor(verdict, 'seccomp')).toContain("The launcher's filter failed at seccomp");
      expect(verdict.fatal).toBeDefined();
    });
  });

  describe('separate uid', () => {
    it('stays off when the server is not root', () => {
      const base = input();
      const verdict = verifyJailHost({
        ...base,
        server: { ...base.server, uid: 1000 },
        enabled: { ...base.enabled, identity: null },
      });
      expect(reasonFor(verdict, 'separate-uid')).toContain("server isn't root");
    });

    it('needs all four uids on every thread', () => {
      const verdict = verifyJailHost(
        input({ host: host([{}, { Name: 'pool', Uid: '65534\t0\t65534\t65534' }]) })
      );
      expect(reasonFor(verdict, 'separate-uid')).toBe(
        'pool (4243) runs with uids 65534 0 65534 65534 (expected 65534 for all four).'
      );
    });

    it('needs the gid and no supplementary groups', () => {
      expect(
        reasonFor(verifyJailHost(input({ host: host([{ Gid: '0\t0\t0\t0' }]) })), 'separate-uid')
      ).toContain('gids 0 0 0 0');
      expect(
        reasonFor(verifyJailHost(input({ host: host([{ Groups: '0 ' }]) })), 'separate-uid')
      ).toContain('supplementary groups 0');
    });

    it("refuses the server's own uid", () => {
      const base = input();
      const verdict = verifyJailHost({ ...base, server: { ...base.server, uid: 65534 } });
      expect(reasonFor(verdict, 'separate-uid')).toContain("is the server's own");
    });
  });

  describe('cgroup', () => {
    it('stays off when not enabled', () => {
      const base = input();
      const verdict = verifyJailHost({ ...base, enabled: { ...base.enabled, cgroup: null } });
      expect(reasonFor(verdict, 'cgroup')).toBe('Not enabled for this host.');
    });

    it('needs the host in the expected cgroup', () => {
      const verdict = verifyJailHost(
        input({
          host: host(undefined, { cgroupPath: '/system.slice/gremlinofa-server.service/server' }),
        })
      );
      expect(reasonFor(verdict, 'cgroup')).toBe(
        `The host is in cgroup /system.slice/gremlinofa-server.service/server, expected ${LEAF}.`
      );
    });

    it('needs the limits readable and equal', () => {
      expect(reasonFor(verifyJailHost(input({ cgroupLimits: null })), 'cgroup')).toContain(
        "can't be read"
      );
      const verdict = verifyJailHost(input({ cgroupLimits: { ...LIMITS, pidsMax: Infinity } }));
      expect(reasonFor(verdict, 'cgroup')).toBe(
        `Cgroup ${LEAF} has memory 768 MB, swap 0 MB, tasks max, CPU 200%, expected memory 768 MB, swap 0 MB, tasks 64, CPU 200%.`
      );
      expect(verdict.fatal).toBeUndefined();
    });
  });

  describe('fatal', () => {
    it('fails a host with an effective or permitted capability', () => {
      const effective = verifyJailHost(input({ host: host([{ CapEff: '0000000000200000' }]) }));
      expect(effective.fatal).toContain('The host holds capabilities: CapEff 0000000000200000');
      const permitted = verifyJailHost(
        input({ host: host([{}, { Name: 'pool', CapPrm: '0000000000000001' }]) })
      );
      expect(permitted.fatal).toContain('CapPrm 0000000000000001 on pool (4243)');
    });

    it("passes on the launcher's refusal", () => {
      const verdict = verifyJailHost(input({ report: report({ fatal: 'seccomp failed' }) }));
      expect(verdict.fatal).toContain('The launcher refused to start the host: seccomp failed');
    });

    const NO_FILESYSTEM_LAYER =
      'No filesystem layer: namespaces, Landlock files and separate UID are all off.';

    /** A non-root server's host with neither namespaces nor Landlock enabled. */
    function withoutFilesystemLayers(overrides: Partial<JailVerifyInput> = {}): JailVerifyInput {
      const base = input();
      return {
        ...base,
        server: { ...base.server, uid: 1000 },
        report: report({ namespaces: { ok: false, skipped: true } }),
        enabled: { namespaces: false, landlock: false, identity: null, cgroup: null },
        host: host([{ Uid: '1000\t1000\t1000\t1000' }]),
        ...overrides,
      };
    }

    it('fails a host with no filesystem layer', () => {
      const verdict = verifyJailHost(withoutFilesystemLayers());
      expect(verdict.on).toEqual(['isolate', 'seccomp']);
      expect(verdict.fatal).toBe(NO_FILESYSTEM_LAYER);
    });

    it('fails a host whose only filesystem layer, Landlock files, does not hold', () => {
      const base = withoutFilesystemLayers();
      const verdict = verifyJailHost({
        ...base,
        enabled: { ...base.enabled, landlock: true },
        report: report({
          namespaces: { ok: false, skipped: true },
          landlock: { abi: 7, applied: { ok: true }, fs: false, tcp: true, signals: true },
        }),
      });
      expect(reasonFor(verdict, 'landlock-fs')).toContain('without file rules');
      expect(verdict.fatal).toBe(NO_FILESYSTEM_LAYER);
    });

    it('fails a host on a kernel without Landlock, even in probe mode', () => {
      // The probe-mode launcher reports the missing layer and goes on; the host still isn't used
      const base = withoutFilesystemLayers();
      const verdict = verifyJailHost({
        ...base,
        enabled: { ...base.enabled, landlock: true },
        report: report({
          namespaces: { ok: false, skipped: true },
          landlock: {
            abi: 0,
            errno: 'EOPNOTSUPP',
            applied: {
              ok: false,
              step: 'landlock_create_ruleset',
              errno: 'EOPNOTSUPP',
              message: 'off at boot',
            },
            fs: false,
            tcp: false,
            signals: false,
          },
        }),
      });
      expect(reasonFor(verdict, 'landlock-fs')).toContain('(landlock_create_ruleset: EOPNOTSUPP)');
      expect(verdict.fatal).toBe(NO_FILESYSTEM_LAYER);
    });

    it('fails a host whose namespaces and separate UID both do not hold', () => {
      const verdict = verifyJailHost(
        input({
          enabled: {
            namespaces: true,
            landlock: false,
            identity: { uid: 65534, gid: 65534 },
            cgroup: { path: LEAF, limits: LIMITS },
          },
          host: host([{ Uid: '0\t0\t0\t0' }], { namespaces: { ...HOST_NS, user: SERVER_NS.user } }),
        })
      );
      expect(verdict.on).not.toContain('namespaces');
      expect(verdict.on).not.toContain('separate-uid');
      expect(verdict.fatal).toContain(NO_FILESYSTEM_LAYER);
    });

    it('names both when seccomp and every filesystem layer fail', () => {
      const verdict = verifyJailHost(
        withoutFilesystemLayers({ ready: { isolate: true, hostFilter: false } })
      );
      expect(verdict.fatal).toMatch(/^Seccomp doesn't hold/);
      expect(verdict.fatal).toContain(NO_FILESYSTEM_LAYER);
    });

    it.each<[string, Partial<JailVerifyInput['enabled']>]>([
      ['Landlock alone', { namespaces: false, identity: null }],
      ['the separate uid alone', { namespaces: false, landlock: false }],
      ['namespaces alone', { landlock: false, identity: null }],
    ])('accepts %s as the filesystem layer', (_label, enabled) => {
      const base = input();
      const verdict = verifyJailHost({
        ...base,
        enabled: { ...base.enabled, ...enabled },
        report:
          enabled.namespaces === false
            ? report({ namespaces: { ok: false, skipped: true } })
            : base.report,
      });
      expect(verdict.fatal).toBeUndefined();
    });

    it('fails when the inspected process is not the one that reported', () => {
      const verdict = verifyJailHost(input({ report: report({ pid: 7 }) }));
      expect(verdict.fatal).toContain("isn't the one the launcher reported (pid 7)");
    });
  });
});

describe.runIf(process.platform === 'linux')('verifyJailHost on a live, unjailed process', () => {
  it('finds nothing to trust in this test process', () => {
    const self = inspectProcess(process.pid);
    expect(self.threads.length).toBeGreaterThan(1);
    const verdict = verifyJailHost({
      host: self,
      server: { namespaces: readNamespaceIds('self'), uid: process.getuid!(), seccompFilters: 0 },
      report: report({ pid: self.status.nspid.at(-1)!, namespaces: { ok: true } }),
      ready: { isolate: true, hostFilter: false },
      enabled: { namespaces: true, landlock: false, identity: null, cgroup: null },
      cgroupLimits: null,
    });
    expect(reasonFor(verdict, 'namespaces')).toContain("shares the server's user");
    expect(verdict.on).toEqual(['isolate']);
    expect(verdict.fatal).toContain('No filesystem layer');
  });
});
