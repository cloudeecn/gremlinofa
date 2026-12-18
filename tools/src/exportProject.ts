/**
 * Export one project from a database file: readable JSONL, an importable CSV
 * of the stored (still encrypted) rows, and optionally its files.
 */

import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import type { EncryptionCore } from '../../src/shared/services/encryption/encryptionCore';
import { buildCSVLine } from '../../src/shared/engine/lib/csvHelper';
import { extensionForMimeType } from '../../src/shared/protocol/attachments';
import { Tables, type TableName } from '../../src/shared/services/storage/StorageAdapter';
import { CEK_ORACLE_KEY } from '../../src/shared/services/storage/unifiedStorage';
import { SAFE_SEGMENT } from '../../src/server/vfsEngine';
import { createFileWriter } from './fileWriters';
import type { RecordRow, RecordSource } from './recordSource';
import {
  decryptRecord,
  diskVfsEntries,
  emptyVfsReport,
  tableVfsEntries,
  type VfsExportEntry,
  type VfsReport,
} from './vfsSource';

export const FILES_MODES = ['plain', 'remote-vfs', 'server', 'none'] as const;
export type FilesMode = (typeof FILES_MODES)[number];

export interface ExportOptions {
  projectId: string;
  outDir: string;
  files: FilesMode;
  /** On-disk VFS to read files from instead of the `vfs_*` tables. */
  vfsDir?: string;
  withApiDefinitions: boolean;
}

export interface ExportSummary {
  projectId: string;
  projectName: string;
  chats: number;
  minionChats: number;
  messages: number;
  attachments: number;
  apiDefinitions: number;
  files: number;
  fileVersions: number;
  filesSource: 'tables' | 'disk' | 'none';
  /** Where the files went, relative to the output directory. */
  filesDir?: string;
  vfs: VfsReport;
  warnings: string[];
}

export interface ProjectListing {
  id: string;
  name: string;
  lastUsedAt: string;
  chats: number;
}

type JsonRecord = Record<string, unknown>;

const CSV_HEADER = ['tableName', 'id', 'encryptedData', 'timestamp', 'parentId', 'unencryptedData'];

/**
 * Fail early on a CEK that doesn't belong to this database, before anything
 * is written. AES-GCM authenticates, so a successful decrypt is the proof.
 */
export async function verifyCek(source: RecordSource, encryption: EncryptionCore): Promise<void> {
  if (!source.hasRecords()) {
    throw new Error(
      `This CEK has no records in the database (it holds data for ${source.userCount()} other user(s)). Wrong CEK?`
    );
  }
  const oracle = source.get(Tables.METADATA, CEK_ORACLE_KEY);
  // Databases older than the oracle have none; a wrong key then fails on the first record.
  if (!oracle?.unencryptedData) return;
  try {
    const stored = JSON.parse(oracle.unencryptedData) as { value: string };
    await encryption.decrypt(stored.value);
  } catch {
    throw new Error('The CEK does not match this database.');
  }
}

export async function listProjects(
  source: RecordSource,
  encryption: EncryptionCore
): Promise<ProjectListing[]> {
  const listings: ProjectListing[] = [];
  for (const row of source.all(Tables.PROJECTS)) {
    const project = await decryptRecord<JsonRecord>(encryption, row);
    listings.push({
      id: row.id,
      name: String(project.name ?? ''),
      lastUsedAt: String(project.lastUsedAt ?? row.timestamp ?? ''),
      chats: source.countByParent(Tables.CHATS, row.id),
    });
  }
  return listings.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
}

/** Resolve `--project`: a project id, or failing that an exact (unique) project name. */
export async function resolveProjectId(
  source: RecordSource,
  encryption: EncryptionCore,
  idOrName: string
): Promise<string> {
  if (source.get(Tables.PROJECTS, idOrName)) return idOrName;
  const named = (await listProjects(source, encryption)).filter(p => p.name === idOrName);
  if (named.length === 1) return named[0].id;
  if (named.length > 1) {
    const ids = named.map(p => p.id).join(', ');
    throw new Error(`${named.length} projects are named "${idOrName}": ${ids}. Pass the id.`);
  }
  throw new Error(`No project with id or name "${idOrName}". Run list-projects to see them.`);
}

interface LineFile {
  writeLine(line: string): Promise<void>;
  close(): Promise<void>;
}

function openLineFile(filePath: string): LineFile {
  const stream = createWriteStream(filePath, { encoding: 'utf8' });
  const failure = new Promise<never>((_, reject) => stream.once('error', reject));
  // Awaited in close(); until then a stream error must not be an unhandled rejection.
  failure.catch(() => {});
  return {
    async writeLine(line) {
      if (!stream.write(line + '\n')) {
        await Promise.race([once(stream, 'drain'), failure]);
      }
    },
    async close() {
      stream.end();
      await Promise.race([once(stream, 'finish'), failure]);
    },
  };
}

/** Record ids become file names; keep anything unexpected out of the path. */
function fileNameForId(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^\.+/, '_');
}

function collectApiDefinitionIds(node: unknown, found: Set<string>): void {
  if (Array.isArray(node)) {
    for (const element of node) collectApiDefinitionIds(element, found);
  } else if (node && typeof node === 'object') {
    for (const [key, child] of Object.entries(node)) {
      if (key === 'apiDefinitionId' && typeof child === 'string' && child) found.add(child);
      else collectApiDefinitionIds(child, found);
    }
  }
}

async function assertEmptyOutDir(outDir: string): Promise<void> {
  await fs.mkdir(outDir, { recursive: true });
  if ((await fs.readdir(outDir)).length > 0) {
    throw new Error(`Output directory ${outDir} is not empty.`);
  }
}

async function isDirectory(candidate: string): Promise<boolean> {
  return fs.stat(candidate).then(
    stat => stat.isDirectory(),
    () => false
  );
}

/**
 * A VFS server keeps a project at `<dir>/<userId>/<projectId>`, server mode's
 * filesystem VFS at `<dir>/<projectId>`. Accept either as `--vfs-dir`.
 */
async function findDiskProjectDir(
  vfsDir: string,
  userId: string,
  projectId: string
): Promise<string | null> {
  for (const candidate of [path.join(vfsDir, userId, projectId), path.join(vfsDir, projectId)]) {
    if (await isDirectory(candidate)) return candidate;
  }
  return null;
}

export async function exportProject(
  source: RecordSource,
  encryption: EncryptionCore,
  userId: string,
  options: ExportOptions
): Promise<ExportSummary> {
  const { projectId, outDir } = options;
  const projectRow = source.get(Tables.PROJECTS, projectId);
  if (!projectRow) throw new Error(`No project with id "${projectId}".`);
  const usesProjectIdAsPath =
    options.vfsDir !== undefined || options.files === 'remote-vfs' || options.files === 'server';
  if (usesProjectIdAsPath && !SAFE_SEGMENT.test(projectId)) {
    throw new Error(`Project id "${projectId}" cannot be used as a directory name.`);
  }
  const project = await decryptRecord<JsonRecord>(encryption, projectRow);

  await assertEmptyOutDir(outDir);
  const summary: ExportSummary = {
    projectId,
    projectName: String(project.name ?? ''),
    chats: 0,
    minionChats: 0,
    messages: 0,
    attachments: 0,
    apiDefinitions: 0,
    files: 0,
    fileVersions: 0,
    filesSource: 'none',
    vfs: emptyVfsReport(),
    warnings: [],
  };

  const csv = openLineFile(path.join(outDir, 'project.csv'));
  const writeCsvRow = (table: TableName, row: RecordRow) =>
    csv.writeLine(
      buildCSVLine([
        table,
        row.id,
        row.encryptedData,
        row.timestamp,
        row.parentId,
        row.unencryptedData,
      ])
    );
  await csv.writeLine(buildCSVLine(CSV_HEADER));

  // Chats and minion chats are small; holding them lets the CSV keep the app's
  // table order (API definitions first) without a second decrypt pass.
  const chatRows = source.byParent(Tables.CHATS, projectId);
  const chats = await Promise.all(chatRows.map(row => decryptRecord<JsonRecord>(encryption, row)));
  // A minion's own minion calls name it as their parent: walk every level.
  const minionRows: RecordRow[] = [];
  let level = chatRows;
  while (level.length > 0) {
    level = level.flatMap(parent => source.byParent(Tables.MINION_CHATS, parent.id));
    minionRows.push(...level);
  }
  const minionChats = await Promise.all(
    minionRows.map(row => decryptRecord<JsonRecord>(encryption, row))
  );

  if (options.withApiDefinitions) {
    const referenced = new Set<string>();
    collectApiDefinitionIds([project, chats, minionChats], referenced);
    for (const apiDefinitionId of [...referenced].sort()) {
      const row = source.get(Tables.API_DEFINITIONS, apiDefinitionId);
      if (!row) continue;
      await writeCsvRow(Tables.API_DEFINITIONS, row);
      summary.apiDefinitions++;
    }
  }

  await fs.writeFile(path.join(outDir, 'project.json'), JSON.stringify(project, null, 2) + '\n');
  await writeCsvRow(Tables.PROJECTS, projectRow);

  const chatsFile = openLineFile(path.join(outDir, 'chats.jsonl'));
  for (const [index, row] of chatRows.entries()) {
    await writeCsvRow(Tables.CHATS, row);
    await chatsFile.writeLine(JSON.stringify(chats[index]));
  }
  await chatsFile.close();
  summary.chats = chatRows.length;

  const minionChatsFile = openLineFile(path.join(outDir, 'minion_chats.jsonl'));
  for (const [index, row] of minionRows.entries()) {
    await writeCsvRow(Tables.MINION_CHATS, row);
    await minionChatsFile.writeLine(JSON.stringify(minionChats[index]));
  }
  await minionChatsFile.close();
  summary.minionChats = minionRows.length;

  // Messages hang off a chat or a minion chat alike; one file per conversation.
  const messagesDir = path.join(outDir, 'messages');
  await fs.mkdir(messagesDir);
  const messageIds: string[] = [];
  for (const conversation of [...chatRows, ...minionRows]) {
    const messageRows = source.byParent(Tables.MESSAGES, conversation.id);
    if (messageRows.length === 0) continue;
    const messagesFile = openLineFile(
      path.join(messagesDir, `${fileNameForId(conversation.id)}.jsonl`)
    );
    for (const row of messageRows) {
      await writeCsvRow(Tables.MESSAGES, row);
      await messagesFile.writeLine(
        JSON.stringify(await decryptRecord<JsonRecord>(encryption, row))
      );
      messageIds.push(row.id);
    }
    await messagesFile.close();
  }
  summary.messages = messageIds.length;

  const attachmentsDir = path.join(outDir, 'attachments');
  const attachmentsFile = openLineFile(path.join(outDir, 'attachments.jsonl'));
  for (const messageId of messageIds) {
    for (const row of source.byParent(Tables.ATTACHMENTS, messageId)) {
      await writeCsvRow(Tables.ATTACHMENTS, row);
      const attachment = await decryptRecord<JsonRecord>(encryption, row);
      const mimeType = String(attachment.mimeType ?? '');
      const originalFilename =
        typeof attachment.filename === 'string' && attachment.filename
          ? attachment.filename
          : undefined;
      const extension = extensionForMimeType(mimeType, originalFilename);
      const messageDir = fileNameForId(messageId);
      const exportedFileName = `${fileNameForId(row.id)}.${extension}`;
      await fs.mkdir(path.join(attachmentsDir, messageDir), { recursive: true });
      await fs.writeFile(
        path.join(attachmentsDir, messageDir, exportedFileName),
        Buffer.from(String(attachment.data ?? ''), 'base64')
      );
      await attachmentsFile.writeLine(
        JSON.stringify({
          id: row.id,
          messageId,
          type: attachment.type,
          mimeType,
          ...(originalFilename && { filename: originalFilename }),
          file: `attachments/${messageDir}/${exportedFileName}`,
        })
      );
      summary.attachments++;
    }
  }
  await attachmentsFile.close();

  if (options.files !== 'none') {
    await exportFiles(source, encryption, userId, options, project, summary, writeCsvRow);
  }
  await csv.close();
  return summary;
}

async function exportFiles(
  source: RecordSource,
  encryption: EncryptionCore,
  userId: string,
  options: ExportOptions,
  project: JsonRecord,
  summary: ExportSummary,
  writeCsvRow: (table: TableName, row: RecordRow) => Promise<void>
): Promise<void> {
  const { projectId, outDir } = options;
  const keepVersions = options.files !== 'plain';
  const readOptions = { rejectVersionDirNames: keepVersions };

  let entries: AsyncGenerator<VfsExportEntry>;
  const treeRow = source.get(Tables.VFS_META, `vfs_meta_${projectId}`);
  if (options.vfsDir !== undefined) {
    const projectDir = await findDiskProjectDir(options.vfsDir, userId, projectId);
    if (!projectDir) {
      summary.warnings.push(
        `No directory for this project under ${options.vfsDir} (looked for <userId>/${projectId} and ${projectId}); no files exported.`
      );
      return;
    }
    if (project.remoteVfsEncrypt === true) {
      summary.warnings.push(
        'This project used the deprecated encrypted remote VFS; its files are copied as stored, still encrypted.'
      );
    }
    summary.filesSource = 'disk';
    entries = diskVfsEntries(projectDir, readOptions, summary.vfs);
  } else if (treeRow) {
    summary.filesSource = 'tables';
    entries = tableVfsEntries(source, encryption, treeRow, readOptions, summary.vfs);
  } else {
    if (typeof project.remoteVfsUrl === 'string' && project.remoteVfsUrl) {
      summary.warnings.push(
        `This project keeps its files on a remote VFS (${project.remoteVfsUrl}). Pass --vfs-dir with that server's data directory to export them.`
      );
    } else if (source.layout === 'server') {
      summary.warnings.push(
        'No files in the database. If the server runs the filesystem VFS (the default), pass --vfs-dir with its VFS_BASE_PATH to export them.'
      );
    }
    return;
  }

  const filesDir =
    options.files === 'plain'
      ? 'files'
      : options.files === 'remote-vfs'
        ? path.join('vfs', userId, projectId)
        : path.join('vfs', projectId);
  summary.filesDir = filesDir;
  const targetRoot = path.join(outDir, filesDir);
  await fs.mkdir(targetRoot, { recursive: true });

  const writer = createFileWriter(targetRoot, keepVersions);
  const manifest = openLineFile(path.join(outDir, 'files.jsonl'));
  for await (const entry of entries) {
    await writer.write(entry);
    if (entry.kind === 'dir') continue;
    await manifest.writeLine(
      JSON.stringify({
        path: entry.path,
        isBinary: entry.isBinary,
        mime: entry.mime,
        size: entry.content.length,
        createdAt: new Date(entry.createdAt).toISOString(),
        updatedAt: new Date(entry.updatedAt).toISOString(),
        version: entry.version,
        versions: entry.versions.map(older => ({
          version: older.version,
          createdAt: new Date(older.createdAt).toISOString(),
        })),
      })
    );
    summary.files++;
    summary.fileVersions += entry.versions.length;
  }
  await writer.finish();
  await manifest.close();

  // Plain files carry no history, so the CSV keeps the stored rows: the tree,
  // every file (deleted and orphaned ones too) and every version.
  if (options.files === 'plain' && summary.filesSource === 'tables' && treeRow) {
    await writeCsvRow(Tables.VFS_META, treeRow);
    const fileRows = source.byParent(Tables.VFS_FILES, projectId);
    for (const row of fileRows) await writeCsvRow(Tables.VFS_FILES, row);
    for (const fileRow of fileRows) {
      for (const row of source.byParent(Tables.VFS_VERSIONS, fileRow.id)) {
        await writeCsvRow(Tables.VFS_VERSIONS, row);
      }
    }
  }
}
