import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadServerConfig } from '../../../config';
import {
  findExposedSecrets,
  findUnreadable,
  jailIdentity,
  secretPathsFromConfig,
  type JailIdentity,
} from '../separateUid';

const NOBODY: JailIdentity = { uid: 65534, gid: 65534 };

describe('jailIdentity', () => {
  it('switches users only when the server is root', () => {
    const config = { jsJailUid: 1500, jsJailGid: 1600 };
    expect(jailIdentity(config, 1000)).toBeNull();
    expect(jailIdentity(config, 0)).toEqual({ uid: 1500, gid: 1600 });
  });
});

describe('secretPathsFromConfig', () => {
  it('lists the data dir, VFS roots, working dirs, env file and home', () => {
    const extraRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-root-'));
    try {
      const config = loadServerConfig(
        {
          STORAGE_PATH: './data/gremlin.db',
          VFS_BASE_PATH: '/srv/vfs',
          VFS_EXTRA_ROOTS: `${extraRoot}:proj_a|${extraRoot}`,
          AGY_SESSION_DIR: '/var/lib/agy',
        },
        '/srv/inst'
      );
      const secrets = secretPathsFromConfig(config, {
        envFile: '/srv/inst/.env',
        homeDir: '/home/gremlin',
      });
      const realExtraRoot = fs.realpathSync(extraRoot);
      expect(secrets.map(secret => secret.path)).toEqual([
        '/srv/inst/data',
        '/srv/vfs',
        realExtraRoot,
        '/srv/inst/data/claude-agent-sessions',
        '/var/lib/agy',
        '/srv/inst/.env',
        '/home/gremlin',
      ]);
      expect(secrets[0].label).toContain('SQLite');
      expect(secrets.find(secret => secret.path === '/srv/inst/.env')?.label).toBe('the env file');
    } finally {
      fs.rmSync(extraRoot, { recursive: true, force: true });
    }
  });

  it('protects only the CLI sign-ins for a home of /, which would hold every file', () => {
    const config = loadServerConfig({ STORAGE_PATH: '/data/gremlin.db', VFS_MODE: 'encrypted' });
    const secrets = secretPathsFromConfig(config, { homeDir: '/', cwd: '/app' });
    expect(secrets.map(secret => secret.path)).toEqual([
      '/data',
      '/data/claude-agent-sessions',
      '/data/agy-sessions',
      '/.claude',
      '/.gemini',
    ]);
    expect(secrets.at(-1)?.label).toMatch(/server user's home/);
  });

  it('skips the VFS root in encrypted mode and resolves relative paths against cwd', () => {
    const config = loadServerConfig({ VFS_MODE: 'encrypted' });
    const secrets = secretPathsFromConfig(config, { cwd: '/opt/gremlinofa-server' });
    expect(secrets.map(secret => secret.path)).toEqual([
      '/opt/gremlinofa-server/data',
      '/opt/gremlinofa-server/data/claude-agent-sessions',
      '/opt/gremlinofa-server/data/agy-sessions',
    ]);
  });
});

describe('path checks for another uid', () => {
  let base: string;
  const myGid = process.getgid?.() ?? 0;

  /** Make a dir or file under the base with an exact mode. */
  function make(relative: string, mode: number, kind: 'dir' | 'file' = 'dir'): string {
    const full = path.join(base, relative);
    if (kind === 'dir') fs.mkdirSync(full);
    else fs.writeFileSync(full, 'secret');
    fs.chmodSync(full, mode);
    return full;
  }

  const secret = (target: string) => [{ path: target, label: 'the test secret' }];

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'separate-uid-'));
    fs.chmodSync(base, 0o755);
    // These are stat math against the real tree: the base must be reachable by others
    expect(findUnreadable([base], NOBODY)).toEqual([]);
  });

  afterEach(() => {
    for (const entry of fs.readdirSync(base, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o700);
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  describe('findExposedSecrets', () => {
    it('passes a 0700 dir and a 0600 file', () => {
      const dir = make('data', 0o700);
      const file = make('.env', 0o600, 'file');
      expect(findExposedSecrets([...secret(dir), ...secret(file)], NOBODY)).toEqual([]);
    });

    it('flags a searchable dir and a readable file with the fix', () => {
      const dir = make('data', 0o711);
      const file = make('.env', 0o644, 'file');
      const exposed = findExposedSecrets([...secret(dir), ...secret(file)], NOBODY);
      expect(exposed.map(problem => problem.path)).toEqual([dir, file]);
      expect(exposed[0].why).toContain('is searchable by uid 65534');
      expect(exposed[0].why).toContain('mode 0711');
      expect(exposed[0].why).toContain(`chmod 700 ${dir}`);
      expect(exposed[1].why).toContain('is readable by uid 65534');
      expect(exposed[1].why).toContain(`chmod 600 ${file}`);
    });

    it('treats a path under a closed ancestor as protected', () => {
      make('closed', 0o700);
      const inner = path.join(base, 'closed', 'data');
      fs.mkdirSync(inner);
      fs.chmodSync(inner, 0o777);
      expect(findExposedSecrets(secret(inner), NOBODY)).toEqual([]);
    });

    it('matches the group only by the jail gid', () => {
      const file = make('db', 0o640, 'file');
      expect(findExposedSecrets(secret(file), NOBODY)).toEqual([]);
      expect(findExposedSecrets(secret(file), { uid: 65534, gid: myGid })).toHaveLength(1);
    });

    it('uses only the owner bits when the uid owns the path, as the kernel does', () => {
      const file = make('owned', 0o074, 'file');
      const owner = { uid: process.getuid?.() ?? 0, gid: 65534 };
      expect(findExposedSecrets(secret(file), owner)).toEqual([]);
      fs.chmodSync(file, 0o400);
      const exposed = findExposedSecrets(secret(file), owner);
      expect(exposed[0].why).toContain("`chown` it to the server's user");
    });

    it('follows a symlink to where the data really is', () => {
      const real = make('real', 0o755);
      const link = path.join(base, 'link');
      fs.symlinkSync(real, link);
      const exposed = findExposedSecrets(secret(link), NOBODY);
      expect(exposed).toHaveLength(1);
      expect(exposed[0].why).toContain(`${link} (really ${real})`);
    });

    it('skips a path that does not exist yet', () => {
      expect(findExposedSecrets(secret(path.join(base, 'missing')), NOBODY)).toEqual([]);
    });

    it.runIf(process.getuid?.() !== 0)('counts a path the server cannot stat as exposed', () => {
      const sealed = make('sealed', 0o700);
      const inner = path.join(sealed, 'db');
      fs.mkdirSync(inner);
      fs.chmodSync(sealed, 0o000);
      try {
        const exposed = findExposedSecrets(secret(inner), NOBODY);
        expect(exposed).toHaveLength(1);
        expect(exposed[0].why).toContain("can't be checked");
        expect(findUnreadable([inner], NOBODY)[0].why).toContain("can't be checked");
      } finally {
        fs.chmodSync(sealed, 0o700);
      }
    });
  });

  describe('findUnreadable', () => {
    it('passes readable dirs and runnable files', () => {
      const bundle = make('jshost', 0o755);
      const node = make('node', 0o755, 'file');
      expect(findUnreadable([bundle], NOBODY, [node])).toEqual([]);
    });

    it('names the ancestor that blocks the way', () => {
      make('home', 0o700);
      const bundle = path.join(base, 'home', 'jshost');
      fs.mkdirSync(bundle);
      fs.chmodSync(bundle, 0o755);
      const [problem] = findUnreadable([bundle], NOBODY);
      expect(problem.why).toContain(`${path.join(base, 'home')} (mode 0700`);
      expect(problem.why).toContain('denies it search');
    });

    it('needs list access on dirs and execute access on exec files', () => {
      const dir = make('nolist', 0o711);
      const node = make('node', 0o644, 'file');
      const lib = make('lib.so', 0o644, 'file');
      const problems = findUnreadable([dir, lib], NOBODY, [node]);
      expect(problems.map(problem => problem.path)).toEqual([dir, node]);
      expect(problems[0].why).toContain("can't list");
      expect(problems[1].why).toContain("can't run");
    });

    it('reports a missing path', () => {
      const missing = path.join(base, 'nope');
      expect(findUnreadable([missing], NOBODY)).toEqual([
        { path: missing, why: `${missing} doesn't exist.` },
      ]);
    });
  });
});
