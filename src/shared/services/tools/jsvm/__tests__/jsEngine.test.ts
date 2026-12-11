import { describe, it, expect, vi, type Mock } from 'vitest';
import {
  SERVER_MODE_ONLY_FIX,
  SERVER_MODE_ONLY_REASON,
  jsLayersDroppedMessage,
  jsModeUnavailableMessage,
  jsReviewNeededMessage,
  jsServerModeOnlyMessage,
  listJsLibFiles,
  loadJsLibs,
  resolveEngine,
  serverModeOnlySupport,
} from '../jsEngine';
import { createMockVfsAdapter } from '../../../vfs/__tests__/_vfsTestHelpers';
import type { VfsAdapter } from '../../../vfs/vfsAdapter';

const REVIEW_ENDING =
  "Ask the user to review the javascript tool's engine in project settings: accept the current layers or pick another engine.";

describe('resolveEngine', () => {
  it('runs QuickJS without an engine option, or with an unknown one', () => {
    expect(resolveEngine(undefined)).toEqual({ mode: 'quickjs', record: null, runsQuickJs: true });
    expect(resolveEngine({})).toEqual({ mode: 'quickjs', record: null, runsQuickJs: true });
    expect(resolveEngine({ engine: 'v9' })).toMatchObject({ mode: 'quickjs', runsQuickJs: true });
    expect(resolveEngine({ engine: true })).toMatchObject({ mode: 'quickjs', runsQuickJs: true });
  });

  it('runs QuickJS for a V8 mode accepted as unsupported', () => {
    expect(resolveEngine({ engine: 'v8-jail', engineAccepted: 'v8-jail|unsupported' })).toEqual({
      mode: 'v8-jail',
      record: { mode: 'v8-jail', unsupported: true },
      runsQuickJs: true,
    });
  });

  it('runs V8 for an accepted layer set, a missing record or a record for another mode', () => {
    expect(resolveEngine({ engine: 'v8-isolate', engineAccepted: 'v8-isolate|isolate' })).toEqual({
      mode: 'v8-isolate',
      record: { mode: 'v8-isolate', unsupported: false, layers: ['isolate'] },
      runsQuickJs: false,
    });
    expect(resolveEngine({ engine: 'v8-isolate' })).toEqual({
      mode: 'v8-isolate',
      record: null,
      runsQuickJs: false,
    });
    expect(
      resolveEngine({ engine: 'v8-isolate', engineAccepted: 'v8-jail|unsupported' })
    ).toMatchObject({ mode: 'v8-isolate', runsQuickJs: false });
    expect(resolveEngine({ engine: 'v8-jail', engineAccepted: 'garbage' })).toMatchObject({
      record: null,
      runsQuickJs: false,
    });
  });

  it('keeps the record even when QuickJS is picked', () => {
    expect(resolveEngine({ engine: 'quickjs', engineAccepted: 'v8-isolate|isolate' })).toEqual({
      mode: 'quickjs',
      record: { mode: 'v8-isolate', unsupported: false, layers: ['isolate'] },
      runsQuickJs: true,
    });
  });
});

describe('server-mode-only support', () => {
  it('reports every V8 mode unsupported with the run-the-server fix', () => {
    const expected = {
      supported: false,
      reason: SERVER_MODE_ONLY_REASON,
      fix: [...SERVER_MODE_ONLY_FIX],
      layers: [],
    };
    expect(serverModeOnlySupport()).toEqual({
      'v8-jail': expected,
      'v8-isolate': expected,
      'v8-unsandboxed': expected,
    });
    expect(SERVER_MODE_ONLY_REASON).toBe(
      'Runs only in server mode, since the browser has no Node to host it.'
    );
    expect(SERVER_MODE_ONLY_FIX).toEqual(['Run the GremlinOFA server.']);
  });

  it('hands out a fresh map each time', () => {
    const first = serverModeOnlySupport();
    first['v8-jail'].fix!.push('mutated');
    expect(serverModeOnlySupport()['v8-jail'].fix).toEqual(['Run the GremlinOFA server.']);
  });
});

describe('failure texts', () => {
  it('server mode only', () => {
    expect(jsServerModeOnlyMessage('v8-isolate')).toBe(
      "JavaScript not run: v8-isolate runs only in server mode, since the browser has no Node to host it. Ask the user to run the GremlinOFA server, or to pick QuickJS as the javascript tool's engine in project settings."
    );
  });

  it('review needed', () => {
    expect(jsReviewNeededMessage('v8-jail')).toBe(
      `JavaScript not run: this project's engine is set to v8-jail, but its sandbox layers were never accepted in project settings (an import or an older client can set the engine without them). ${REVIEW_ENDING}`
    );
  });

  it('mode unavailable, without doubling the reason period', () => {
    expect(jsModeUnavailableMessage('v8-isolate', 'isolated-vm failed to load.')).toBe(
      `JavaScript not run: v8-isolate isn't available on this server (isolated-vm failed to load). ${REVIEW_ENDING}`
    );
  });

  it('layers dropped, in display order with reasons where known', () => {
    expect(
      jsLayersDroppedMessage(
        ['seccomp', 'isolate', 'namespaces', 'landlock-fs'],
        [{ id: 'landlock-fs' }, { id: 'namespaces', reason: 'unshare: Operation not permitted.' }]
      )
    ).toBe(
      `JavaScript not run: the V8 sandbox on this server is weaker than when this project's engine was set up. Set up with: V8 isolate, Namespaces, Landlock files, Seccomp. Missing now: Namespaces (unshare: Operation not permitted), Landlock files. ${REVIEW_ENDING}`
    );
  });
});

describe('library discovery', () => {
  function libAdapter(files: Record<string, Record<string, string>>): VfsAdapter {
    const adapter = createMockVfsAdapter();
    (adapter.isDirectory as Mock).mockImplementation(async (dir: string) => dir in files);
    (adapter.readDir as Mock).mockImplementation(async (dir: string) => [
      ...Object.keys(files[dir]).map(name => ({ name, type: 'file' })),
      { name: 'nested.js', type: 'dir' },
    ]);
    (adapter.readFile as Mock).mockImplementation(async (path: string) => {
      const slash = path.lastIndexOf('/');
      const code = files[path.slice(0, slash)][path.slice(slash + 1)];
      if (code === 'UNREADABLE') throw new Error('binary');
      return code;
    });
    return adapter;
  }

  it('lists .js files only, sorted with localeCompare', async () => {
    const adapter = libAdapter({ '/lib': { 'b.js': '', 'A.js': '', 'a.js': '', 'notes.md': '' } });
    expect(await listJsLibFiles(adapter, '/lib')).toEqual(['a.js', 'A.js', 'b.js']);
    expect(await listJsLibFiles(adapter, '/share/lib')).toEqual([]);
  });

  it('treats a listing failure as no libraries', async () => {
    const adapter = createMockVfsAdapter();
    (adapter.isDirectory as Mock).mockRejectedValue(new Error('offline'));
    expect(await listJsLibFiles(adapter, '/lib')).toEqual([]);
  });

  it('loads /share/lib before /lib per the options and skips unreadable files', async () => {
    const adapter = libAdapter({
      '/share/lib': { 'shared.js': 'S' },
      '/lib': { 'z.js': 'Z', 'bad.js': 'UNREADABLE', 'a.js': 'A' },
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await loadJsLibs(adapter, { loadShareLib: true, loadLib: true })).toEqual([
        { dir: '/share/lib', name: 'shared.js', code: 'S' },
        { dir: '/lib', name: 'a.js', code: 'A' },
        { dir: '/lib', name: 'z.js', code: 'Z' },
      ]);
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
    expect(await loadJsLibs(adapter, { loadShareLib: false, loadLib: false })).toEqual([]);
    expect(
      (await loadJsLibs(adapter, { loadShareLib: true, loadLib: false })).map(s => s.name)
    ).toEqual(['shared.js']);
  });
});
