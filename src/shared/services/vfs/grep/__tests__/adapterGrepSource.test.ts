import { describe, expect, it, vi } from 'vitest';
import { createMockVfsAdapter } from '../../__tests__/_vfsTestHelpers';
import { VfsError } from '../../vfsService';
import type { DirEntry, VfsStat } from '../../vfsService';
import { createAdapterGrepSource } from '../adapterGrepSource';
import { runGrep } from '../grepEngine';

const notFound = (path: string) => new VfsError(`Path not found: ${path}`, 'PATH_NOT_FOUND');

function fileStat(overrides: Partial<VfsStat> = {}): VfsStat {
  return {
    isFile: true,
    isDirectory: false,
    size: 10,
    createdAt: 1,
    updatedAt: 2,
    isBinary: false,
    mime: 'text/plain',
    ...overrides,
  };
}

function dirEntry(name: string, overrides: Partial<DirEntry> = {}): DirEntry {
  return { name, type: 'file', deleted: false, createdAt: 1, updatedAt: 5, size: 3, ...overrides };
}

describe('createAdapterGrepSource', () => {
  it('maps stat and turns VfsErrors into null', async () => {
    const adapter = createMockVfsAdapter();
    vi.mocked(adapter.stat).mockImplementation(async path => {
      if (path === '/a.txt') return fileStat();
      if (path === '/img.png') return fileStat({ isBinary: true });
      if (path === '/dir') return fileStat({ isFile: false, isDirectory: true, size: 0 });
      throw notFound(path);
    });
    const source = createAdapterGrepSource(adapter);
    expect(await source.stat('/a.txt')).toEqual({
      type: 'file',
      mtime: 2,
      size: 10,
      isBinary: undefined,
    });
    expect(await source.stat('/img.png')).toMatchObject({ isBinary: true });
    expect(await source.stat('/dir')).toMatchObject({ type: 'dir' });
    expect(await source.stat('/missing')).toBeNull();
  });

  it('rethrows errors that are not VfsErrors', async () => {
    const adapter = createMockVfsAdapter();
    vi.mocked(adapter.stat).mockRejectedValue(new TypeError('fetch failed'));
    await expect(createAdapterGrepSource(adapter).stat('/a')).rejects.toThrow('fetch failed');
  });

  it('lists live entries only', async () => {
    const adapter = createMockVfsAdapter();
    vi.mocked(adapter.readDir).mockResolvedValue([
      dirEntry('a.txt'),
      dirEntry('gone.txt', { deleted: true }),
      dirEntry('src', { type: 'dir', size: undefined }),
    ]);
    expect(await createAdapterGrepSource(adapter).list('/')).toEqual([
      { name: 'a.txt', type: 'file', mtime: 5, size: 3 },
      { name: 'src', type: 'dir', mtime: 5, size: 0 },
    ]);
  });

  it('reads .gitignore and info/exclude and spots a repo root', async () => {
    const adapter = createMockVfsAdapter();
    const files: Record<string, string> = {
      '/repo/.gitignore': 'dist/\n',
      '/repo/.git/info/exclude': '*.local\n',
    };
    vi.mocked(adapter.readFile).mockImplementation(async path => {
      if (path in files) return files[path];
      throw notFound(path);
    });
    vi.mocked(adapter.exists).mockImplementation(async path => path === '/repo/.git');
    const source = createAdapterGrepSource(adapter);
    expect(await source.readIgnoreInfo('/repo')).toEqual({
      gitignore: 'dist/\n',
      isRepoRoot: true,
      infoExclude: '*.local\n',
    });
    expect(await source.readIgnoreInfo('/')).toEqual({
      gitignore: null,
      isRepoRoot: false,
      infoExclude: null,
    });
    expect(adapter.readFile).not.toHaveBeenCalledWith('/.git/info/exclude');
  });

  it('treats a failing exists as no repo', async () => {
    const adapter = createMockVfsAdapter();
    vi.mocked(adapter.readFile).mockRejectedValue(notFound('/x'));
    vi.mocked(adapter.exists).mockRejectedValue(new VfsError('denied', 'IO_ERROR'));
    expect(await createAdapterGrepSource(adapter).readIgnoreInfo('/x')).toMatchObject({
      isRepoRoot: false,
    });
  });

  it('reads texts, null for binary or missing files', async () => {
    const adapter = createMockVfsAdapter();
    vi.mocked(adapter.readFileWithMeta).mockImplementation(async path => {
      if (path === '/a.txt') return { content: 'hello', isBinary: false, mime: 'text/plain' };
      if (path === '/b.png') return { content: 'iVBO', isBinary: true, mime: 'image/png' };
      throw notFound(path);
    });
    expect(await createAdapterGrepSource(adapter).readTexts(['/a.txt', '/b.png', '/c'])).toEqual([
      'hello',
      null,
      null,
    ]);
  });

  it('drives runGrep end to end', async () => {
    const adapter = createMockVfsAdapter();
    vi.mocked(adapter.stat).mockResolvedValue(fileStat({ isFile: false, isDirectory: true }));
    vi.mocked(adapter.readDir).mockResolvedValue([dirEntry('a.txt'), dirEntry('b.log')]);
    vi.mocked(adapter.readFile).mockImplementation(async path => {
      if (path === '/.gitignore') return '*.log\n';
      throw notFound(path);
    });
    vi.mocked(adapter.exists).mockResolvedValue(false);
    vi.mocked(adapter.readFileWithMeta).mockResolvedValue({
      content: 'a needle',
      isBinary: false,
      mime: 'text/plain',
    });
    const scan = await runGrep(
      {
        pattern: 'needle',
        ignoreCase: false,
        multiline: false,
        path: '/',
        globs: [],
        type: null,
        mode: 'content',
        before: 0,
        after: 0,
        offset: 0,
        headLimit: 250,
        respectGitignore: true,
      },
      createAdapterGrepSource(adapter)
    );
    expect(scan.files).toEqual([
      { path: '/a.txt', mtime: 5, count: 1, lines: [{ n: 1, text: 'a needle', match: true }] },
    ]);
    expect(scan.stats.ignored).toBe(1);
  });
});
