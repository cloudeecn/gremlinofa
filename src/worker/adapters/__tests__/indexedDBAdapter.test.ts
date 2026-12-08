// @vitest-environment node
/**
 * Unit tests for IndexedDBAdapter
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { IndexedDBAdapter } from '../IndexedDBAdapter';
import { Tables, type QueryFilters } from '../../../shared/services/storage/StorageAdapter';

// Set up fake-indexeddb globally
beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
});

afterEach(async () => {
  // Clean up IndexedDB
  const databases = await indexedDB.databases?.();
  if (databases) {
    for (const db of databases) {
      if (db.name) {
        indexedDB.deleteDatabase(db.name);
      }
    }
  }
});

describe('IndexedDBAdapter', () => {
  let adapter: IndexedDBAdapter;

  beforeEach(async () => {
    adapter = new IndexedDBAdapter();
    await adapter.initialize();
  });

  describe('paged query', () => {
    // Seven chats in p1; c3, c4 and c5 share one timestamp.
    const timestamps: Record<string, string> = {
      c1: '2024-01-01T00:00:00.000Z',
      c2: '2024-01-02T00:00:00.000Z',
      c3: '2024-01-03T00:00:00.000Z',
      c4: '2024-01-03T00:00:00.000Z',
      c5: '2024-01-03T00:00:00.000Z',
      c6: '2024-01-04T00:00:00.000Z',
      c7: '2024-01-05T00:00:00.000Z',
    };
    const newestFirst = ['c7', 'c6', 'c5', 'c4', 'c3', 'c2', 'c1'];

    beforeEach(async () => {
      // Insertion order differs from page order
      for (const id of ['c4', 'c1', 'c7', 'c3', 'c6', 'c5', 'c2']) {
        await adapter.save(Tables.CHATS, id, `blob_${id}`, {
          parentId: 'p1',
          timestamp: timestamps[id],
        });
      }
      await adapter.save(Tables.CHATS, 'other', 'blob_other', {
        parentId: 'p2',
        timestamp: '2024-01-06T00:00:00.000Z',
      });
    });

    async function readAllPages(pageSize: number, filters: QueryFilters = { parentId: 'p1' }) {
      const ids: string[] = [];
      let before: { timestamp: string; id: string } | undefined;
      for (;;) {
        const page = await adapter.query(Tables.CHATS, { ...filters, limit: pageSize, before });
        expect(page.length).toBeLessThanOrEqual(pageSize);
        ids.push(...page.map(row => row.id!));
        if (page.length < pageSize) return ids;
        const last = page[page.length - 1];
        before = { timestamp: last.timestamp!, id: last.id! };
      }
    }

    it('returns the newest page with id and timestamp', async () => {
      const page = await adapter.query(Tables.CHATS, { parentId: 'p1', limit: 2 });
      expect(page).toEqual([
        {
          id: 'c7',
          timestamp: timestamps.c7,
          encryptedData: 'blob_c7',
          unencryptedData: undefined,
        },
        {
          id: 'c6',
          timestamp: timestamps.c6,
          encryptedData: 'blob_c6',
          unencryptedData: undefined,
        },
      ]);
    });

    it('covers every row once across pages, including timestamp ties', async () => {
      for (const pageSize of [1, 2, 3, 4, 7, 50]) {
        expect(await readAllPages(pageSize)).toEqual(newestFirst);
      }
    });

    it('pages a whole table when no parentId is given', async () => {
      expect(await readAllPages(3, {})).toEqual(['other', ...newestFirst]);
    });

    it('leaves id and timestamp off unpaged rows', async () => {
      const rows = await adapter.query(Tables.CHATS, { parentId: 'p2' });
      expect(rows).toEqual([{ encryptedData: 'blob_other', unencryptedData: undefined }]);
    });

    it('rejects ascending pages, bad limits and a cursor without a limit', async () => {
      await expect(
        adapter.query(Tables.CHATS, { limit: 2, orderDirection: 'asc' })
      ).rejects.toThrow(/newest first/);
      await expect(adapter.query(Tables.CHATS, { limit: 0 })).rejects.toThrow(/positive integer/);
      await expect(
        adapter.query(Tables.CHATS, { before: { timestamp: timestamps.c3, id: 'c3' } })
      ).rejects.toThrow(/requires `limit`/);
    });
  });

  describe('exportPaginated', () => {
    it('should return empty rows on empty table', async () => {
      const result = await adapter.exportPaginated(Tables.PROJECTS);

      expect(result).toEqual({ rows: [], hasMore: false });
    });

    it('should filter columns when columns parameter is provided', async () => {
      await adapter.save(Tables.PROJECTS, 'proj-1', 'encrypted-data-1', {
        timestamp: '2024-01-15T10:00:00Z',
        parentId: 'parent-1',
        unencryptedData: '{"version":1}',
      });

      // Request only id and timestamp columns
      const result = await adapter.exportPaginated(Tables.PROJECTS, undefined, ['id', 'timestamp']);

      expect(result.hasMore).toBe(false);
      expect(result.rows).toHaveLength(1);

      const row = result.rows[0];
      expect(row.id).toBe('proj-1');
      expect(row.timestamp).toBe('2024-01-15T10:00:00Z');
      // These should NOT be present
      expect(row.encryptedData).toBeUndefined();
      expect(row.parentId).toBeUndefined();
      expect(row.unencryptedData).toBeUndefined();
    });

    it('should return all columns when columns parameter is empty array', async () => {
      await adapter.save(Tables.PROJECTS, 'proj-1', 'encrypted-data-1', {
        timestamp: '2024-01-15T10:00:00Z',
      });

      const result = await adapter.exportPaginated(Tables.PROJECTS, undefined, []);

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].id).toBe('proj-1');
      expect(result.rows[0].encryptedData).toBe('encrypted-data-1');
      expect(result.rows[0].timestamp).toBe('2024-01-15T10:00:00Z');
    });

    it('should return all columns when columns parameter is undefined', async () => {
      await adapter.save(Tables.PROJECTS, 'proj-1', 'encrypted-data-1', {
        timestamp: '2024-01-15T10:00:00Z',
      });

      const result = await adapter.exportPaginated(Tables.PROJECTS);

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].id).toBe('proj-1');
      expect(result.rows[0].encryptedData).toBe('encrypted-data-1');
      expect(result.rows[0].timestamp).toBe('2024-01-15T10:00:00Z');
    });

    it('should return all records when under limit', async () => {
      // Insert test records
      await adapter.save(Tables.PROJECTS, 'proj-1', 'encrypted-data-1', {
        timestamp: '2024-01-15T10:00:00Z',
      });
      await adapter.save(Tables.PROJECTS, 'proj-2', 'encrypted-data-2', {
        timestamp: '2024-01-15T11:00:00Z',
        parentId: 'parent-1',
      });
      await adapter.save(Tables.PROJECTS, 'proj-3', 'encrypted-data-3', {
        unencryptedData: '{"version":1}',
      });

      const result = await adapter.exportPaginated(Tables.PROJECTS);

      expect(result.hasMore).toBe(false);
      expect(result.rows).toHaveLength(3);

      // Results should be sorted by id (primary key order)
      const ids = result.rows.map(r => r.id);
      expect(ids).toContain('proj-1');
      expect(ids).toContain('proj-2');
      expect(ids).toContain('proj-3');

      // Check that metadata is included
      const proj2 = result.rows.find(r => r.id === 'proj-2');
      expect(proj2).toBeDefined();
      expect(proj2?.encryptedData).toBe('encrypted-data-2');
      expect(proj2?.timestamp).toBe('2024-01-15T11:00:00Z');
      expect(proj2?.parentId).toBe('parent-1');

      const proj3 = result.rows.find(r => r.id === 'proj-3');
      expect(proj3?.unencryptedData).toBe('{"version":1}');
    });

    it('should respect afterId cursor and return remaining records', async () => {
      // Insert records with sortable IDs
      await adapter.save(Tables.MESSAGES, 'msg-a', 'data-a', {});
      await adapter.save(Tables.MESSAGES, 'msg-b', 'data-b', {});
      await adapter.save(Tables.MESSAGES, 'msg-c', 'data-c', {});
      await adapter.save(Tables.MESSAGES, 'msg-d', 'data-d', {});

      // Get records after 'msg-b' (exclusive)
      const result = await adapter.exportPaginated(Tables.MESSAGES, 'msg-b');

      expect(result.hasMore).toBe(false);
      // Should only include msg-c and msg-d
      expect(result.rows).toHaveLength(2);

      const ids = result.rows.map(r => r.id);
      expect(ids).not.toContain('msg-a');
      expect(ids).not.toContain('msg-b');
      expect(ids).toContain('msg-c');
      expect(ids).toContain('msg-d');
    });

    it('should return hasMore=true when row limit reached', async () => {
      // We need to override the row limit for testing
      // Since we can't easily access private static, we'll insert 201 records
      const promises = [];
      for (let i = 0; i < 201; i++) {
        const id = `msg-${String(i).padStart(5, '0')}`;
        promises.push(adapter.save(Tables.MESSAGES, id, 'data', {}));
      }
      await Promise.all(promises);

      const result = await adapter.exportPaginated(Tables.MESSAGES);

      expect(result.hasMore).toBe(true);
      expect(result.rows).toHaveLength(200);
    });

    it('should support pagination through multiple pages', async () => {
      // Insert 250 records
      const promises = [];
      for (let i = 0; i < 250; i++) {
        const id = `rec-${String(i).padStart(5, '0')}`;
        promises.push(adapter.save(Tables.PROJECTS, id, `data-${i}`, {}));
      }
      await Promise.all(promises);

      // First page
      const page1 = await adapter.exportPaginated(Tables.PROJECTS);
      expect(page1.hasMore).toBe(true);
      expect(page1.rows).toHaveLength(200);

      // Second page using last ID as cursor
      const lastId = page1.rows[page1.rows.length - 1].id;
      const page2 = await adapter.exportPaginated(Tables.PROJECTS, lastId);

      expect(page2.hasMore).toBe(false);
      expect(page2.rows).toHaveLength(50);

      // Verify no overlap
      const page1Ids = new Set(page1.rows.map(r => r.id));
      for (const row of page2.rows) {
        expect(page1Ids.has(row.id)).toBe(false);
      }
    });

    it('should return empty when afterId is past all records', async () => {
      await adapter.save(Tables.PROJECTS, 'proj-1', 'data', {});
      await adapter.save(Tables.PROJECTS, 'proj-2', 'data', {});

      // Use an afterId that's greater than all records
      const result = await adapter.exportPaginated(Tables.PROJECTS, 'zzz-9999');

      expect(result).toEqual({ rows: [], hasMore: false });
    });
  });

  describe('batchSave', () => {
    it('should return {saved: 0, skipped: 0} for empty rows array', async () => {
      const result = await adapter.batchSave(Tables.PROJECTS, [], true);

      expect(result).toEqual({ saved: 0, skipped: 0 });
    });

    it('should insert multiple records', async () => {
      const rows = [
        { id: 'proj-1', encryptedData: 'data-1', timestamp: '2024-01-15T10:00:00Z' },
        { id: 'proj-2', encryptedData: 'data-2', parentId: 'parent-1' },
        { id: 'proj-3', encryptedData: 'data-3', unencryptedData: '{"v":1}' },
      ];

      const result = await adapter.batchSave(Tables.PROJECTS, rows, false);

      expect(result).toEqual({ saved: 3, skipped: 0 });

      // Verify records were saved
      const saved1 = await adapter.get(Tables.PROJECTS, 'proj-1');
      expect(saved1?.encryptedData).toBe('data-1');

      const saved2 = await adapter.get(Tables.PROJECTS, 'proj-2');
      expect(saved2?.encryptedData).toBe('data-2');

      const saved3 = await adapter.get(Tables.PROJECTS, 'proj-3');
      expect(saved3?.encryptedData).toBe('data-3');
      expect(saved3?.unencryptedData).toBe('{"v":1}');
    });

    it('should skip existing records when skipExisting is true', async () => {
      // Pre-insert some records
      await adapter.save(Tables.MESSAGES, 'msg-1', 'original-data-1', {});
      await adapter.save(Tables.MESSAGES, 'msg-2', 'original-data-2', {});

      const rows = [
        { id: 'msg-1', encryptedData: 'new-data-1' }, // existing
        { id: 'msg-2', encryptedData: 'new-data-2' }, // existing
        { id: 'msg-3', encryptedData: 'new-data-3' }, // new
      ];

      const result = await adapter.batchSave(Tables.MESSAGES, rows, true);

      expect(result).toEqual({ saved: 1, skipped: 2 });

      // Verify existing records are unchanged
      const saved1 = await adapter.get(Tables.MESSAGES, 'msg-1');
      expect(saved1?.encryptedData).toBe('original-data-1');

      const saved2 = await adapter.get(Tables.MESSAGES, 'msg-2');
      expect(saved2?.encryptedData).toBe('original-data-2');

      // Verify new record was saved
      const saved3 = await adapter.get(Tables.MESSAGES, 'msg-3');
      expect(saved3?.encryptedData).toBe('new-data-3');
    });

    it('should overwrite existing records when skipExisting is false', async () => {
      // Pre-insert some records
      await adapter.save(Tables.MESSAGES, 'msg-1', 'original-data-1', {});
      await adapter.save(Tables.MESSAGES, 'msg-2', 'original-data-2', {});

      const rows = [
        { id: 'msg-1', encryptedData: 'new-data-1' },
        { id: 'msg-2', encryptedData: 'new-data-2' },
        { id: 'msg-3', encryptedData: 'new-data-3' },
      ];

      const result = await adapter.batchSave(Tables.MESSAGES, rows, false);

      expect(result).toEqual({ saved: 3, skipped: 0 });

      // Verify all records were updated/inserted
      const saved1 = await adapter.get(Tables.MESSAGES, 'msg-1');
      expect(saved1?.encryptedData).toBe('new-data-1');

      const saved2 = await adapter.get(Tables.MESSAGES, 'msg-2');
      expect(saved2?.encryptedData).toBe('new-data-2');

      const saved3 = await adapter.get(Tables.MESSAGES, 'msg-3');
      expect(saved3?.encryptedData).toBe('new-data-3');
    });

    it('should handle large batches', async () => {
      const rows = [];
      for (let i = 0; i < 500; i++) {
        rows.push({
          id: `msg-${String(i).padStart(5, '0')}`,
          encryptedData: `data-${i}`,
          timestamp: new Date(Date.now() + i * 1000).toISOString(),
        });
      }

      const result = await adapter.batchSave(Tables.MESSAGES, rows, false);

      expect(result).toEqual({ saved: 500, skipped: 0 });

      // Verify count
      const count = await adapter.count(Tables.MESSAGES);
      expect(count).toBe(500);
    });

    it('should preserve all metadata fields', async () => {
      const rows = [
        {
          id: 'msg-full',
          encryptedData: 'encrypted-content',
          timestamp: '2024-01-15T10:30:00Z',
          parentId: 'chat-123',
          unencryptedData: '{"role":"user","hasAttachments":true}',
        },
      ];

      await adapter.batchSave(Tables.MESSAGES, rows, false);

      // Export to verify all fields were saved
      const exported = await adapter.exportPaginated(Tables.MESSAGES);
      expect(exported.rows).toHaveLength(1);

      const saved = exported.rows[0];
      expect(saved.id).toBe('msg-full');
      expect(saved.encryptedData).toBe('encrypted-content');
      expect(saved.timestamp).toBe('2024-01-15T10:30:00Z');
      expect(saved.parentId).toBe('chat-123');
      expect(saved.unencryptedData).toBe('{"role":"user","hasAttachments":true}');
    });

    it('should handle mixed existing and new records with skipExisting true', async () => {
      // Pre-insert every other record
      for (let i = 0; i < 10; i += 2) {
        await adapter.save(Tables.CHATS, `chat-${i}`, `original-${i}`, {});
      }

      const rows = [];
      for (let i = 0; i < 10; i++) {
        rows.push({ id: `chat-${i}`, encryptedData: `new-${i}` });
      }

      const result = await adapter.batchSave(Tables.CHATS, rows, true);

      expect(result.saved).toBe(5); // 5 new records
      expect(result.skipped).toBe(5); // 5 existing records

      // Verify original records unchanged
      const chat0 = await adapter.get(Tables.CHATS, 'chat-0');
      expect(chat0?.encryptedData).toBe('original-0');

      // Verify new records inserted
      const chat1 = await adapter.get(Tables.CHATS, 'chat-1');
      expect(chat1?.encryptedData).toBe('new-1');
    });
  });

  describe('batchGet', () => {
    it('should return empty rows for empty ids array', async () => {
      const result = await adapter.batchGet(Tables.PROJECTS, []);

      expect(result).toEqual({ rows: [] });
    });

    it('should return all matching records', async () => {
      await adapter.save(Tables.MESSAGES, 'msg-1', 'data-1', { timestamp: '2024-01-01T00:00:00Z' });
      await adapter.save(Tables.MESSAGES, 'msg-2', 'data-2', { parentId: 'chat-1' });
      await adapter.save(Tables.MESSAGES, 'msg-3', 'data-3', {});

      const result = await adapter.batchGet(Tables.MESSAGES, ['msg-1', 'msg-3']);

      expect(result.rows).toHaveLength(2);
      const ids = result.rows.map(r => r.id);
      expect(ids).toContain('msg-1');
      expect(ids).toContain('msg-3');
    });

    it('should silently ignore missing IDs', async () => {
      await adapter.save(Tables.MESSAGES, 'msg-1', 'data-1', {});

      const result = await adapter.batchGet(Tables.MESSAGES, ['msg-1', 'msg-nonexistent', 'msg-2']);

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].id).toBe('msg-1');
    });

    it('should filter columns when columns parameter is provided', async () => {
      await adapter.save(Tables.PROJECTS, 'proj-1', 'encrypted-data-1', {
        timestamp: '2024-01-15T10:00:00Z',
        parentId: 'parent-1',
        unencryptedData: '{"version":1}',
      });

      // Request only id and encryptedData columns
      const result = await adapter.batchGet(Tables.PROJECTS, ['proj-1'], ['id', 'encryptedData']);

      expect(result.rows).toHaveLength(1);

      const row = result.rows[0];
      expect(row.id).toBe('proj-1');
      expect(row.encryptedData).toBe('encrypted-data-1');
      // These should NOT be present
      expect(row.timestamp).toBeUndefined();
      expect(row.parentId).toBeUndefined();
      expect(row.unencryptedData).toBeUndefined();
    });

    it('should return all columns when columns parameter is empty array', async () => {
      await adapter.save(Tables.PROJECTS, 'proj-1', 'encrypted-data-1', {
        timestamp: '2024-01-15T10:00:00Z',
      });

      const result = await adapter.batchGet(Tables.PROJECTS, ['proj-1'], []);

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].id).toBe('proj-1');
      expect(result.rows[0].encryptedData).toBe('encrypted-data-1');
      expect(result.rows[0].timestamp).toBe('2024-01-15T10:00:00Z');
    });

    it('should return all columns when columns parameter is undefined', async () => {
      await adapter.save(Tables.PROJECTS, 'proj-1', 'encrypted-data-1', {
        timestamp: '2024-01-15T10:00:00Z',
        parentId: 'parent-1',
      });

      const result = await adapter.batchGet(Tables.PROJECTS, ['proj-1']);

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].id).toBe('proj-1');
      expect(result.rows[0].encryptedData).toBe('encrypted-data-1');
      expect(result.rows[0].timestamp).toBe('2024-01-15T10:00:00Z');
      expect(result.rows[0].parentId).toBe('parent-1');
    });
  });

  describe('integration: exportPaginated + batchSave', () => {
    it('should roundtrip data correctly', async () => {
      // Create original data
      const originalRows = [
        {
          id: 'proj-1',
          encryptedData: 'data-1',
          timestamp: '2024-01-01T00:00:00Z',
        },
        {
          id: 'proj-2',
          encryptedData: 'data-2',
          parentId: 'parent-1',
        },
        {
          id: 'proj-3',
          encryptedData: 'data-3',
          unencryptedData: '{"v":2}',
        },
      ];

      // Save via batchSave
      await adapter.batchSave(Tables.PROJECTS, originalRows, false);

      // Export
      const exported = await adapter.exportPaginated(Tables.PROJECTS);

      // Clear and reimport
      await adapter.clearAll();
      const reimportResult = await adapter.batchSave(Tables.PROJECTS, exported.rows, false);

      expect(reimportResult.saved).toBe(3);

      // Verify data integrity
      const finalExport = await adapter.exportPaginated(Tables.PROJECTS);

      for (const original of originalRows) {
        const reimported = finalExport.rows.find(r => r.id === original.id);
        expect(reimported).toBeDefined();
        expect(reimported?.encryptedData).toBe(original.encryptedData);
        expect(reimported?.timestamp).toBe(original.timestamp);
        expect(reimported?.parentId).toBe(original.parentId);
        expect(reimported?.unencryptedData).toBe(original.unencryptedData);
      }
    });
  });

  describe('clearAll', () => {
    it('clears every table, including minion_chats and the vfs_* stores', async () => {
      // A partial clear used to leave minion_chats + vfs_* behind — the
      // stale vfs_meta tree then shadowed a subsequently imported one.
      const allTables = Object.values(Tables);
      for (const table of allTables) {
        await adapter.save(table, `row_${table}`, 'payload', {
          timestamp: '2024-01-01T00:00:00Z',
        });
      }

      await adapter.clearAll();

      for (const table of allTables) {
        const page = await adapter.exportPaginated(table);
        expect(page.rows, `table ${table} should be empty`).toEqual([]);
      }
    });
  });

  // A request can succeed and its transaction still abort (quota at commit).
  // The write is rolled back then, so the adapter must not report success.
  describe('transaction aborted after its requests succeeded', () => {
    const meta = { timestamp: '2024-01-01T00:00:00Z' };

    /** Abort the transaction as soon as the first `method` request succeeds. */
    function abortAfterFirst(method: 'put' | 'delete' | 'clear') {
      const original = IDBObjectStore.prototype[method] as (
        this: IDBObjectStore,
        ...args: unknown[]
      ) => IDBRequest;
      let armed = true;
      vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (
        this: IDBObjectStore,
        ...args: unknown[]
      ) {
        const request = original.apply(this, args);
        if (armed) {
          armed = false;
          request.addEventListener('success', () => request.transaction?.abort());
        }
        return request;
      });
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('save rejects and stores nothing', async () => {
      abortAfterFirst('put');

      await expect(adapter.save(Tables.CHATS, 'c1', 'payload', meta)).rejects.toThrow(
        'Failed to save record: c1'
      );
      expect(await adapter.get(Tables.CHATS, 'c1')).toBeNull();
    });

    it('delete rejects and keeps the row', async () => {
      await adapter.save(Tables.CHATS, 'c1', 'payload', meta);
      abortAfterFirst('delete');

      await expect(adapter.delete(Tables.CHATS, 'c1')).rejects.toThrow(
        'Failed to delete record: c1'
      );
      expect(await adapter.get(Tables.CHATS, 'c1')).not.toBeNull();
    });

    it('deleteMany rejects and keeps every row', async () => {
      for (const id of ['c1', 'c2', 'c3']) {
        await adapter.save(Tables.CHATS, id, 'payload', { ...meta, parentId: 'p1' });
      }
      abortAfterFirst('delete');

      await expect(adapter.deleteMany(Tables.CHATS, { parentId: 'p1' })).rejects.toThrow(
        'Failed to delete records in chats'
      );
      expect(await adapter.count(Tables.CHATS, { parentId: 'p1' })).toBe(3);
    });

    it.each([false, true])('batchSave rejects and stores nothing (skipExisting %s)', async skip => {
      abortAfterFirst('put');
      const rows = ['c1', 'c2', 'c3'].map(id => ({ id, encryptedData: 'payload' }));

      await expect(adapter.batchSave(Tables.CHATS, rows, skip)).rejects.toThrow(
        'Failed to batch save to chats'
      );
      expect(await adapter.count(Tables.CHATS)).toBe(0);
    });

    it('clearAll rejects and leaves every table intact', async () => {
      const allTables = Object.values(Tables);
      for (const table of allTables) {
        await adapter.save(table, `row_${table}`, 'payload', meta);
      }
      abortAfterFirst('clear');

      await expect(adapter.clearAll()).rejects.toThrow('Failed to clear storage');
      for (const table of allTables) {
        expect(await adapter.count(table), `table ${table}`).toBe(1);
      }
    });
  });
});

describe('IndexedDBAdapter open', () => {
  /** Open `chatbot` at `version` the way an older build would: no versionchange handler. */
  function openRaw(version: number): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('chatbot', version);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  it('fails with a close-other-tabs message when an older tab blocks the upgrade', async () => {
    const oldTab = await openRaw(1);
    await expect(new IndexedDBAdapter().initialize()).rejects.toThrow(
      'Database upgrade blocked by another open GremlinOFA tab'
    );
    oldTab.close();
  });

  it('lets a newer build upgrade instead of blocking it', async () => {
    const adapter = new IndexedDBAdapter();
    await adapter.initialize();

    const newer = await openRaw(100);
    expect(newer.version).toBe(100);
    newer.close();
    await expect(adapter.count(Tables.PROJECTS)).rejects.toThrow('IndexedDB not initialized');
  });
});
