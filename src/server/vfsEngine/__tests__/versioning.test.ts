// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs, { constants as fsConstants } from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  cloneFile,
  FICLONE_MIN_BYTES,
  getFileMeta,
  getVersion,
  listVersions,
  writeFileHistory,
} from '../versioning.js';

describe('cloneFile', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'versioning-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('copies a small file (< 128 KiB) via read+write without fs.copyFile', async () => {
    const src = path.join(tmpDir, 'src.bin');
    const dst = path.join(tmpDir, 'dst.bin');
    const payload = Buffer.from(Array.from({ length: 100_000 }, (_, i) => i & 0xff));
    fs.writeFileSync(src, payload);
    const copySpy = vi.spyOn(fsPromises, 'copyFile');

    await cloneFile(src, dst);
    fs.appendFileSync(src, 'more');

    expect(copySpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(dst).equals(payload)).toBe(true);
    expect(fs.statSync(dst).ino).not.toBe(fs.statSync(src).ino);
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

  it('overwrites an existing large destination in place, keeping its inode', async () => {
    const src = path.join(tmpDir, 'large-src2.bin');
    const dst = path.join(tmpDir, 'large-dst2.bin');
    const payload = Buffer.alloc(FICLONE_MIN_BYTES, 0x3c);
    fs.writeFileSync(src, payload);
    fs.writeFileSync(dst, 'old content');
    const inodeBefore = fs.statSync(dst).ino;

    await cloneFile(src, dst);

    expect(fs.readFileSync(dst).equals(payload)).toBe(true);
    expect(fs.statSync(dst).ino).toBe(inodeBefore);
  });

  it('overwrites an existing destination in place, keeping its inode', async () => {
    const src = path.join(tmpDir, 'src.txt');
    const dst = path.join(tmpDir, 'dst.txt');
    fs.writeFileSync(src, 'new content');
    fs.writeFileSync(dst, 'old content that is longer');
    const inodeBefore = fs.statSync(dst).ino;

    await cloneFile(src, dst);

    expect(fs.readFileSync(dst, 'utf-8')).toBe('new content');
    expect(fs.statSync(dst).ino).toBe(inodeBefore);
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
