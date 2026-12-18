// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs, { constants as fsConstants } from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  _resetFsCloneProfileCache,
  buildLineInsertPatch,
  buildStrReplacePatch,
  cloneFile,
  copyFileContents,
  FICLONE_MIN_BYTES,
  getFileMeta,
  getFsCloneProfile,
  getVersion,
  listVersions,
  writeFileHistory,
  writeVersionedAppend,
  writeVersionedFile,
  writeVersionedPatch,
} from '../versioning.js';

function fakeStatfs(type: number, bsize: number): fs.StatsFs {
  return {
    type,
    bsize,
    frsize: bsize,
    blocks: 1000,
    bfree: 500,
    bavail: 500,
    files: 1000,
    ffree: 500,
  };
}

/**
 * Fast in-process stand-in for `fsPromises.copyFile` in unit tests that exercise
 * branching/ordering logic without paying OpenZFS TXG-sync latency per test.
 */
function installFastCopyFileMock() {
  return vi.spyOn(fsPromises, 'copyFile').mockImplementation(async (src, dst, mode = 0) => {
    const srcPath = String(src);
    const dstPath = String(dst);
    if ((mode & fsConstants.COPYFILE_EXCL) !== 0 && fs.existsSync(dstPath)) {
      const err = Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      throw err;
    }
    fs.writeFileSync(dstPath, fs.readFileSync(srcPath));
  });
}

describe('getFsCloneProfile', () => {
  let tmpDir: string;

  beforeEach(() => {
    _resetFsCloneProfileCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'versioning-profile-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _resetFsCloneProfileCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uses 128 KiB threshold with dataset blockSize on ZFS', async () => {
    const f = path.join(tmpDir, 'a');
    fs.writeFileSync(f, 'x');
    vi.spyOn(fsPromises, 'statfs').mockResolvedValue(fakeStatfs(0x2fc12fc1, 1024 * 1024));

    const profile = await getFsCloneProfile(f);

    if (process.platform === 'linux') {
      expect(profile).toEqual({
        minCloneBytes: FICLONE_MIN_BYTES,
        blockSize: 1024 * 1024,
        isZfs: true,
      });
    } else {
      expect(profile.minCloneBytes).toBeGreaterThanOrEqual(4096);
    }
  });

  it('lowers minCloneBytes to native 4 KiB blockSize on btrfs/XFS/bcachefs and caches per device', async () => {
    const f1 = path.join(tmpDir, 'b1');
    const f2 = path.join(tmpDir, 'b2');
    fs.writeFileSync(f1, 'x');
    fs.writeFileSync(f2, 'y');
    const statfsSpy = vi
      .spyOn(fsPromises, 'statfs')
      .mockResolvedValue(fakeStatfs(0x9123683e, 4096));

    const p1 = await getFsCloneProfile(f1);
    const p2 = await getFsCloneProfile(f2);

    if (process.platform === 'linux') {
      expect(p1).toEqual({ minCloneBytes: 4096, blockSize: 4096, isZfs: false });
      expect(p2).toBe(p1);
      expect(statfsSpy).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps 128 KiB threshold on non-CoW filesystems (ext4)', async () => {
    const f = path.join(tmpDir, 'ext4');
    fs.writeFileSync(f, 'x');
    vi.spyOn(fsPromises, 'statfs').mockResolvedValue(fakeStatfs(0xef53, 4096));

    const profile = await getFsCloneProfile(f);

    if (process.platform === 'linux') {
      expect(profile).toEqual({ minCloneBytes: FICLONE_MIN_BYTES, blockSize: 4096, isZfs: false });
    }
  });
});

describe('cloneFile', () => {
  let tmpDir: string;

  beforeEach(() => {
    _resetFsCloneProfileCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'versioning-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _resetFsCloneProfileCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('copies a small file (< 128 KiB) via read+write without fs.copyFile on ZFS/non-CoW', async () => {
    const src = path.join(tmpDir, 'src.bin');
    const dst = path.join(tmpDir, 'dst.bin');
    const payload = Buffer.from(Array.from({ length: 100_000 }, (_, i) => i & 0xff));
    fs.writeFileSync(src, payload);
    if (process.platform === 'linux') {
      vi.spyOn(fsPromises, 'statfs').mockResolvedValue(fakeStatfs(0x2fc12fc1, 131072));
    }
    const copySpy = vi.spyOn(fsPromises, 'copyFile');

    await cloneFile(src, dst);
    fs.appendFileSync(src, 'more');

    expect(copySpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(dst).equals(payload)).toBe(true);
    expect(fs.statSync(dst).ino).not.toBe(fs.statSync(src).ino);
  });

  it('clones sub-128 KiB files on fast-reflink CoW filesystems (btrfs)', async () => {
    if (process.platform !== 'linux') return;
    const src = path.join(tmpDir, 'mid-src.bin');
    const dst = path.join(tmpDir, 'mid-dst.bin');
    const payload = Buffer.alloc(16 * 1024, 0x42);
    fs.writeFileSync(src, payload);
    vi.spyOn(fsPromises, 'statfs').mockResolvedValue(fakeStatfs(0x9123683e, 4096));
    const copySpy = installFastCopyFileMock();

    await cloneFile(src, dst);

    expect(copySpy).toHaveBeenCalledWith(
      src,
      dst,
      fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE
    );
    expect(fs.readFileSync(dst).equals(payload)).toBe(true);
  });

  it('uses COPYFILE_FICLONE for files at or above 128 KiB', async () => {
    const src = path.join(tmpDir, 'large-src.bin');
    const dst = path.join(tmpDir, 'large-dst.bin');
    const payload = Buffer.alloc(FICLONE_MIN_BYTES, 0x5a);
    fs.writeFileSync(src, payload);
    const copySpy = vi.spyOn(fsPromises, 'copyFile');

    await cloneFile(src, dst);
    fs.appendFileSync(src, 'more');

    expect(copySpy).toHaveBeenCalledWith(
      src,
      dst,
      fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE
    );
    expect(fs.readFileSync(dst).equals(payload)).toBe(true);
    expect(fs.statSync(dst).ino).not.toBe(fs.statSync(src).ino);
  });

  it('overwrites an owned large destination via in-place FICLONE, keeping inode and mode', async () => {
    const src = path.join(tmpDir, 'large-src2.bin');
    const dst = path.join(tmpDir, 'large-dst2.bin');
    const payload = Buffer.alloc(FICLONE_MIN_BYTES, 0x3c);
    fs.writeFileSync(src, payload, { mode: 0o600 });
    fs.writeFileSync(dst, 'old content', { mode: 0o640 });
    fs.chmodSync(src, 0o600);
    fs.chmodSync(dst, 0o640);
    const inodeBefore = fs.statSync(dst).ino;
    const copySpy = vi.spyOn(fsPromises, 'copyFile');

    await cloneFile(src, dst);

    expect(copySpy).toHaveBeenNthCalledWith(
      1,
      src,
      dst,
      fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE
    );
    expect(copySpy).toHaveBeenNthCalledWith(2, src, dst, fsConstants.COPYFILE_FICLONE);
    expect(fs.readFileSync(dst).equals(payload)).toBe(true);
    expect(fs.statSync(dst).ino).toBe(inodeBefore);
    expect(fs.statSync(dst).mode & 0o777).toBe(0o640);
  });

  it('falls back to streaming truncating write when existing destination is owned by another user', async () => {
    const src = path.join(tmpDir, 'shared-src.bin');
    const dst = path.join(tmpDir, 'shared-dst.bin');
    const payload = Buffer.alloc(FICLONE_MIN_BYTES + 1234, 0x7e);
    fs.writeFileSync(src, payload);
    fs.writeFileSync(dst, 'other user file');
    const inodeBefore = fs.statSync(dst).ino;

    const realStat = fsPromises.stat.bind(fsPromises);
    vi.spyOn(fsPromises, 'stat').mockImplementation(async (p, opts) => {
      const st = await realStat(p, opts as never);
      if (String(p) === dst) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          uid: (process.getuid?.() ?? 0) + 1,
        });
      }
      return st;
    });
    const copySpy = installFastCopyFileMock();

    await cloneFile(src, dst);

    // Only the initial COPYFILE_EXCL probe ran; overwrite used streaming copy instead of fchmod-prone copyFile.
    expect(copySpy).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(dst).equals(payload)).toBe(true);
    expect(fs.statSync(dst).ino).toBe(inodeBefore);
  });

  it('does not truncate when cloning a file onto itself', async () => {
    const file = path.join(tmpDir, 'self.bin');
    const payload = Buffer.alloc(FICLONE_MIN_BYTES, 0x99);
    fs.writeFileSync(file, payload);
    installFastCopyFileMock();

    await cloneFile(file, file);

    expect(fs.readFileSync(file).equals(payload)).toBe(true);
  });

  it('overwrites an existing small destination in place, keeping its inode', async () => {
    const src = path.join(tmpDir, 'src.txt');
    const dst = path.join(tmpDir, 'dst.txt');
    fs.writeFileSync(src, 'new content');
    fs.writeFileSync(dst, 'old content that is longer');
    const inodeBefore = fs.statSync(dst).ino;

    await cloneFile(src, dst);

    expect(fs.readFileSync(dst, 'utf-8')).toBe('new content');
    expect(fs.statSync(dst).ino).toBe(inodeBefore);
  });

  it('streams large copyFileContents without altering existing destination inode', async () => {
    const src = path.join(tmpDir, 'stream-src.bin');
    const dst = path.join(tmpDir, 'stream-dst.bin');
    const payload = Buffer.alloc(FICLONE_MIN_BYTES * 2 + 777);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    fs.writeFileSync(src, payload);
    fs.writeFileSync(dst, 'previous');
    const inodeBefore = fs.statSync(dst).ino;

    await copyFileContents(src, dst, payload.length);

    expect(fs.readFileSync(dst).equals(payload)).toBe(true);
    expect(fs.statSync(dst).ino).toBe(inodeBefore);
  });
});

describe('patch builders', () => {
  it('buildStrReplacePatch produces minimal span for same-byte-length edits (including UTF-8)', () => {
    const content = '你好 world 🎉!';
    const idx = content.indexOf('world');
    const patch = buildStrReplacePatch(content, idx, 'world', 'EARTH');
    expect(patch.byteOffset).toBe(Buffer.byteLength('你好 ', 'utf-8'));
    expect(patch.bytes.toString('utf-8')).toBe('EARTH');
    expect(patch.newSize).toBeUndefined();

    // Multi-byte UTF-8 with identical byte length: 'abc' (3B) -> '一' (3B)
    const utf8Content = 'prefix abc suffix';
    const utf8Patch = buildStrReplacePatch(utf8Content, 7, 'abc', '一');
    expect(utf8Patch.byteOffset).toBe(7);
    expect(utf8Patch.bytes.toString('utf-8')).toBe('一');
    expect(utf8Patch.newSize).toBeUndefined();

    // No-op replace emits zero bytes
    const noop = buildStrReplacePatch(content, idx, 'world', 'world');
    expect(noop.bytes.length).toBe(0);
    expect(noop.newSize).toBeUndefined();
  });

  it('buildLineInsertPatch matches lines.splice byte-for-byte across edge cases', () => {
    const cases: Array<{ content: string; insertAt: number; text: string }> = [
      { content: '', insertAt: 0, text: 'hello' },
      { content: '', insertAt: 1, text: 'hello' },
      { content: 'a\nb', insertAt: 0, text: 'X' },
      { content: 'a\nb', insertAt: 1, text: 'X' },
      { content: 'a\nb', insertAt: 2, text: 'X' },
      { content: '你好\n🎉\n', insertAt: 1, text: 'lineA\nlineB' },
      { content: '你好\n🎉\n', insertAt: 2, text: 'tail' },
      { content: '你好\n🎉\n', insertAt: 3, text: 'after-eof' },
    ];

    for (const c of cases) {
      const origBuf = Buffer.from(c.content, 'utf-8');
      const lines = c.content.split('\n');
      const patch = buildLineInsertPatch(lines, c.insertAt, c.text);

      // Apply patch in memory to a copy of origBuf
      const finalLen =
        patch.newSize ?? Math.max(origBuf.length, patch.byteOffset + patch.bytes.length);
      const out = Buffer.alloc(finalLen);
      origBuf.copy(out, 0, 0, Math.min(origBuf.length, patch.byteOffset));
      patch.bytes.copy(out, patch.byteOffset);

      const expectedLines = c.content.split('\n');
      expectedLines.splice(c.insertAt, 0, c.text);
      expect(out.toString('utf-8')).toBe(expectedLines.join('\n'));
    }
  });
});

describe('versioned differential & clone-before-mutate writes', () => {
  let tmpDir: string;

  beforeEach(() => {
    _resetFsCloneProfileCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'versioning-diff-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _resetFsCloneProfileCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writeVersionedAppend clones before mutating for small appends on large files', async () => {
    const file = path.join(tmpDir, 'log.txt');
    const base = 'A'.repeat(FICLONE_MIN_BYTES);
    installFastCopyFileMock();
    await writeVersionedFile(file, base);

    let sizeSeenByClone = -1;
    vi.mocked(fsPromises.copyFile).mockImplementation(async (src, dst) => {
      sizeSeenByClone = fs.statSync(String(src)).size;
      fs.writeFileSync(String(dst), fs.readFileSync(String(src)));
    });

    const res = await writeVersionedAppend(file, '\nappended-line');

    expect(res).toEqual({ created: false, version: 2 });
    // Clone saw the PRE-append size (clean file cloned before dirtying).
    expect(sizeSeenByClone).toBe(base.length);
    expect(fs.readFileSync(file, 'utf-8')).toBe(base + '\nappended-line');
    expect((await getVersion(file, 1))?.toString('utf-8')).toBe(base);
    expect((await getVersion(file, 2))?.toString('utf-8')).toBe(base + '\nappended-line');
  });

  it('writeVersionedAppend mutates first then clones when append exceeds one block', async () => {
    const file = path.join(tmpDir, 'big-append.txt');
    const base = 'A'.repeat(FICLONE_MIN_BYTES);
    const bigTail = 'B'.repeat(FICLONE_MIN_BYTES + 100);
    if (process.platform === 'linux') {
      vi.spyOn(fsPromises, 'statfs').mockResolvedValue(fakeStatfs(0x2fc12fc1, FICLONE_MIN_BYTES));
    }
    installFastCopyFileMock();
    await writeVersionedFile(file, base);

    let sizeSeenByClone = -1;
    vi.mocked(fsPromises.copyFile).mockImplementation(async (src, dst) => {
      sizeSeenByClone = fs.statSync(String(src)).size;
      fs.writeFileSync(String(dst), fs.readFileSync(String(src)));
    });

    await writeVersionedAppend(file, bigTail);

    expect(sizeSeenByClone).toBe(base.length + bigTail.length);
    expect((await getVersion(file, 2))?.toString('utf-8')).toBe(base + bigTail);
  });

  it('writeVersionedAppend fails before creating .ver when live file is not writable', async () => {
    // Root ignores chmod 0444; skip only when running as uid 0.
    if (process.getuid?.() === 0) return;
    const file = path.join(tmpDir, 'ro.txt');
    fs.writeFileSync(file, 'R'.repeat(FICLONE_MIN_BYTES));
    fs.chmodSync(file, 0o444);

    try {
      await expect(writeVersionedAppend(file, 'nope')).rejects.toMatchObject({ code: 'EACCES' });
      expect(fs.existsSync(path.join(tmpDir, '.ro.txt.ver'))).toBe(false);
    } finally {
      fs.chmodSync(file, 0o644);
    }
  });

  it('writeVersionedPatch clones before patching for small in-place edits and patches in place for large deltas', async () => {
    const file = path.join(tmpDir, 'doc.txt');
    const base = '0'.repeat(FICLONE_MIN_BYTES) + 'MARKER_OLD' + '9'.repeat(FICLONE_MIN_BYTES);
    installFastCopyFileMock();
    await writeVersionedFile(file, base);
    const inodeBefore = fs.statSync(file).ino;

    // 1) Same-length middle replace -> clones BEFORE patching
    let contentSeenByClone = '';
    vi.mocked(fsPromises.copyFile).mockImplementation(async (src, dst) => {
      contentSeenByClone = fs.readFileSync(String(src), 'utf-8');
      fs.writeFileSync(String(dst), contentSeenByClone);
    });
    const idx = base.indexOf('MARKER_OLD');
    await writeVersionedPatch(file, buildStrReplacePatch(base, idx, 'MARKER_OLD', 'MARKER_NEW'));

    expect(contentSeenByClone).toContain('MARKER_OLD');
    const v2 = fs.readFileSync(file, 'utf-8');
    expect(v2).toContain('MARKER_NEW');
    expect(fs.statSync(file).ino).toBe(inodeBefore);
    expect((await getVersion(file, 1))?.toString('utf-8')).toBe(base);
    expect((await getVersion(file, 2))?.toString('utf-8')).toBe(v2);

    // 2) Length-shrinking edit spanning > 1 block -> writes suffix in place (no O_TRUNC), then clones
    const idx2 = v2.indexOf('MARKER_NEW');
    await writeVersionedPatch(file, buildStrReplacePatch(v2, idx2, 'MARKER_NEW', 'SHORT'));
    const v3 = fs.readFileSync(file, 'utf-8');
    expect(v3).toBe('0'.repeat(FICLONE_MIN_BYTES) + 'SHORT' + '9'.repeat(FICLONE_MIN_BYTES));
    expect((await getVersion(file, 3))?.toString('utf-8')).toBe(v3);
  });

  it('writeVersionedFile handles identical re-saves, scattered same-size edits, different-size edits, and truncation', async () => {
    const file = path.join(tmpDir, 'editor.bin');
    const base = Buffer.alloc(FICLONE_MIN_BYTES * 3, 0x41);
    installFastCopyFileMock();

    // v1: initial write
    expect(await writeVersionedFile(file, base)).toBe(1);

    // v2: identical re-save should not open the file for writing
    const openSpy = vi.spyOn(fsPromises, 'open');
    expect(await writeVersionedFile(file, Buffer.from(base))).toBe(2);
    const writeOpens = openSpy.mock.calls.filter(
      ([, flags]) => flags === fsConstants.O_WRONLY || flags === 'w' || flags === 'a'
    );
    expect(writeOpens).toHaveLength(0);
    openSpy.mockRestore();

    // v3: scattered edits across 3 blocks (same size) -> writes only changed blocks, then saves version
    const scattered = Buffer.from(base);
    scattered[10] = 0x58;
    scattered[FICLONE_MIN_BYTES + 20] = 0x59;
    scattered[FICLONE_MIN_BYTES * 2 + 30] = 0x5a;
    expect(await writeVersionedFile(file, scattered)).toBe(3);
    expect(fs.readFileSync(file).equals(scattered)).toBe(true);
    expect((await getVersion(file, 3))?.equals(scattered)).toBe(true);

    // v4: append via full writeFile (prefix identical, longer size)
    const extended = Buffer.concat([scattered, Buffer.from('extra tail bytes')]);
    expect(await writeVersionedFile(file, extended)).toBe(4);
    expect(fs.readFileSync(file).equals(extended)).toBe(true);
    expect((await getVersion(file, 4))?.equals(extended)).toBe(true);

    // v5: truncate down to empty file
    expect(await writeVersionedFile(file, Buffer.alloc(0))).toBe(5);
    expect(fs.readFileSync(file).length).toBe(0);
    expect((await getVersion(file, 5))?.length).toBe(0);

    // Earlier versions stayed intact
    expect((await getVersion(file, 1))?.equals(base)).toBe(true);
    expect((await getVersion(file, 3))?.equals(scattered)).toBe(true);
  });

  it('writeVersionedFile falls back cleanly for write-only files (0200)', async () => {
    if (process.getuid?.() === 0) return;
    const file = path.join(tmpDir, 'wo.bin');
    const initial = Buffer.alloc(FICLONE_MIN_BYTES, 0x11);
    const next = Buffer.alloc(FICLONE_MIN_BYTES, 0x22);
    installFastCopyFileMock();
    await writeVersionedFile(file, initial);
    fs.chmodSync(file, 0o200);

    try {
      // O_RDONLY hits EACCES on 0200, so writeVersionedFile falls back to fs.writeFile.
      const writeSpy = vi.spyOn(fsPromises, 'writeFile');
      vi.mocked(fsPromises.copyFile).mockImplementation(async (_src, dst) => {
        fs.writeFileSync(String(dst), next);
      });
      await writeVersionedFile(file, next);
      expect(writeSpy).toHaveBeenCalledWith(file, next);
    } finally {
      fs.chmodSync(file, 0o644);
    }
    expect(fs.readFileSync(file).equals(next)).toBe(true);
  });
});

describe('writeFileHistory', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'versioning-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const T1 = Date.UTC(2023, 0, 5, 10, 0, 0);
  const T2 = Date.UTC(2023, 5, 1, 12, 30, 0);
  const T4 = Date.UTC(2024, 2, 9, 8, 15, 0);

  it('keeps version numbers and stamps mtimes from the history', async () => {
    const filePath = path.join(tmpDir, 'notes', 'todo.md');

    await writeFileHistory(filePath, {
      content: Buffer.from('fourth'),
      version: 4,
      createdAt: T1,
      updatedAt: T4,
      versions: [
        { version: 1, createdAt: T1, content: Buffer.from('first') },
        { version: 2, createdAt: T2, content: Buffer.from('second') },
      ],
    });

    expect(fs.readFileSync(filePath, 'utf-8')).toBe('fourth');
    expect(fs.statSync(filePath).mtimeMs).toBe(T4);
    expect(await listVersions(filePath)).toEqual([
      { version: 1, createdAt: T1, size: 5 },
      { version: 2, createdAt: T2, size: 6 },
      { version: 4, createdAt: T4, size: 6 },
    ]);
    expect((await getVersion(filePath, 2))?.toString()).toBe('second');
    expect((await getVersion(filePath, 4))?.toString()).toBe('fourth');
    expect(await getFileMeta(filePath)).toEqual({ version: 4, createdAt: T1, size: 6 });
  });

  it('writes no version directory for an unversioned file', async () => {
    const filePath = path.join(tmpDir, 'plain.txt');

    await writeFileHistory(filePath, {
      content: Buffer.from('plain'),
      version: 0,
      createdAt: T1,
      updatedAt: T2,
      versions: [],
    });

    expect(fs.readdirSync(tmpDir)).toEqual(['plain.txt']);
    expect(fs.statSync(filePath).mtimeMs).toBe(T2);
  });
});
