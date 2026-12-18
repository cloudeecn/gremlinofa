// @vitest-environment node
/**
 * The server side of a jail spawn: the readable set, the launcher's config
 * (which the launcher's own parser must accept), the chain's argv and env,
 * and finding the host under `unshare --fork`.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SystemdRunCgroup } from '../cgroupLayer';
import {
  JAIL_KEEP_FDS,
  UNSHARE_ARGS,
  buildJailSpawnPlan,
  findJailedHostPid,
  forkedBeforeLeafMove,
  hostBaseDirView,
  jailReadablePaths,
  readableBaseDirs,
  readableSetProblem,
  resolveJailInstall,
  type BaseDirView,
  type JailInstall,
  type JailLayerChoice,
  type JailPlanInput,
} from '../jailPlan';
import {
  JAIL_CONFIG_ENV,
  JAIL_HOST_ENV,
  JAIL_KOFFI_ENV,
  isJailHostEnvKey,
  parseJailLaunchConfig,
} from '../jailProtocol';
import { statusText, writeFakeProcess } from './_procFixtures';

const INSTALL: JailInstall = {
  hostBundlePath: '/opt/gremlin/jshost/host.js',
  launcherPath: '/opt/gremlin/jshost/launcher.js',
  opensslConfigPath: '/opt/gremlin/jshost/empty-openssl.cnf',
  koffiEntryPath: '/opt/gremlin/node_modules/koffi/index.cjs',
  koffiDirs: [
    '/opt/gremlin/node_modules/koffi',
    '/opt/gremlin/node_modules/@koromix/koffi-linux-x64',
  ],
  ivmEntryPath: '/opt/gremlin/node_modules/isolated-vm/isolated-vm.js',
  ivmDirs: ['/opt/gremlin/node_modules/isolated-vm', '/opt/gremlin/node_modules/node-gyp-build'],
  nodePath: '/usr/bin/node',
  nodeInterpreter: '/lib64/ld-linux-x86-64.so.2',
};

const SYSTEMD_RUN: SystemdRunCgroup = {
  kind: 'systemd-run',
  argsPrefix: ['/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', '--'],
  env: { XDG_RUNTIME_DIR: '/run/user/1000' },
  systemctlPath: '/usr/bin/systemctl',
};

function choice(overrides: Partial<JailLayerChoice> = {}): JailLayerChoice {
  return {
    backend: 'isolate',
    namespaces: { stagingDir: '/opt/gremlin/jail-root', hostname: 'gremlin-jail' },
    landlock: true,
    cgroup: SYSTEMD_RUN,
    identity: null,
    ...overrides,
  };
}

function planInput(overrides: Partial<JailPlanInput> = {}): JailPlanInput {
  return {
    install: INSTALL,
    choice: choice(),
    arch: 'x86_64',
    probe: false,
    host: {
      memoryLimitMb: 128,
      maxFsArgBytes: 4096,
      maxConsoleEntries: 500,
      watchdogGraceMs: 300,
      timeZone: 'Europe/Berlin',
    },
    nodeVersion: '22.20.0',
    unsharePath: '/usr/bin/unshare',
    ...overrides,
  };
}

describe('buildJailSpawnPlan', () => {
  it('chains wrapper, systemd-run and unshare in front of node launcher.js', () => {
    const plan = buildJailSpawnPlan(planInput({ wrapper: ['/usr/bin/env'] }));
    expect(plan.chain.argv).toEqual([
      '/usr/bin/env',
      ...SYSTEMD_RUN.argsPrefix,
      '/usr/bin/unshare',
      ...UNSHARE_ARGS,
      '--',
      '/usr/bin/node',
      '/opt/gremlin/jshost/launcher.js',
    ]);
    expect(Object.keys(plan.chain.env).sort()).toEqual(
      [JAIL_CONFIG_ENV, JAIL_KOFFI_ENV, 'XDG_RUNTIME_DIR'].sort()
    );
    expect(plan.chain.env[JAIL_KOFFI_ENV]).toBe(INSTALL.koffiEntryPath);
    expect(plan.chain.uid).toBeUndefined();
  });

  it('runs node launcher.js alone without namespaces or a cgroup scope', () => {
    const plan = buildJailSpawnPlan(
      planInput({ choice: choice({ namespaces: null, cgroup: null }) })
    );
    expect(plan.chain.argv).toEqual(['/usr/bin/node', '/opt/gremlin/jshost/launcher.js']);
    expect(Object.keys(plan.chain.env).sort()).toEqual([JAIL_CONFIG_ENV, JAIL_KOFFI_ENV].sort());
    expect(plan.config.namespaces).toBeNull();
  });

  it('writes a config the launcher accepts, with the host env limited to GREMLIN_JSHOST_* and TZ', () => {
    const plan = buildJailSpawnPlan(planInput());
    const parsed = parseJailLaunchConfig(plan.chain.env[JAIL_CONFIG_ENV]);
    expect(parsed).toEqual(plan.config);
    expect(parsed.probe).toBe(false);
    expect(parsed.keepFds).toEqual(JAIL_KEEP_FDS);
    expect(Object.keys(parsed.hostEnv).every(isJailHostEnvKey)).toBe(true);
    expect(parsed.hostEnv).toMatchObject({
      [JAIL_HOST_ENV]: '1',
      [JAIL_KOFFI_ENV]: INSTALL.koffiEntryPath,
      GREMLIN_JSHOST_BACKEND: 'isolate',
      GREMLIN_JSHOST_IVM: INSTALL.ivmEntryPath,
      GREMLIN_JSHOST_MAX_CONSOLE_ENTRIES: '500',
      GREMLIN_JSHOST_WATCHDOG_GRACE_MS: '300',
      TZ: 'Europe/Berlin',
    });
    expect(JSON.stringify(parsed.hostEnv)).not.toContain(JAIL_CONFIG_ENV);
  });

  it('gives the host its node flags: OpenSSL config, koffi reads, addons, the bundle last', () => {
    const isolate = buildJailSpawnPlan(planInput()).config.hostArgs;
    expect(isolate[0]).toBe(`--openssl-config=${INSTALL.opensslConfigPath}`);
    expect(isolate).toContain('--no-node-snapshot');
    for (const dir of INSTALL.koffiDirs) expect(isolate).toContain(`--allow-fs-read=${dir}`);
    expect(isolate).toContain('--allow-fs-read=/opt/gremlin/node_modules/isolated-vm');
    expect(isolate).toContain('--allow-addons');
    expect(isolate).not.toContain('--allow-worker');
    expect(isolate.at(-1)).toBe(INSTALL.hostBundlePath);

    const vm = buildJailSpawnPlan(planInput({ choice: choice({ backend: 'vm' }) }));
    expect(vm.config.hostArgs).toContain('--allow-addons');
    expect(vm.config.hostArgs).toContain('--allow-worker');
    expect(vm.config.hostArgs.join(' ')).not.toContain('isolated-vm');
    expect(vm.config.hostEnv.GREMLIN_JSHOST_IVM).toBeUndefined();
  });

  it('reads only the bundle, the native packages, the base and the node binary', () => {
    const plan = buildJailSpawnPlan(planInput());
    const { readDirs, readFiles, execFiles } = plan.config;
    expect(readDirs.slice(0, 5)).toEqual([
      '/opt/gremlin/jshost',
      ...INSTALL.koffiDirs,
      ...INSTALL.ivmDirs,
    ]);
    expect(readDirs.slice(5)).toEqual(readableBaseDirs('x86_64'));
    for (const dir of readDirs.slice(5)) {
      expect(dir).toMatch(/^\/(usr\/[^/]+|lib(32|64|x32)?)(\/[^/]+-linux-gnu)?$/);
      expect(dir).not.toBe('/usr/local');
    }
    for (const outside of ['/opt/gremlin', '/opt/gremlin/node_modules', '/etc', '/var', '/bin']) {
      expect(readDirs).not.toContain(outside);
    }
    for (const file of readFiles)
      expect(['/etc/ld.so.cache', '/etc/alpine-release']).toContain(file);
    expect(execFiles).toEqual(['/usr/bin/node', '/lib64/ld-linux-x86-64.so.2']);

    const vm = buildJailSpawnPlan(planInput({ choice: choice({ backend: 'vm' }) }));
    expect(vm.config.readDirs).not.toContain('/opt/gremlin/node_modules/isolated-vm');
  });

  it("adds the probe's extra files to the files it reads, once each", () => {
    const extraFiles = ['/etc/localtime', '/etc/ld.so.cache', '/opt/zones/Berlin'];
    const plan = buildJailSpawnPlan(planInput({ extraFiles }));
    expect(plan.config.readFiles).toEqual(
      expect.arrayContaining(['/etc/localtime', '/opt/zones/Berlin'])
    );
    expect(plan.config.readFiles.filter(file => file === '/etc/ld.so.cache').length).toBeLessThan(
      2
    );
    expect(parseJailLaunchConfig(plan.chain.env[JAIL_CONFIG_ENV]).readFiles).toEqual(
      plan.config.readFiles
    );
    expect(jailReadablePaths(INSTALL, 'isolate', 'x86_64').readFiles).not.toContain(
      '/etc/localtime'
    );
  });

  it('runs the chain as the jail identity when the separate-UID layer is on', () => {
    const plan = buildJailSpawnPlan(
      planInput({ choice: choice({ identity: { uid: 65534, gid: 65533 } }) })
    );
    expect(plan.chain).toMatchObject({ uid: 65534, gid: 65533 });
  });

  it('refuses a choice it cannot build', () => {
    expect(() => buildJailSpawnPlan(planInput({ unsharePath: null }))).toThrow(/unshare/);
    expect(() =>
      buildJailSpawnPlan(planInput({ install: { ...INSTALL, ivmEntryPath: null } }))
    ).toThrow(/isolated-vm/);
  });
});

describe('readableBaseDirs', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  /**
   * A made-up tree in a temp dir: `/name/` is a dir, `name -> target` a
   * relative symlink, anything else an empty file. The view answers for it
   * as if it were `/`.
   */
  function tree(entries: string[]): BaseDirView {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-base-')));
    roots.push(root);
    for (const entry of entries) {
      const [name, target] = entry.split(' -> ');
      const at = path.join(root, name);
      fs.mkdirSync(path.dirname(at), { recursive: true });
      if (target !== undefined) fs.symlinkSync(target, at);
      else if (name.endsWith('/')) fs.mkdirSync(at, { recursive: true });
      else fs.writeFileSync(at, '');
    }
    const inRoot = (entryPath: string) => path.join(root, entryPath);
    return {
      list: dir => (fs.existsSync(inRoot(dir)) ? fs.readdirSync(inRoot(dir)) : []),
      realpath: entryPath => {
        try {
          const real = fs.realpathSync(inRoot(entryPath));
          return real === root ? '/' : real.slice(root.length);
        } catch {
          return null;
        }
      },
      isDirectory: entryPath =>
        fs.statSync(inRoot(entryPath), { throwIfNoEntry: false })?.isDirectory() ?? false,
    };
  }

  it('takes every dir in /usr but local, and the lib dirs, merged-usr links included', () => {
    const view = tree([
      '/usr/bin/',
      '/usr/sbin/',
      '/usr/lib/x86_64-linux-gnu/',
      '/usr/lib64/',
      '/usr/libexec/',
      '/usr/share/nodejs/cjs-module-lexer/',
      '/usr/share/zoneinfo/',
      '/usr/include/',
      '/usr/local/bin/',
      '/usr/README',
      '/usr/lib32 -> lib',
      '/usr/broken -> gone',
      '/var/tmp/',
      '/usr/tmp -> ../var/tmp',
      '/etc/',
      '/opt/',
      '/home/',
      '/bin -> usr/bin',
      '/sbin -> usr/sbin',
      '/lib -> usr/lib',
      '/lib64 -> usr/lib64',
    ]);
    expect(readableBaseDirs('x86_64', view)).toEqual([
      '/usr/bin',
      '/usr/include',
      '/usr/lib',
      '/usr/lib32',
      '/usr/lib64',
      '/usr/libexec',
      '/usr/sbin',
      '/usr/share',
      '/lib',
      '/lib64',
    ]);
  });

  it('never follows a /usr entry out of /usr (Fedora /usr/tmp → ../var/tmp)', () => {
    const view = tree([
      '/usr/lib/',
      '/var/tmp/',
      '/usr/tmp -> ../var/tmp',
      '/srv/',
      '/usr/srv -> ../srv',
    ]);
    expect(readableBaseDirs('x86_64', view)).toEqual(['/usr/lib']);
  });

  it('keeps out a /usr entry that leads back to /usr itself or into /usr/local', () => {
    const view = tree([
      '/usr/lib/',
      '/usr/share/',
      '/usr/local/opt/',
      '/usr/local/etc/app.conf',
      '/usr/X11R6 -> .',
      '/usr/opt -> local/opt',
      '/usr/everything -> ..',
    ]);
    expect(readableBaseDirs('x86_64', view)).toEqual(['/usr/lib', '/usr/share']);
  });

  it('skips a /usr entry it can only fail on: a link loop, or a dir out of reach', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-base-')));
    roots.push(root);
    fs.symlinkSync('loop', path.join(root, 'loop'));
    expect(hostBaseDirView.isDirectory(path.join(root, 'loop'))).toBe(false);
    expect(hostBaseDirView.realpath(path.join(root, 'loop'))).toBeNull();
    expect(hostBaseDirView.isDirectory(path.join(root, 'missing'))).toBe(false);
    if (process.getuid?.() !== 0) {
      const closed = path.join(root, 'closed');
      fs.mkdirSync(path.join(closed, 'inner'), { recursive: true });
      fs.chmodSync(closed, 0o000);
      try {
        expect(hostBaseDirView.isDirectory(path.join(closed, 'inner'))).toBe(false);
      } finally {
        fs.chmodSync(closed, 0o700);
      }
    }
  });

  it('adds a multiarch dir that lives outside every base dir, per arch', () => {
    const view = tree([
      '/usr/lib/',
      '/lib/',
      '/multiarch/x86_64-linux-gnu/',
      '/multiarch/aarch64-linux-gnu/',
      '/lib/x86_64-linux-gnu -> ../multiarch/x86_64-linux-gnu',
      '/lib/aarch64-linux-gnu -> ../multiarch/aarch64-linux-gnu',
      '/usr/lib/x86_64-linux-gnu/',
    ]);
    expect(readableBaseDirs('x86_64', view)).toEqual(['/usr/lib', '/lib', '/lib/x86_64-linux-gnu']);
    expect(readableBaseDirs('arm64', view)).toEqual(['/usr/lib', '/lib', '/lib/aarch64-linux-gnu']);
  });

  it('copes with a system without /usr or any lib dir', () => {
    expect(readableBaseDirs('x86_64', tree(['/lib/', '/etc/']))).toEqual(['/lib']);
    expect(readableBaseDirs('arm64', tree(['/etc/']))).toEqual([]);
  });

  it('on this box, holds no /usr/local and nothing that leaves /usr or the lib dirs', () => {
    const usrReal = fs.existsSync('/usr') ? fs.realpathSync('/usr') : '/usr';
    for (const dir of readableBaseDirs(process.arch === 'arm64' ? 'arm64' : 'x86_64')) {
      expect(dir).not.toBe('/usr/local');
      if (dir.startsWith('/usr/')) {
        expect(fs.realpathSync(dir).startsWith(`${usrReal}/`), dir).toBe(true);
      }
    }
  });
});

describe('readableSetProblem', () => {
  const paths = (readDirs: string[]) => ({ readDirs, readFiles: [], execFiles: [] });

  it('accepts the usual set', () => {
    expect(
      readableSetProblem(paths(['/opt/gremlin/jshost', '/usr/lib']), [
        { path: '/var/lib/gremlin', label: 'the data dir' },
      ])
    ).toBeNull();
  });

  it('refuses / and a dir that holds a secret', () => {
    expect(readableSetProblem(paths(['/']), [])).toMatch(/whole filesystem/);
    expect(
      readableSetProblem(paths(['/opt/gremlin/jshost']), [
        { path: '/opt/gremlin/jshost/data', label: 'the data dir' },
      ])
    ).toMatch(/holds the data dir/);
    expect(
      readableSetProblem(paths(['/home']), [{ path: '/home/me', label: "the server user's home" }])
    ).toMatch(/home/);
  });

  it('refuses a readable file that is a secret or lies inside one', () => {
    const files = (readFiles: string[]) => ({ readDirs: [], readFiles, execFiles: [] });
    const secrets = [
      { path: '/opt/gremlin/.env', label: 'the env file' },
      { path: '/var/lib/gremlin', label: 'the data dir' },
    ];
    expect(readableSetProblem(files(['/etc/localtime', '/etc/ld.so.cache']), secrets)).toBeNull();
    expect(readableSetProblem(files(['/opt/gremlin/.env']), secrets)).toBe(
      'the jail would read /opt/gremlin/.env, which is the env file (/opt/gremlin/.env)'
    );
    expect(readableSetProblem(files(['/var/lib/gremlin/gremlin.db']), secrets)).toBe(
      'the jail would read /var/lib/gremlin/gremlin.db, which lies inside the data dir (/var/lib/gremlin)'
    );
    expect(readableSetProblem(files(['/var/lib/gremlin/../gremlin/x']), secrets)).toMatch(
      /lies inside the data dir/
    );
  });

  it('takes a name starting with .. for a child, not a way out', () => {
    expect(
      readableSetProblem(paths(['/usr/share']), [
        { path: '/usr/share/..gremlin/data', label: 'the data dir' },
      ])
    ).toMatch(/holds the data dir/);
    expect(
      readableSetProblem({ readDirs: [], readFiles: ['/srv/app/..env'], execFiles: [] }, [
        { path: '/srv/app', label: "the server's install" },
      ])
    ).toMatch(/lies inside the server's install/);
    expect(
      readableSetProblem(paths(['/usr/share']), [{ path: '/usr', label: 'the data dir' }])
    ).toBeNull();
  });

  it('lets a secret at / (a home of /) refuse no file, the base set still fine', () => {
    const base = {
      readDirs: ['/app/jshost', '/usr/lib', '/usr/share'],
      readFiles: ['/etc/ld.so.cache', '/etc/localtime'],
      execFiles: ['/usr/bin/node'],
    };
    expect(readableSetProblem(base, [{ path: '/', label: "the server user's home" }])).toBeNull();
  });

  it('compares real paths: a link to a secret is refused', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-secret-')));
    try {
      fs.writeFileSync(path.join(dir, 'gremlin.db'), '');
      fs.symlinkSync(path.join(dir, 'gremlin.db'), path.join(dir, 'innocent'));
      expect(
        readableSetProblem(
          { readDirs: [], readFiles: [path.join(dir, 'innocent')], execFiles: [] },
          [{ path: path.join(dir, 'gremlin.db'), label: 'the database' }]
        )
      ).toMatch(/which is the database/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the install under a dir the jail reads', () => {
  const paths = (readDirs: string[]) => ({ readDirs, readFiles: [], execFiles: [] });
  const dataDir = (dir: string) => [
    { path: dir, label: 'the data dir, which holds the SQLite database' },
  ];

  it('accepts a server under /usr: /usr/lib, npm i -g, /usr/src/app, all of node_modules', () => {
    for (const installRoot of [
      '/usr/lib/gremlinofa-server',
      '/usr/lib/node_modules/gremlinofa-server/dist/server',
      '/usr/src/app',
    ]) {
      const readDirs = [
        `${installRoot}/jshost`,
        `${installRoot}/node_modules/koffi`,
        '/usr/lib',
        '/usr/src',
      ];
      expect(
        readableSetProblem(paths(readDirs), dataDir('/var/lib/gremlinofa')),
        installRoot
      ).toBeNull();
    }
    expect(readableSetProblem(paths(['/usr/lib/node_modules']), [])).toBeNull();
  });

  it("still refuses a dir that holds the server's secrets, as a data dir left in /usr/src/app", () => {
    expect(
      readableSetProblem(paths(['/usr/src/app/jshost', '/usr/src']), dataDir('/usr/src/app/data'))
    ).toBe(
      'the jail would read /usr/src, which holds the data dir, which holds the SQLite database (/usr/src/app/data)'
    );
  });

  it('accepts a server copied to the image root', () => {
    expect(
      readableSetProblem(
        {
          readDirs: ['/jshost', '/node_modules/koffi', '/usr/lib'],
          readFiles: ['/etc/ld.so.cache'],
          execFiles: ['/usr/bin/node'],
        },
        dataDir('/data')
      )
    ).toBeNull();
  });
});

describe('forkedBeforeLeafMove', () => {
  const roots: string[] = [];
  const leaf = { dir: '/sys/fs/cgroup/svc/jail/abc', path: '/svc/jail/abc' };
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function procRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-proc-'));
    roots.push(root);
    return root;
  }

  it('is false before unshare forks and for a child forked into the leaf', () => {
    const root = procRoot();
    writeFakeProcess(root, 100, { threads: { 100: statusText() }, children: [] });
    expect(forkedBeforeLeafMove(100, leaf, root)).toBe(false);
    writeFakeProcess(root, 200, { threads: { 200: statusText() }, children: [201] });
    writeFakeProcess(root, 201, { threads: { 201: statusText() }, cgroup: `0::${leaf.path}\n` });
    expect(forkedBeforeLeafMove(200, leaf, root)).toBe(false);
  });

  it("is true for a child that started in the server's cgroup", () => {
    const root = procRoot();
    writeFakeProcess(root, 300, { threads: { 300: statusText() }, children: [301] });
    writeFakeProcess(root, 301, { threads: { 301: statusText() }, cgroup: '0::/svc/server\n' });
    expect(forkedBeforeLeafMove(300, leaf, root)).toBe(true);
  });

  it("is false when the spawned process is gone or its child can't be read", () => {
    const root = procRoot();
    expect(forkedBeforeLeafMove(400, leaf, root)).toBe(false);
    writeFakeProcess(root, 500, { threads: { 500: statusText() }, children: [501] });
    expect(forkedBeforeLeafMove(500, leaf, root)).toBe(false);
  });
});

describe('findJailedHostPid', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function procRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-proc-'));
    roots.push(root);
    return root;
  }

  it("is the spawned process without namespaces, and unshare's only child with them", () => {
    const root = procRoot();
    writeFakeProcess(root, 100, { threads: { 100: statusText() }, children: [101] });
    expect(findJailedHostPid(100, false, root)).toBe(100);
    expect(findJailedHostPid(100, true, root)).toBe(101);
  });

  it('is null before unshare forks, and refuses more than one child', () => {
    const root = procRoot();
    writeFakeProcess(root, 100, { threads: { 100: statusText() }, children: [] });
    expect(findJailedHostPid(100, true, root)).toBeNull();
    writeFakeProcess(root, 200, { threads: { 200: statusText() }, children: [201, 202] });
    expect(() => findJailedHostPid(200, true, root)).toThrow(/2 children/);
  });

  it('finds the child by PPid when the kernel has no children file', () => {
    const root = procRoot();
    writeFakeProcess(root, 100, { threads: { 100: statusText() } });
    fs.rmSync(path.join(root, '100', 'task', '100', 'children'), { force: true });
    writeFakeProcess(root, 101, { threads: { 101: statusText({ PPid: '100' }) } });
    writeFakeProcess(root, 102, { threads: { 102: statusText({ PPid: '1' }) } });
    expect(findJailedHostPid(100, true, root)).toBe(101);
  });
});

function resolveOrNull(specifier: string): string | null {
  try {
    return createRequire(import.meta.url).resolve(specifier);
  } catch {
    return null;
  }
}

const KOFFI_ENTRY = resolveOrNull('koffi');
const IVM_ENTRY = resolveOrNull('isolated-vm');
const installSkip =
  process.platform !== 'linux'
    ? `needs Linux, running on ${process.platform}`
    : !KOFFI_ENTRY || !IVM_ENTRY
      ? 'koffi or isolated-vm is not installed'
      : null;

describe.skipIf(installSkip !== null)(
  `resolveJailInstall on this install${installSkip ? ` (skipped: ${installSkip})` : ''}`,
  () => {
    it('resolves every piece to a real path, packages by their package.json', () => {
      const install = resolveJailInstall({
        hostBundlePath: KOFFI_ENTRY!,
        launcherPath: KOFFI_ENTRY!,
        koffiEntryPath: KOFFI_ENTRY!,
        ivmEntryPath: IVM_ENTRY,
      });
      expect(path.basename(install.koffiDirs[0])).toBe('koffi');
      expect(install.koffiDirs[1]).toMatch(/@koromix[/\\]koffi-linux-/);
      expect(install.ivmDirs.map(dir => path.basename(dir))).toEqual([
        'isolated-vm',
        'node-gyp-build',
      ]);
      expect(install.nodePath).toBe(fs.realpathSync(process.execPath));
      for (const dir of [...install.koffiDirs, ...install.ivmDirs]) {
        expect(fs.realpathSync(dir)).toBe(dir);
      }
    });
  }
);
