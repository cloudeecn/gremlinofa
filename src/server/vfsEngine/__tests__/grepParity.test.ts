// @vitest-environment node
/**
 * One fixture tree, three grep sources: the worker's tree snapshot
 * (`vfsService`, also server-encrypted mode), files on disk (server
 * filesystem mode and the VFS server) and the generic adapter source (the
 * remote adapter's fallback, here over a mock adapter that lists like the VFS
 * server). The same query must give the same `GrepScan` from each.
 *
 * The one documented difference: worker mode lists dotfiles, so it also
 * searches the `.gitignore` files, which disk and remote mode hide. Patterns
 * below don't match those files; `stats.searched` differs by how many of them
 * the walk reached, given per case.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VfsContext } from '../fsEngine.js';
import { createDiskGrepSource } from '../grepSource.js';
import { createVfsService, VfsError } from '../../../shared/services/vfs/vfsService';
import type { DirEntry, ReadFileResult, VfsStat } from '../../../shared/services/vfs/vfsService';
import { LocalVfsAdapter } from '../../../shared/services/vfs/localVfsAdapter';
import { createAdapterGrepSource } from '../../../shared/services/vfs/grep/adapterGrepSource';
import {
  GREP_DEADLINE_MS,
  GREP_MAX_CALL_STEPS,
  GREP_MAX_FILES,
  GREP_MAX_OUTPUT_CHARS,
  runGrep,
} from '../../../shared/services/vfs/grep/grepEngine';
import type { GrepLimits } from '../../../shared/services/vfs/grep/grepEngine';
import type { GrepQuery, GrepScan } from '../../../shared/services/vfs/grep/grepTypes';
import type { VfsAdapter } from '../../../shared/services/vfs/vfsAdapter';
import type { UnifiedStorage } from '../../../shared/services/storage/unifiedStorage';
import type { EncryptionCore } from '../../../shared/services/encryption/encryptionCore';
import {
  buildStubVfsDeps,
  createMockVfsAdapter,
} from '../../../shared/services/vfs/__tests__/_vfsTestHelpers';
import { grepQuery } from '../../../shared/services/vfs/grep/__tests__/_grepQuery';

/** PNG magic, then bytes that spell "needle": only a read could find them. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65,
]);

/** `length` bytes that are not UTF-8, so every mode sees a binary file. */
function binaryOf(length: number): Uint8Array {
  const bytes = new Uint8Array(length).fill(0x61);
  bytes.set(PNG);
  return bytes;
}

/**
 * Two sibling checkouts under `/repos`, each with its own `.gitignore`;
 * alpha has a `.git` directory with `info/exclude`, beta a `.git` file. The
 * root rules (`*.log`, `build/`) reach neither, nor a minion namespace
 * searched from its own root. A minion searching `/share` gets the project
 * root's rules, not its namespace root's.
 */
const FIXTURE: [string, string | Uint8Array][] = [
  ['/.gitignore', '*.log\nbuild/\n'],
  ['/notes.md', 'top needle\nnext line\n'],
  ['/app.log', 'needle in a log\n'],
  ['/build/out.txt', 'needle in build output\n'],
  ['/memories/todo.md', 'remember the needle\nand more\n'],
  ['/crlf.txt', 'first\r\nneedle here\r\nlast\r\n'],
  ['/long.txt', `${'x'.repeat(700)}needle${'y'.repeat(700)}\n`],
  ['/img.png', PNG],
  ['/repos/alpha/.git/HEAD', 'ref: refs/heads/main\n'],
  ['/repos/alpha/.git/info/exclude', '*.local\n'],
  ['/repos/alpha/.gitignore', 'dist/\n'],
  ['/repos/alpha/src/a.ts', 'import x from "y";\nconst needle = 1;\nexport {};\n'],
  ['/repos/alpha/dist/a.js', 'var needle;\n'],
  ['/repos/alpha/debug.log', 'needle outside the root rules\n'],
  ['/repos/alpha/secret.local', 'needle excluded\n'],
  ['/repos/beta/.git', 'gitdir: ../../.git/worktrees/beta\n'],
  ['/repos/beta/.gitignore', '*.tmp\n'],
  ['/repos/beta/main.py', 'needle = True\nprint(needle)\n'],
  ['/repos/beta/scratch.tmp', 'needle scratch\n'],
  ['/repos/beta/build/keep.txt', 'needle kept\n'],
  ['/minions/coder/src/b.ts', 'let needle = 2;\n'],
  ['/minions/coder/build/x.txt', 'needle in a minion build dir\n'],
  // Would hide the shared doc if a minion search of /share took rules from the minion's root.
  ['/minions/writer/.gitignore', 'doc.md\n'],
  ['/share/doc.md', 'needle in a shared doc\n'],
  // Searched with a 100-byte limit below: worker mode stores binaries as base64 and sizes texts in UTF-16 units.
  ['/sizes/blob.bin', binaryOf(120)],
  ['/sizes/small.bin', binaryOf(90)],
  ['/sizes/cjk.txt', `${'漢'.repeat(40)} needle\n`],
  ['/sizes/ok.txt', 'needle\n'],
];

/** Whole seconds, distinct per file, so disk keeps them exactly and newest-first order is compared too. */
const mtimeOf = (index: number) => 1_700_000_000_000 + index * 1000;

const NAMESPACE = '/minions/coder';

function parentOf(p: string): string {
  const cut = p.lastIndexOf('/');
  return cut <= 0 ? '/' : p.slice(0, cut);
}

/**
 * Lists like the VFS server's `/ls` (no dotfiles) and reads like
 * `RemoteVfsAdapter`, which reports `isBinary: false` from `stat`.
 */
function createRemoteLikeAdapter(): VfsAdapter {
  const files = new Map<string, { content: string | Uint8Array; mtime: number }>();
  const dirs = new Set<string>(['/']);
  FIXTURE.forEach(([p, content], index) => {
    files.set(p, { content, mtime: mtimeOf(index) });
    for (let dir = parentOf(p); !dirs.has(dir); dir = parentOf(dir)) dirs.add(dir);
  });
  const missing = (p: string) => new VfsError(`Path not found: ${p}`, 'PATH_NOT_FOUND');
  const sizeOf = (content: string | Uint8Array) =>
    typeof content === 'string' ? content.length : content.byteLength;

  const adapter = createMockVfsAdapter();
  vi.mocked(adapter.stat).mockImplementation(async (p): Promise<VfsStat> => {
    const file = files.get(p);
    if (!file && !dirs.has(p)) throw missing(p);
    return {
      isFile: !!file,
      isDirectory: !file,
      size: file ? sizeOf(file.content) : 0,
      createdAt: file?.mtime ?? 0,
      updatedAt: file?.mtime ?? 0,
      isBinary: false,
      mime: '',
    };
  });
  vi.mocked(adapter.readDir).mockImplementation(async (dir): Promise<DirEntry[]> => {
    if (!dirs.has(dir)) throw missing(dir);
    const entries: DirEntry[] = [];
    const childName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
    for (const [p, file] of files) {
      if (parentOf(p) !== dir || childName(p).startsWith('.')) continue;
      const size = sizeOf(file.content);
      entries.push({
        name: childName(p),
        type: 'file',
        deleted: false,
        createdAt: 0,
        updatedAt: file.mtime,
        size,
      });
    }
    for (const sub of dirs) {
      if (sub === '/' || parentOf(sub) !== dir || childName(sub).startsWith('.')) continue;
      entries.push({
        name: childName(sub),
        type: 'dir',
        deleted: false,
        createdAt: 0,
        updatedAt: 0,
      });
    }
    return entries;
  });
  vi.mocked(adapter.exists).mockImplementation(async p => files.has(p) || dirs.has(p));
  vi.mocked(adapter.readFile).mockImplementation(async p => {
    const file = files.get(p);
    if (typeof file?.content !== 'string') throw missing(p);
    return file.content;
  });
  vi.mocked(adapter.readFileWithMeta).mockImplementation(async (p): Promise<ReadFileResult> => {
    const file = files.get(p);
    if (!file) throw missing(p);
    return typeof file.content === 'string'
      ? { content: file.content, isBinary: false, mime: 'text/plain' }
      : { content: '', isBinary: true, mime: 'image/png' };
  });
  return adapter;
}

let tmpDir: string;
let diskCtx: VfsContext;
const { stubStorage, stubEncryption } = buildStubVfsDeps();
const vfs = createVfsService(
  stubStorage as unknown as UnifiedStorage,
  stubEncryption as unknown as EncryptionCore
);
const worker = new LocalVfsAdapter(vfs, 'proj_parity');
const remoteLike = createRemoteLikeAdapter();

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-parity-'));
  const projectRoot = path.join(tmpDir, 'proj');
  const now = vi.spyOn(Date, 'now');
  for (const [index, [p, content]] of FIXTURE.entries()) {
    const abs = path.join(projectRoot, p);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    const seconds = mtimeOf(index) / 1000;
    fs.utimesSync(abs, seconds, seconds);

    now.mockReturnValue(mtimeOf(index));
    await worker.writeFile(p, content);
  }
  now.mockRestore();
  const real = fs.realpathSync(projectRoot);
  diskCtx = { projectRoot: real, allowedRoots: [real], followSymlinks: false };
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** The scan without `stats.searched`, the one field dotfiles change. */
function withoutSearched(scan: GrepScan) {
  const { searched: _, ...stats } = scan.stats;
  return { ...scan, stats };
}

describe('grep parity across VFS modes', () => {
  // [label, query, .gitignore files worker mode also searched]
  const cases: [string, Partial<GrepQuery>, number][] = [
    ['files_with_matches from /', {}, 4],
    ['content with context', { mode: 'content', before: 1, after: 1 }, 4],
    ['content without context', { mode: 'content' }, 4],
    ['count', { mode: 'count' }, 4],
    ['.gitignore off', { respectGitignore: false, mode: 'count' }, 4],
    ['a start path inside a repo', { path: '/repos/alpha/src', mode: 'content' }, 0],
    ['a start path at a repo root', { path: '/repos/beta', mode: 'count' }, 1],
    ['an explicit ignored file', { path: '/app.log', mode: 'content' }, 0],
    ['an explicit binary file', { path: '/img.png' }, 0],
    ['/memories', { path: '/memories', mode: 'content' }, 0],
    ['globs', { globs: ['*.ts', '*.py'] }, 0],
    ['an excluding glob', { globs: ['!repos'], mode: 'count' }, 2],
    ['a type', { type: 'md', mode: 'count' }, 0],
    ['multiline', { pattern: 'first\\nneedle', multiline: true, mode: 'content' }, 4],
    ['ignore case', { pattern: 'NEEDLE', ignoreCase: true, mode: 'count' }, 4],
    ['a content page', { mode: 'content', offset: 2, headLimit: 3 }, 3],
    ['a files page', { offset: 1, headLimit: 2 }, 4],
    ['no match', { pattern: 'absent' }, 4],
  ];

  it.each(cases)('%s', async (_, overrides, dotfilesSearched) => {
    const query = grepQuery(overrides);
    const disk = await runGrep(query, createDiskGrepSource(diskCtx, '/'));
    const remote = await runGrep(query, createAdapterGrepSource(remoteLike));
    const local = await worker.grep(query);

    expect(remote).toEqual(disk);
    expect(withoutSearched(local)).toEqual(withoutSearched(disk));
    expect(local.stats.searched - disk.stats.searched).toBe(dotfilesSearched);
  });

  it('the fixture hits repo boundaries, a binary file and ignored paths', async () => {
    const scan = await runGrep(grepQuery({ mode: 'count' }), createDiskGrepSource(diskCtx, '/'));
    expect(scan.files.map(file => file.path)).toEqual([
      '/crlf.txt',
      '/long.txt',
      '/memories/todo.md',
      '/minions/coder/src/b.ts',
      '/notes.md',
      '/repos/alpha/debug.log',
      '/repos/alpha/src/a.ts',
      '/repos/beta/build/keep.txt',
      '/repos/beta/main.py',
      '/share/doc.md',
      '/sizes/cjk.txt',
      '/sizes/ok.txt',
    ]);
    // /app.log, /build, /minions/coder/build, alpha's dist/ and secret.local, beta's scratch.tmp.
    expect(scan.stats).toEqual({
      searched: 12,
      skippedBinary: 3,
      skippedLarge: 0,
      skippedLongLines: 0,
      ignored: 6,
    });
  });

  it.each<[string, Partial<GrepQuery>]>([
    ['from its root', { mode: 'content' }],
    ['a subdirectory', { path: '/src', mode: 'count' }],
  ])('scopes a minion namespace the same way: %s', async (_, overrides) => {
    const query = grepQuery(overrides);
    const disk = await runGrep(query, createDiskGrepSource(diskCtx, NAMESPACE));
    const minion = new LocalVfsAdapter(vfs, 'proj_parity', NAMESPACE);
    expect(await minion.grep(query)).toEqual(disk);
    // The project's `build/` rule sits above the namespace root.
    if (!overrides.path) expect(disk.files.map(file => file.path)).toContain('/build/x.txt');
  });

  it('applies the size limit to UTF-8 bytes, before telling binary files apart', async () => {
    const query = grepQuery({ path: '/sizes', mode: 'count' });
    const limits: GrepLimits = {
      maxFiles: GREP_MAX_FILES,
      maxFileSize: 100,
      deadlineMs: GREP_DEADLINE_MS,
      maxOutputChars: GREP_MAX_OUTPUT_CHARS,
      maxCallSteps: GREP_MAX_CALL_STEPS,
    };
    const disk = await runGrep(query, createDiskGrepSource(diskCtx, '/'), undefined, limits);
    const remote = await runGrep(query, createAdapterGrepSource(remoteLike), undefined, limits);
    const local = await runGrep(
      query,
      await vfs.createGrepSource('proj_parity'),
      undefined,
      limits
    );

    expect(remote).toEqual(disk);
    expect(local).toEqual(disk);
    expect(disk.files.map(file => file.path)).toEqual(['/sizes/ok.txt']);
    // blob.bin (120 bytes) and cjk.txt (128 bytes in 48 chars) are too large; small.bin is binary.
    expect(disk.stats).toMatchObject({ searched: 1, skippedBinary: 1, skippedLarge: 2 });
  });

  it('roots a minion search of /share at the project root, as the VFS server does', async () => {
    const query = grepQuery({ path: '/share', mode: 'count' });
    // RemoteVfsAdapter sends root `/` for a /share path.
    const disk = await runGrep(query, createDiskGrepSource(diskCtx, '/'));
    const writer = new LocalVfsAdapter(vfs, 'proj_parity', '/minions/writer');
    expect(await writer.grep(query)).toEqual(disk);
    expect(disk.files.map(file => file.path)).toEqual(['/share/doc.md']);
  });

  it('searches dotfiles in worker mode only', async () => {
    const query = grepQuery({ pattern: '^\\*\\.', mode: 'count' });
    const local = await worker.grep(query);
    expect(local.files.map(file => file.path)).toEqual(['/.gitignore', '/repos/beta/.gitignore']);
    expect((await runGrep(query, createDiskGrepSource(diskCtx, '/'))).files).toEqual([]);
    expect((await runGrep(query, createAdapterGrepSource(remoteLike))).files).toEqual([]);
  });
});
