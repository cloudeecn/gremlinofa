/**
 * IndexedDB Storage Adapter for Web and Android
 * Stores encrypted data in IndexedDB (encryption handled by encryptionService)
 */

import type {
  BatchGetResult,
  BatchSaveResult,
  BatchSaveRow,
  ColumnName,
  ExportPage,
  ExportRow,
  PartialExportRow,
  QueryFilters,
  QueryRow,
  RecordMetadata,
  StorageAdapter,
} from '../../shared/services/storage/StorageAdapter';
import { assertPageableFilters, Tables } from '../../shared/services/storage/StorageAdapter';

interface StoredRecord {
  id: string;
  encryptedData: string;
  timestamp?: string;
  parentId?: string;
  unencryptedData?: string;
}

/**
 * Filter a record to only include specified columns
 * Returns full record if columns is undefined/empty
 */
function filterColumns(row: ExportRow, columns?: ColumnName[]): PartialExportRow {
  if (!columns || columns.length === 0) {
    return row;
  }

  const result: PartialExportRow = {};
  for (const col of columns) {
    if (col in row) {
      result[col] = row[col];
    }
  }
  return result;
}

/**
 * Settles when the transaction commits. A request's `onsuccess` only says the
 * operation was applied inside the transaction, which can still abort (quota
 * at commit, a connection closed mid-flight) and roll the write back.
 */
function whenCommitted(transaction: IDBTransaction, failure: string): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => {
      const cause = transaction.error;
      reject(new Error(cause ? `${failure}: ${cause.name}: ${cause.message}` : failure));
    };
  });
}

function persistStorage() {
  navigator.storage?.persisted().then(persisted => {
    if (!persisted) {
      navigator.storage
        .persist()
        ?.then(isSuccess => {
          if (!isSuccess) console.warn('Unable to mark storage as persistant.');
        })
        .catch(e => {
          console.warn('Unable to mark storage as persistant.', e);
        });
    }
  });
}

export class IndexedDBAdapter implements StorageAdapter {
  private db: IDBDatabase | null = null;
  private readonly DB_NAME = 'chatbot';
  private readonly DB_VERSION = 6;

  async initialize(): Promise<void> {
    // Open IndexedDB
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.DB_NAME, this.DB_VERSION);
      let isBlocked = false;

      request.onerror = () => {
        reject(new Error(`Failed to open IndexedDB: ${request.error?.message ?? 'unknown error'}`));
      };

      // A tab still running an older build holds the database open. Waiting
      // for it would hang boot until that tab closes, with nothing saying why.
      request.onblocked = () => {
        isBlocked = true;
        reject(
          new Error(
            'Database upgrade blocked by another open GremlinOFA tab. Close other tabs and reload.'
          )
        );
      };

      request.onsuccess = () => {
        const db = request.result;
        if (isBlocked) {
          // The other tab let go after this boot already gave up
          db.close();
          return;
        }
        // Let a newer build in another tab upgrade instead of blocking it
        db.onversionchange = () => {
          db.close();
          this.db = null;
        };
        this.db = db;
        resolve();
      };

      request.onupgradeneeded = event => {
        const db = (event.target as IDBOpenDBRequest).result;

        // Create object stores for each table
        const tables = [
          Tables.API_DEFINITIONS,
          Tables.MODELS_CACHE,
          Tables.PROJECTS,
          Tables.CHATS,
          Tables.MINION_CHATS,
          Tables.MESSAGES,
          Tables.ATTACHMENTS,
          Tables.METADATA,
          Tables.VFS_META,
          Tables.VFS_FILES,
          Tables.VFS_VERSIONS,
        ];

        for (const table of tables) {
          if (!db.objectStoreNames.contains(table)) {
            const store = db.createObjectStore(table, { keyPath: 'id' });

            // Create indexes for efficient querying
            store.createIndex('timestamp', 'timestamp', { unique: false });
            store.createIndex('parentId', 'parentId', { unique: false });

            // Composite indexes for common queries
            store.createIndex('parentId_timestamp', ['parentId', 'timestamp'], {
              unique: false,
            });
          }
        }
      };
    });
  }

  async save(
    table: string,
    id: string,
    encryptedData: string,
    metadata: RecordMetadata
  ): Promise<void> {
    if (!this.db) {
      throw new Error('IndexedDB not initialized');
    }

    persistStorage();

    const record: StoredRecord = {
      id,
      encryptedData,
      timestamp: metadata.timestamp,
      parentId: metadata.parentId,
      unencryptedData: metadata.unencryptedData,
    };

    const transaction = this.db.transaction(table, 'readwrite');
    transaction.objectStore(table).put(record);
    return whenCommitted(transaction, `Failed to save record: ${id}`);
  }

  async get(
    table: string,
    id: string
  ): Promise<{ encryptedData: string; timestamp?: string; unencryptedData?: string } | null> {
    if (!this.db) {
      throw new Error('IndexedDB not initialized');
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction(table, 'readonly');
      const store = transaction.objectStore(table);
      const request = store.get(id);

      request.onsuccess = () => {
        const record = request.result as StoredRecord | undefined;
        if (!record) {
          resolve(null);
        } else {
          resolve({
            encryptedData: record.encryptedData,
            timestamp: record.timestamp,
            unencryptedData: record.unencryptedData,
          });
        }
      };

      request.onerror = () => reject(new Error(`Failed to get record: ${id}`));
    });
  }

  async query(table: string, filters?: QueryFilters): Promise<QueryRow[]> {
    if (!this.db) {
      throw new Error('IndexedDB not initialized');
    }
    assertPageableFilters(filters);
    const limit = filters?.limit;
    const before = filters?.before;
    const paged = limit !== undefined;
    const direction = paged || filters?.orderDirection !== 'asc' ? 'prev' : 'next';

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction(table, 'readonly');
      const store = transaction.objectStore(table);

      let request: IDBRequest;

      // Index cursors walk (index key, primary key), so 'prev' on a timestamp
      // index is already the paged (timestamp DESC, id DESC) order.
      if (filters?.parentId) {
        const index = store.index('parentId_timestamp');
        const range = IDBKeyRange.bound(
          [filters.parentId, ''],
          [filters.parentId, before ? before.timestamp : '\uffff'],
          false,
          false
        );
        request = index.openCursor(range, direction);
      } else if (paged || filters?.orderBy === 'timestamp') {
        const index = store.index('timestamp');
        const range = before ? IDBKeyRange.upperBound(before.timestamp) : null;
        request = index.openCursor(range, direction);
      } else {
        request = store.openCursor();
      }

      const results: QueryRow[] = [];

      request.onsuccess = event => {
        const cursor = (event.target as IDBRequest).result as IDBCursorWithValue | null;
        if (!cursor || (paged && results.length >= limit)) {
          resolve(results);
          return;
        }

        const record = cursor.value as StoredRecord;
        // Rows sharing the cursor's timestamp were partly served already.
        const alreadyServed =
          before !== undefined && record.timestamp === before.timestamp && record.id >= before.id;
        if (!alreadyServed) {
          results.push({
            encryptedData: record.encryptedData,
            unencryptedData: record.unencryptedData,
            ...(paged && { id: record.id, timestamp: record.timestamp }),
          });
        }
        cursor.continue();
      };

      request.onerror = () => reject(new Error(`Failed to query records in ${table}`));
    });
  }

  async delete(table: string, id: string): Promise<void> {
    if (!this.db) {
      throw new Error('IndexedDB not initialized');
    }

    const transaction = this.db.transaction(table, 'readwrite');
    transaction.objectStore(table).delete(id);
    return whenCommitted(transaction, `Failed to delete record: ${id}`);
  }

  async deleteMany(table: string, filters: QueryFilters): Promise<void> {
    if (!this.db) {
      throw new Error('IndexedDB not initialized');
    }

    const ids = await this.queryIds(table, filters);
    if (ids.length === 0) return;

    // One transaction: either every matching row goes or none does
    const transaction = this.db.transaction(table, 'readwrite');
    const store = transaction.objectStore(table);
    for (const id of ids) {
      store.delete(id);
    }
    return whenCommitted(transaction, `Failed to delete records in ${table}`);
  }

  async count(table: string, filters?: QueryFilters): Promise<number> {
    if (!this.db) {
      throw new Error('IndexedDB not initialized');
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction(table, 'readonly');
      const store = transaction.objectStore(table);

      let request: IDBRequest;

      if (filters?.parentId) {
        const index = store.index('parentId');
        const range = IDBKeyRange.only(filters.parentId);
        request = index.count(range);
      } else {
        request = store.count();
      }

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error(`Failed to count records in ${table}`));
    });
  }

  /**
   * Helper method to get IDs matching filters
   */
  private async queryIds(table: string, filters?: QueryFilters): Promise<string[]> {
    if (!this.db) {
      throw new Error('IndexedDB not initialized');
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction(table, 'readonly');
      const store = transaction.objectStore(table);

      let request: IDBRequest;

      if (filters?.parentId) {
        const index = store.index('parentId');
        const range = IDBKeyRange.only(filters.parentId);
        request = index.openKeyCursor(range);
      } else {
        request = store.openKeyCursor();
      }

      const ids: string[] = [];

      request.onsuccess = event => {
        const cursor = (event.target as IDBRequest).result as IDBCursor | null;

        if (cursor) {
          ids.push(cursor.key as string);
          cursor.continue();
        } else {
          resolve(ids);
        }
      };

      request.onerror = () => reject(new Error(`Failed to query IDs in ${table}`));
    });
  }

  /**
   * Clear all data (for testing/reset)
   */
  async clearAll(): Promise<void> {
    if (!this.db) {
      throw new Error('IndexedDB not initialized');
    }

    // Every table, including minion_chats and the vfs_* stores, in one
    // transaction — a partial clear lets a stale VFS tree shadow a
    // subsequently imported one.
    const tables = Object.values(Tables);
    const transaction = this.db.transaction(tables, 'readwrite');
    for (const table of tables) {
      transaction.objectStore(table).clear();
    }
    return whenCommitted(transaction, 'Failed to clear storage');
  }

  /** Row limit per page (match remote backend) */
  private static EXPORT_ROW_LIMIT = 200;
  /** Size limit per page in characters (match remote backend) */
  private static EXPORT_SIZE_LIMIT = 20_000_000;

  /**
   * Export records with cursor-based pagination
   * Uses IDBKeyRange.lowerBound for efficient cursor positioning
   * When columns is provided, filters results to only include those columns
   */
  async exportPaginated(
    table: string,
    afterId?: string,
    columns?: ColumnName[]
  ): Promise<ExportPage> {
    if (!this.db) {
      throw new Error('IndexedDB not initialized');
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction(table, 'readonly');
      const store = transaction.objectStore(table);

      // Use IDBKeyRange.lowerBound for cursor positioning (exclusive)
      const range = afterId ? IDBKeyRange.lowerBound(afterId, true) : undefined;
      const request = store.openCursor(range);

      const rows: PartialExportRow[] = [];
      let totalSize = 0;

      request.onsuccess = event => {
        const cursor = (event.target as IDBRequest).result as IDBCursorWithValue | null;

        if (cursor) {
          // Check row limit
          if (rows.length >= IndexedDBAdapter.EXPORT_ROW_LIMIT) {
            resolve({ rows: rows as ExportRow[], hasMore: true });
            return;
          }

          const record = cursor.value as StoredRecord;

          // Calculate row size (based on full record for consistent pagination)
          const rowSize =
            record.id.length +
            record.encryptedData.length +
            (record.unencryptedData?.length ?? 0) +
            (record.timestamp?.length ?? 0) +
            (record.parentId?.length ?? 0);

          // Check size limit (allow at least one row)
          if (rows.length > 0 && totalSize + rowSize > IndexedDBAdapter.EXPORT_SIZE_LIMIT) {
            resolve({ rows: rows as ExportRow[], hasMore: true });
            return;
          }

          totalSize += rowSize;

          const fullRow: ExportRow = {
            id: record.id,
            encryptedData: record.encryptedData,
            timestamp: record.timestamp,
            parentId: record.parentId,
            unencryptedData: record.unencryptedData,
          };

          rows.push(filterColumns(fullRow, columns));

          cursor.continue();
        } else {
          // Cursor exhausted
          resolve({ rows: rows as ExportRow[], hasMore: false });
        }
      };

      request.onerror = () => reject(new Error(`Failed to export records from ${table}`));
    });
  }

  /**
   * Batch save multiple records in a single transaction
   * Uses bulk put operations for efficiency
   */
  async batchSave(
    table: string,
    rows: BatchSaveRow[],
    skipExisting: boolean
  ): Promise<BatchSaveResult> {
    if (!this.db) {
      throw new Error('IndexedDB not initialized');
    }

    persistStorage();

    if (rows.length === 0) {
      return { saved: 0, skipped: 0 };
    }

    const transaction = this.db.transaction(table, 'readwrite');
    const store = transaction.objectStore(table);

    let saved = 0;
    let skipped = 0;
    // An unhandled request error aborts the transaction; this names the row.
    let failedRowId: string | null = null;

    const put = (row: BatchSaveRow) => {
      const putRequest = store.put({
        id: row.id,
        encryptedData: row.encryptedData,
        timestamp: row.timestamp,
        parentId: row.parentId,
        unencryptedData: row.unencryptedData,
      });
      putRequest.onsuccess = () => {
        saved++;
      };
      putRequest.onerror = () => {
        failedRowId ??= row.id;
      };
    };

    for (const row of rows) {
      if (!skipExisting) {
        put(row);
        continue;
      }
      const getRequest = store.get(row.id);
      getRequest.onsuccess = () => {
        if (getRequest.result) {
          skipped++;
        } else {
          put(row);
        }
      };
      getRequest.onerror = () => {
        failedRowId ??= row.id;
      };
    }

    try {
      await whenCommitted(transaction, `Failed to batch save to ${table}`);
    } catch (e) {
      if (failedRowId === null) throw e;
      throw new Error(`Failed to batch save to ${table}: row '${failedRowId}' write failed`, {
        cause: e,
      });
    }
    return { saved, skipped };
  }

  /**
   * Batch get multiple records by IDs
   * Uses individual get() calls within a single transaction (idiomatic IndexedDB pattern)
   * When columns is provided, filters results to only include those columns
   */
  async batchGet(table: string, ids: string[], columns?: ColumnName[]): Promise<BatchGetResult> {
    if (!this.db) {
      throw new Error('IndexedDB not initialized');
    }

    if (ids.length === 0) {
      return { rows: [] };
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction(table, 'readonly');
      const store = transaction.objectStore(table);

      const rows: PartialExportRow[] = [];
      let pending = ids.length;

      const checkComplete = () => {
        if (pending === 0) {
          resolve({ rows });
        }
      };

      for (const id of ids) {
        const request = store.get(id);
        request.onsuccess = () => {
          const record = request.result as StoredRecord | undefined;
          if (record) {
            const fullRow: ExportRow = {
              id: record.id,
              encryptedData: record.encryptedData,
              timestamp: record.timestamp,
              parentId: record.parentId,
              unencryptedData: record.unencryptedData,
            };
            rows.push(filterColumns(fullRow, columns));
          }
          // Missing IDs are silently ignored (per interface spec)
          pending--;
          checkComplete();
        };
        request.onerror = () => {
          pending--;
          checkComplete();
        };
      }

      transaction.onerror = () => reject(new Error(`Failed to batch get from ${table}`));
    });
  }

  /**
   * Get storage quota information using the Storage API
   * Returns usage and quota in bytes, or null if the API is unavailable
   */
  async getStorageQuota(): Promise<{ usage: number; quota: number } | null> {
    const estimate = (await navigator?.storage?.estimate()) ?? null;

    return {
      usage: estimate.usage ?? NaN,
      quota: estimate.quota ?? NaN,
    };
  }
}
