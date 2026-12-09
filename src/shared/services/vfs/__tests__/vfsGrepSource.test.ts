/**
 * `vfsService.createGrepSource` and `LocalVfsAdapter.grep`: the tree-snapshot
 * source worker and server-encrypted mode search through. It must give the
 * same `GrepScan` as the generic source over the adapter's public methods,
 * with one tree load per grep and no reads of binary files.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { createVfsService } from '../vfsService';
import { LocalVfsAdapter } from '../localVfsAdapter';
import { createAdapterGrepSource } from '../grep/adapterGrepSource';
import { runGrep } from '../grep/grepEngine';
import type { GrepQuery, GrepScan } from '../grep/grepTypes';
import { Tables } from '../../storage/StorageAdapter';
import type { UnifiedStorage } from '../../storage/unifiedStorage';
import type { EncryptionCore } from '../../encryption/encryptionCore';
import { buildStubVfsDeps } from './_vfsTestHelpers';
import { grepQuery } from '../grep/__tests__/_grepQuery';

const PROJECT = 'proj_grep';

const { stubStorage, stubEncryption, mockStorage } = buildStubVfsDeps();
const vfs = createVfsService(
  stubStorage as unknown as UnifiedStorage,
  stubEncryption as unknown as EncryptionCore
);
const adapter = new LocalVfsAdapter(vfs, PROJECT);

/** PNG magic, then bytes that spell "needle": only a read could find them. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65,
]);

/**
 * Two checkouts under `/repos`: alpha has a `.git` directory with
 * `info/exclude`, beta a `.git` file (a worktree). The root `.gitignore`
 * rules (`*.log`, `build/`) must not reach inside either.
 */
const FIXTURE: Record<string, string | Uint8Array> = {
  '/.gitignore': '*.log\nbuild/\n',
  '/notes.md': 'top needle\n',
  '/app.log': 'needle in a log\n',
  '/build/out.txt': 'needle in build output\n',
  '/memories/todo.md': 'remember the needle\nand more\n',
  '/crlf.txt': 'first\r\nneedle here\r\nlast\r\n',
  '/long.txt': `${'x'.repeat(700)}needle${'y'.repeat(700)}\n`,
  '/img.png': PNG,
  '/repos/alpha/.git/HEAD': 'ref: refs/heads/main\n',
  '/repos/alpha/.git/info/exclude': '*.local\n',
  '/repos/alpha/.gitignore': 'dist/\n',
  '/repos/alpha/src/a.ts': 'const needle = 1;\nexport {};\n',
  '/repos/alpha/dist/a.js': 'var needle;\n',
  '/repos/alpha/debug.log': 'needle outside the root rules\n',
  '/repos/alpha/secret.local': 'needle excluded\n',
  '/repos/beta/.git': 'gitdir: ../../.git/worktrees/beta\n',
  '/repos/beta/.gitignore': '*.tmp\n',
  '/repos/beta/main.py': 'needle = True\n',
  '/repos/beta/scratch.tmp': 'needle scratch\n',
  '/repos/beta/build/keep.txt': 'needle kept\n',
};

const paths = (scan: GrepScan) => scan.files.map(file => file.path);

type StubAdapter = ReturnType<typeof stubStorage.getAdapter>;

/** Calls to one method across every storage adapter handed out while `spy` was on. */
function storageCalls(
  spy: MockInstance<() => StubAdapter>,
  method: 'get' | 'batchGet'
): unknown[][] {
  return spy.mock.results.flatMap<unknown[]>(
    result => (result.value as StubAdapter)[method].mock.calls
  );
}

beforeEach(async () => {
  mockStorage.clear();
  vi.restoreAllMocks();
  stubEncryption.decryptWithDecompression.mockClear();
  for (const [path, content] of Object.entries(FIXTURE)) {
    await adapter.writeFile(path, content);
  }
});

describe('LocalVfsAdapter.grep', () => {
  it('keeps each repo inside its own ignore rules', async () => {
    const scan = await adapter.grep(grepQuery({ mode: 'count' }));
    expect(paths(scan)).toEqual([
      '/crlf.txt',
      '/long.txt',
      '/memories/todo.md',
      '/notes.md',
      '/repos/alpha/debug.log',
      '/repos/alpha/src/a.ts',
      '/repos/beta/build/keep.txt',
      '/repos/beta/main.py',
    ]);
    // Ignored: /app.log, /build, alpha's dist/ and secret.local, beta's scratch.tmp.
    expect(scan.stats).toEqual({
      searched: 11,
      skippedBinary: 1,
      skippedLarge: 0,
      skippedLongLines: 0,
      ignored: 5,
    });
  });

  const parityCases: [string, Partial<GrepQuery>][] = [
    ['files_with_matches from /', {}],
    ['content with context', { mode: 'content', before: 1, after: 1 }],
    ['count', { mode: 'count' }],
    ['.gitignore off', { respectGitignore: false, mode: 'count' }],
    ['a start path inside a repo', { path: '/repos/alpha/src', mode: 'content' }],
    ['a start path at a repo root', { path: '/repos/beta' }],
    ['an explicit ignored file', { path: '/app.log', mode: 'content' }],
    ['globs', { globs: ['*.ts', '*.py'] }],
    ['a type', { type: 'md', mode: 'count' }],
    ['multiline', { pattern: 'first\\nneedle', multiline: true, mode: 'content' }],
    ['ignore case', { pattern: 'NEEDLE', ignoreCase: true, mode: 'count' }],
    ['a page', { mode: 'content', offset: 2, headLimit: 3 }],
  ];

  it.each(parityCases)('matches the generic adapter source: %s', async (_, overrides) => {
    const query = grepQuery(overrides);
    const generic = await runGrep(query, createAdapterGrepSource(adapter));
    expect(await adapter.grep(query)).toEqual(generic);
  });

  it('searches /memories like any other directory', async () => {
    const scan = await adapter.grep(grepQuery({ path: '/memories', mode: 'content' }));
    expect(scan.files).toEqual([
      expect.objectContaining({
        path: '/memories/todo.md',
        lines: [{ n: 1, text: 'remember the needle', match: true }],
      }),
    ]);
  });

  it('never reads a binary file', async () => {
    const pngId = await adapter.getFileId('/img.png');
    const pngRecord = mockStorage.get(Tables.VFS_FILES)!.get(pngId!)!.encryptedData;
    const getAdapter = vi.spyOn(stubStorage, 'getAdapter');

    const scan = await adapter.grep(grepQuery({ respectGitignore: false }));

    expect(scan.stats.skippedBinary).toBe(1);
    const requested = storageCalls(getAdapter, 'batchGet').flatMap(([, ids]) => ids as string[]);
    expect(requested).toContain(await adapter.getFileId('/notes.md'));
    expect(requested).not.toContain(pngId);
    expect(stubEncryption.decryptWithDecompression).not.toHaveBeenCalledWith(pngRecord);
  });

  it('loads the tree once and reads files only through batchGet', async () => {
    const getAdapter = vi.spyOn(stubStorage, 'getAdapter');

    await adapter.grep(grepQuery({ mode: 'content' }));

    const gets = storageCalls(getAdapter, 'get');
    expect(gets.filter(([table]) => table === Tables.VFS_META)).toHaveLength(1);
    expect(gets.filter(([table]) => table === Tables.VFS_FILES)).toHaveLength(0);
  });

  it('skips deleted files and directories', async () => {
    await adapter.writeFile('/gone.txt', 'needle gone\n');
    await adapter.writeFile('/old/x.txt', 'needle old\n');
    await adapter.deleteFile('/gone.txt');
    await adapter.rmdir('/old', true);

    const scan = await adapter.grep(grepQuery({ respectGitignore: false }));
    expect(paths(scan)).not.toContain('/gone.txt');
    expect(paths(scan)).not.toContain('/old/x.txt');
    await expect(adapter.grep(grepQuery({ path: '/gone.txt' }))).rejects.toMatchObject({
      code: 'PATH_NOT_FOUND',
    });
  });

  it('ignores a deleted .gitignore and a deleted .git', async () => {
    await adapter.deleteFile('/.gitignore');
    await adapter.deleteFile('/repos/beta/.gitignore');
    await adapter.deleteFile('/repos/beta/.git');

    const scan = await adapter.grep(grepQuery());
    expect(paths(scan)).toContain('/app.log');
    expect(paths(scan)).toContain('/repos/beta/scratch.tmp');
  });

  it('applies rules from above once a .git is deleted', async () => {
    await adapter.deleteFile('/repos/beta/.git');

    const scan = await adapter.grep(grepQuery());
    // The root `build/` now reaches beta.
    expect(paths(scan)).not.toContain('/repos/beta/build/keep.txt');
    expect(paths(scan)).toContain('/repos/beta/main.py');
  });

  it('skips a file record that fails to decrypt', async () => {
    const id = await adapter.getFileId('/notes.md');
    mockStorage.get(Tables.VFS_FILES)!.get(id!)!.encryptedData = 'garbage';
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const scan = await adapter.grep(grepQuery());

    expect(paths(scan)).not.toContain('/notes.md');
    expect(paths(scan)).toContain('/crlf.txt');
    expect(consoleError).toHaveBeenCalled();
  });
});

describe('LocalVfsAdapter.grep in a namespace', () => {
  const minion = new LocalVfsAdapter(vfs, PROJECT, '/minions/coder');

  beforeEach(async () => {
    await minion.writeFile('/src/a.ts', 'const needle = 1;\n');
    await minion.writeFile('/memories/m.md', 'needle memo\n');
    await minion.writeFile('/.gitignore', 'tmp/\n');
    await minion.writeFile('/tmp/t.txt', 'needle tmp\n');
    await adapter.writeFile('/share/doc.md', 'shared needle\n');
  });

  it('returns paths in the caller path space', async () => {
    const scan = await minion.grep(grepQuery({ mode: 'count' }));
    expect(paths(scan)).toEqual(['/memories/m.md', '/src/a.ts']);
    expect(scan.stats.ignored).toBe(1);

    const unscoped = await adapter.grep(grepQuery({ path: '/minions' }));
    expect(paths(unscoped)).toContain('/minions/coder/src/a.ts');
  });

  it('reaches /share outside the namespace', async () => {
    const scan = await minion.grep(grepQuery({ path: '/share' }));
    expect(paths(scan)).toEqual(['/share/doc.md']);
  });

  it.each<[string, Partial<GrepQuery>]>([
    ['the namespace root', { mode: 'content' }],
    ['a subdirectory', { path: '/src', mode: 'count' }],
    ['/share', { path: '/share' }],
  ])('matches the generic adapter source: %s', async (_, overrides) => {
    const query = grepQuery(overrides);
    const generic = await runGrep(query, createAdapterGrepSource(minion));
    expect(await minion.grep(query)).toEqual(generic);
  });

  it('reports a namespace with no files as a missing path', async () => {
    const empty = new LocalVfsAdapter(vfs, PROJECT, '/minions/nobody');
    await expect(empty.grep(grepQuery())).rejects.toMatchObject({ code: 'PATH_NOT_FOUND' });
  });
});

describe('vfsService.createGrepSource', () => {
  it('works on its snapshot: a record purged afterwards reads as gone', async () => {
    const source = await vfs.createGrepSource(PROJECT);
    await adapter.deleteFile('/notes.md');
    await vfs.purge(PROJECT, '/notes.md');

    expect((await source.list('/')).map(entry => entry.name)).toContain('notes.md');
    expect(await source.readTexts(['/notes.md', '/crlf.txt'])).toEqual([
      null,
      'first\r\nneedle here\r\nlast\r\n',
    ]);
  });

  it('finds no node for a name inherited from Object.prototype', async () => {
    const source = await vfs.createGrepSource(PROJECT);
    expect(await source.stat('/constructor')).toBeNull();
    expect(await source.stat('/repos/toString')).toBeNull();
    await expect(adapter.grep(grepQuery({ path: '/constructor' }))).rejects.toMatchObject({
      code: 'PATH_NOT_FOUND',
    });
  });

  it('reports entries from the tree nodes without reading them', async () => {
    const source = await vfs.createGrepSource(PROJECT);
    const entries = await source.list('/');
    expect(entries.find(entry => entry.name === 'img.png')).toMatchObject({
      type: 'file',
      isBinary: true,
    });
    expect(entries.find(entry => entry.name === 'notes.md')).toMatchObject({
      type: 'file',
      size: 'top needle\n'.length,
      isBinary: undefined,
    });
    expect(entries.find(entry => entry.name === 'repos')).toMatchObject({ type: 'dir', size: 0 });
    expect(await source.stat('/')).toEqual({ type: 'dir', mtime: 0, size: 0 });
    expect(await source.stat('/missing')).toBeNull();
    expect(await source.list('/notes.md')).toEqual([]);
  });

  it('reads .gitignore and .git/info/exclude and spots repo roots', async () => {
    const source = await vfs.createGrepSource(PROJECT);
    expect(await source.readIgnoreInfo('/repos/alpha')).toEqual({
      gitignore: 'dist/\n',
      isRepoRoot: true,
      infoExclude: '*.local\n',
    });
    expect(await source.readIgnoreInfo('/repos/beta')).toEqual({
      gitignore: '*.tmp\n',
      isRepoRoot: true,
      infoExclude: null,
    });
    expect(await source.readIgnoreInfo('/repos')).toEqual({
      gitignore: null,
      isRepoRoot: false,
      infoExclude: null,
    });
    expect(await source.readIgnoreInfo('/missing')).toEqual({
      gitignore: null,
      isRepoRoot: false,
      infoExclude: null,
    });
  });
});
