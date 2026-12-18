import { describe, it, expect, beforeEach, type Mock } from 'vitest';
import { createFsOps, FS_OP_NAMES, isFsOpName, type FsOpName, type FsOps } from '../fsOps';
import { JsVMContext } from '../JsVMContext';
import type { VfsAdapter } from '../../../vfs/vfsAdapter';
import { VfsError, type VfsErrorCode } from '../../../vfs/vfsService';
import { createMockVfsAdapter } from '../../../vfs/__tests__/_vfsTestHelpers';

function bytesOf(buffer: unknown): number[] {
  return Array.from(new Uint8Array(buffer as ArrayBuffer));
}

describe('fsOps', () => {
  let adapter: VfsAdapter;
  let fsOps: FsOps;

  beforeEach(() => {
    adapter = createMockVfsAdapter();
    (adapter.writeFile as Mock).mockResolvedValue(undefined);
    (adapter.appendFile as Mock).mockResolvedValue({ created: true });
    (adapter.mkdir as Mock).mockResolvedValue(undefined);
    (adapter.deleteFile as Mock).mockResolvedValue(undefined);
    (adapter.rmdir as Mock).mockResolvedValue(undefined);
    (adapter.rename as Mock).mockResolvedValue(undefined);
    (adapter.deletePaths as Mock).mockImplementation(async (paths: string[]) =>
      paths.map(path => ({ path }))
    );
    fsOps = createFsOps(adapter);
  });

  it('names every op the guest fs object has', () => {
    expect([...FS_OP_NAMES].sort()).toEqual(
      [
        'appendFile',
        'exists',
        'mkdir',
        'readFile',
        'readdir',
        'rename',
        'rm',
        'rmdir',
        'stat',
        'unlink',
        'writeFile',
      ].sort()
    );
    expect(isFsOpName('stat')).toBe(true);
    expect(isFsOpName('chmod')).toBe(false);
    expect(isFsOpName(undefined)).toBe(false);
  });

  it('answers an unknown op with ENOSYS instead of throwing', async () => {
    expect(await fsOps('chmod' as FsOpName, ['/a'])).toEqual({
      ok: false,
      error: 'ENOSYS: function not implemented, fs.chmod',
    });
  });

  describe('missing arguments', () => {
    const cases: Array<[FsOpName, unknown[], string]> = [
      ['readFile', [], 'path'],
      ['writeFile', [], 'path'],
      ['writeFile', ['/a'], 'data'],
      ['writeFile', [undefined, 'x'], 'path'],
      ['appendFile', ['/a'], 'data'],
      ['exists', [], 'path'],
      ['mkdir', [], 'path'],
      ['readdir', [], 'path'],
      ['unlink', [], 'path'],
      ['rmdir', [], 'path'],
      ['rm', [], 'path'],
      ['rename', [], 'oldPath'],
      ['rename', ['/a'], 'newPath'],
      ['stat', [], 'path'],
    ];

    it.each(cases)('%s(%j) names %s', async (op, args, argName) => {
      expect(await fsOps(op, args)).toEqual({
        ok: false,
        error: `EINVAL: missing required argument '${argName}' for fs.${op}`,
      });
    });

    it('treats null as present', async () => {
      (adapter.exists as Mock).mockResolvedValue(false);
      expect(await fsOps('exists', [null])).toEqual({ ok: true, value: false });
      expect(adapter.exists).toHaveBeenCalledWith('null');
    });
  });

  describe('readFile', () => {
    it('returns text as an ArrayBuffer without an encoding and as a string with one', async () => {
      (adapter.readFileWithMeta as Mock).mockResolvedValue({
        content: 'hé',
        isBinary: false,
        mime: 'text/plain',
      });
      const raw = await fsOps('readFile', ['/t.txt']);
      expect(raw).toMatchObject({ ok: true, isArrayBuffer: true });
      expect(bytesOf((raw as { value: unknown }).value)).toEqual([0x68, 0xc3, 0xa9]);
      expect(await fsOps('readFile', ['/t.txt', 'utf-8'])).toEqual({ ok: true, value: 'hé' });
    });

    it('returns binary files as their buffer, or decoded with an encoding', async () => {
      const buffer = new Uint8Array([0x68, 0x69]).buffer;
      (adapter.readFileWithMeta as Mock).mockResolvedValue({
        content: 'aGk=',
        isBinary: true,
        mime: 'application/octet-stream',
        buffer,
      });
      expect(await fsOps('readFile', ['/b.bin'])).toEqual({
        ok: true,
        value: buffer,
        isArrayBuffer: true,
      });
      expect(await fsOps('readFile', ['/b.bin', 'utf8'])).toEqual({ ok: true, value: 'hi' });
    });

    it('reports an unknown encoding with the host decoder message', async () => {
      (adapter.readFileWithMeta as Mock).mockResolvedValue({
        content: '',
        isBinary: true,
        mime: 'application/octet-stream',
        buffer: new ArrayBuffer(1),
      });
      const result = await fsOps('readFile', ['/b.bin', 'klingon']);
      expect(result.ok).toBe(false);
      expect((result as { error: string }).error).toMatch(/klingon/);
    });

    it('maps VFS errors to errno text', async () => {
      (adapter.readFileWithMeta as Mock).mockRejectedValue(new VfsError('nope', 'PATH_NOT_FOUND'));
      expect(await fsOps('readFile', ['/missing'])).toEqual({
        ok: false,
        error: "ENOENT: no such file or directory, '/missing'",
      });
    });
  });

  describe('writeFile', () => {
    it('writes strings and ArrayBuffers as given', async () => {
      const buffer = new Uint8Array([1, 2]).buffer;
      expect(await fsOps('writeFile', ['/a.txt', 'hello'])).toEqual({ ok: true, value: undefined });
      expect(await fsOps('writeFile', ['/a.bin', buffer])).toEqual({ ok: true, value: undefined });
      expect((adapter.writeFile as Mock).mock.calls).toEqual([
        ['/a.txt', 'hello'],
        ['/a.bin', buffer],
      ]);
    });

    it("writes a typed array's whole underlying buffer, as QuickJS does", async () => {
      const view = new Uint8Array([9, 8, 7, 6]).subarray(1, 3);
      await fsOps('writeFile', ['/v.bin', view]);
      expect(bytesOf((adapter.writeFile as Mock).mock.calls[0][1])).toEqual([9, 8, 7, 6]);
    });

    it('accepts any object whose buffer is an ArrayBuffer', async () => {
      const buffer = new Uint8Array([5]).buffer;
      await fsOps('writeFile', ['/o.bin', { buffer }]);
      expect((adapter.writeFile as Mock).mock.calls[0][1]).toBe(buffer);
    });

    it.each([[12345], [{ foo: 'bar' }], [null], [true], [{ buffer: 5 }]])(
      'rejects %j without writing',
      async data => {
        expect(await fsOps('writeFile', ['/x', data])).toEqual({
          ok: false,
          error: "EINVAL: invalid argument, data must be string or buffer, '/x'",
        });
        expect(adapter.writeFile).not.toHaveBeenCalled();
      }
    );

    it('refuses /memories unless memoriesWritable, and maps VFS errors', async () => {
      expect(await fsOps('writeFile', ['/memories/a.md', 'x'])).toEqual({
        ok: false,
        error: "EROFS: read-only file system, write '/memories/a.md'",
      });
      const writable = createFsOps(adapter, { memoriesWritable: true });
      expect(await writable('writeFile', ['/memories/a.md', 'x'])).toEqual({
        ok: true,
        value: undefined,
      });

      (adapter.writeFile as Mock).mockRejectedValue(new VfsError('ro', 'READONLY'));
      expect(await fsOps('writeFile', ['/share/a', 'x'])).toEqual({
        ok: false,
        error: "EROFS: read-only file system, '/share/a'",
      });
    });
  });

  describe('appendFile', () => {
    it('appends strings only', async () => {
      expect(await fsOps('appendFile', ['/log', 'line\n'])).toEqual({
        ok: true,
        value: undefined,
      });
      expect(adapter.appendFile).toHaveBeenCalledWith('/log', 'line\n');
      expect(await fsOps('appendFile', ['/log', new ArrayBuffer(1)])).toEqual({
        ok: false,
        error: "EINVAL: invalid argument, appendFile data must be a string, '/log'",
      });
      expect(await fsOps('appendFile', ['/memories/log', 'x'])).toEqual({
        ok: false,
        error: "EROFS: read-only file system, append '/memories/log'",
      });
    });
  });

  describe('exists', () => {
    it('resolves the adapter answer and keeps raw error messages', async () => {
      (adapter.exists as Mock).mockResolvedValueOnce(true);
      expect(await fsOps('exists', ['/a'])).toEqual({ ok: true, value: true });
      (adapter.exists as Mock).mockRejectedValueOnce(new VfsError('raw text', 'PATH_NOT_FOUND'));
      expect(await fsOps('exists', ['/a'])).toEqual({ ok: false, error: 'raw text' });
    });
  });

  describe('mkdir', () => {
    it('reads recursive from an options object only', async () => {
      const bags = [{ recursive: true }, { recursive: 1 }, { recursive: 0 }, 'recursive', null, []];
      for (const bag of bags) await fsOps('mkdir', ['/d', bag]);
      await fsOps('mkdir', ['/d']);
      expect((adapter.mkdir as Mock).mock.calls.map(call => call[1].recursive)).toEqual([
        true,
        true,
        false,
        false,
        false,
        false,
        false,
      ]);
    });

    it('refuses /memories and maps VFS errors', async () => {
      expect(await fsOps('mkdir', ['/memories/sub'])).toEqual({
        ok: false,
        error: "EROFS: read-only file system, mkdir '/memories/sub'",
      });
      (adapter.mkdir as Mock).mockRejectedValue(new VfsError('exists', 'DIR_EXISTS'));
      expect(await fsOps('mkdir', ['/d'])).toEqual({
        ok: false,
        error: "EEXIST: file already exists, '/d'",
      });
    });
  });

  describe('readdir', () => {
    it('lists entry names and maps VFS errors', async () => {
      (adapter.readDir as Mock).mockResolvedValueOnce([
        { name: 'a.txt', type: 'file' },
        { name: 'sub', type: 'dir' },
      ]);
      expect(await fsOps('readdir', ['/'])).toEqual({ ok: true, value: ['a.txt', 'sub'] });
      (adapter.readDir as Mock).mockRejectedValueOnce(new VfsError('x', 'NOT_A_DIRECTORY'));
      expect(await fsOps('readdir', ['/a.txt'])).toEqual({
        ok: false,
        error: "ENOTDIR: not a directory, '/a.txt'",
      });
    });
  });

  describe('unlink and rmdir', () => {
    it('delete through the adapter, rmdir recursively', async () => {
      await fsOps('unlink', ['/a']);
      await fsOps('rmdir', ['/d']);
      expect(adapter.deleteFile).toHaveBeenCalledWith('/a');
      expect(adapter.rmdir).toHaveBeenCalledWith('/d', true);
    });

    it('refuse /memories', async () => {
      expect(await fsOps('unlink', ['/memories/a'])).toEqual({
        ok: false,
        error: "EROFS: read-only file system, unlink '/memories/a'",
      });
      expect(await fsOps('rmdir', ['/memories'])).toEqual({
        ok: false,
        error: "EROFS: read-only file system, rmdir '/memories'",
      });
    });

    it('map VFS errors', async () => {
      (adapter.rmdir as Mock).mockRejectedValue(new VfsError('x', 'DIR_NOT_EMPTY'));
      expect(await fsOps('rmdir', ['/d'])).toEqual({
        ok: false,
        error: "ENOTEMPTY: directory not empty, '/d'",
      });
    });
  });

  describe('rm', () => {
    it('validates its target', async () => {
      for (const target of [5, [1, 2], ['/a', 3], { path: '/a' }, null]) {
        expect(await fsOps('rm', [target])).toEqual({
          ok: false,
          error: 'EINVAL: invalid argument, rm path must be a string or an array of strings',
        });
      }
      expect(adapter.deletePaths).not.toHaveBeenCalled();
    });

    it('sends one batch with the recursive flag', async () => {
      expect(await fsOps('rm', [['/a', '/b'], { recursive: true }])).toEqual({
        ok: true,
        value: undefined,
      });
      expect(adapter.deletePaths).toHaveBeenCalledWith(['/a', '/b'], true);
    });

    it('ignores missing paths with force only', async () => {
      (adapter.deletePaths as Mock).mockImplementation(async (paths: string[]) =>
        paths.map(path => ({ path, error: { code: 'IS_DELETED', message: 'gone' } }))
      );
      expect(await fsOps('rm', ['/gone', { force: true }])).toEqual({
        ok: true,
        value: undefined,
      });
      expect(await fsOps('rm', ['/gone'])).toEqual({
        ok: false,
        error: "ENOENT: no such file or directory, '/gone'",
      });
    });

    it('names the first failure and lists up to five more', async () => {
      (adapter.deletePaths as Mock).mockImplementation(async (paths: string[]) =>
        paths.map(path => ({ path, error: { code: 'NOT_A_FILE', message: 'dir' } }))
      );
      const paths = ['/memories/m', '/1', '/2', '/3', '/4', '/5', '/6', '/7'];
      expect(await fsOps('rm', [paths])).toEqual({
        ok: false,
        error:
          "EROFS: read-only file system, rm '/memories/m' (also failed: '/1', '/2', '/3', '/4', '/5' and 2 more)",
      });
      expect(adapter.deletePaths).toHaveBeenCalledWith(paths.slice(1), false);
    });

    it('maps a thrown VFS error to the first path it sent', async () => {
      (adapter.deletePaths as Mock).mockRejectedValue(new VfsError('bad', 'INVALID_PATH'));
      expect(await fsOps('rm', [['/memories/m', '/x', '/y']])).toEqual({
        ok: false,
        error: "EINVAL: invalid argument, '/x'",
      });
    });
  });

  describe('rename', () => {
    it('refuses /memories on either side', async () => {
      expect(await fsOps('rename', ['/memories/a', '/a'])).toEqual({
        ok: false,
        error: "EROFS: read-only file system, rename '/memories/a'",
      });
      expect(await fsOps('rename', ['/a', '/memories/a'])).toEqual({
        ok: false,
        error: "EROFS: read-only file system, rename '/memories/a'",
      });
      expect(adapter.rename).not.toHaveBeenCalled();
    });

    it('maps VFS errors to the old path', async () => {
      (adapter.rename as Mock).mockRejectedValue(new VfsError('x', 'DESTINATION_EXISTS'));
      expect(await fsOps('rename', ['/a', '/b'])).toEqual({
        ok: false,
        error: "EEXIST: file already exists, '/a'",
      });
    });
  });

  describe('stat', () => {
    beforeEach(() => {
      (adapter.stat as Mock).mockResolvedValue({
        isFile: true,
        isDirectory: false,
        size: 3,
        createdAt: 1,
        updatedAt: 2,
        isBinary: false,
        mime: 'text/plain',
      });
    });

    it('returns the documented shape', async () => {
      expect(await fsOps('stat', ['/a.txt'])).toEqual({
        ok: true,
        value: {
          isFile: true,
          isDirectory: false,
          size: 3,
          readonly: false,
          mtime: 2,
          isBinary: false,
          mime: 'text/plain',
        },
      });
    });

    it('reports readonly per memoriesWritable and the namespace', async () => {
      const readonlyOf = async (ops: FsOps, path: string) =>
        ((await ops('stat', [path])) as { value: { readonly: boolean } }).value.readonly;
      expect(await readonlyOf(fsOps, '/memories/a.md')).toBe(true);
      expect(await readonlyOf(fsOps, '/share/a.md')).toBe(false);

      const minion = createFsOps(adapter, { memoriesWritable: true, namespace: '/minions/x' });
      expect(await readonlyOf(minion, '/memories/a.md')).toBe(false);
      expect(await readonlyOf(minion, '/share/a.md')).toBe(true);
    });
  });

  describe('VfsError to errno', () => {
    const cases: Array<[VfsErrorCode, string]> = [
      ['PATH_NOT_FOUND', "ENOENT: no such file or directory, '/p'"],
      ['IS_DELETED', "ENOENT: no such file or directory, '/p'"],
      ['FILE_EXISTS', "EEXIST: file already exists, '/p'"],
      ['DIR_EXISTS', "EEXIST: file already exists, '/p'"],
      ['DESTINATION_EXISTS', "EEXIST: file already exists, '/p'"],
      ['NOT_A_FILE', "EISDIR: illegal operation on a directory, '/p'"],
      ['NOT_A_DIRECTORY', "ENOTDIR: not a directory, '/p'"],
      ['DIR_NOT_EMPTY', "ENOTEMPTY: directory not empty, '/p'"],
      ['INVALID_PATH', "EINVAL: invalid argument, '/p'"],
      ['INVALID_LINE', "EINVAL: invalid argument, '/p'"],
      ['INVALID_QUERY', "EINVAL: invalid argument, '/p'"],
      ['STRING_NOT_FOUND', 'EIO: original'],
      ['STRING_NOT_UNIQUE', 'EIO: original'],
      ['BINARY_FILE', "EINVAL: binary file, '/p'"],
      ['READONLY', "EROFS: read-only file system, '/p'"],
      ['IO_ERROR', 'original'],
    ];

    it.each(cases)('%s', async (code, expected) => {
      (adapter.stat as Mock).mockRejectedValue(new VfsError('original', code));
      expect(await fsOps('stat', ['/p'])).toEqual({ ok: false, error: expected });
    });
  });

  it('turns unexpected errors into results instead of rejecting', async () => {
    (adapter.stat as Mock).mockRejectedValueOnce(new TypeError('socket closed'));
    expect(await fsOps('stat', ['/p'])).toEqual({ ok: false, error: 'socket closed' });
    (adapter.stat as Mock).mockRejectedValueOnce('plain string');
    expect(await fsOps('stat', ['/p'])).toEqual({ ok: false, error: 'plain string' });
  });
});

/**
 * The same calls through QuickJS's FsBridge and through fsOps with the plain
 * arguments another engine would send: the rejection texts must match byte
 * for byte.
 */
describe('fsOps parity with the QuickJS bridge', () => {
  const cases: Array<[string, FsOpName, unknown[]]> = [
    ['fs.readFile()', 'readFile', []],
    ['fs.writeFile("/a")', 'writeFile', ['/a']],
    ['fs.writeFile("/a", 42)', 'writeFile', ['/a', 42]],
    ['fs.writeFile("/a", {foo: 1})', 'writeFile', ['/a', { foo: 1 }]],
    ['fs.writeFile("/memories/a", "x")', 'writeFile', ['/memories/a', 'x']],
    ['fs.appendFile("/a", 1)', 'appendFile', ['/a', 1]],
    ['fs.appendFile("/memories/a", "x")', 'appendFile', ['/memories/a', 'x']],
    ['fs.mkdir("/memories/d", {recursive: true})', 'mkdir', ['/memories/d', { recursive: true }]],
    ['fs.unlink("/memories/a")', 'unlink', ['/memories/a']],
    ['fs.rmdir("/memories")', 'rmdir', ['/memories']],
    ['fs.rm([1])', 'rm', [[1]]],
    ['fs.rm(["/memories/a", "/memories/b"])', 'rm', [['/memories/a', '/memories/b']]],
    ['fs.rename("/a")', 'rename', ['/a']],
    ['fs.rename("/a", "/memories/b")', 'rename', ['/a', '/memories/b']],
    ['fs.stat("/missing")', 'stat', ['/missing']],
    ['fs.readdir("/missing")', 'readdir', ['/missing']],
  ];

  it('rejects with identical messages', async () => {
    const adapter = createMockVfsAdapter();
    (adapter.isDirectory as Mock).mockResolvedValue(false);
    (adapter.stat as Mock).mockRejectedValue(new VfsError('x', 'PATH_NOT_FOUND'));
    (adapter.readDir as Mock).mockRejectedValue(new VfsError('x', 'PATH_NOT_FOUND'));
    const fsOps = createFsOps(adapter);
    const vm = await JsVMContext.create(adapter, false, false);
    try {
      const calls = cases.map(([call]) => call);
      const quickjs = await vm.evaluate(`(async () => {
        const messages = [];
        for (const call of ${JSON.stringify(calls)}) {
          try { await eval(call); messages.push('resolved'); } catch (e) { messages.push(e.message); }
        }
        return messages;
      })()`);
      const direct = await Promise.all(
        cases.map(async ([, op, args]) => {
          const result = await fsOps(op, args);
          return result.ok ? 'resolved' : result.error;
        })
      );
      expect(quickjs.value).toEqual(direct);
      expect(direct).not.toContain('resolved');
    } finally {
      vm.dispose();
    }
  });
});
