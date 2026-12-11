// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import { describe, expect, it, vi } from 'vitest';
import { FrameReader, encodeFrame } from '../channel';
import {
  classifyHostFailure,
  isIsolatedVmLoadFailure,
  nodeMajor,
  ptraceScopeNote,
} from '../engineSupport';
import { ISOLATED_VM_LOAD_FAILED } from '../protocol';
import { decodeDumpedArg, decodeGuestValue, flatEncoding, readGuestStatus } from '../guestRuntime';
import {
  hostEnv,
  hostNodeArgs,
  permissionFlag,
  readFsArgs,
  sanitizeRunResult,
  serverTimeZone,
  stderrSummary,
  type HostSpawnOptions,
} from '../hostProcess';
import {
  CONSOLE_TRUNCATED_MESSAGE,
  DEFAULT_WATCHDOG_GRACE_MS,
  MAX_CONSOLE_ENTRIES,
  consoleTruncatedMessage,
  fsArgBytes,
  hostSettingsFromEnv,
} from '../protocol';
import { resolveIvmEntry } from './_jsHostTestHelpers';

const baseOptions: HostSpawnOptions = {
  backend: 'vm',
  hostBundlePath: '/opt/app/jshost/host.js',
  ivmEntryPath: null,
  memoryLimitMb: 256,
  label: 'test',
  readyTimeoutMs: 1000,
  maxFsArgBytes: 1024,
  maxConsoleEntries: 1000,
  watchdogGraceMs: 250,
  timeZone: 'Europe/Berlin',
};

describe('host spawn flags', () => {
  it.each([
    ['22.12.0', '--experimental-permission'],
    ['22.13.0', '--permission'],
    ['v22.20.0', '--permission'],
    ['23.4.1', '--experimental-permission'],
    ['23.5.0', '--permission'],
    ['24.0.0', '--permission'],
    ['20.18.0', '--experimental-permission'],
  ])('Node %s takes %s', (version, flag) => {
    expect(permissionFlag(version)).toBe(flag);
  });

  it('lets the vm backend read only its bundle dir and start workers', () => {
    const args = hostNodeArgs(baseOptions, '22.20.0');
    expect(args[0]).toBe('--no-node-snapshot');
    expect(args).toContain('--no-expose-wasm');
    expect(args).toContain('--max-old-space-size=768');
    expect(args).toContain('--permission');
    expect(args).toContain('--allow-fs-read=/opt/app/jshost');
    expect(args).toContain('--allow-worker');
    expect(args).not.toContain('--allow-addons');
    expect(args.filter(arg => arg.startsWith('--allow-fs-read=')).length).toBe(
      process.platform === 'linux' ? 2 : 1
    );
    expect(args.some(arg => /--allow-(fs-write|child-process)/.test(arg))).toBe(false);
    expect(args.at(-1)).toBe('/opt/app/jshost/host.js');
  });

  it('adds isolated-vm, its loader and addons for the isolate backend', () => {
    const ivmEntryPath = resolveIvmEntry();
    const args = hostNodeArgs({ ...baseOptions, backend: 'isolate', ivmEntryPath }, '22.20.0');
    expect(args).toContain(`--allow-fs-read=${path.dirname(ivmEntryPath)}`);
    expect(args.some(arg => arg.endsWith(`${path.sep}node-gyp-build`))).toBe(true);
    expect(args).toContain('--allow-addons');
    expect(args).not.toContain('--allow-worker');
    if (process.platform === 'linux') expect(args).toContain('--allow-fs-read=/etc/alpine-release');
  });

  it('passes only GREMLIN_JSHOST_* variables and the time zone', () => {
    expect(hostEnv(baseOptions)).toEqual({
      GREMLIN_JSHOST_BACKEND: 'vm',
      GREMLIN_JSHOST_MEMORY_MB: '256',
      GREMLIN_JSHOST_MAX_FS_BYTES: '1024',
      GREMLIN_JSHOST_MAX_CONSOLE_ENTRIES: '1000',
      GREMLIN_JSHOST_WATCHDOG_GRACE_MS: '250',
      TZ: 'Europe/Berlin',
    });
    expect(
      hostEnv({
        ...baseOptions,
        backend: 'isolate',
        ivmEntryPath: '/x/isolated-vm.js',
        timeZone: '',
      })
    ).toEqual({
      GREMLIN_JSHOST_BACKEND: 'isolate',
      GREMLIN_JSHOST_MEMORY_MB: '256',
      GREMLIN_JSHOST_MAX_FS_BYTES: '1024',
      GREMLIN_JSHOST_MAX_CONSOLE_ENTRIES: '1000',
      GREMLIN_JSHOST_WATCHDOG_GRACE_MS: '250',
      GREMLIN_JSHOST_IVM: '/x/isolated-vm.js',
    });
  });
});

describe('host settings from the environment', () => {
  const DEFAULTS = {
    memoryLimitMb: 512,
    maxFsArgBytes: 128 * 1024 * 1024,
    maxConsoleEntries: 100_000,
    watchdogGraceMs: 1000,
  };

  it('reads back what hostEnv wrote', () => {
    expect(hostSettingsFromEnv(hostEnv(baseOptions))).toEqual({
      memoryLimitMb: 256,
      maxFsArgBytes: 1024,
      maxConsoleEntries: 1000,
      watchdogGraceMs: 250,
    });
  });

  it('takes the defaults for missing variables, which stay what they were before they were settings', () => {
    expect(hostSettingsFromEnv({})).toEqual(DEFAULTS);
    expect([MAX_CONSOLE_ENTRIES, DEFAULT_WATCHDOG_GRACE_MS]).toEqual([100_000, 1000]);
    expect(CONSOLE_TRUNCATED_MESSAGE).toBe(
      '=== Console output truncated: one run keeps at most 16 MB and 100000 lines ==='
    );
    expect(consoleTruncatedMessage(3)).toBe(
      '=== Console output truncated: one run keeps at most 16 MB and 3 lines ==='
    );
  });

  it.each(['', 'junk', '0', '-5', 'Infinity', 'NaN'])('takes the defaults for %j', junk => {
    expect(
      hostSettingsFromEnv({
        GREMLIN_JSHOST_MEMORY_MB: junk,
        GREMLIN_JSHOST_MAX_FS_BYTES: junk,
        GREMLIN_JSHOST_MAX_CONSOLE_ENTRIES: junk,
        GREMLIN_JSHOST_WATCHDOG_GRACE_MS: junk,
      })
    ).toEqual(DEFAULTS);
  });

  it('takes the defaults for a line cap or grace that is not a whole number, and for a grace too long for a timer', () => {
    const read = (maxConsoleEntries: string, watchdogGraceMs: string) => {
      const settings = hostSettingsFromEnv({
        GREMLIN_JSHOST_MAX_CONSOLE_ENTRIES: maxConsoleEntries,
        GREMLIN_JSHOST_WATCHDOG_GRACE_MS: watchdogGraceMs,
      });
      return [settings.maxConsoleEntries, settings.watchdogGraceMs];
    };
    expect(read('1.5', '0.5'), 'fractions').toEqual([100_000, 1000]);
    // Node runs a timer of 2^31 ms or more at once
    expect(read('3e9', '2147483648'), 'past the timer range').toEqual([3e9, 1000]);
    expect(read('7', '2147483647'), 'the longest grace').toEqual([7, 2147483647]);
  });
});

describe('serverTimeZone', () => {
  it("gives the server's TZ, or the zone ICU resolved without one", () => {
    expect(serverTimeZone({ TZ: 'Europe/Berlin' })).toBe('Europe/Berlin');
    expect(serverTimeZone({})).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it('passes an empty TZ on as UTC, which is what the server computes with it', () => {
    expect(serverTimeZone({ TZ: '' })).toBe('UTC');
  });
});

describe('untrusted host messages', () => {
  it('measures fs arguments as stored: UTF-8 strings, buffer bytes, dumped JSON text', () => {
    expect(fsArgBytes(['ab', new ArrayBuffer(10)])).toBe(12);
    expect(fsArgBytes(['é€𝄞'])).toBe(2 + 3 + 4);
    expect(fsArgBytes([['j', '["/a"]'], ['u']])).toBe(1 + 6 + 1);
    expect(fsArgBytes([undefined, null, 5, new Uint8Array(100)])).toBe(0);
  });

  it('reads fs arguments in the shapes the guest runtime sends, parsing dumped ones', () => {
    expect(readFsArgs('writeFile', ['/a', new ArrayBuffer(2)])).toEqual(['/a', new ArrayBuffer(2)]);
    expect(readFsArgs('rename', [null, undefined])).toEqual([null, undefined]);
    expect(
      readFsArgs('rm', [
        ['j', '["/a","/b"]'],
        ['j', '{"force":true}'],
      ])
    ).toEqual([['/a', '/b'], { force: true }]);
    expect(readFsArgs('rm', [['s', '/a'], ['u']])).toEqual(['/a', undefined]);
    // QuickJS's dump: a symbol is null, JSON that doesn't parse stays text
    expect(readFsArgs('rm', [['y', 's', false]])).toEqual([null]);
    expect(readFsArgs('rm', [['j', '[object Object]']])).toEqual(['[object Object]']);
    expect(readFsArgs('mkdir', ['/m', ['j', '{"recursive":true}']])).toEqual([
      '/m',
      { recursive: true },
    ]);
    // A deep dump is text until parsed, and JSON.parse doesn't recurse
    const deep = '['.repeat(50_000) + ']'.repeat(50_000);
    expect(Array.isArray(readFsArgs('rm', [['j', deep]])?.[0])).toBe(true);
  });

  it.each([
    ['too many arguments', 'readFile', ['/a', 'utf-8', 'x']],
    ['a sparse array of any length', 'rm', new Array(2 ** 32 - 1)],
    ['an object where a path goes', 'readFile', [{ toString: '/a' }]],
    ['a typed array where a buffer goes', 'writeFile', ['/a', new Uint8Array(2)]],
    ['a number', 'stat', [5]],
    ['an object graph where a dump goes', 'rm', [[['/a']]]],
    ['a promise state where a dump goes', 'rm', [['p', 'pending']]],
    ['a dump in a plain position', 'readFile', [['s', '/a']]],
    ['no array', 'exists', '/a'],
  ])('drops fs arguments with %s', (_label, op, args) => {
    expect(readFsArgs(op as 'readFile', args)).toBeNull();
  });

  it('keeps only well-formed console entries and a boolean isError', () => {
    expect(
      sanitizeRunResult({
        value: ['n', 3],
        consoleOutput: [
          { level: 'LOG', message: 'a' },
          { level: 'NOPE', message: 'b' },
          { message: 1 },
          null,
        ],
        libraryConsoleOutput: 'junk',
        isError: 'true',
      })
    ).toEqual({
      value: 3,
      consoleOutput: [{ level: 'LOG', message: 'a' }, { message: 'b' }],
      libraryConsoleOutput: [],
      isError: false,
    });
  });

  it('reads at most the console lines a run can keep from a sparse array', () => {
    const entries: unknown[] = [];
    entries[2 ** 32 - 2] = { message: 'far' };
    entries[0] = { message: 'near' };
    const started = Date.now();
    expect(sanitizeRunResult({ consoleOutput: entries }).consoleOutput).toEqual([
      { message: 'near' },
    ]);
    expect(Date.now() - started).toBeLessThan(1000);
    // Room for library headers and truncation markers on top of the kept lines
    const many = Array.from({ length: 2 * MAX_CONSOLE_ENTRIES + 100 }, () => ({ message: 'x' }));
    expect(sanitizeRunResult({ consoleOutput: many }).consoleOutput).toHaveLength(
      2 * MAX_CONSOLE_ENTRIES
    );
    // A host started with a cap of its own: the bound follows it
    expect(sanitizeRunResult({ consoleOutput: many }, 10).consoleOutput).toHaveLength(20);
  });

  it('decodes the value from its guest encoding', () => {
    expect(sanitizeRunResult({ value: ['j', '{"a":[1,null]}'] }).value).toEqual({ a: [1, null] });
    expect(sanitizeRunResult({ value: ['y', 'k', true] }).value).toBe(Symbol.for('k'));
    const local = sanitizeRunResult({ value: ['y', 'd', false] }).value as symbol;
    expect(typeof local).toBe('symbol');
    expect(local.description).toBe('d');
    // A promise state is for console arguments only; plain objects aren't encodings
    expect(sanitizeRunResult({ value: ['p', 'fulfilled', ['n', 1]] }).value).toBeUndefined();
    expect(sanitizeRunResult({ value: { deep: true } }).value).toBeUndefined();
    expect(sanitizeRunResult(null)).toEqual({
      value: undefined,
      consoleOutput: [],
      libraryConsoleOutput: [],
      isError: false,
    });
  });

  it('turns an error value into text', () => {
    expect(sanitizeRunResult({ value: ['s', 'Error: x'], isError: true }).value).toBe('Error: x');
    expect(sanitizeRunResult({ value: ['n', 42], isError: true }).value).toBe('42');
  });

  it('summarizes a crash report by its error line', () => {
    expect(
      stderrSummary([
        '/x/host.js:1',
        '',
        "Error: Cannot find module '/x/host.js'",
        '    at foo',
        'Node.js v22',
      ])
    ).toBe("Error: Cannot find module '/x/host.js'");
    expect(stderrSummary(['just a line'])).toBe('just a line');
    expect(stderrSummary([])).toBe('');
  });

  // Captured from real crashes. The output reader drops empty lines; the
  // summary skips them anyway.
  it("summarizes a builtin a distro's Node can't load by its message, not the last frame", () => {
    expect(
      stderrSummary([
        'Cannot load externalized builtin: "internal/deps/cjs-module-lexer/lexer:/usr/share/nodejs/cjs-module-lexer/lexer.js".',
        '----- Native stack trace -----',
        ' 1: 0x7f6509f7c33c node::Abort() [/lib/x86_64-linux-gnu/libnode.so.115]',
        ' 2: 0x7f6509f5a3f6 node::builtins::BuiltinLoader::BuiltinLoader() [/lib/x86_64-linux-gnu/libnode.so.115]',
        '16: 0x55f239cbc035 _start [/usr/bin/node]',
      ])
    ).toBe(
      'Cannot load externalized builtin: "internal/deps/cjs-module-lexer/lexer:/usr/share/nodejs/cjs-module-lexer/lexer.js".'
    );
  });

  it('finds the message above a native trace without a header (Node 18)', () => {
    expect(
      stderrSummary([
        'Cannot load externalized builtin: "internal/deps/acorn/acorn/dist/acorn:/usr/share/nodejs/acorn/dist/acorn.js".',
        ' 1: 0x7f6509f7c33c node::Abort() [/lib/x86_64-linux-gnu/libnode.so.109]',
        '16: 0x55f239cbc035 _start [/usr/bin/node]',
      ])
    ).toBe(
      'Cannot load externalized builtin: "internal/deps/acorn/acorn/dist/acorn:/usr/share/nodejs/acorn/dist/acorn.js".'
    );
  });

  it("summarizes Node's FATAL ERROR by its line, past the GC log above it", () => {
    expect(
      stderrSummary([
        '<--- Last few GCs --->',
        '[648717:0x9389000]       26 ms: Mark-Compact 7.3 (12.2) -> 7.3 (12.2) MB, allocation failure',
        '<--- JS stacktrace --->',
        'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
        '----- Native stack trace -----',
        '',
        ' 1: 0xe36068 node::OOMErrorHandler(char const*, v8::OOMDetails const&) [node]',
        '16: 0x1db6476  [node]',
      ])
    ).toBe('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory');
  });

  it("summarizes V8's check failure by its message, past the banner's filler lines", () => {
    expect(
      stderrSummary([
        '#',
        '# Fatal error in , line 0',
        '# Check failed: v8_flags.track_retaining_path.',
        '#',
        '#',
        '#',
        '#FailureMessage Object: 0x7fffdf800070',
        '----- Native stack trace -----',
        ' 1: 0x1015271  [node]',
      ])
    ).toBe('# Check failed: v8_flags.track_retaining_path.');
  });

  it("summarizes Node's own assertion by its message, ignoring the JavaScript trace below", () => {
    expect(
      stderrSummary([
        '  #  node[648762]: void node::fs::FStat(const v8::FunctionCallbackInfo<v8::Value>&) at ../src/node_file.cc:1176',
        '  #  Assertion failed: (argc) >= (2)',
        '',
        '----- Native stack trace -----',
        ' 1: 0xf8b177 node::Assert(node::AssertionInfo const&) [node]',
        '----- JavaScript stack trace -----',
        '1: [eval]:1:23',
        'TypeError: not the summary',
      ])
    ).toBe('#  Assertion failed: (argc) >= (2)');
  });

  it('falls back to the error line when the tail lost the message above the trace', () => {
    expect(
      stderrSummary(['----- Native stack trace -----', ' 1: 0xf8b177 node::Abort() [node]'])
    ).toBe('1: 0xf8b177 node::Abort() [node]');
  });
});

describe('guest values', () => {
  it.each([
    [['u'], undefined],
    [['s', 'x'], 'x'],
    [['n', 1.5], 1.5],
    [['b', '12345678901234567890'], 12345678901234567890n],
    [['j', '{"a":[1,null]}'], { a: [1, null] }],
    [['j', '[object Object]'], '[object Object]'],
    [['j', '42'], 42],
    [['p', 'pending'], { type: 'pending' }],
    [['p', 'fulfilled', ['n', 5]], { type: 'fulfilled', value: 5 }],
    [['p', 'rejected', ['j', '{"message":"m"}']], { type: 'rejected', error: { message: 'm' } }],
    // The runtime never nests promise states
    [['p', 'fulfilled', ['p', 'fulfilled', ['n', 1]]], { type: 'fulfilled', value: undefined }],
    ['garbage', undefined],
  ])('decodes %j', (encoded, expected) => {
    expect(decodeGuestValue(encoded)).toEqual(expected);
  });

  it('decodes deep JSON text without recursing', () => {
    const depth = 100_000;
    let value = decodeGuestValue(['j', '['.repeat(depth) + ']'.repeat(depth)]);
    let levels = 0;
    while (Array.isArray(value) && value.length > 0) {
      value = value[0];
      levels++;
    }
    expect(levels).toBe(depth - 1);
  });

  it('lets only flat encodings cross', () => {
    expect(flatEncoding(['j', '{}'])).toEqual(['j', '{}']);
    expect(flatEncoding(['y', 'k', true])).toEqual(['y', 'k', true]);
    expect(flatEncoding(['j', ['nested']])).toEqual(['u']);
    expect(flatEncoding(['p', 'pending'])).toEqual(['u']);
    expect(flatEncoding('text')).toEqual(['u']);
    expect(decodeDumpedArg(['b', '12'])).toEqual({ ok: true, value: 12n });
    expect(decodeDumpedArg({ a: 1 })).toEqual({ ok: false });
  });

  it('decodes symbols', () => {
    expect(decodeGuestValue(['y', 'k', true])).toBe(Symbol.for('k'));
    expect(String(decodeGuestValue(['y', 'k', false]))).toBe('Symbol(k)');
  });

  it('reads a status and drops malformed ops', () => {
    expect(
      readGuestStatus([[[1, 'exists', ['/a']], ['bad'], [2, 'stat', 'nope']], 2, 1000, ['s', 'e']])
    ).toEqual({
      ops: [[1, 'exists', ['/a']]],
      timerCount: 2,
      earliest: 1000,
      fatal: ['s', 'e'],
    });
    expect(readGuestStatus(null)).toEqual({
      ops: [],
      timerCount: 0,
      earliest: Infinity,
      fatal: null,
    });
  });
});

describe('support reasons', () => {
  it('reads the Node major version', () => {
    expect(nodeMajor('v22.20.0')).toBe(22);
    expect(nodeMajor('24.1.0')).toBe(24);
  });

  it('names an ABI mismatch with its rebuild fix', () => {
    const reason = classifyHostFailure(
      'v8-isolate',
      'The module was compiled against a different Node.js version using NODE_MODULE_VERSION 127.'
    );
    expect(reason.reason).toContain('NODE_MODULE_VERSION mismatch');
    expect(reason.fix).toEqual(['Run `npm rebuild isolated-vm` in the server directory.']);
  });

  it('names a module that did not load', () => {
    const reason = classifyHostFailure('v8-isolate', "Cannot find module 'node-gyp-build'");
    expect(reason.reason).toBe("isolated-vm didn't load: Cannot find module 'node-gyp-build'");
    expect(reason.fix[0]).toBe('Run `npm install` in the server directory.');
    expect(
      classifyHostFailure(
        'v8-isolate',
        "Cannot find module '/srv/node_modules/isolated-vm/isolated-vm.js'"
      ).fix
    ).toEqual(reason.fix);
  });

  it('names any load failure the host tagged, whatever the loader said', () => {
    const dlopen = `${ISOLATED_VM_LOAD_FAILED}/srv/node_modules/isolated-vm/out/isolated_vm.node: file too short`;
    const message = `exited with code 1: ${dlopen}`;
    expect(isIsolatedVmLoadFailure(message)).toBe(true);
    expect(classifyHostFailure('v8-isolate', message)).toEqual({
      reason: dlopen,
      fix: expect.arrayContaining(['Run `npm install` in the server directory.']) as string[],
    });
    // The ABI mismatch keeps its own fix
    expect(
      classifyHostFailure('v8-isolate', `${ISOLATED_VM_LOAD_FAILED}NODE_MODULE_VERSION 127`).fix
    ).toEqual(['Run `npm rebuild isolated-vm` in the server directory.']);
    // Untagged, a host failure isn't a load failure
    expect(isIsolatedVmLoadFailure('exited with code 1: Error: No native build was found')).toBe(
      false
    );
  });

  it("doesn't blame isolated-vm for another missing module", () => {
    expect(
      classifyHostFailure('v8-isolate', "Error: Cannot find module '/srv/jshost/host.js'")
    ).toEqual({
      reason: "The engine host failed: Error: Cannot find module '/srv/jshost/host.js'",
      fix: [],
    });
  });

  it('names flags Node rejects', () => {
    expect(classifyHostFailure('v8-unsandboxed', 'node: bad option: --permission').reason).toMatch(
      /^This Node doesn't take the flags/
    );
  });

  it('notes open same-user ptrace for every V8 mode: ptrace_scope 0, or no Yama', () => {
    const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-yama-'));
    try {
      expect(ptraceScopeNote('v8-isolate', procRoot)).toMatch(/^The kernel has no Yama/);
      const yama = path.join(procRoot, 'sys', 'kernel', 'yama');
      fs.mkdirSync(yama, { recursive: true });
      fs.writeFileSync(path.join(yama, 'ptrace_scope'), '0\n');
      expect(ptraceScopeNote('v8-isolate', procRoot)).toMatch(
        /^kernel\.yama\.ptrace_scope is 0: .*reach into the server/
      );
      expect(ptraceScopeNote('v8-unsandboxed', procRoot)).toBe(
        ptraceScopeNote('v8-isolate', procRoot)
      );
      expect(ptraceScopeNote('v8-jail', procRoot)).toMatch(/other software on this box/);
      fs.writeFileSync(path.join(yama, 'ptrace_scope'), '1\n');
      expect(ptraceScopeNote('v8-isolate', procRoot)).toBeNull();
    } finally {
      fs.rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it('falls back to the raw error', () => {
    expect(classifyHostFailure('v8-unsandboxed', 'boom')).toEqual({
      reason: 'The engine host failed: boom',
      fix: [],
    });
    expect(classifyHostFailure('v8-unsandboxed', '  ').reason).toBe(
      'The engine host failed: no error message'
    );
  });
});

describe('message frames', () => {
  function frameBytes(message: unknown): Buffer {
    return Buffer.concat(encodeFrame(message).buffers);
  }

  function reader(maxBodyBytes = 1 << 20) {
    const messages: unknown[] = [];
    const onBadFrame = vi.fn();
    const frames = new FrameReader({
      maxBodyBytes,
      onMessage: message => messages.push(message),
      onBadFrame,
    });
    return { frames, messages, onBadFrame };
  }

  it('reassembles frames split across chunks and several in one chunk', () => {
    const { frames, messages, onBadFrame } = reader();
    const bytes = Buffer.concat([
      frameBytes({ a: 1, buffer: new ArrayBuffer(3), missing: undefined }),
      frameBytes('two'),
      frameBytes(3n),
    ]);
    for (let offset = 0; offset < bytes.length; offset += 3) {
      frames.push(bytes.subarray(offset, offset + 3));
    }
    expect(messages).toEqual([{ a: 1, buffer: new ArrayBuffer(3), missing: undefined }, 'two', 3n]);
    expect(onBadFrame).not.toHaveBeenCalled();
  });

  it('reports a frame over the cap from its header, before the body arrives', () => {
    const { frames, messages, onBadFrame } = reader(100);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(0xffff_fff0, 0);
    frames.push(header);
    expect(onBadFrame).toHaveBeenCalledWith(expect.stringMatching(/over the 100-byte limit/));
    frames.push(frameBytes('after'));
    expect(messages).toEqual([]);
  });

  it.each([
    ['garbage', Buffer.from([1, 2, 3, 4, 5])],
    ['an empty body', Buffer.alloc(0)],
    ['a truncated value', v8.serialize({ a: 'long text' }).subarray(0, 6)],
  ])('reports a body that is %s without throwing', (_label, body) => {
    const { frames, onBadFrame } = reader();
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    expect(() => frames.push(Buffer.concat([header, body]))).not.toThrow();
    expect(onBadFrame).toHaveBeenCalledWith(expect.stringMatching(/^a message didn't decode/));
  });

  it('reports a frame nested too deep to decode without throwing', () => {
    // Hand-built: 'A' (dense array) of length 1, D times, a null, then the closing '$' tags
    const depth = 200_000;
    const body = Buffer.concat([
      Buffer.from([0xff, 0x0f]),
      Buffer.alloc(depth * 2, Buffer.from([0x41, 0x01])),
      Buffer.from([0x30]),
      Buffer.alloc(depth * 3, Buffer.from([0x24, 0x00, 0x01])),
    ]);
    const { frames, onBadFrame } = reader(body.length);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    expect(() => frames.push(Buffer.concat([header, body]))).not.toThrow();
    expect(onBadFrame).toHaveBeenCalledWith(expect.stringMatching(/^a message didn't decode/));
  });
});
