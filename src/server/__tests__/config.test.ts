import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadServerConfig } from '../config';

describe('loadServerConfig', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    // Clear relevant env vars
    delete process.env.PORT;
    delete process.env.HOST;
    delete process.env.STORAGE_PATH;
    delete process.env.VFS_MODE;
    delete process.env.VFS_BASE_PATH;
    delete process.env.VFS_FOLLOW_SYMLINKS;
    delete process.env.VFS_EXTRA_ROOTS;
    delete process.env.CLAUDE_AGENT_SESSION_DIR;
    delete process.env.AGY_SESSION_DIR;
    delete process.env.AGY_IDLE_TIMEOUT_MS;
    delete process.env.AGY_MAX_PROCESSES;
    delete process.env.JS_V8_MEMORY_MB;
    delete process.env.JS_JAIL_MEMORY_MB;
    delete process.env.JS_JAIL_CPUS;
    delete process.env.JS_JAIL_UID;
    delete process.env.JS_JAIL_GID;
    delete process.env.JS_JAIL_ROOT;
  });

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it('should return defaults when no env vars set', () => {
    const config = loadServerConfig();
    expect(config).toEqual({
      port: 3100,
      host: '127.0.0.1',
      storagePath: './data/gremlin.db',
      vfsMode: 'filesystem',
      vfsBasePath: './data/vfs',
      vfsAccessConfig: {
        followSymlinks: false,
        globalAllowedRoots: [],
        projectAllowedRoots: new Map(),
      },
      claudeAgentSessionDir: './data/claude-agent-sessions',
      agySessionDir: './data/agy-sessions',
      agyIdleTimeoutMs: 3_600_000,
      agyMaxProcesses: 8,
      jsV8MemoryMb: 512,
      jsJailMemoryMb: 768,
      jsJailCpus: 2,
      jsJailUid: 65534,
      jsJailGid: 65534,
      jsJailRoot: null,
    });
  });

  it('should read custom values from env', () => {
    process.env.PORT = '8080';
    process.env.HOST = '0.0.0.0';
    process.env.STORAGE_PATH = '/tmp/test.db';
    process.env.VFS_MODE = 'encrypted';
    process.env.VFS_BASE_PATH = '/tmp/vfs';

    const config = loadServerConfig();
    expect(config.port).toBe(8080);
    expect(config.host).toBe('0.0.0.0');
    expect(config.storagePath).toBe('/tmp/test.db');
    expect(config.vfsMode).toBe('encrypted');
    expect(config.vfsBasePath).toBe('/tmp/vfs');
    // STORAGE_PATH override moves the default claude-agent session dir alongside it.
    expect(config.claudeAgentSessionDir).toBe('/tmp/claude-agent-sessions');
  });

  it('CLAUDE_AGENT_SESSION_DIR overrides the STORAGE_PATH-derived default', () => {
    process.env.STORAGE_PATH = '/opt/gremlinofa-server/data/gremlin.db';
    process.env.CLAUDE_AGENT_SESSION_DIR = '/var/lib/gremlinofa/claude-agent';
    const config = loadServerConfig();
    expect(config.claudeAgentSessionDir).toBe('/var/lib/gremlinofa/claude-agent');
  });

  it('reads the agy session dir, idle timeout, and max processes', () => {
    process.env.STORAGE_PATH = '/srv/data/gremlin.db';
    expect(loadServerConfig().agySessionDir).toBe('/srv/data/agy-sessions');

    process.env.AGY_SESSION_DIR = '/var/lib/agy';
    process.env.AGY_IDLE_TIMEOUT_MS = '600000';
    process.env.AGY_MAX_PROCESSES = '4';
    const config = loadServerConfig();
    expect(config.agySessionDir).toBe('/var/lib/agy');
    expect(config.agyIdleTimeoutMs).toBe(600_000);
    expect(config.agyMaxProcesses).toBe(4);
  });

  it('should throw on an invalid AGY_IDLE_TIMEOUT_MS', () => {
    process.env.AGY_IDLE_TIMEOUT_MS = 'soon';
    expect(() => loadServerConfig()).toThrow('Invalid AGY_IDLE_TIMEOUT_MS');
  });

  it.each(['0', '-2', '1.5', 'abc', '8px', ''])(
    'should throw on an invalid AGY_MAX_PROCESSES (%s)',
    bad => {
      process.env.AGY_MAX_PROCESSES = bad;
      expect(() => loadServerConfig()).toThrow('Invalid AGY_MAX_PROCESSES');
    }
  );

  it('reads JS_V8_MEMORY_MB', () => {
    process.env.JS_V8_MEMORY_MB = '1024';
    expect(loadServerConfig().jsV8MemoryMb).toBe(1024);
  });

  it.each(['0', '15', '1.5', 'lots', ''])(
    'should throw on an invalid JS_V8_MEMORY_MB (%s)',
    bad => {
      process.env.JS_V8_MEMORY_MB = bad;
      expect(() => loadServerConfig()).toThrow('Invalid JS_V8_MEMORY_MB');
    }
  );

  it('reads the v8-jail limits, identity and root', () => {
    const config = loadServerConfig({
      JS_JAIL_MEMORY_MB: '1024',
      JS_JAIL_CPUS: '0.5',
      JS_JAIL_UID: '1500',
      JS_JAIL_GID: '1600',
      JS_JAIL_ROOT: '/opt/gremlinofa-server/jail-root',
    });
    expect(config.jsJailMemoryMb).toBe(1024);
    expect(config.jsJailCpus).toBe(0.5);
    expect(config.jsJailUid).toBe(1500);
    expect(config.jsJailGid).toBe(1600);
    expect(config.jsJailRoot).toBe('/opt/gremlinofa-server/jail-root');
  });

  it('treats an empty JS_JAIL_ROOT as unset', () => {
    expect(loadServerConfig({ JS_JAIL_ROOT: '  ' }).jsJailRoot).toBeNull();
  });

  it.each(['0', '63', '1.5', 'lots', ''])(
    'should throw on an invalid JS_JAIL_MEMORY_MB (%s)',
    bad => {
      expect(() => loadServerConfig({ JS_JAIL_MEMORY_MB: bad })).toThrow(
        'Invalid JS_JAIL_MEMORY_MB'
      );
    }
  );

  it.each(['0', '0.001', '-1', 'two', '1e3', ''])(
    'should throw on an invalid JS_JAIL_CPUS (%s)',
    bad => {
      expect(() => loadServerConfig({ JS_JAIL_CPUS: bad })).toThrow('Invalid JS_JAIL_CPUS');
    }
  );

  it.each(['JS_JAIL_UID', 'JS_JAIL_GID'])('should refuse root and junk for %s', name => {
    for (const bad of ['0', '-1', '65534.5', 'nobody', '4294967295', '']) {
      expect(() => loadServerConfig({ [name]: bad })).toThrow(`Invalid ${name}`);
    }
  });

  it('should throw on invalid PORT', () => {
    process.env.PORT = 'abc';
    expect(() => loadServerConfig()).toThrow('Invalid PORT');
  });

  it('should throw on port out of range', () => {
    process.env.PORT = '99999';
    expect(() => loadServerConfig()).toThrow('Invalid PORT');
  });

  it('should throw on invalid VFS_MODE', () => {
    process.env.VFS_MODE = 'memory';
    expect(() => loadServerConfig()).toThrow('Invalid VFS_MODE');
  });

  // These pass explicit env objects instead of mutating process.env —
  // loadServerConfig(env, baseDir) makes that possible now.
  describe('baseDir resolution (--instance-env)', () => {
    it('resolves relative paths against baseDir', () => {
      const config = loadServerConfig(
        { STORAGE_PATH: './data/gremlin.db', VFS_BASE_PATH: './data/vfs' },
        '/srv/inst1'
      );
      expect(config.storagePath).toBe('/srv/inst1/data/gremlin.db');
      expect(config.vfsBasePath).toBe('/srv/inst1/data/vfs');
    });

    it('resolves defaults against baseDir, including the derived session dir', () => {
      const config = loadServerConfig({}, '/srv/inst1');
      expect(config.storagePath).toBe('/srv/inst1/data/gremlin.db');
      expect(config.vfsBasePath).toBe('/srv/inst1/data/vfs');
      expect(config.claudeAgentSessionDir).toBe('/srv/inst1/data/claude-agent-sessions');
    });

    it('leaves absolute paths untouched and derives the session dir from them', () => {
      const config = loadServerConfig({ STORAGE_PATH: '/var/db/gremlin.db' }, '/srv/inst1');
      expect(config.storagePath).toBe('/var/db/gremlin.db');
      expect(config.claudeAgentSessionDir).toBe('/var/db/claude-agent-sessions');
    });

    it('resolves a relative JS_JAIL_ROOT against baseDir', () => {
      expect(loadServerConfig({ JS_JAIL_ROOT: './jail-root' }, '/srv/inst1').jsJailRoot).toBe(
        '/srv/inst1/jail-root'
      );
    });

    it('resolves a relative explicit CLAUDE_AGENT_SESSION_DIR against baseDir', () => {
      const config = loadServerConfig({ CLAUDE_AGENT_SESSION_DIR: './sessions' }, '/srv/inst1');
      expect(config.claudeAgentSessionDir).toBe('/srv/inst1/sessions');
    });

    it('passes relative paths through verbatim without baseDir', () => {
      const config = loadServerConfig({});
      expect(config.storagePath).toBe('./data/gremlin.db');
      expect(config.vfsBasePath).toBe('./data/vfs');
      expect(config.claudeAgentSessionDir).toBe('./data/claude-agent-sessions');
    });
  });
});
