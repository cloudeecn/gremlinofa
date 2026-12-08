/**
 * Read-only access to the encrypted records of either database layout:
 *
 * - server mode (`gremlin.db`): one table per record kind, single tenant.
 * - storage-backend (`data.db`): one `records` table keyed by
 *   `(userId, tableName, id)`, where userId is derived from the CEK.
 *
 * The app's own adapters are not used here because opening one writes
 * (WAL pragma, CREATE TABLE).
 */

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { Tables, type TableName } from '../../src/shared/services/storage/StorageAdapter';

export type DbLayout = 'server' | 'storage-backend';

export interface RecordRow {
  id: string;
  encryptedData: string;
  timestamp: string | null;
  parentId: string | null;
  unencryptedData: string | null;
}

const ROW_COLUMNS = 'id, encryptedData, timestamp, parentId, unencryptedData';
const TABLE_NAMES = new Set<string>(Object.values(Tables));

export class RecordSource {
  readonly layout: DbLayout;
  private readonly db: DatabaseSync;
  private readonly userId: string;
  private readonly serverTables: Set<string>;

  constructor(db: DatabaseSync, layout: DbLayout, userId: string, serverTables: Set<string>) {
    this.db = db;
    this.layout = layout;
    this.userId = userId;
    this.serverTables = serverTables;
  }

  /** FROM + WHERE scoping a query to one record kind, plus its bound values. */
  private scope(table: TableName): { from: string; params: SQLInputValue[] } | null {
    if (this.layout === 'storage-backend') {
      return { from: 'records WHERE userId = ? AND tableName = ?', params: [this.userId, table] };
    }
    // A database from an older schema can lack a table; that reads as empty.
    if (!TABLE_NAMES.has(table) || !this.serverTables.has(table)) return null;
    return { from: `"${table}" WHERE 1 = 1`, params: [] };
  }

  private select(table: TableName, condition: string, values: SQLInputValue[]): RecordRow[] {
    const scope = this.scope(table);
    if (!scope) return [];
    const sql = `SELECT ${ROW_COLUMNS} FROM ${scope.from} ${condition}`;
    return this.db.prepare(sql).all(...scope.params, ...values) as unknown as RecordRow[];
  }

  get(table: TableName, id: string): RecordRow | undefined {
    return this.select(table, 'AND id = ?', [id])[0];
  }

  /** Children of one parent, oldest first. */
  byParent(table: TableName, parentId: string): RecordRow[] {
    return this.select(table, 'AND parentId = ? ORDER BY timestamp ASC, id ASC', [parentId]);
  }

  all(table: TableName): RecordRow[] {
    return this.select(table, 'ORDER BY id ASC', []);
  }

  countByParent(table: TableName, parentId: string): number {
    const scope = this.scope(table);
    if (!scope) return 0;
    const row = this.db
      .prepare(`SELECT COUNT(*) AS total FROM ${scope.from} AND parentId = ?`)
      .get(...scope.params, parentId);
    return Number(row?.total ?? 0);
  }

  /** Whether the database holds any record for this CEK's user (always true for server mode). */
  hasRecords(): boolean {
    if (this.layout === 'server') return true;
    return (
      this.db
        .prepare('SELECT 1 AS found FROM records WHERE userId = ? LIMIT 1')
        .get(this.userId) !== undefined
    );
  }

  /** Number of distinct users in a storage-backend database. */
  userCount(): number {
    if (this.layout === 'server') return 1;
    const row = this.db.prepare('SELECT COUNT(DISTINCT userId) AS total FROM records').get();
    return Number(row?.total ?? 0);
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Open a database read-only and work out which layout it is.
 * `userId` is `EncryptionCore.deriveUserId()`; only storage-backend uses it.
 */
export async function openRecordSource(dbPath: string, userId: string): Promise<RecordSource> {
  // Loaded lazily so the CLI can mute node:sqlite's ExperimentalWarning first.
  const { DatabaseSync } = await import('node:sqlite');
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (cause) {
    throw new Error(`Cannot open database ${dbPath}: ${(cause as Error).message}`, { cause });
  }
  let tableNames: Set<string>;
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    tableNames = new Set(tables.map(table => String(table.name)));
  } catch (cause) {
    db.close();
    throw new Error(`${dbPath} is not a readable SQLite database: ${(cause as Error).message}`, {
      cause,
    });
  }
  if (tableNames.has('records')) {
    return new RecordSource(db, 'storage-backend', userId, tableNames);
  }
  if (tableNames.has(Tables.PROJECTS)) {
    return new RecordSource(db, 'server', userId, tableNames);
  }
  db.close();
  throw new Error(
    `${dbPath} is neither a storage-backend database (no "records" table) nor a server-mode one (no "projects" table)`
  );
}
