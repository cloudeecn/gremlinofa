// @vitest-environment node
/**
 * The launcher's config parser: what it accepts, and that it names the
 * field it refuses, including a host environment variable the jail must
 * never pass on.
 */

import { describe, expect, it } from 'vitest';
import {
  JAIL_CONFIG_ENV,
  JAIL_HOST_ENV,
  JAIL_KOFFI_ENV,
  isJailHostEnvKey,
  parseJailLaunchConfig,
  parseJailLauncherReport,
  type JailLaunchConfig,
  type JailLauncherReport,
} from '../jailProtocol';

const VALID: JailLaunchConfig = {
  probe: false,
  arch: 'arm64',
  nodePath: '/usr/bin/node',
  hostArgs: ['--no-node-snapshot', '/opt/app/jshost/host.js'],
  hostEnv: {
    GREMLIN_JSHOST_BACKEND: 'isolate',
    [JAIL_HOST_ENV]: '1',
    [JAIL_KOFFI_ENV]: '/opt/app/node_modules/koffi/index.cjs',
    TZ: 'Europe/Berlin',
  },
  readDirs: ['/opt/app/jshost'],
  readFiles: ['/etc/ld.so.cache'],
  execFiles: ['/usr/bin/node', '/lib/ld-linux-aarch64.so.1'],
  namespaces: { stagingDir: '/opt/app/jail-root', hostname: 'gremlin-jail' },
  landlock: true,
  keepFds: [0, 1, 2, 3],
};

function withField(field: string, value: unknown): string {
  return JSON.stringify({ ...VALID, [field]: value });
}

describe('parseJailLaunchConfig', () => {
  it('round-trips a valid config, with or without namespaces', () => {
    expect(parseJailLaunchConfig(JSON.stringify(VALID))).toEqual(VALID);
    const flat = { ...VALID, namespaces: null };
    expect(parseJailLaunchConfig(JSON.stringify(flat))).toEqual(flat);
  });

  it('refuses host environment variables outside GREMLIN_JSHOST_* and TZ', () => {
    for (const key of ['HOME', 'LD_PRELOAD', 'NODE_OPTIONS', JAIL_CONFIG_ENV]) {
      expect(() =>
        parseJailLaunchConfig(withField('hostEnv', { ...VALID.hostEnv, [key]: 'x' }))
      ).toThrow(`hostEnv.${key}`);
    }
  });

  it('names the bad field', () => {
    const cases: Array<[string, unknown, RegExp]> = [
      ['arch', 'i386', /arch must be x86_64 or arm64/],
      ['probe', 'yes', /probe must be true or false/],
      ['nodePath', 'node', /nodePath must be an absolute path/],
      ['readDirs', ['/ok', 'relative'], /readDirs\[1\] must be an absolute path/],
      ['readDirs', ['/usr/lib', '/./'], /readDirs\[1\] must be a path other than \//],
      ['execFiles', ['/'], /execFiles\[0\] must be a path other than \//],
      ['hostArgs', ['--ok', 'nul\0byte'], /hostArgs\[1\] must be a string/],
      ['keepFds', [0, -1], /keepFds\[1\] must be an integer/],
      ['landlock', undefined, /landlock must be true or false/],
      ['namespaces', { ...VALID.namespaces, hostname: '' }, /namespaces\.hostname/],
      ['namespaces', { ...VALID.namespaces, stagingDir: 'jail-root' }, /namespaces\.stagingDir/],
    ];
    for (const [field, value, message] of cases) {
      expect(() => parseJailLaunchConfig(withField(field, value)), field).toThrow(message);
    }
  });

  it('refuses text that is not a JSON object', () => {
    expect(() => parseJailLaunchConfig('')).toThrow(/not JSON/);
    expect(() => parseJailLaunchConfig('[]')).toThrow(/config must be an object/);
  });
});

describe('isJailHostEnvKey', () => {
  it('passes the host variables and the jail variables, nothing else', () => {
    expect(isJailHostEnvKey('TZ')).toBe(true);
    expect(isJailHostEnvKey(JAIL_HOST_ENV)).toBe(true);
    expect(isJailHostEnvKey(JAIL_KOFFI_ENV)).toBe(true);
    expect(isJailHostEnvKey(JAIL_CONFIG_ENV)).toBe(false);
    expect(isJailHostEnvKey('PATH')).toBe(false);
  });
});

describe('parseJailLauncherReport', () => {
  const REPORT: JailLauncherReport = {
    type: 'jail-report',
    pid: 1,
    arch: 'x86_64',
    namespaces: { ok: true },
    capabilities: { ok: true },
    noNewPrivs: { ok: true },
    landlock: {
      abi: 3,
      applied: { ok: false, step: 'landlock_create_ruleset', errno: 'ENOSYS', message: 'nope' },
      errno: 'ENOSYS',
      fs: false,
      tcp: false,
      signals: false,
    },
    seccomp: { ok: false, skipped: true },
  };

  it('rebuilds a report field by field, dropping anything else the frame carries', () => {
    expect(parseJailLauncherReport(REPORT)).toEqual(REPORT);
    expect(parseJailLauncherReport({ ...REPORT, fatal: 'no', extra: { deep: [1] } })).toEqual({
      ...REPORT,
      fatal: 'no',
    });
  });

  it('caps the length of every text', () => {
    const parsed = parseJailLauncherReport({ ...REPORT, fatal: 'x'.repeat(100_000) });
    expect(parsed?.fatal?.length).toBe(2048);
  });

  it.each([
    ['another message type', { ...REPORT, type: 'ready' }],
    ['an unknown arch', { ...REPORT, arch: 'riscv64' }],
    ['a pid that is no pid', { ...REPORT, pid: 0 }],
    ['a step without its message', { ...REPORT, seccomp: { ok: false, step: 'seccomp' } }],
    ['no capability step', { ...REPORT, capabilities: undefined }],
    [
      'a landlock result without its flags',
      { ...REPORT, landlock: { abi: 1, applied: { ok: true } } },
    ],
    ['a fatal that is not text', { ...REPORT, fatal: 42 }],
    ['no object at all', 'jail-report'],
  ])('refuses %s', (_label, frame) => {
    expect(parseJailLauncherReport(frame)).toBeNull();
  });
});
