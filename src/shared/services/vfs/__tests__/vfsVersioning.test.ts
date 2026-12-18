/**
 * VFS Versioning Tests
 *
 * Tests for file version history including:
 * - Auto-versioning on update
 * - Version retrieval
 * - Version listing
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createVfsService } from '../vfsService';
import type { UnifiedStorage } from '../../storage/unifiedStorage';
import type { EncryptionCore } from '../../encryption/encryptionCore';
import { buildStubVfsDeps } from './_vfsTestHelpers';

vi.mock('../../../protocol/idGenerator', () => ({
  generateUniqueId: vi.fn((prefix: string) => `${prefix}_${Math.random().toString(36).slice(2)}`),
}));

const { stubStorage, stubEncryption, mockStorage } = buildStubVfsDeps();
const vfs = createVfsService(
  stubStorage as unknown as UnifiedStorage,
  stubEncryption as unknown as EncryptionCore
);
const {
  createFile,
  updateFile,
  writeFile,
  getFileMeta,
  getFileId,
  getVersion,
  readVersion,
  listVersions,
  rename,
  mkdir,
} = vfs;

describe('VFS Versioning', () => {
  const projectId = 'test-project';

  beforeEach(() => {
    mockStorage.clear();
  });

  describe('auto-versioning on update', () => {
    it('starts at version 1 on create', async () => {
      await createFile(projectId, '/test.txt', 'initial content');

      const meta = await getFileMeta(projectId, '/test.txt');
      expect(meta?.version).toBe(1);
    });

    it('increments version on each update', async () => {
      await createFile(projectId, '/test.txt', 'v1');
      await updateFile(projectId, '/test.txt', 'v2');
      await updateFile(projectId, '/test.txt', 'v3');
      await updateFile(projectId, '/test.txt', 'v4');

      const meta = await getFileMeta(projectId, '/test.txt');
      expect(meta?.version).toBe(4);
    });

    it('stores previous content before updating', async () => {
      await createFile(projectId, '/test.txt', 'original');
      await updateFile(projectId, '/test.txt', 'modified');

      const fileId = await getFileId(projectId, '/test.txt');
      expect(fileId).not.toBeNull();

      // Version 1 should contain original content
      const v1Content = await getVersion(projectId, fileId!, 1);
      expect(v1Content).toBe('original');

      // Version 2 (current) should contain modified content
      const v2Content = await getVersion(projectId, fileId!, 2);
      expect(v2Content).toBe('modified');
    });
  });

  describe('getVersion', () => {
    it('returns content for current version', async () => {
      await createFile(projectId, '/test.txt', 'current');

      const fileId = await getFileId(projectId, '/test.txt');
      const content = await getVersion(projectId, fileId!, 1);

      expect(content).toBe('current');
    });

    it('returns content for historical versions', async () => {
      await createFile(projectId, '/test.txt', 'first');
      await updateFile(projectId, '/test.txt', 'second');
      await updateFile(projectId, '/test.txt', 'third');

      const fileId = await getFileId(projectId, '/test.txt');

      expect(await getVersion(projectId, fileId!, 1)).toBe('first');
      expect(await getVersion(projectId, fileId!, 2)).toBe('second');
      expect(await getVersion(projectId, fileId!, 3)).toBe('third');
    });

    it('returns null for non-existent version', async () => {
      await createFile(projectId, '/test.txt', 'content');

      const fileId = await getFileId(projectId, '/test.txt');

      expect(await getVersion(projectId, fileId!, 0)).toBeNull();
      expect(await getVersion(projectId, fileId!, 2)).toBeNull();
      expect(await getVersion(projectId, fileId!, 999)).toBeNull();
    });

    it('returns null for non-existent fileId', async () => {
      const content = await getVersion(projectId, 'non_existent_file_id', 1);
      expect(content).toBeNull();
    });
  });

  describe('listVersions', () => {
    it('returns single version for new file', async () => {
      await createFile(projectId, '/test.txt', 'content');

      const fileId = await getFileId(projectId, '/test.txt');
      const versions = await listVersions(projectId, fileId!);

      expect(versions).toHaveLength(1);
      expect(versions[0].version).toBe(1);
      expect(versions[0].createdAt).toBeGreaterThan(0);
    });

    it('returns all versions in ascending order', async () => {
      await createFile(projectId, '/test.txt', 'v1');
      await updateFile(projectId, '/test.txt', 'v2');
      await updateFile(projectId, '/test.txt', 'v3');

      const fileId = await getFileId(projectId, '/test.txt');
      const versions = await listVersions(projectId, fileId!);

      expect(versions).toHaveLength(3);
      expect(versions.map(v => v.version)).toEqual([1, 2, 3]);
    });

    it('returns timestamps for each version', async () => {
      await createFile(projectId, '/test.txt', 'v1');

      // Small delay to ensure different timestamps
      await new Promise(r => setTimeout(r, 10));
      await updateFile(projectId, '/test.txt', 'v2');

      const fileId = await getFileId(projectId, '/test.txt');
      const versions = await listVersions(projectId, fileId!);

      expect(versions[0].createdAt).toBeGreaterThan(0);
      expect(versions[1].createdAt).toBeGreaterThanOrEqual(versions[0].createdAt);
    });

    it('returns empty array for non-existent fileId', async () => {
      const versions = await listVersions(projectId, 'non_existent_file_id');
      expect(versions).toEqual([]);
    });
  });

  describe('version sizes', () => {
    it('reports the stored content length of every version', async () => {
      await createFile(projectId, '/test.txt', 'abc');
      await updateFile(projectId, '/test.txt', 'abcdefgh');

      const fileId = await getFileId(projectId, '/test.txt');
      const versions = await listVersions(projectId, fileId!);

      expect(versions.map(v => v.size)).toEqual([3, 8]);
    });
  });

  describe('readVersion', () => {
    it('returns a past text version typed like readFileWithMeta', async () => {
      await createFile(projectId, '/test.txt', 'first');
      await updateFile(projectId, '/test.txt', 'second');

      expect(await readVersion(projectId, '/test.txt', 1)).toEqual({
        content: 'first',
        isBinary: false,
        mime: 'text/plain',
      });
      expect((await readVersion(projectId, '/test.txt', 2))?.content).toBe('second');
    });

    it('returns binary versions as base64 with a buffer', async () => {
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]);
      await writeFile(projectId, '/img.png', png);
      await writeFile(projectId, '/img.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 3, 4]));

      const v1 = await readVersion(projectId, '/img.png', 1);

      expect(v1?.isBinary).toBe(true);
      expect(v1?.mime).toBe('image/png');
      expect(new Uint8Array(v1!.buffer!)).toEqual(png);
    });

    it('returns null for a version that is not stored', async () => {
      await createFile(projectId, '/test.txt', 'only');

      expect(await readVersion(projectId, '/test.txt', 5)).toBeNull();
      expect(await readVersion(projectId, '/test.txt', 0)).toBeNull();
    });

    it('throws for missing paths and directories', async () => {
      await mkdir(projectId, '/dir');

      await expect(readVersion(projectId, '/missing.txt', 1)).rejects.toMatchObject({
        code: 'PATH_NOT_FOUND',
      });
      await expect(readVersion(projectId, '/dir', 1)).rejects.toMatchObject({
        code: 'NOT_A_FILE',
      });
    });
  });

  describe('namespaced lookups', () => {
    const namespace = '/minions/coder';

    it('resolves getFileMeta, getFileId and readVersion inside the namespace', async () => {
      await createFile(projectId, '/notes.md', 'root');
      await writeFile(projectId, '/notes.md', 'minion 1', namespace);
      await writeFile(projectId, '/notes.md', 'minion 2', namespace);

      expect((await getFileMeta(projectId, '/notes.md', namespace))?.version).toBe(2);
      expect((await getFileMeta(projectId, '/notes.md'))?.version).toBe(1);
      expect(await getFileId(projectId, '/notes.md', namespace)).toBe(
        await getFileId(projectId, '/minions/coder/notes.md')
      );
      expect((await readVersion(projectId, '/notes.md', 1, namespace))?.content).toBe('minion 1');
    });
  });

  describe('version preservation across operations', () => {
    it('preserves versions after rename', async () => {
      await createFile(projectId, '/old.txt', 'original');
      await updateFile(projectId, '/old.txt', 'modified');

      const fileId = await getFileId(projectId, '/old.txt');

      // Import rename for this test
      await rename(projectId, '/old.txt', '/new.txt');

      // fileId should still work (stable UUID)
      const versions = await listVersions(projectId, fileId!);
      expect(versions).toHaveLength(2);

      expect(await getVersion(projectId, fileId!, 1)).toBe('original');
      expect(await getVersion(projectId, fileId!, 2)).toBe('modified');
    });

    it('preserves versions after move', async () => {
      await createFile(projectId, '/src/file.txt', 'content v1');
      await updateFile(projectId, '/src/file.txt', 'content v2');

      const fileId = await getFileId(projectId, '/src/file.txt');

      await mkdir(projectId, '/dest');
      await rename(projectId, '/src/file.txt', '/dest/file.txt');

      const versions = await listVersions(projectId, fileId!);
      expect(versions).toHaveLength(2);
    });
  });
});
