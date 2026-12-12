import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CachedStorageAdapter } from '../adapters/CachedStorageAdapter';
import type { StorageAdapter } from '../StorageAdapter';

function createMockAdapter(): StorageAdapter {
  return {
    initialize: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    query: vi.fn().mockResolvedValue([]),
    save: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    deleteMany: vi.fn().mockResolvedValue(undefined),
    count: vi.fn().mockResolvedValue(0),
    clearAll: vi.fn().mockResolvedValue(undefined),
    exportPaginated: vi.fn().mockResolvedValue({ rows: [], hasMore: false }),
    batchSave: vi.fn().mockResolvedValue({ saved: 0, skipped: 0 }),
    batchGet: vi.fn().mockResolvedValue({ rows: [] }),
    getStorageQuota: vi.fn().mockResolvedValue(null),
  };
}

/**
 * An in-memory backend whose latency the test controls, like an HTTP one: a
 * `get` reads the row when it is sent and answers when released, and a write
 * applies when released (or fails, given an error).
 */
function createSlowBackend(seed: Record<string, string>) {
  const rows = new Map(Object.entries(seed));
  let nextReadGate: Promise<void> | undefined;
  let nextWriteGate: Promise<void> | undefined;
  let gets = 0;
  const hold = () => {
    let release!: (error?: Error) => void;
    const gate = new Promise<void>((resolve, reject) => {
      release = error => (error ? reject(error) : resolve());
    });
    return { gate, release };
  };
  const write = async (apply: () => void) => {
    const gate = nextWriteGate;
    nextWriteGate = undefined;
    await gate;
    apply();
  };
  const unused = () => Promise.reject(new Error('not part of these scenarios'));

  const inner: StorageAdapter = {
    initialize: unused,
    query: unused,
    count: unused,
    exportPaginated: unused,
    batchGet: unused,
    getStorageQuota: unused,
    async get(table, id) {
      gets++;
      const gate = nextReadGate;
      nextReadGate = undefined;
      const data = rows.get(`${table}:${id}`);
      await gate;
      return data === undefined ? null : { encryptedData: data };
    },
    save: (table, id, data) => write(() => rows.set(`${table}:${id}`, data)),
    delete: (table, id) => write(() => rows.delete(`${table}:${id}`)),
    deleteMany: table =>
      write(() => {
        for (const key of [...rows.keys()]) if (key.startsWith(`${table}:`)) rows.delete(key);
      }),
    async batchSave(table, batch) {
      await write(() => {
        for (const row of batch) rows.set(`${table}:${row.id}`, row.encryptedData);
      });
      return { saved: batch.length, skipped: 0 };
    },
    clearAll: () => write(() => rows.clear()),
  };

  return {
    inner,
    gets: () => gets,
    /** What the backend holds now. */
    row(key: string) {
      const data = rows.get(key);
      return data === undefined ? null : { encryptedData: data };
    },
    /** Holds the answer of the next `get`; call the result to release it. */
    holdNextRead() {
      const { gate, release } = hold();
      nextReadGate = gate;
      return () => release();
    },
    /** Holds the next write; call the result to apply it, or to fail it with an error. */
    holdNextWrite() {
      const { gate, release } = hold();
      nextWriteGate = gate;
      return release;
    },
  };
}

const RECORD = { encryptedData: 'enc-data', timestamp: '2024-01-01', unencryptedData: 'meta' };

describe('CachedStorageAdapter', () => {
  let inner: StorageAdapter;
  let cached: CachedStorageAdapter;

  beforeEach(() => {
    vi.restoreAllMocks();
    inner = createMockAdapter();
    cached = new CachedStorageAdapter(inner);
  });

  describe('a write and a read of the same row, in every order', () => {
    const OBSERVED = ['projects:p1', 'projects:p2', 'chats:p1'] as const;
    const writes: {
      label: string;
      touches: (typeof OBSERVED)[number][];
      run: (adapter: CachedStorageAdapter) => Promise<unknown>;
    }[] = [
      {
        label: 'save projects:p1',
        touches: ['projects:p1'],
        run: adapter => adapter.save('projects', 'p1', 'p1-saved', {}),
      },
      {
        label: 'delete projects:p1',
        touches: ['projects:p1'],
        run: adapter => adapter.delete('projects', 'p1'),
      },
      {
        label: 'deleteMany projects',
        touches: ['projects:p1', 'projects:p2'],
        run: adapter => adapter.deleteMany('projects', { parentId: 'any' }),
      },
      {
        // Two observed rows, first and last, so each row of the batch counts
        label: 'batchSave projects p1 + p3 + p2',
        touches: ['projects:p1', 'projects:p2'],
        run: adapter =>
          adapter.batchSave(
            'projects',
            [
              { id: 'p1', encryptedData: 'p1-batched' },
              { id: 'p3', encryptedData: 'p3-batched' },
              { id: 'p2', encryptedData: 'p2-batched' },
            ],
            false
          ),
      },
      {
        label: 'clearAll',
        touches: ['projects:p1', 'projects:p2', 'chats:p1'],
        run: adapter => adapter.clearAll(),
      },
      {
        label: 'save chats:p1',
        touches: ['chats:p1'],
        run: adapter => adapter.save('chats', 'p1', 'chat-saved', {}),
      },
      {
        label: 'save projects:p2',
        touches: ['projects:p2'],
        run: adapter => adapter.save('projects', 'p2', 'p2-saved', {}),
      },
      {
        label: 'delete projects:p2',
        touches: ['projects:p2'],
        run: adapter => adapter.delete('projects', 'p2'),
      },
      {
        label: 'deleteMany messages',
        touches: [],
        run: adapter => adapter.deleteMany('messages', {}),
      },
      {
        label: 'batchSave projects p3 + p4',
        touches: [],
        run: adapter =>
          adapter.batchSave(
            'projects',
            [
              { id: 'p3', encryptedData: 'p3-batched' },
              { id: 'p4', encryptedData: 'p4-batched' },
            ],
            false
          ),
      },
    ];

    type Backend = ReturnType<typeof createSlowBackend>;
    /** Each order reads projects:p1 once around `write` and returns what that read answered. */
    const orders: Record<
      string,
      (
        adapter: CachedStorageAdapter,
        backend: Backend,
        write: () => Promise<unknown>
      ) => Promise<unknown>
    > = {
      'read settled before the write': async (adapter, _backend, write) => {
        const read = await adapter.get('projects', 'p1');
        await write();
        return read;
      },
      'read in flight across the whole write': async (adapter, backend, write) => {
        const answerRead = backend.holdNextRead();
        const read = adapter.get('projects', 'p1');
        await write();
        answerRead();
        return read;
      },
      'read during the write, answered before it lands': async (adapter, backend, write) => {
        const land = backend.holdNextWrite();
        const writing = write();
        const read = await adapter.get('projects', 'p1');
        land();
        await writing;
        return read;
      },
      'read during the write, answered after it lands': async (adapter, backend, write) => {
        const land = backend.holdNextWrite();
        const writing = write();
        const answerRead = backend.holdNextRead();
        const read = adapter.get('projects', 'p1');
        land();
        await writing;
        answerRead();
        return read;
      },
    };

    it('never serves a row older than the last write, and keeps caching rows no write touched', async () => {
      for (const [orderLabel, order] of Object.entries(orders)) {
        for (const write of writes) {
          const label = `${write.label}, ${orderLabel}`;
          const backend = createSlowBackend({
            'projects:p1': 'p1-old',
            'projects:p2': 'p2-old',
            'chats:p1': 'chat-old',
          });
          const adapter = new CachedStorageAdapter(backend.inner);
          // Cache the other observed rows. chats:p1 has p1's id in another
          // table: its own row, its own cache entry.
          const otherTableRow = await adapter.get('chats', 'p1');
          await adapter.get('projects', 'p2');
          const answered = await order(adapter, backend, () => write.run(adapter));

          // Per key: the next two gets, and how many backend reads they cost.
          // The fresh answer, a missing row included, is cached again.
          const after: Record<string, unknown> = {};
          const expectedAfter: Record<string, unknown> = {};
          for (const key of OBSERVED) {
            const [table, id] = key.split(':');
            const before = backend.gets();
            const row = await adapter.get(table, id);
            const readsForNextGet = backend.gets() - before;
            const again = await adapter.get(table, id);
            after[key] = {
              rows: [row, again],
              backendReads: [readsForNextGet, backend.gets() - before],
            };
            const reread = write.touches.includes(key) ? 1 : 0;
            expectedAfter[key] = {
              rows: [backend.row(key), backend.row(key)],
              backendReads: [reread, reread],
            };
          }

          expect.soft({ otherTableRow, answered, ...after }, label).toEqual({
            otherTableRow: { encryptedData: 'chat-old' },
            answered: { encryptedData: 'p1-old' },
            ...expectedAfter,
          });
        }
      }
    });

    it('drops what a read cached during a write that then failed, since the backend may have applied it', async () => {
      const backend = createSlowBackend({ 'projects:p1': 'p1-old' });
      const adapter = new CachedStorageAdapter(backend.inner);

      const settle = backend.holdNextWrite();
      const saving = adapter.save('projects', 'p1', 'p1-new', {});
      await adapter.get('projects', 'p1');
      settle(new Error('connection reset'));
      await expect(saving).rejects.toThrow('connection reset');

      await adapter.get('projects', 'p1');
      expect(backend.gets()).toBe(2);
    });
  });

  it('cache expires after TTL — inner adapter called again', async () => {
    vi.mocked(inner.get).mockResolvedValue(RECORD);

    await cached.get('chats', 'c1');
    expect(inner.get).toHaveBeenCalledTimes(1);

    // Advance past 10s TTL
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000);

    await cached.get('chats', 'c1');
    expect(inner.get).toHaveBeenCalledTimes(2);
  });

  it('passes range reads and lifecycle calls straight through, uncached', async () => {
    const passthroughs: [keyof StorageAdapter, unknown[], unknown[]][] = [
      ['query', ['chats', { parentId: 'p1' }], ['chats', { parentId: 'p1' }]],
      ['count', ['chats'], ['chats', undefined]],
      ['exportPaginated', ['chats', 'after-id', ['id']], ['chats', 'after-id', ['id']]],
      ['batchGet', ['chats', ['c1', 'c2']], ['chats', ['c1', 'c2'], undefined]],
      ['getStorageQuota', [], []],
      ['initialize', [], []],
    ];
    for (const [method, args, innerArgs] of passthroughs) {
      const answer = { answeredBy: method };
      const delegate = vi.mocked(inner[method] as (...a: unknown[]) => Promise<unknown>);
      delegate.mockResolvedValue(answer);
      const call = (cached[method] as (...a: unknown[]) => Promise<unknown>).bind(cached);

      expect.soft(await call(...args), method).toBe(answer);
      expect.soft(await call(...args), method).toBe(answer);
      expect.soft(delegate.mock.calls, method).toEqual([innerArgs, innerArgs]);
    }
  });

  describe('lazy sweep', () => {
    it('clears expired entries when sweep interval has elapsed', async () => {
      vi.mocked(inner.get).mockResolvedValue(RECORD);

      // Populate cache
      await cached.get('chats', 'c1');
      await cached.get('chats', 'c2');
      expect(inner.get).toHaveBeenCalledTimes(2);

      // Advance past TTL (10s) but before sweep interval (20s)
      const baseNow = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(baseNow + 12_000);

      // c1 expired — get detects it and re-fetches
      await cached.get('chats', 'c1');
      expect(inner.get).toHaveBeenCalledTimes(3);

      // Advance past sweep interval (20s from creation)
      vi.mocked(Date.now).mockReturnValue(baseNow + 21_000);

      // Trigger sweep via a write
      await cached.save('chats', 'c3', 'data', {});

      // c2 was cached at baseNow with expiry baseNow+10_000 → swept
      // c1 was re-cached at baseNow+12_000 with expiry baseNow+22_000 → still valid
      await cached.get('chats', 'c1');
      await cached.get('chats', 'c2');
      expect(inner.get).toHaveBeenCalledTimes(4); // only c2 re-fetched
    });

    it('does not sweep if interval has not elapsed', async () => {
      vi.mocked(inner.get).mockResolvedValue(RECORD);
      await cached.get('chats', 'c1');

      // Advance only 5s — well within sweep interval
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000);
      await cached.save('chats', 'c2', 'data', {});

      // c1 should still be cached (not swept, and TTL not expired)
      await cached.get('chats', 'c1');
      expect(inner.get).toHaveBeenCalledTimes(1);
    });
  });
});
