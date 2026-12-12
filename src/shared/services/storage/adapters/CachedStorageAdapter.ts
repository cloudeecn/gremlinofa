import type {
  StorageAdapter,
  QueryFilters,
  RecordMetadata,
  ColumnName,
  ExportPage,
  BatchSaveRow,
  BatchSaveResult,
  BatchGetResult,
} from '../StorageAdapter';

type GetResult = { encryptedData: string; timestamp?: string; unencryptedData?: string } | null;

interface CacheEntry {
  value: GetResult;
  expiry: number;
}

/** A `get` waiting on the inner adapter. A write to its key marks it stale. */
interface PendingRead {
  stale: boolean;
}

const TTL = 10_000;
const SWEEP_INTERVAL = 20_000;

/**
 * Decorator that adds a short-lived in-memory cache to `get()` lookups.
 * Range reads (`query`, `exportPaginated`, etc.) bypass the cache entirely.
 * Writes invalidate affected keys; a lazy sweep clears dangling entries.
 *
 * A write invalidates its keys both before and after the inner write, and
 * marks the reads in flight on those keys stale. A read that overlaps a write
 * may have been answered with the old row, so it isn't cached: callers such
 * as `UnifiedStorage.patchProject` read under a lock and trust the cache to
 * hold nothing older than the last write.
 */
export class CachedStorageAdapter implements StorageAdapter {
  private inner: StorageAdapter;
  private cache = new Map<string, CacheEntry>();
  private pendingReads = new Map<string, Set<PendingRead>>();
  private lastSweep = Date.now();

  constructor(inner: StorageAdapter) {
    this.inner = inner;
  }

  private cacheKey(table: string, id: string): string {
    return `${table}:${id}`;
  }

  private sweep(): void {
    const now = Date.now();
    if (now - this.lastSweep < SWEEP_INTERVAL) return;
    for (const [key, entry] of this.cache) {
      if (now >= entry.expiry) {
        this.cache.delete(key);
      }
    }
    this.lastSweep = now;
  }

  private invalidateKey(key: string): void {
    this.cache.delete(key);
    for (const read of this.pendingReads.get(key) ?? []) {
      read.stale = true;
    }
  }

  private invalidateTable(table: string): void {
    const prefix = `${table}:`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
    for (const [key, reads] of this.pendingReads) {
      if (!key.startsWith(prefix)) continue;
      for (const read of reads) read.stale = true;
    }
  }

  private invalidateAll(): void {
    this.cache.clear();
    for (const reads of this.pendingReads.values()) {
      for (const read of reads) read.stale = true;
    }
  }

  // --- Cached read ---

  async get(table: string, id: string): Promise<GetResult> {
    const key = this.cacheKey(table, id);
    const now = Date.now();
    const cached = this.cache.get(key);
    if (cached && now < cached.expiry) {
      return cached.value;
    }
    if (cached) {
      this.cache.delete(key);
    }

    const read: PendingRead = { stale: false };
    let reads = this.pendingReads.get(key);
    if (!reads) {
      reads = new Set();
      this.pendingReads.set(key, reads);
    }
    reads.add(read);
    try {
      const result = await this.inner.get(table, id);
      if (!read.stale) {
        this.cache.set(key, { value: result, expiry: now + TTL });
      }
      return result;
    } finally {
      reads.delete(read);
      if (reads.size === 0) this.pendingReads.delete(key);
    }
  }

  // --- Passthrough reads ---

  query(
    table: string,
    filters?: QueryFilters
  ): Promise<Array<{ encryptedData: string; unencryptedData?: string }>> {
    return this.inner.query(table, filters);
  }

  count(table: string, filters?: QueryFilters): Promise<number> {
    return this.inner.count(table, filters);
  }

  exportPaginated(table: string, afterId?: string, columns?: ColumnName[]): Promise<ExportPage> {
    return this.inner.exportPaginated(table, afterId, columns);
  }

  batchGet(table: string, ids: string[], columns?: ColumnName[]): Promise<BatchGetResult> {
    return this.inner.batchGet(table, ids, columns);
  }

  getStorageQuota(): Promise<{ usage: number; quota: number } | null> {
    return this.inner.getStorageQuota();
  }

  // --- Writes (invalidate around the inner write, then sweep) ---

  /**
   * Before the write: drops the cached row and the reads already in flight.
   * After it (failed or not): drops what a read started during the write
   * cached, since the backend may have answered it before applying the write.
   */
  private async invalidating<T>(invalidate: () => void, write: () => Promise<T>): Promise<T> {
    invalidate();
    try {
      return await write();
    } finally {
      invalidate();
      this.sweep();
    }
  }

  save(table: string, id: string, encryptedData: string, metadata: RecordMetadata): Promise<void> {
    const key = this.cacheKey(table, id);
    return this.invalidating(
      () => this.invalidateKey(key),
      () => this.inner.save(table, id, encryptedData, metadata)
    );
  }

  delete(table: string, id: string): Promise<void> {
    const key = this.cacheKey(table, id);
    return this.invalidating(
      () => this.invalidateKey(key),
      () => this.inner.delete(table, id)
    );
  }

  deleteMany(table: string, filters: QueryFilters): Promise<void> {
    return this.invalidating(
      () => this.invalidateTable(table),
      () => this.inner.deleteMany(table, filters)
    );
  }

  batchSave(table: string, rows: BatchSaveRow[], skipExisting: boolean): Promise<BatchSaveResult> {
    const keys = rows.map(row => this.cacheKey(table, row.id));
    return this.invalidating(
      () => keys.forEach(key => this.invalidateKey(key)),
      () => this.inner.batchSave(table, rows, skipExisting)
    );
  }

  clearAll(): Promise<void> {
    return this.invalidating(
      () => this.invalidateAll(),
      () => this.inner.clearAll()
    );
  }

  // --- Lifecycle ---

  initialize(): Promise<void> {
    return this.inner.initialize();
  }
}
