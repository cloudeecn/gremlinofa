import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DELEGATE_FIX,
  OLD_SYSTEMD_FIX,
  createLeaf,
  describeCgroupLimits,
  detectCgroupLayer,
  jailCgroupLimits,
  moveIntoLeaf,
  readCgroupLimits,
  removeLeaf,
  sameCgroupLimits,
  withScopeUnit,
  type CgroupLimits,
  type DelegatedCgroup,
  type SystemdRunCgroup,
} from '../cgroupLayer';
import { parseCgroupFile } from '../procInspect';

const LIMITS: CgroupLimits = {
  memoryMaxBytes: 768 * 1024 * 1024,
  swapMaxBytes: 0,
  pidsMax: 64,
  cpuQuotaPercent: 200,
};

const UNIT = '/system.slice/gremlinofa-server.service';

describe('jailCgroupLimits', () => {
  it('turns the config into cgroup limits', () => {
    expect(jailCgroupLimits({ jsJailMemoryMb: 768, jsJailCpus: 2 })).toEqual(LIMITS);
    expect(jailCgroupLimits({ jsJailMemoryMb: 64, jsJailCpus: 0.333 }).cpuQuotaPercent).toBe(33);
  });
});

describe('cgroup layer on a fake cgroup root', () => {
  let tmp: string;
  let cgroupRoot: string;
  let procRoot: string;
  let binDir: string;

  /**
   * Lay out a cgroup v2 root with the server in `ownPath`. Its parent has
   * the controllers available, as `Delegate=` leaves them: none enabled for
   * children yet.
   */
  function setup(ownPath: string, { controllers = 'cpu memory pids', subtree = '' } = {}) {
    fs.writeFileSync(path.join(cgroupRoot, 'cgroup.controllers'), 'cpuset cpu io memory pids');
    const ownDir = path.join(cgroupRoot, ownPath);
    fs.mkdirSync(ownDir, { recursive: true });
    const parentDir = path.dirname(ownDir);
    fs.writeFileSync(path.join(parentDir, 'cgroup.controllers'), controllers);
    fs.writeFileSync(path.join(parentDir, 'cgroup.subtree_control'), subtree);
    fs.writeFileSync(path.join(parentDir, 'cgroup.procs'), '');
    fs.mkdirSync(path.join(procRoot, 'self'), { recursive: true });
    fs.writeFileSync(path.join(procRoot, 'self', 'cgroup'), `0::${ownPath}\n`);
    return parentDir;
  }

  /** The server sitting in a unit's cgroup itself, as `Delegate=` without the subgroup leaves it. */
  function setupUnitItself(unitPath: string, { controllers = 'cpu memory pids' } = {}) {
    fs.writeFileSync(path.join(cgroupRoot, 'cgroup.controllers'), 'cpuset cpu io memory pids');
    const unitDir = path.join(cgroupRoot, unitPath);
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(path.join(unitDir, 'cgroup.controllers'), controllers);
    fs.writeFileSync(path.join(unitDir, 'cgroup.subtree_control'), '');
    fs.writeFileSync(path.join(unitDir, 'cgroup.procs'), '');
    fs.mkdirSync(path.join(procRoot, 'self'), { recursive: true });
    fs.writeFileSync(path.join(procRoot, 'self', 'cgroup'), `0::${unitPath}\n`);
    return unitDir;
  }

  function fakeSystemdRun(): string {
    const file = path.join(binDir, 'systemd-run');
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return file;
  }

  function fakeSystemctl(dir = binDir): string {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'systemctl');
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return file;
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgroup-layer-'));
    cgroupRoot = path.join(tmp, 'cgroup');
    procRoot = path.join(tmp, 'proc');
    binDir = path.join(tmp, 'bin');
    fs.mkdirSync(cgroupRoot);
    fs.mkdirSync(procRoot);
    fs.mkdirSync(binDir);
  });

  afterEach(() => {
    fs.chmodSync(tmp, 0o700);
    for (const dir of fs.readdirSync(tmp, { recursive: true, withFileTypes: true })) {
      if (dir.isDirectory()) fs.chmodSync(path.join(dir.parentPath, dir.name), 0o700);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe('detectCgroupLayer', () => {
    it('finds the delegated unit cgroup when the server sits in its server leaf', () => {
      const parentDir = setup(`${UNIT}/server`);
      expect(detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} })).toEqual({
        kind: 'delegated',
        parent: parentDir,
        cgroupRoot,
      });
    });

    it('takes controllers systemd already enabled for the children', () => {
      const parentDir = setup(`${UNIT}/server`, { subtree: 'cpu memory pids' });
      const layer = detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} });
      expect(layer).toEqual({ kind: 'delegated', parent: parentDir, cgroupRoot });
    });

    it('prefers delegation over systemd-run', () => {
      setup(`${UNIT}/server`);
      const layer = detectCgroupLayer({
        limits: LIMITS,
        cgroupRoot,
        procRoot,
        env: { PATH: binDir, XDG_RUNTIME_DIR: '/run/user/1000' },
      });
      expect(layer.kind).toBe('delegated');
    });

    it('builds the systemd-run prefix and the only env it needs', () => {
      setup('/user.slice/user-1000.slice/user@1000.service/app.slice/gremlin.scope');
      const systemdRun = fakeSystemdRun();
      const systemctl = fakeSystemctl();
      const layer = detectCgroupLayer({
        limits: { ...LIMITS, cpuQuotaPercent: 50 },
        cgroupRoot,
        procRoot,
        env: {
          PATH: `/nonexistent:${binDir}`,
          XDG_RUNTIME_DIR: '/run/user/1000',
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
          ANTHROPIC_API_KEY: 'sk-secret',
        },
      });
      expect(layer).toEqual({
        kind: 'systemd-run',
        argsPrefix: [
          systemdRun,
          '--user',
          '--scope',
          '--quiet',
          '--collect',
          '-p',
          'MemoryMax=805306368',
          '-p',
          'MemorySwapMax=0',
          '-p',
          'TasksMax=64',
          '-p',
          'CPUQuota=50%',
          '--',
        ],
        env: {
          XDG_RUNTIME_DIR: '/run/user/1000',
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        },
        systemctlPath: systemctl,
      });
    });

    it('takes systemctl from beside systemd-run, else from PATH', () => {
      setup('/user.slice/session-3.scope');
      const systemdDir = path.join(tmp, 'systemd-bin');
      const sibling = fakeSystemctl(systemdDir);
      const systemdRunPath = path.join(systemdDir, 'systemd-run');
      fs.writeFileSync(systemdRunPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const onPath = fakeSystemctl();
      const detect = (env: NodeJS.ProcessEnv) => {
        const layer = detectCgroupLayer({
          limits: LIMITS,
          cgroupRoot,
          procRoot,
          env,
          systemdRunPath,
        });
        return layer.kind === 'systemd-run' ? layer.systemctlPath : layer.kind;
      };
      const env = { XDG_RUNTIME_DIR: '/run/user/1000' };
      expect(detect({ ...env, PATH: binDir })).toBe(sibling);
      fs.rmSync(sibling);
      expect(detect({ ...env, PATH: binDir })).toBe(onPath);
      expect(detect(env)).toBeNull();
    });

    it('uses an explicit systemd-run path and leaves out an unset bus address', () => {
      setup('/user.slice/session-3.scope');
      const systemdRun = fakeSystemdRun();
      const layer = detectCgroupLayer({
        limits: LIMITS,
        cgroupRoot,
        procRoot,
        env: { XDG_RUNTIME_DIR: '/run/user/1000' },
        systemdRunPath: systemdRun,
      });
      expect(layer.kind === 'systemd-run' && layer.env).toEqual({
        XDG_RUNTIME_DIR: '/run/user/1000',
      });
    });

    it('names both missing paths when neither works', () => {
      setup('/user.slice/session-3.scope');
      const layer = detectCgroupLayer({
        limits: LIMITS,
        cgroupRoot,
        procRoot,
        env: { PATH: binDir },
      });
      expect(layer.kind).toBe('none');
      if (layer.kind !== 'none') return;
      expect(layer.reason).toContain("isn't a delegated `server` subgroup");
      expect(layer.reason).toContain('systemd-run is not installed');
      expect(layer.fix[0]).toBe(DELEGATE_FIX);
      expect(layer.fix.join(' ')).toContain('Docker without systemd');
    });

    it('points at the shipped units, with the lines for a unit of your own', () => {
      expect(DELEGATE_FIX).toContain('gremlinofa-server.service or gremlinofa-server@.service');
      expect(DELEGATE_FIX).toContain('`Delegate=memory pids cpu` and `DelegateSubgroup=server`');
      expect(DELEGATE_FIX).toContain('systemd 254 or newer');
      expect(DELEGATE_FIX).not.toContain("don't have them yet");
    });

    it('explains a server left in its unit cgroup by systemd older than 254', () => {
      // Delegate= applied, DelegateSubgroup= ignored: the server owns the
      // unit's cgroup, with the controllers available, but sits in it
      setupUnitItself(UNIT);
      const layer = detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} });
      expect(layer.kind).toBe('none');
      if (layer.kind !== 'none') return;
      expect(layer.reason).toContain(
        `the server runs in its unit's own cgroup (${UNIT}) rather than a \`server\` subgroup`
      );
      expect(layer.reason).toContain('systemd is older than 254');
      expect(layer.fix).toEqual([DELEGATE_FIX, OLD_SYSTEMD_FIX]);
      expect(OLD_SYSTEMD_FIX).toContain('echo 0 > "$cg/server/cgroup.procs"');
    });

    it.runIf(process.getuid?.() !== 0)(
      "keeps the general reason for a unit cgroup that wasn't delegated",
      () => {
        const unitDir = setupUnitItself(UNIT);
        fs.chmodSync(unitDir, 0o555);
        const layer = detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} });
        expect(layer.kind === 'none' && layer.reason).toContain(
          "isn't a delegated `server` subgroup"
        );
      }
    );

    it("keeps the general reason for a container runtime's writable scope", () => {
      setupUnitItself('/system.slice/docker-0123.scope');
      const layer = detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} });
      expect(layer.kind === 'none' && layer.reason).toContain(
        "isn't a delegated `server` subgroup"
      );
    });

    it('keeps the general reason when the unit cgroup lacks a controller', () => {
      setupUnitItself(UNIT, { controllers: 'memory pids' });
      const layer = detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} });
      expect(layer.kind === 'none' && layer.reason).toContain(
        "isn't a delegated `server` subgroup"
      );
      expect(layer.kind === 'none' && layer.fix[0]).toBe(DELEGATE_FIX);
    });

    it('needs XDG_RUNTIME_DIR for systemd-run', () => {
      setup('/system.slice/other.service');
      fakeSystemdRun();
      const layer = detectCgroupLayer({
        limits: LIMITS,
        cgroupRoot,
        procRoot,
        env: { PATH: binDir },
      });
      expect(layer.kind === 'none' && layer.reason).toContain("XDG_RUNTIME_DIR isn't set");
    });

    it('names a controller the unit does not delegate', () => {
      setup(`${UNIT}/server`, { controllers: 'memory pids' });
      const layer = detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} });
      expect(layer.kind === 'none' && layer.reason).toContain('delegates no cpu controller');
    });

    it.runIf(process.getuid?.() !== 0)(
      'needs to enable the controllers when systemd did not',
      () => {
        const parentDir = setup(`${UNIT}/server`);
        fs.chmodSync(path.join(parentDir, 'cgroup.subtree_control'), 0o444);
        const layer = detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} });
        expect(layer.kind === 'none' && layer.reason).toContain(
          "isn't writable by the server's user"
        );

        // Already enabled: nothing to write there
        fs.chmodSync(path.join(parentDir, 'cgroup.subtree_control'), 0o644);
        fs.writeFileSync(path.join(parentDir, 'cgroup.subtree_control'), 'cpu memory pids');
        fs.chmodSync(path.join(parentDir, 'cgroup.subtree_control'), 0o444);
        expect(detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} }).kind).toBe(
          'delegated'
        );
      }
    );

    it.runIf(process.getuid?.() !== 0)('needs the unit cgroup to be writable', () => {
      const parentDir = setup(`${UNIT}/server`);
      fs.chmodSync(parentDir, 0o555);
      const layer = detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} });
      expect(layer.kind === 'none' && layer.reason).toContain(
        "isn't writable by the server's user"
      );
    });

    it('explains a container at the root of its cgroup namespace', () => {
      setup('/');
      const layer = detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} });
      expect(layer.kind === 'none' && layer.reason).toContain('root of its cgroup namespace');
    });

    it('needs cgroup v2', () => {
      const layer = detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} });
      expect(layer.kind === 'none' && layer.reason).toContain("cgroup v2 isn't mounted");

      fs.writeFileSync(path.join(cgroupRoot, 'cgroup.controllers'), 'memory');
      fs.mkdirSync(path.join(procRoot, 'self'));
      fs.writeFileSync(path.join(procRoot, 'self', 'cgroup'), '1:name=systemd:/\n');
      const hybrid = detectCgroupLayer({ limits: LIMITS, cgroupRoot, procRoot, env: {} });
      expect(hybrid.kind === 'none' && hybrid.reason).toContain('no `0::` line');
    });
  });

  describe('leaves', () => {
    function delegated(): DelegatedCgroup {
      return { kind: 'delegated', parent: setup(`${UNIT}/server`), cgroupRoot };
    }

    it('creates jail/<id> with the controllers enabled and the limits written', () => {
      const layer = delegated();
      const leaf = createLeaf(layer, 'host-1', { ...LIMITS, cpuQuotaPercent: 50 });
      expect(leaf).toEqual({
        dir: path.join(layer.parent, 'jail', 'host-1'),
        path: `${UNIT}/jail/host-1`,
      });
      const read = (file: string) => fs.readFileSync(path.join(leaf.dir, file), 'utf8');
      // systemd only made them available: the unit's children get them here
      expect(fs.readFileSync(path.join(layer.parent, 'cgroup.subtree_control'), 'utf8')).toBe(
        '+memory +pids +cpu'
      );
      expect(
        fs.readFileSync(path.join(layer.parent, 'jail', 'cgroup.subtree_control'), 'utf8')
      ).toBe('+memory +pids +cpu');
      expect(read('memory.max')).toBe('805306368');
      expect(read('pids.max')).toBe('64');
      expect(read('cpu.max')).toBe('50000 100000');
      // No swap file in the leaf: a kernel without swap, so nothing written
      expect(fs.existsSync(path.join(leaf.dir, 'memory.swap.max'))).toBe(false);
    });

    it("leaves the unit's subtree_control alone once the controllers are on", () => {
      const layer = delegated();
      fs.writeFileSync(path.join(layer.parent, 'cgroup.subtree_control'), 'cpu io memory pids');
      createLeaf(layer, 'host-4', LIMITS);
      expect(fs.readFileSync(path.join(layer.parent, 'cgroup.subtree_control'), 'utf8')).toBe(
        'cpu io memory pids'
      );
    });

    it('writes the swap limit when the kernel accounts swap', () => {
      const layer = delegated();
      const leafDir = path.join(layer.parent, 'jail', 'host-2');
      fs.mkdirSync(leafDir, { recursive: true });
      fs.writeFileSync(path.join(leafDir, 'memory.swap.max'), 'max');
      createLeaf(layer, 'host-2', LIMITS);
      expect(fs.readFileSync(path.join(leafDir, 'memory.swap.max'), 'utf8')).toBe('0');
    });

    it.each(['', '.', '..', 'a/b', 'x y'])('refuses the leaf name %j', id => {
      expect(() => createLeaf(delegated(), id, LIMITS)).toThrow('Invalid cgroup leaf name');
    });

    it('moves each process with its own write', () => {
      const leaf = createLeaf(delegated(), 'host-3', LIMITS);
      const writes: string[] = [];
      const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, contents) => {
        writes.push(`${String(file)}=${String(contents)}`);
      });
      try {
        moveIntoLeaf(leaf, [101, 102]);
      } finally {
        spy.mockRestore();
      }
      const procs = path.join(leaf.dir, 'cgroup.procs');
      expect(writes).toEqual([`${procs}=101`, `${procs}=102`]);
      expect(() => moveIntoLeaf(leaf, [0])).toThrow('Not a pid');
    });

    it('removes a leaf, retrying while it is busy', async () => {
      const leaf = { dir: path.join(tmp, 'empty-leaf'), path: '/empty-leaf' };
      fs.mkdirSync(leaf.dir);
      const realRmdir = fs.promises.rmdir.bind(fs.promises);
      let calls = 0;
      const spy = vi.spyOn(fs.promises, 'rmdir').mockImplementation(async dir => {
        calls++;
        if (calls < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return realRmdir(dir);
      });
      try {
        expect(await removeLeaf(leaf, { delayMs: 1 })).toBe(true);
      } finally {
        spy.mockRestore();
      }
      expect(calls).toBe(3);
      expect(fs.existsSync(leaf.dir)).toBe(false);
      // Already gone counts as removed
      expect(await removeLeaf(leaf)).toBe(true);
    });

    it('gives up on a leaf that stays busy', async () => {
      const spy = vi
        .spyOn(fs.promises, 'rmdir')
        .mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      try {
        expect(await removeLeaf({ dir: '/x', path: '/x' }, { attempts: 3, delayMs: 1 })).toBe(
          false
        );
        expect(spy).toHaveBeenCalledTimes(3);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('readCgroupLimits', () => {
    function writeLimits(cgroupPath: string, files: Record<string, string>) {
      const dir = path.join(cgroupRoot, cgroupPath);
      fs.mkdirSync(dir, { recursive: true });
      for (const [name, contents] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, name), `${contents}\n`);
      }
    }

    it('parses the four limit files', () => {
      writeLimits('/a/b', {
        'memory.max': '805306368',
        'memory.swap.max': '0',
        'pids.max': '64',
        'cpu.max': '200000 100000',
      });
      expect(readCgroupLimits(cgroupRoot, '/a/b')).toEqual(LIMITS);
    });

    it('reads max as unlimited and a missing swap file as no swap', () => {
      writeLimits('/open', { 'memory.max': 'max', 'pids.max': 'max', 'cpu.max': 'max 100000' });
      expect(readCgroupLimits(cgroupRoot, '/open')).toEqual({
        memoryMaxBytes: Infinity,
        swapMaxBytes: 0,
        pidsMax: Infinity,
        cpuQuotaPercent: Infinity,
      });
    });

    it('returns null for a missing controller, a gone cgroup or junk', () => {
      writeLimits('/nocpu', { 'memory.max': 'max', 'pids.max': 'max' });
      expect(readCgroupLimits(cgroupRoot, '/nocpu')).toBeNull();
      expect(readCgroupLimits(cgroupRoot, '/gone')).toBeNull();
      writeLimits('/junk', { 'memory.max': '12k', 'pids.max': '1', 'cpu.max': '1 100000' });
      expect(readCgroupLimits(cgroupRoot, '/junk')).toBeNull();
      expect(readCgroupLimits(cgroupRoot, '/../outside')).toBeNull();
    });
  });
});

describe('withScopeUnit', () => {
  const layer: SystemdRunCgroup = {
    kind: 'systemd-run',
    argsPrefix: ['/usr/bin/systemd-run', '--user', '--scope', '--'],
    env: {},
    systemctlPath: null,
  };

  it('names the scope right after systemd-run, behind a wrapper', () => {
    const argv = ['/wrap', '--', ...layer.argsPrefix, '/usr/bin/unshare', '--user'];
    expect(withScopeUnit(argv, layer, 'gremlinofa-jail-1.scope')).toEqual([
      '/wrap',
      '--',
      '/usr/bin/systemd-run',
      '--unit=gremlinofa-jail-1.scope',
      '--user',
      '--scope',
      '--',
      '/usr/bin/unshare',
      '--user',
    ]);
    // The plan's own argv stays as it was
    expect(argv[3]).toBe('--user');
  });

  it('refuses a chain without the prefix and a unit name with odd characters', () => {
    expect(() => withScopeUnit(['/usr/bin/systemd-run', '--'], layer, 'a.scope')).toThrow(
      "doesn't start systemd-run"
    );
    expect(() => withScopeUnit(layer.argsPrefix, layer, 'a b.scope')).toThrow('Invalid scope');
  });
});

describe('sameCgroupLimits', () => {
  it('compares every limit, with cpu.max to a hundredth of a percent', () => {
    expect(sameCgroupLimits(LIMITS, { ...LIMITS })).toBe(true);
    expect(sameCgroupLimits(LIMITS, { ...LIMITS, cpuQuotaPercent: 200.001 })).toBe(true);
    expect(sameCgroupLimits(LIMITS, { ...LIMITS, cpuQuotaPercent: 199 })).toBe(false);
    expect(sameCgroupLimits(LIMITS, { ...LIMITS, swapMaxBytes: Infinity })).toBe(false);
    expect(sameCgroupLimits(LIMITS, { ...LIMITS, pidsMax: Infinity })).toBe(false);
    const open = { ...LIMITS, cpuQuotaPercent: Infinity };
    expect(sameCgroupLimits(open, { ...open })).toBe(true);
  });

  it('describes limits for reasons', () => {
    expect(describeCgroupLimits(LIMITS)).toBe('memory 768 MB, swap 0 MB, tasks 64, CPU 200%');
    expect(
      describeCgroupLimits({
        memoryMaxBytes: Infinity,
        swapMaxBytes: Infinity,
        pidsMax: Infinity,
        cpuQuotaPercent: Infinity,
      })
    ).toBe('memory max, swap max, tasks max, CPU max');
  });
});

describe.runIf(process.platform === 'linux')('live systemd-run scope', () => {
  it('starts a scope with the limits applied', async ctx => {
    const limits: CgroupLimits = {
      memoryMaxBytes: 256 * 1024 * 1024,
      swapMaxBytes: 0,
      pidsMax: 64,
      cpuQuotaPercent: 150,
    };
    const layer = detectCgroupLayer({ limits });
    if (layer.kind !== 'systemd-run') {
      ctx.skip(`no systemd-run scope here (${layer.kind === 'none' ? layer.reason : layer.kind})`);
      return;
    }
    const sleepPath = ['/usr/bin/sleep', '/bin/sleep'].find(file => fs.existsSync(file));
    if (!sleepPath) {
      ctx.skip('no sleep binary');
      return;
    }

    const [command, ...args] = layer.argsPrefix;
    const child = spawn(command, [...args, sleepPath, '0.5'], { env: layer.env, stdio: 'ignore' });
    const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));
    try {
      // systemd-run moves itself into the scope, then execs the command
      let comm = '';
      for (let i = 0; i < 100 && comm !== 'sleep'; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
        comm = fs.readFileSync(`/proc/${child.pid}/comm`, 'utf8').trim();
      }
      if (comm !== 'sleep') {
        ctx.skip('systemd-run started no scope (no user manager answering?)');
        return;
      }
      const scopePath = parseCgroupFile(fs.readFileSync(`/proc/${child.pid}/cgroup`, 'utf8'));
      expect(scopePath).toMatch(/\.scope$/);
      expect(readCgroupLimits('/sys/fs/cgroup', scopePath!)).toEqual(limits);
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
  });
});
