import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RemoteVfsAdapter } from '../RemoteVfsAdapter';
import { VfsError } from '../vfsService';
import type { GrepScan } from '../grep/grepTypes';
import { grepQuery } from '../grep/__tests__/_grepQuery';

// The VFS server's /rename route always clobbers; the overwrite guard is
// client-side, so pin it here against a mocked fetch.
describe('RemoteVfsAdapter.rename', () => {
  const originalFetch = globalThis.fetch;
  let calls: Array<{ url: string; method: string }>;
  let existingPaths: Set<string>;

  beforeEach(() => {
    calls = [];
    existingPaths = new Set();
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url: url.pathname, method: init?.method ?? 'GET' });
      if (url.pathname.endsWith('/api/exists')) {
        const exists = existingPaths.has(url.searchParams.get('path') ?? '');
        return new Response(JSON.stringify({ exists }), { status: 200 });
      }
      if (url.pathname.endsWith('/api/rename')) {
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function makeAdapter(): RemoteVfsAdapter {
    return new RemoteVfsAdapter({
      baseUrl: 'http://vfs.test',
      userId: 'u',
      password: 'p',
      projectId: 'proj',
    });
  }

  it('rejects with DESTINATION_EXISTS and never calls /rename when target exists', async () => {
    existingPaths.add('/b.txt');
    const adapter = makeAdapter();

    await expect(adapter.rename('/a.txt', '/b.txt')).rejects.toMatchObject({
      name: 'VfsError',
      code: 'DESTINATION_EXISTS',
    } satisfies Partial<VfsError>);
    expect(calls.some(c => c.url.endsWith('/api/rename'))).toBe(false);
  });

  it('renames when target exists and overwrite is set', async () => {
    existingPaths.add('/b.txt');
    const adapter = makeAdapter();

    await adapter.rename('/a.txt', '/b.txt', true);

    const renameCall = calls.find(c => c.url.endsWith('/api/rename'));
    expect(renameCall?.method).toBe('POST');
    expect(calls.some(c => c.url.endsWith('/api/exists'))).toBe(false);
  });

  it('renames when target does not exist', async () => {
    const adapter = makeAdapter();

    await adapter.rename('/a.txt', '/b.txt');

    expect(calls.map(c => c.url)).toEqual(['/api/exists', '/api/rename']);
  });
});

describe('RemoteVfsAdapter batch delete + mkdir', () => {
  const originalFetch = globalThis.fetch;
  let calls: Array<{ url: string; method: string; query: URLSearchParams; body?: unknown }>;
  let respond: (url: URL, init?: RequestInit) => Response;

  beforeEach(() => {
    calls = [];
    respond = () => new Response(null, { status: 404 });
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({
        url: url.pathname,
        method: init?.method ?? 'GET',
        query: url.searchParams,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return respond(url, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function makeAdapter(namespace?: string): RemoteVfsAdapter {
    return new RemoteVfsAdapter({
      baseUrl: 'http://vfs.test',
      userId: 'u',
      password: 'p',
      projectId: 'proj',
      namespace,
    });
  }

  it('sends one /rm-many and maps results back to the caller paths', async () => {
    respond = () =>
      Response.json({
        results: [
          { path: '/minions/coder/a.txt' },
          {
            path: '/minions/coder/b',
            error: { code: 'NOT_A_FILE', message: 'Is a directory: /minions/coder/b' },
          },
        ],
      });

    const results = await makeAdapter('minions/coder').deletePaths(
      ['/a.txt', '/share/x', '/b'],
      false
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: '/api/rm-many',
      method: 'POST',
      body: { paths: ['/minions/coder/a.txt', '/minions/coder/b'], recursive: false },
    });
    expect(results).toEqual([
      { path: '/a.txt' },
      { path: '/share/x', error: expect.objectContaining({ code: 'READONLY' }) },
      { path: '/b', error: { code: 'NOT_A_FILE', message: 'Is a directory: /minions/coder/b' } },
    ]);
  });

  it('falls back to per-path calls on a server without /rm-many', async () => {
    respond = url => {
      const p = url.searchParams.get('path');
      if (url.pathname === '/api/stat') {
        if (p === '/dir') return Response.json({ type: 'dir', size: 0, mtime: 0 });
        if (p === '/a.txt') return Response.json({ type: 'file', size: 1, mtime: 0 });
        return new Response(null, { status: 404 });
      }
      if (url.pathname === '/api/rm' || url.pathname === '/api/rmdir') {
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    };

    const results = await makeAdapter().deletePaths(['/dir', '/dir/x', '/a.txt', '/nope'], true);

    expect(results.map(r => r.error?.code)).toEqual([
      undefined,
      undefined,
      undefined,
      'PATH_NOT_FOUND',
    ]);
    expect(calls.filter(c => c.method === 'DELETE').map(c => c.url)).toEqual([
      '/api/rmdir',
      '/api/rm',
    ]);
  });

  it('deletePath throws the per-path error', async () => {
    respond = () =>
      Response.json({
        results: [{ path: '/nope', error: { code: 'PATH_NOT_FOUND', message: 'nope' } }],
      });
    await expect(makeAdapter().deletePath('/nope')).rejects.toMatchObject({
      code: 'PATH_NOT_FOUND',
    });
  });

  it('refuses to delete the root but still clears the project via clearVfs', async () => {
    respond = () => new Response(null, { status: 204 });
    const adapter = makeAdapter();

    await expect(adapter.rmdir('/', true)).rejects.toMatchObject({ code: 'INVALID_PATH' });
    const [rootResult] = await adapter.deletePaths(['/'], true);
    expect(rootResult.error?.code).toBe('INVALID_PATH');
    expect(calls).toHaveLength(0);

    await adapter.clearVfs();
    expect(calls).toEqual([expect.objectContaining({ url: '/api/rmdir', method: 'DELETE' })]);
    expect(calls[0].query.get('path')).toBe('/');
  });

  it('passes recursive to /mkdir and maps the 409 code', async () => {
    respond = url =>
      url.searchParams.get('recursive') === 'true'
        ? new Response(null, { status: 204 })
        : Response.json({ error: 'Directory already exists', code: 'DIR_EXISTS' }, { status: 409 });
    const adapter = makeAdapter();

    await expect(adapter.mkdir('/d', { recursive: true })).resolves.toBeUndefined();
    await expect(adapter.mkdir('/d')).rejects.toMatchObject({ code: 'DIR_EXISTS' });
  });
});

describe('RemoteVfsAdapter versions', () => {
  const originalFetch = globalThis.fetch;
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
  let stored: Map<string, Uint8Array<ArrayBuffer>>;
  let entries: Map<string, 'file' | 'dir'>;

  beforeEach(() => {
    stored = new Map();
    entries = new Map();
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const path = url.searchParams.get('path') ?? '';
      if (url.pathname.endsWith('/api/version')) {
        const bytes = stored.get(`${path}@${url.searchParams.get('v')}`);
        return bytes ? new Response(bytes, { status: 200 }) : new Response(null, { status: 404 });
      }
      if (url.pathname.endsWith('/api/versions')) {
        return new Response(
          JSON.stringify({ versions: [{ version: 1, createdAt: 1000, size: 10 }] }),
          { status: 200 }
        );
      }
      if (url.pathname.endsWith('/api/exists')) {
        return new Response(JSON.stringify({ exists: entries.has(path) }), { status: 200 });
      }
      if (url.pathname.endsWith('/api/stat')) {
        const type = entries.get(path);
        return type
          ? new Response(JSON.stringify({ type, size: 0, mtime: 0 }), { status: 200 })
          : new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const adapter = () =>
    new RemoteVfsAdapter({
      baseUrl: 'http://vfs.test',
      userId: 'u',
      password: 'p',
      projectId: 'proj',
    });

  it('keeps version sizes from the server', async () => {
    expect(await adapter().listVersions('/f.txt')).toEqual([
      { version: 1, createdAt: 1000, size: 10 },
    ]);
  });

  it('types text and binary versions by their bytes', async () => {
    entries.set('/f', 'file');
    stored.set('/f@1', new TextEncoder().encode('hello'));
    stored.set('/f@2', png);

    expect(await adapter().readVersion('/f', 1)).toEqual({
      content: 'hello',
      isBinary: false,
      mime: 'text/plain',
    });
    const v2 = await adapter().readVersion('/f', 2);
    expect(v2?.isBinary).toBe(true);
    expect(v2?.mime).toBe('image/png');
  });

  it('tells a missing version from a missing path or a directory', async () => {
    entries.set('/f', 'file');
    entries.set('/dir', 'dir');

    expect(await adapter().readVersion('/f', 9)).toBeNull();
    await expect(adapter().readVersion('/nope', 1)).rejects.toMatchObject({
      code: 'PATH_NOT_FOUND',
    });
    await expect(adapter().readVersion('/dir', 1)).rejects.toMatchObject({ code: 'NOT_A_FILE' });
  });
});

describe('RemoteVfsAdapter.grep', () => {
  const originalFetch = globalThis.fetch;
  let calls: Array<{ url: string; body?: unknown; signal?: AbortSignal | null }>;
  let respond: (url: URL) => Response;

  const serverScan: GrepScan = {
    files: [{ path: '/src/a.ts', mtime: 5, count: 1 }],
    matchedFiles: 1,
    matchCount: 1,
    more: false,
    stats: { searched: 3, skippedBinary: 0, skippedLarge: 0, skippedLongLines: 0, ignored: 1 },
  };

  beforeEach(() => {
    calls = [];
    respond = () => Response.json(serverScan);
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      const url = new URL(String(input));
      calls.push({
        url: url.pathname,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        signal: init?.signal,
      });
      return respond(url);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function makeAdapter(namespace?: string): RemoteVfsAdapter {
    return new RemoteVfsAdapter({
      baseUrl: 'http://vfs.test',
      userId: 'u',
      password: 'p',
      projectId: 'proj',
      namespace,
    });
  }

  it('sends the query in one request and returns the server scan', async () => {
    const query = grepQuery({ path: '/src', mode: 'count' });
    const signal = new AbortController().signal;

    expect(await makeAdapter().grep(query, signal)).toEqual(serverScan);
    expect(calls).toEqual([{ url: '/api/grep', body: { query, root: '/' }, signal }]);
  });

  it.each([
    ['the namespace directory for a namespaced path', '/src', '/minions/coder'],
    ['the namespace directory for /', '/', '/minions/coder'],
    ['/ for /share', '/share/docs', '/'],
    ['/ for /sharerw', '/sharerw', '/'],
  ])('roots the scan at %s', async (_, path, root) => {
    const query = grepQuery({ path });
    await makeAdapter('minions/coder').grep(query);
    // The query keeps the caller's path; the server maps it under root.
    expect(calls[0].body).toEqual({ query, root });
  });

  it('falls back to /ls and /read on a server without /grep', async () => {
    const tree: Record<string, string> = {
      '/minions/coder/a.txt': 'needle\n',
      '/minions/coder/.gitignore': 'skip/\n',
      '/minions/coder/skip/b.txt': 'needle\n',
    };
    respond = url => {
      const p = url.searchParams.get('path') ?? '';
      switch (url.pathname) {
        case '/api/stat':
          if (p in tree) return Response.json({ type: 'file', size: tree[p].length, mtime: 1 });
          if (p === '/minions/coder' || p === '/minions/coder/skip') {
            return Response.json({ type: 'dir', size: 0, mtime: 1 });
          }
          return new Response(null, { status: 404 });
        case '/api/ls': {
          const entries =
            p === '/minions/coder'
              ? [
                  { name: 'a.txt', type: 'file', size: 7, mtime: 1 },
                  { name: 'skip', type: 'dir', size: 0, mtime: 1 },
                ]
              : [];
          return Response.json({ entries });
        }
        case '/api/read':
          return p in tree ? new Response(tree[p]) : new Response(null, { status: 404 });
        case '/api/exists':
          return Response.json({ exists: false });
        default:
          return new Response('Cannot POST /api/grep', { status: 404 });
      }
    };

    const scan = await makeAdapter('minions/coder').grep(grepQuery({ mode: 'count' }));

    expect(scan.files.map(file => file.path)).toEqual(['/a.txt']);
    expect(scan.stats).toMatchObject({ searched: 1, ignored: 1 });
    expect(calls[0].url).toBe('/api/grep');
    expect(calls.map(call => call.url)).toContain('/api/ls');
  });

  it('takes /share rules from the project root in the fallback too', async () => {
    const tree: Record<string, string> = {
      '/.gitignore': '*.txt\n',
      '/minions/coder/.gitignore': '*.md\n',
      '/share/doc.md': 'needle\n',
      '/share/note.txt': 'needle\n',
    };
    respond = url => {
      const p = url.searchParams.get('path') ?? '';
      switch (url.pathname) {
        case '/api/stat':
          return p === '/share'
            ? Response.json({ type: 'dir', size: 0, mtime: 1 })
            : new Response(null, { status: 404 });
        case '/api/ls':
          return Response.json({
            entries:
              p === '/share'
                ? [
                    { name: 'doc.md', type: 'file', size: 7, mtime: 1 },
                    { name: 'note.txt', type: 'file', size: 7, mtime: 1 },
                  ]
                : [],
          });
        case '/api/read':
          return p in tree ? new Response(tree[p]) : new Response(null, { status: 404 });
        case '/api/exists':
          return Response.json({ exists: false });
        default:
          return new Response('Cannot POST /api/grep', { status: 404 });
      }
    };

    const scan = await makeAdapter('minions/coder').grep(grepQuery({ path: '/share' }));

    expect(scan.files.map(file => file.path)).toEqual(['/share/doc.md']);
    expect(scan.stats.ignored).toBe(1);
  });

  it('throws the server error, telling a missing path from a missing route', async () => {
    respond = () =>
      Response.json({ error: 'Path not found: /nope', code: 'PATH_NOT_FOUND' }, { status: 404 });
    await expect(makeAdapter().grep(grepQuery({ path: '/nope' }))).rejects.toMatchObject({
      name: 'VfsError',
      code: 'PATH_NOT_FOUND',
      message: 'Path not found: /nope',
    } satisfies Partial<VfsError>);
    expect(calls).toHaveLength(1);

    respond = () => Response.json({ error: 'Invalid regex: missing )' }, { status: 400 });
    await expect(makeAdapter().grep(grepQuery({ pattern: '(' }))).rejects.toMatchObject({
      code: 'INVALID_QUERY',
      message: 'Invalid regex: missing )',
    });

    respond = () => new Response(null, { status: 500 });
    await expect(makeAdapter().grep(grepQuery())).rejects.toMatchObject({
      code: 'INVALID_PATH',
      message: 'grep failed: 500',
    });
  });

  it('ends an aborted search with stats.stopped instead of throwing', async () => {
    const controller = new AbortController();
    controller.abort();

    const scan = await makeAdapter().grep(grepQuery(), controller.signal);

    expect(scan).toMatchObject({ files: [], more: false, stats: { stopped: 'aborted' } });
    expect(calls).toHaveLength(0);
  });

  it('rethrows a network failure', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await expect(makeAdapter().grep(grepQuery())).rejects.toThrow('fetch failed');
  });
});
