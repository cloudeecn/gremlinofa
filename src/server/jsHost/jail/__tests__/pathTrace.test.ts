// @vitest-environment node
/**
 * The startup trace's server side: config and target, the tracer's output,
 * the loop's pure helpers, and which traced files the jail adds. The tracer
 * itself runs in `tracerLive.test.ts`.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AT_FDCWD,
  DEFAULT_TRACE_TIMEOUT_MS,
  MAX_TRACE_ADDITIONS,
  MAX_TRACED_PATHS,
  SECCOMP_NOTIF_RESP_SIZE,
  SECCOMP_NOTIF_SIZE,
  TIME_ZONE_PROBE_CODE,
  TRACE_IVM_ENV,
  TRACE_KOFFI_ENV,
  TRACE_SCRIPT,
  decodeSeccompNotification,
  encodeContinue,
  fallbackEtcFiles,
  formatShimError,
  isGoneStat,
  isTraceEnvKey,
  joinTracedPath,
  localTimeOffsets,
  parseJailTraceConfig,
  parseJailTraceOutput,
  parseShimLine,
  relativeBaseLink,
  traceAdditions,
  traceFailureReason,
  traceOutcome,
  traceTarget,
  type JailTraceConfig,
  type TraceInstall,
  type TracedPath,
} from '../pathTrace';
import type { JailReadablePaths } from '../jailProtocol';

function resolveOrNull(specifier: string): string | null {
  try {
    return createRequire(import.meta.url).resolve(specifier);
  } catch {
    return null;
  }
}

const KOFFI_ENTRY = resolveOrNull('koffi');

const INSTALL: TraceInstall = {
  nodePath: '/usr/bin/node',
  opensslConfigPath: '/opt/gremlin/jshost/empty-openssl.cnf',
  koffiEntryPath: '/opt/gremlin/node_modules/koffi/index.js',
  ivmEntryPath: '/opt/gremlin/node_modules/isolated-vm/isolated-vm.js',
};

describe('local time', () => {
  /** The probe code in a fresh node with `TZ` set */
  function offsetsIn(timeZone: string): string {
    const run = spawnSync(process.execPath, ['-p', TIME_ZONE_PROBE_CODE], {
      env: { TZ: timeZone },
      encoding: 'utf8',
    });
    return run.stdout.trim();
  }

  it('gives the winter and summer UTC offsets of the zone it runs in', () => {
    expect(offsetsIn('UTC')).toBe('0,0');
    expect(offsetsIn('Europe/Berlin')).toBe('-60,-120');
    expect(offsetsIn('America/New_York')).toBe('300,240');
    expect(offsetsIn('Australia/Sydney')).toBe('-660,-600');
  });

  it('evaluates the same code in the server for the expected answer', () => {
    const direct = [Date.UTC(2024, 0, 15, 12), Date.UTC(2024, 6, 15, 12)]
      .map(t => new Date(t).getTimezoneOffset())
      .join(',');
    expect(localTimeOffsets()).toBe(direct);
    expect(localTimeOffsets()).toMatch(/^-?\d+,-?\d+$/);
  });
});

describe('traceTarget', () => {
  it("runs the install's node on the trace script with the host's flags", () => {
    const config = traceTarget(INSTALL, { arch: 'x86_64', timeZone: 'Europe/Berlin' });
    expect(config).toEqual({
      arch: 'x86_64',
      koffiEntry: INSTALL.koffiEntryPath,
      nodePath: '/usr/bin/node',
      nodeArgs: [
        '--openssl-config=/opt/gremlin/jshost/empty-openssl.cnf',
        '--no-node-snapshot',
        '-e',
        TRACE_SCRIPT,
      ],
      env: {
        TZ: 'Europe/Berlin',
        [TRACE_KOFFI_ENV]: INSTALL.koffiEntryPath,
        [TRACE_IVM_ENV]: INSTALL.ivmEntryPath,
      },
      timeoutMs: DEFAULT_TRACE_TIMEOUT_MS,
    });
  });

  it('leaves out an empty zone and a missing isolated-vm, and nothing comes from the server env', () => {
    const config = traceTarget(
      { ...INSTALL, ivmEntryPath: null },
      { arch: 'arm64', timeZone: '', timeoutMs: 5000 }
    );
    expect(config.env).toEqual({ [TRACE_KOFFI_ENV]: INSTALL.koffiEntryPath });
    expect(config.timeoutMs).toBe(5000);
    for (const key of Object.keys(config.env)) expect(isTraceEnvKey(key)).toBe(true);
  });

  it('writes a config its parser accepts', () => {
    const config = traceTarget(INSTALL, { arch: 'x86_64', timeZone: 'UTC' });
    expect(parseJailTraceConfig(JSON.stringify(config))).toEqual(config);
  });

  it('computes local time in Node and in the isolate with the shared probe code', () => {
    expect(TRACE_SCRIPT).toContain(`const offsets = () => ${TIME_ZONE_PROBE_CODE};`);
    expect(TRACE_SCRIPT).toContain(`evalSync(${JSON.stringify(TIME_ZONE_PROBE_CODE)})`);
    expect(TRACE_SCRIPT).toContain(`process.env.${TRACE_KOFFI_ENV}`);
    expect(TRACE_SCRIPT).toContain(`process.env.${TRACE_IVM_ENV}`);
    expect(() => new Function(TRACE_SCRIPT)).not.toThrow();
  });

  it.skipIf(KOFFI_ENTRY === null)(
    "exits 0 when isolated-vm doesn't load, so the rest of the trace still counts",
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-trace-script-'));
      try {
        const brokenIvm = path.join(dir, 'broken-ivm.js');
        fs.writeFileSync(
          brokenIvm,
          'throw new Error("compiled against a different Node.js version using NODE_MODULE_VERSION 1");'
        );
        const run = spawnSync(process.execPath, ['-e', TRACE_SCRIPT], {
          env: { [TRACE_KOFFI_ENV]: KOFFI_ENTRY!, [TRACE_IVM_ENV]: brokenIvm, TZ: 'UTC' },
          encoding: 'utf8',
        });
        expect(run.status, run.stderr).toBe(0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});

describe('parseJailTraceConfig', () => {
  const good: JailTraceConfig = {
    arch: 'x86_64',
    koffiEntry: '/k/index.js',
    nodePath: '/usr/bin/node',
    nodeArgs: ['-e', '1'],
    env: { TZ: 'UTC', GREMLIN_TRACE_KOFFI: '/k/index.js' },
    timeoutMs: 1000,
  };
  const parse = (overrides: Record<string, unknown>) =>
    parseJailTraceConfig(JSON.stringify({ ...good, ...overrides }));

  it('accepts a good config', () => {
    expect(parse({})).toEqual(good);
  });

  it('names the first bad field', () => {
    expect(() => parseJailTraceConfig('{')).toThrow(/not JSON/);
    expect(() => parseJailTraceConfig('[]')).toThrow(/config must be an object/);
    expect(() => parse({ arch: 'ia32' })).toThrow(/arch/);
    expect(() => parse({ nodePath: 'node' })).toThrow(/nodePath must be an absolute path/);
    expect(() => parse({ koffiEntry: 7 })).toThrow(/koffiEntry/);
    expect(() => parse({ nodeArgs: '-e 1' })).toThrow(/nodeArgs must be an array/);
    expect(() => parse({ nodeArgs: ['-e', 'a\0b'] })).toThrow(/nodeArgs\[1\]/);
    expect(() => parse({ env: { HOME: '/root' } })).toThrow(/env\.HOME/);
    expect(() => parse({ env: { TZ: 3 } })).toThrow(/env\.TZ/);
    expect(() => parse({ timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => parse({ timeoutMs: 1.5 })).toThrow(/timeoutMs/);
    expect(() => parse({ timeoutMs: 600_001 })).toThrow(/timeoutMs/);
  });
});

describe('parseJailTraceOutput', () => {
  const okLine = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      ok: true,
      paths: [{ path: '/etc/ld.so.cache', calls: ['openat', 'openat'] }],
      exitCode: 0,
      signal: null,
      ...overrides,
    });

  it('reads a trace, merging repeated call names', () => {
    expect(parseJailTraceOutput(`${okLine()}\n`)).toEqual({
      ok: true,
      paths: [{ path: '/etc/ld.so.cache', calls: ['openat'] }],
      exitCode: 0,
      signal: null,
    });
  });

  it('reads both kinds of failure', () => {
    expect(
      parseJailTraceOutput(JSON.stringify({ ok: false, unavailable: true, reason: 'old kernel' }))
    ).toEqual({ ok: false, unavailable: true, reason: 'old kernel' });
    expect(
      parseJailTraceOutput(
        JSON.stringify({ ok: false, unavailable: false, reason: 'x'.repeat(5000) })
      )
    ).toMatchObject({ ok: false, unavailable: false, reason: 'x'.repeat(2048) });
  });

  it.each([
    ['nothing', ''],
    ['two lines', `${okLine()}\n${okLine()}`],
    ['not JSON', 'Segmentation fault'],
    ['an array', '[]'],
    ['no ok', '{}'],
    ['a failure without a reason', '{"ok":false,"unavailable":true}'],
    ['a failure without unavailable', '{"ok":false,"reason":"x"}'],
    ['a relative path', okLine({ paths: [{ path: 'etc/x', calls: ['open'] }] })],
    ['a NUL in a path', okLine({ paths: [{ path: '/etc/\0x', calls: ['open'] }] })],
    ['an unknown call', okLine({ paths: [{ path: '/etc/x', calls: ['chmod'] }] })],
    ['no calls', okLine({ paths: [{ path: '/etc/x', calls: [] }] })],
    ['a bad exit code', okLine({ exitCode: '0' })],
    ['a bad signal', okLine({ signal: 'kill -9' })],
    [
      'too many paths',
      okLine({
        paths: Array.from({ length: MAX_TRACED_PATHS + 1 }, (_unused, i) => ({
          path: `/f${i}`,
          calls: ['open'],
        })),
      }),
    ],
  ])('calls %s unavailable', (_name, text) => {
    const result = parseJailTraceOutput(text);
    expect(result).toMatchObject({ ok: false, unavailable: true });
    if (!result.ok) expect(result.reason).toMatch(/^the tracer's output isn't a trace \(/);
  });
});

describe('traceOutcome', () => {
  const base = {
    paths: [{ path: '/etc/x', calls: ['openat'] }],
    exitCode: 0,
    signal: null,
    timeoutMs: 20_000,
    timedOut: false,
    execFailure: null,
    nodePath: '/usr/bin/node',
  };

  it('is a trace only for a clean exit', () => {
    expect(traceOutcome(base)).toEqual({
      ok: true,
      paths: base.paths,
      exitCode: 0,
      signal: null,
    });
  });

  it('says how node failed otherwise', () => {
    expect(traceOutcome({ ...base, exitCode: 3 })).toEqual({
      ok: false,
      unavailable: false,
      reason: 'node exited with code 3 during its startup trace',
    });
    expect(traceOutcome({ ...base, exitCode: null, signal: 'SIGSEGV' })).toMatchObject({
      reason: 'node was killed by SIGSEGV during its startup trace',
    });
    expect(
      traceOutcome({ ...base, exitCode: null, signal: 'SIGKILL', timedOut: true })
    ).toMatchObject({
      unavailable: false,
      reason: "node didn't finish its startup trace within 20 s",
    });
    expect(
      traceOutcome({ ...base, exitCode: 1, execFailure: 'no such file or directory (ENOENT)' })
    ).toMatchObject({
      unavailable: false,
      reason: "/usr/bin/node didn't start: no such file or directory (ENOENT)",
    });
  });
});

describe('the loop helpers', () => {
  it('decodes a seccomp_notif and answers it with CONTINUE', () => {
    const raw = Buffer.alloc(SECCOMP_NOTIF_SIZE);
    raw.writeBigUInt64LE(0x1122334455667788n, 0);
    raw.writeUInt32LE(4242, 8);
    raw.writeInt32LE(257, 16);
    raw.writeBigUInt64LE(BigInt.asUintN(64, -100n), 32);
    raw.writeBigUInt64LE(0x7ffd12345678n, 40);
    expect(decodeSeccompNotification(raw)).toEqual({
      id: 0x1122334455667788n,
      pid: 4242,
      nr: 257,
      args: [BigInt.asUintN(64, -100n), 0x7ffd12345678n, 0n, 0n, 0n, 0n],
    });

    const response = encodeContinue(Buffer.alloc(SECCOMP_NOTIF_RESP_SIZE, 0xff), 77n);
    expect(response.readBigUInt64LE(0)).toBe(77n);
    expect(response.readBigInt64LE(8)).toBe(0n);
    expect(response.readInt32LE(16)).toBe(0);
    expect(response.readUInt32LE(20)).toBe(1);
  });

  it('starts a relative path at the cwd or the dirfd, reading only its low 32 bits', () => {
    expect(relativeBaseLink(10, 0, 5n)).toBe('/proc/10/cwd');
    expect(relativeBaseLink(10, 1, BigInt.asUintN(64, BigInt(AT_FDCWD)))).toBe('/proc/10/cwd');
    expect(relativeBaseLink(10, 1, (7n << 32n) | BigInt.asUintN(32, -100n))).toBe('/proc/10/cwd');
    expect(relativeBaseLink(10, 1, 5n)).toBe('/proc/10/fd/5');
    expect(relativeBaseLink(10, 1, BigInt.asUintN(64, -1n))).toBeNull();
  });

  it('joins without collapsing .., which the kernel resolves after links', () => {
    expect(joinTracedPath('/', 'etc/x')).toBe('/etc/x');
    expect(joinTracedPath('/usr/lib/', '../share/x')).toBe('/usr/lib/../share/x');
  });

  it('tells a zombie or a gone process from a running one', () => {
    expect(isGoneStat('42 (node) S 1 42 42')).toBe(false);
    expect(isGoneStat('42 (node) R 1')).toBe(false);
    expect(isGoneStat('42 (node) Z 1')).toBe(true);
    expect(isGoneStat('42 (node) X 1')).toBe(true);
    expect(isGoneStat('42 (a) Z (b) S 1')).toBe(false);
    expect(isGoneStat('')).toBe(true);
  });

  it("reads the shim's lines", () => {
    expect(parseShimLine('fd 5')).toEqual({ kind: 'fd', fd: 5 });
    expect(parseShimLine(formatShimError('EPERM', 'seccomp', 'operation\nnot permitted'))).toEqual({
      kind: 'err',
      errno: 'EPERM',
      step: 'seccomp',
      message: 'operation not permitted',
    });
    expect(parseShimLine(formatShimError(null, 'koffi', 'Cannot find module: x'))).toEqual({
      kind: 'err',
      errno: null,
      step: 'koffi',
      message: 'Cannot find module: x',
    });
    expect(parseShimLine('fd five')).toEqual({ kind: 'other', text: 'fd five' });
  });

  it('explains why tracing is unavailable', () => {
    expect(traceFailureReason('pidfd_getfd', 'ENOSYS')).toMatch(
      /needs Linux 5\.6.*pidfd_getfd: ENOSYS/
    );
    expect(traceFailureReason('pidfd_open', 'ENOSYS')).toMatch(/needs Linux 5\.6/);
    expect(traceFailureReason('seccomp', 'EINVAL')).toMatch(/needs Linux 5\.6/);
    expect(traceFailureReason('pidfd_getfd', 'EPERM')).toMatch(/ptrace_scope 2 or 3/);
    expect(traceFailureReason('reading the caller', 'EACCES')).toMatch(/ptrace is restricted/);
    expect(traceFailureReason('seccomp', 'EPERM')).toMatch(/seccomp profile blocks/);
    expect(traceFailureReason('seccomp', 'EBUSY')).toMatch(/another seccomp listener/);
    expect(traceFailureReason('koffi', null, 'Cannot find module')).toBe(
      "koffi didn't load (Cannot find module)"
    );
    expect(traceFailureReason('prctl', 'EINVAL', 'invalid argument')).toBe(
      'prctl: EINVAL (invalid argument)'
    );
  });
});

describe('traceAdditions', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  /** A temp tree: `usr/` readable, `etc/`, `opt/`, the data dir `data/` protected */
  function fixture() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-trace-')));
    roots.push(root);
    const at = (name: string) => path.join(root, name);
    for (const dir of ['usr/share/zoneinfo/Europe', 'usr/lib', 'etc/ssl', 'opt/zones', 'data']) {
      fs.mkdirSync(at(dir), { recursive: true });
    }
    for (const file of [
      'usr/share/zoneinfo/Europe/Berlin',
      'usr/lib/libc.so.6',
      'etc/ld.so.cache',
      'etc/ssl/openssl.cnf',
      'opt/zones/Berlin',
      'opt/node',
      'data/gremlin.db',
      'data/.env',
    ]) {
      fs.writeFileSync(at(file), 'x');
    }
    fs.symlinkSync('../usr/share/zoneinfo/Europe/Berlin', at('etc/localtime'));
    fs.symlinkSync('../opt/zones/Berlin', at('etc/timezone-link'));
    fs.symlinkSync('../data/gremlin.db', at('etc/sneaky'));
    fs.symlinkSync('../usr/lib', at('etc/libdir'));
    const readable: JailReadablePaths = {
      readDirs: [at('usr')],
      readFiles: [at('etc/ld.so.cache')],
      execFiles: [at('opt/node')],
    };
    const protectedPaths = [{ path: at('data'), label: 'the data dir' }];
    const trace = (...names: string[]): TracedPath[] =>
      names.map(name => ({ path: name.startsWith('/') ? name : at(name), calls: ['openat'] }));
    return { at, readable, protectedPaths, trace };
  }

  it('adds the real path of a file outside the readable set, sorted', () => {
    const { at, readable, protectedPaths, trace } = fixture();
    const additions = traceAdditions(trace('opt/zones/Berlin', 'etc/ssl/openssl.cnf'), {
      readable,
      protectedPaths,
    });
    expect(additions).toEqual({
      files: [at('etc/ssl/openssl.cnf'), at('opt/zones/Berlin')].sort(),
      refused: [],
    });
  });

  it('skips what is readable already, missing, a dir, or a kernel interface', () => {
    const { readable, protectedPaths, trace } = fixture();
    const additions = traceAdditions(
      trace(
        'usr/share/zoneinfo/Europe/Berlin',
        'etc/ld.so.cache',
        'opt/node',
        'etc/ld.so.preload',
        'etc/ssl',
        'etc/ssl/',
        'etc/libdir',
        '/proc/self/maps',
        '/proc/self/exe',
        '/sys/devices/system/cpu/online',
        '/dev/null'
      ),
      { readable, protectedPaths }
    );
    expect(additions).toEqual({ files: [], refused: [] });
  });

  it('keeps a link outside the readable set, so the root recreates it', () => {
    const { at, readable, protectedPaths, trace } = fixture();
    // /etc/localtime → /usr/share/zoneinfo/...: the target is readable, the link isn't
    expect(traceAdditions(trace('etc/localtime'), { readable, protectedPaths }).files).toEqual([
      at('etc/localtime'),
    ]);
    expect(traceAdditions(trace('etc/timezone-link'), { readable, protectedPaths }).files).toEqual(
      [at('etc/timezone-link'), at('opt/zones/Berlin')].sort()
    );
    // The loader's spelling with .. is no link to keep; its target is readable
    expect(
      traceAdditions(trace('etc/../usr/lib/libc.so.6'), { readable, protectedPaths }).files
    ).toEqual([]);
  });

  it('refuses a protected path, reached directly or through a link', () => {
    const { at, readable, protectedPaths, trace } = fixture();
    expect(
      traceAdditions(trace('data/.env', 'etc/sneaky', 'opt/zones/Berlin'), {
        readable,
        protectedPaths,
      })
    ).toEqual({
      files: [at('opt/zones/Berlin')],
      refused: [
        { path: at('data/.env'), why: `it lies inside the data dir (${at('data')})` },
        { path: at('etc/sneaky'), why: `it lies inside the data dir (${at('data')})` },
      ],
    });
    const exact = traceAdditions(trace('data/.env'), {
      readable,
      protectedPaths: [{ path: at('data/.env'), label: 'the env file' }],
    });
    expect(exact.refused).toEqual([
      { path: at('data/.env'), why: `it is the env file (${at('data/.env')})` },
    ]);
  });

  it('refuses nothing for a protected path of / (a home of /), which holds every file', () => {
    const { at, readable, trace } = fixture();
    const additions = traceAdditions(trace('etc/localtime', 'opt/zones/Berlin'), {
      readable,
      protectedPaths: [{ path: '/', label: "the server user's home" }],
    });
    expect(additions).toEqual({
      files: [at('etc/localtime'), at('opt/zones/Berlin')].sort(),
      refused: [],
    });
  });

  it('skips a path stat fails on for other reasons than a missing file', () => {
    const { at, readable, protectedPaths, trace } = fixture();
    fs.symlinkSync('loop', at('etc/loop'));
    expect(traceAdditions(trace('etc/loop'), { readable, protectedPaths })).toEqual({
      files: [],
      refused: [],
    });
  });

  it(`adds at most ${MAX_TRACE_ADDITIONS} files and refuses the rest`, () => {
    const { at, readable, protectedPaths } = fixture();
    const many: TracedPath[] = [];
    for (let i = 0; i < MAX_TRACE_ADDITIONS + 3; i++) {
      const file = at(`opt/f${String(i).padStart(3, '0')}`);
      fs.writeFileSync(file, '');
      many.push({ path: file, calls: ['openat'] });
    }
    const additions = traceAdditions(many, { readable, protectedPaths });
    expect(additions.files).toHaveLength(MAX_TRACE_ADDITIONS);
    expect(additions.refused).toHaveLength(3);
    expect(additions.refused[0].why).toMatch(/more than 256 files/);
    expect(additions.files.at(-1)! < additions.refused[0].path).toBe(true);
  });
});

describe('fallbackEtcFiles', () => {
  it('lists the usual /etc files that exist, musl path per arch', () => {
    const all = () => true;
    expect(fallbackEtcFiles('x86_64', all)).toEqual([
      '/etc/ld.so.cache',
      '/etc/alpine-release',
      '/etc/ld-musl-x86_64.path',
      '/etc/localtime',
    ]);
    expect(fallbackEtcFiles('arm64', all)).toContain('/etc/ld-musl-aarch64.path');
    expect(fallbackEtcFiles('x86_64', file => file.endsWith('cache'))).toEqual([
      '/etc/ld.so.cache',
    ]);
  });

  it('checks the real filesystem by default', () => {
    for (const file of fallbackEtcFiles('x86_64')) expect(fs.statSync(file).isFile()).toBe(true);
  });
});
