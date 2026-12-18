import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EncryptionCore } from '../../src/shared/services/encryption/encryptionCore';
import type { VfsFile, VfsNode, VfsTree, VfsVersion } from '../../src/shared/protocol/types/index';
import { Tables, type TableName } from '../../src/shared/services/storage/StorageAdapter';
import type { DbLayout } from '../src/recordSource';

export const CEK = 'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst';
export const OTHER_CEK = 'zyxwvutsrqponmlkjihgfedcba765432zyxwvutsrqponmlkjihg';

export const PROJECT_ID = 'proj_main';
export const OTHER_PROJECT_ID = 'proj_other';

export const T1 = Date.UTC(2023, 0, 5, 10, 0, 0);
export const T2 = Date.UTC(2023, 5, 1, 12, 30, 0);
export const T3 = Date.UTC(2024, 2, 9, 8, 15, 0);
/** Tree-node time of a later rename: must not become the file's mtime. */
export const T_RENAMED = Date.UTC(2024, 6, 1, 0, 0, 0);
export const T_DIR = Date.UTC(2024, 3, 2, 9, 0, 0);

export const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

export interface Fixture {
  dbPath: string;
  userId: string;
  encryption: EncryptionCore;
}

function fileNode(fileId: string, overrides: Partial<VfsNode> = {}): VfsNode {
  return {
    type: 'file',
    fileId,
    deleted: false,
    createdAt: T1,
    updatedAt: T_RENAMED,
    isBinary: false,
    mime: 'text/plain',
    ...overrides,
  };
}

function dirNode(children: Record<string, VfsNode>): VfsNode {
  return { type: 'dir', deleted: false, createdAt: T1, updatedAt: T_DIR, children };
}

/**
 * Two projects in one database, in either layout. The main project has chats,
 * a minion chat with one nested under it, messages, an attachment and a file tree with history, a
 * deleted file and an orphan; the other project exists to prove nothing of it leaks.
 */
export async function buildFixture(layout: DbLayout, dir: string): Promise<Fixture> {
  const encryption = new EncryptionCore();
  await encryption.initializeWithCEK(CEK);
  const userId = await encryption.deriveUserId();
  const dbPath = path.join(dir, `${layout}.db`);
  const db = new DatabaseSync(dbPath);

  if (layout === 'storage-backend') {
    db.exec(`CREATE TABLE records (
      userId TEXT NOT NULL, tableName TEXT NOT NULL, id TEXT NOT NULL,
      encryptedData TEXT NOT NULL, timestamp TEXT, parentId TEXT, unencryptedData TEXT,
      PRIMARY KEY (userId, tableName, id))`);
  } else {
    for (const table of Object.values(Tables)) {
      db.exec(`CREATE TABLE "${table}" (
        id TEXT PRIMARY KEY, encryptedData TEXT NOT NULL,
        timestamp TEXT, parentId TEXT, unencryptedData TEXT)`);
    }
  }

  const insertRaw = (
    table: TableName,
    id: string,
    encryptedData: string,
    timestamp: string | null,
    parentId: string | null,
    unencryptedData: string | null = null
  ) => {
    if (layout === 'storage-backend') {
      db.prepare('INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        userId,
        table,
        id,
        encryptedData,
        timestamp,
        parentId,
        unencryptedData
      );
    } else {
      db.prepare(`INSERT INTO "${table}" VALUES (?, ?, ?, ?, ?)`).run(
        id,
        encryptedData,
        timestamp,
        parentId,
        unencryptedData
      );
    }
  };
  const insert = async (
    table: TableName,
    id: string,
    record: unknown,
    timestamp: string | number | null,
    parentId: string | null,
    compress = false
  ) => {
    const json = JSON.stringify(record);
    const encrypted = compress
      ? await encryption.encryptWithCompression(json)
      : await encryption.encrypt(json);
    const iso = typeof timestamp === 'number' ? new Date(timestamp).toISOString() : timestamp;
    insertRaw(table, id, encrypted, iso, parentId);
  };

  const oracle = await encryption.encrypt(JSON.stringify({ s: 'GREMLIN_OK', r: '00' }));
  insertRaw(
    Tables.METADATA,
    'cek_oracle',
    '__METADATA__',
    null,
    null,
    JSON.stringify({ value: oracle })
  );

  await insert(Tables.API_DEFINITIONS, 'api_one', { id: 'api_one', apiKey: 'sk-one' }, null, null);
  await insert(Tables.API_DEFINITIONS, 'api_two', { id: 'api_two', apiKey: 'sk-two' }, null, null);

  await insert(
    Tables.PROJECTS,
    PROJECT_ID,
    {
      id: PROJECT_ID,
      name: 'Main Project',
      apiDefinitionId: 'api_one',
      lastUsedAt: '2024-03-01T00:00:00.000Z',
    },
    '2024-03-01T00:00:00.000Z',
    null
  );
  await insert(
    Tables.PROJECTS,
    OTHER_PROJECT_ID,
    {
      id: OTHER_PROJECT_ID,
      name: 'Other Project',
      apiDefinitionId: 'api_two',
      lastUsedAt: '2024-01-01T00:00:00.000Z',
    },
    '2024-01-01T00:00:00.000Z',
    null
  );

  // Inserted newest-first so ordering has to come from the timestamp column.
  await insert(
    Tables.CHATS,
    'chat_b',
    { id: 'chat_b', projectId: PROJECT_ID, name: 'Second' },
    '2024-02-01T00:00:00.000Z',
    PROJECT_ID
  );
  await insert(
    Tables.CHATS,
    'chat_a',
    { id: 'chat_a', projectId: PROJECT_ID, name: 'First' },
    '2024-01-01T00:00:00.000Z',
    PROJECT_ID
  );
  await insert(
    Tables.CHATS,
    'chat_other',
    { id: 'chat_other', projectId: OTHER_PROJECT_ID, name: 'Elsewhere' },
    '2024-01-01T00:00:00.000Z',
    OTHER_PROJECT_ID
  );
  await insert(
    Tables.MINION_CHATS,
    'minion_1',
    { id: 'minion_1', parentChatId: 'chat_a', projectId: PROJECT_ID },
    '2024-01-01T00:05:00.000Z',
    'chat_a'
  );
  // Started by minion_1's own minion call
  await insert(
    Tables.MINION_CHATS,
    'minion_1a',
    { id: 'minion_1a', parentChatId: 'minion_1', projectId: PROJECT_ID },
    '2024-01-01T00:07:00.000Z',
    'minion_1'
  );

  const message = (id: string, text: string) => ({
    id,
    role: 'user',
    content: { type: 'text', content: text },
  });
  await insert(
    Tables.MESSAGES,
    'msg_a2',
    message('msg_a2', 'second\nline'),
    '2024-01-01T00:02:00.000Z',
    'chat_a',
    true
  );
  await insert(
    Tables.MESSAGES,
    'msg_a1',
    message('msg_a1', 'first'),
    '2024-01-01T00:01:00.000Z',
    'chat_a',
    true
  );
  await insert(
    Tables.MESSAGES,
    'msg_m1',
    message('msg_m1', 'minion says hi'),
    '2024-01-01T00:06:00.000Z',
    'minion_1',
    true
  );
  await insert(
    Tables.MESSAGES,
    'msg_m1a',
    message('msg_m1a', 'nested minion says hi'),
    '2024-01-01T00:08:00.000Z',
    'minion_1a',
    true
  );
  await insert(
    Tables.MESSAGES,
    'msg_other',
    message('msg_other', 'not yours'),
    '2024-01-01T00:00:00.000Z',
    'chat_other',
    true
  );

  const attachment = (id: string) => ({
    id,
    type: 'image',
    mimeType: 'image/png',
    data: PNG_BYTES.toString('base64'),
  });
  await insert(
    Tables.ATTACHMENTS,
    'att_1',
    attachment('att_1'),
    '2024-01-01T00:01:00.000Z',
    'msg_a1'
  );
  await insert(
    Tables.ATTACHMENTS,
    'att_other',
    attachment('att_other'),
    '2024-01-01T00:00:00.000Z',
    'msg_other'
  );

  const tree: VfsTree = {
    children: {
      notes: dirNode({ 'todo.md': fileNode('vfs_file_todo') }),
      img: dirNode({
        'pixel.png': fileNode('vfs_file_png', { isBinary: true, mime: 'image/png' }),
      }),
      empty: dirNode({}),
      '.env': fileNode('vfs_file_env'),
      '.odd.ver': fileNode('vfs_file_odd'),
      'gone.txt': fileNode('vfs_file_gone', { deleted: true }),
    },
    orphans: [{ fileId: 'vfs_file_orphan', originalPath: '/old.txt', orphanedAt: T2 }],
  };
  await insert(Tables.VFS_META, `vfs_meta_${PROJECT_ID}`, tree, T3, PROJECT_ID, true);

  const file = (
    content: string,
    version: number,
    createdAt: number,
    updatedAt: number
  ): VfsFile => ({
    content,
    version,
    createdAt,
    updatedAt,
  });
  const files: Record<string, VfsFile> = {
    vfs_file_todo: file('third draft', 3, T1, T3),
    vfs_file_png: file(PNG_BYTES.toString('base64'), 1, T2, T2),
    vfs_file_env: file('SECRET=1', 1, T2, T2),
    vfs_file_odd: file('odd', 1, T2, T2),
    vfs_file_gone: file('deleted', 1, T1, T1),
    vfs_file_orphan: file('orphaned', 1, T1, T1),
  };
  for (const [fileId, record] of Object.entries(files)) {
    await insert(Tables.VFS_FILES, fileId, record, T3, PROJECT_ID, true);
  }
  const versions: VfsVersion[] = [
    { content: 'second draft', version: 2, createdAt: T2 },
    { content: 'first draft', version: 1, createdAt: T1 },
  ];
  for (const version of versions) {
    await insert(
      Tables.VFS_VERSIONS,
      `vfs_file_todo_v${version.version}`,
      version,
      version.createdAt,
      'vfs_file_todo',
      true
    );
  }

  const otherTree: VfsTree = {
    children: { 'theirs.txt': fileNode('vfs_file_theirs') },
    orphans: [],
  };
  await insert(
    Tables.VFS_META,
    `vfs_meta_${OTHER_PROJECT_ID}`,
    otherTree,
    T3,
    OTHER_PROJECT_ID,
    true
  );
  await insert(
    Tables.VFS_FILES,
    'vfs_file_theirs',
    file('theirs', 1, T1, T1),
    T3,
    OTHER_PROJECT_ID,
    true
  );

  db.close();
  return { dbPath, userId, encryption };
}
