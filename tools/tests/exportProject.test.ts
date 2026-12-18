import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EncryptionCore } from '../../src/shared/services/encryption/encryptionCore';
import { importDataFromFile } from '../../src/shared/engine/dataImport';
import { parseCSV } from '../../src/shared/engine/lib/csvHelper';
import { Tables } from '../../src/shared/services/storage/StorageAdapter';
import { SqliteStorageAdapter } from '../../src/server/adapters/SqliteStorageAdapter';
import { getFileMeta, getVersion, listVersions } from '../../src/server/vfsEngine';
import {
  exportProject,
  listProjects,
  resolveProjectId,
  verifyCek,
  type ExportOptions,
} from '../src/exportProject';
import { main } from '../src/main';
import { openRecordSource, type DbLayout, type RecordSource } from '../src/recordSource';
import {
  buildFixture,
  CEK,
  OTHER_CEK,
  OTHER_PROJECT_ID,
  PNG_BYTES,
  PROJECT_ID,
  T1,
  T2,
  T3,
  T_DIR,
  type Fixture,
} from './fixture';

const readLines = (file: string) =>
  fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line));

/** CSV body rows grouped as `table -> ids`, in file order. */
function csvIdsByTable(csvPath: string): Record<string, string[]> {
  const [header, ...rows] = parseCSV(fs.readFileSync(csvPath, 'utf8'));
  expect(header).toEqual([
    'tableName',
    'id',
    'encryptedData',
    'timestamp',
    'parentId',
    'unencryptedData',
  ]);
  const idsByTable: Record<string, string[]> = {};
  for (const [table, id] of rows) (idsByTable[table] ??= []).push(id);
  return idsByTable;
}

describe.each<DbLayout>(['server', 'storage-backend'])(
  'exportProject from a %s database',
  layout => {
    let tmpDir: string;
    let fixture: Fixture;
    let source: RecordSource;
    let outCounter = 0;

    const runExport = (overrides: Partial<ExportOptions> = {}) => {
      const outDir = path.join(tmpDir, `out-${outCounter++}`);
      return exportProject(source, fixture.encryption, fixture.userId, {
        projectId: PROJECT_ID,
        outDir,
        files: 'plain',
        withApiDefinitions: false,
        ...overrides,
      }).then(summary => ({ summary, outDir }));
    };

    beforeAll(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-tools-test-'));
      fixture = await buildFixture(layout, tmpDir);
      source = await openRecordSource(fixture.dbPath, fixture.userId);
      expect(source.layout).toBe(layout);
    });

    afterAll(() => {
      source.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('writes the project, chats and messages as JSON lines, oldest first', async () => {
      const { summary, outDir } = await runExport();

      expect(JSON.parse(fs.readFileSync(path.join(outDir, 'project.json'), 'utf8')).name).toBe(
        'Main Project'
      );
      expect(readLines(path.join(outDir, 'chats.jsonl')).map(chat => chat.id)).toEqual([
        'chat_a',
        'chat_b',
      ]);
      // minion_1a hangs off minion_1, not off a chat
      expect(readLines(path.join(outDir, 'minion_chats.jsonl')).map(chat => chat.id)).toEqual([
        'minion_1',
        'minion_1a',
      ]);
      expect(fs.readdirSync(path.join(outDir, 'messages')).sort()).toEqual([
        'chat_a.jsonl',
        'minion_1.jsonl',
        'minion_1a.jsonl',
      ]);
      const chatMessages = readLines(path.join(outDir, 'messages', 'chat_a.jsonl'));
      expect(chatMessages.map(message => message.id)).toEqual(['msg_a1', 'msg_a2']);
      expect(chatMessages[1].content.content).toBe('second\nline');
      expect(readLines(path.join(outDir, 'messages', 'minion_1.jsonl'))[0].content.content).toBe(
        'minion says hi'
      );
      expect(readLines(path.join(outDir, 'messages', 'minion_1a.jsonl'))[0].content.content).toBe(
        'nested minion says hi'
      );
      expect(summary).toMatchObject({
        projectName: 'Main Project',
        chats: 2,
        minionChats: 2,
        messages: 4,
        attachments: 1,
        apiDefinitions: 0,
      });
    });

    it('decodes attachments into files and indexes them', async () => {
      const { outDir } = await runExport({ files: 'none' });

      expect(readLines(path.join(outDir, 'attachments.jsonl'))).toEqual([
        {
          id: 'att_1',
          messageId: 'msg_a1',
          type: 'image',
          mimeType: 'image/png',
          file: 'attachments/msg_a1/att_1.png',
        },
      ]);
      expect(
        fs.readFileSync(path.join(outDir, 'attachments', 'msg_a1', 'att_1.png')).equals(PNG_BYTES)
      ).toBe(true);
    });

    it('plain mode writes live files with their content mtime and no history', async () => {
      const { summary, outDir } = await runExport();
      const filesDir = path.join(outDir, 'files');

      expect(summary.filesDir).toBe('files');
      expect(summary.filesSource).toBe('tables');
      expect(fs.readdirSync(filesDir).sort()).toEqual([
        '.env',
        '.odd.ver',
        'empty',
        'img',
        'notes',
      ]);
      expect(fs.readdirSync(path.join(filesDir, 'notes'))).toEqual(['todo.md']);
      expect(fs.readFileSync(path.join(filesDir, 'notes', 'todo.md'), 'utf8')).toBe('third draft');
      expect(fs.statSync(path.join(filesDir, 'notes', 'todo.md')).mtimeMs).toBe(T3);
      expect(fs.readFileSync(path.join(filesDir, 'img', 'pixel.png')).equals(PNG_BYTES)).toBe(true);
      expect(fs.statSync(path.join(filesDir, 'notes')).mtimeMs).toBe(T_DIR);
      expect(fs.statSync(path.join(filesDir, 'empty')).mtimeMs).toBe(T_DIR);

      expect(summary.files).toBe(4);
      expect(summary.fileVersions).toBe(2);
      expect(summary.vfs).toEqual({
        deleted: 1,
        orphans: 1,
        hidden: ['.env', '.odd.ver'],
        problems: [],
      });

      const manifest = readLines(path.join(outDir, 'files.jsonl'));
      expect(manifest.find(entry => entry.path === 'notes/todo.md')).toEqual({
        path: 'notes/todo.md',
        isBinary: false,
        mime: 'text/plain',
        size: 11,
        createdAt: new Date(T1).toISOString(),
        updatedAt: new Date(T3).toISOString(),
        version: 3,
        versions: [
          { version: 1, createdAt: new Date(T1).toISOString() },
          { version: 2, createdAt: new Date(T2).toISOString() },
        ],
      });
    });

    it('plain mode CSV holds exactly this project, file history included, and imports', async () => {
      const { outDir } = await runExport();
      const csvPath = path.join(outDir, 'project.csv');

      const idsByTable = csvIdsByTable(csvPath);
      for (const ids of Object.values(idsByTable)) ids.sort();
      expect(idsByTable).toEqual({
        projects: [PROJECT_ID],
        chats: ['chat_a', 'chat_b'],
        minion_chats: ['minion_1', 'minion_1a'],
        messages: ['msg_a1', 'msg_a2', 'msg_m1', 'msg_m1a'],
        attachments: ['att_1'],
        vfs_meta: [`vfs_meta_${PROJECT_ID}`],
        vfs_files: [
          'vfs_file_env',
          'vfs_file_gone',
          'vfs_file_odd',
          'vfs_file_orphan',
          'vfs_file_png',
          'vfs_file_todo',
        ],
        vfs_versions: ['vfs_file_todo_v1', 'vfs_file_todo_v2'],
      });

      const target = new SqliteStorageAdapter(':memory:');
      await target.initialize();
      const imported = await importDataFromFile(
        target,
        new Blob([fs.readFileSync(csvPath)]),
        CEK,
        fixture.encryption
      );
      expect(imported.errors).toEqual([]);
      expect(imported.imported).toBe(19);
      expect(await target.query(Tables.MINION_CHATS, { parentId: 'minion_1' })).toHaveLength(1);
      const message = await target.get(Tables.MESSAGES, 'msg_a1');
      expect(
        JSON.parse(await fixture.encryption.decryptWithDecompression(message!.encryptedData))
          .content.content
      ).toBe('first');
      expect(await target.get(Tables.PROJECTS, OTHER_PROJECT_ID)).toBeNull();
    });

    it('adds referenced API definitions first when asked', async () => {
      const { summary, outDir } = await runExport({ files: 'none', withApiDefinitions: true });

      const idsByTable = csvIdsByTable(path.join(outDir, 'project.csv'));
      expect(Object.keys(idsByTable)[0]).toBe('api_definitions');
      expect(idsByTable.api_definitions).toEqual(['api_one']);
      expect(idsByTable.vfs_meta).toBeUndefined();
      expect(summary.apiDefinitions).toBe(1);
      expect(fs.existsSync(path.join(outDir, 'files.jsonl'))).toBe(false);
    });

    it.each([
      ['remote-vfs', (userId: string) => path.join('vfs', userId, PROJECT_ID)],
      ['server', () => path.join('vfs', PROJECT_ID)],
    ] as const)(
      '%s mode writes the engine layout with history times',
      async (files, expectedDir) => {
        const { summary, outDir } = await runExport({ files });
        const root = path.join(outDir, expectedDir(fixture.userId));
        const todo = path.join(root, 'notes', 'todo.md');

        expect(summary.filesDir).toBe(expectedDir(fixture.userId));
        expect(fs.readFileSync(todo, 'utf8')).toBe('third draft');
        expect(fs.statSync(todo).mtimeMs).toBe(T3);
        expect(await listVersions(todo)).toEqual([
          { version: 1, createdAt: T1, size: 11 },
          { version: 2, createdAt: T2, size: 12 },
          { version: 3, createdAt: T3, size: 11 },
        ]);
        expect((await getVersion(todo, 1))?.toString()).toBe('first draft');
        expect(await getFileMeta(todo)).toEqual({ version: 3, createdAt: T1, size: 11 });

        const pixel = path.join(root, 'img', 'pixel.png');
        expect(fs.readFileSync(pixel).equals(PNG_BYTES)).toBe(true);
        expect((await getVersion(pixel, 1))?.equals(PNG_BYTES)).toBe(true);
        expect(await getFileMeta(pixel)).toEqual({
          version: 1,
          createdAt: T2,
          size: PNG_BYTES.length,
        });

        expect(fs.statSync(path.join(root, 'notes')).mtimeMs).toBe(T_DIR);
        expect(fs.statSync(path.join(root, 'empty')).mtimeMs).toBe(T_DIR);

        expect(fs.existsSync(path.join(root, '.odd.ver'))).toBe(false);
        expect(summary.vfs.problems).toEqual([
          '.odd.ver: collides with a version directory name, skipped',
        ]);
        expect(summary.vfs.hidden).toEqual(['.env']);

        const idsByTable = csvIdsByTable(path.join(outDir, 'project.csv'));
        expect(Object.keys(idsByTable)).toEqual([
          'projects',
          'chats',
          'minion_chats',
          'messages',
          'attachments',
        ]);
      }
    );

    it('reads an on-disk VFS back with its history and times intact', async () => {
      const first = await runExport({ files: 'server' });
      const second = await runExport({
        files: 'remote-vfs',
        vfsDir: path.join(first.outDir, 'vfs'),
      });
      const todo = path.join(second.outDir, 'vfs', fixture.userId, PROJECT_ID, 'notes', 'todo.md');

      expect(second.summary.filesSource).toBe('disk');
      expect(second.summary.files).toBe(3);
      expect(fs.statSync(todo).mtimeMs).toBe(T3);
      expect(await listVersions(todo)).toEqual([
        { version: 1, createdAt: T1, size: 11 },
        { version: 2, createdAt: T2, size: 12 },
        { version: 3, createdAt: T3, size: 11 },
      ]);
      expect(await getFileMeta(todo)).toEqual({ version: 3, createdAt: T1, size: 11 });
      expect(fs.statSync(path.dirname(todo)).mtimeMs).toBe(T_DIR);
      const manifest = readLines(path.join(second.outDir, 'files.jsonl'));
      expect(manifest.find(entry => entry.path === 'img/pixel.png').isBinary).toBe(true);

      // The remote-vfs output is itself a valid --vfs-dir (userId level included).
      const third = await runExport({ files: 'plain', vfsDir: path.join(second.outDir, 'vfs') });
      expect(third.summary.filesSource).toBe('disk');
      expect(csvIdsByTable(path.join(third.outDir, 'project.csv')).vfs_meta).toBeUndefined();
    });

    it('warns instead of failing when --vfs-dir has nothing for the project', async () => {
      const { summary, outDir } = await runExport({ vfsDir: path.join(tmpDir, 'nowhere') });

      expect(summary.files).toBe(0);
      expect(summary.warnings).toHaveLength(1);
      expect(fs.existsSync(path.join(outDir, 'files'))).toBe(false);
    });

    it('refuses a non-empty output directory and an unknown project', async () => {
      const { outDir } = await runExport({ files: 'none' });

      await expect(runExport({ outDir })).rejects.toThrow('is not empty');
      await expect(runExport({ projectId: 'proj_missing' })).rejects.toThrow('No project');
    });

    it('lists projects and resolves one by id or by name', async () => {
      expect(await listProjects(source, fixture.encryption)).toEqual([
        { id: PROJECT_ID, name: 'Main Project', lastUsedAt: '2024-03-01T00:00:00.000Z', chats: 2 },
        {
          id: OTHER_PROJECT_ID,
          name: 'Other Project',
          lastUsedAt: '2024-01-01T00:00:00.000Z',
          chats: 1,
        },
      ]);
      expect(await resolveProjectId(source, fixture.encryption, PROJECT_ID)).toBe(PROJECT_ID);
      expect(await resolveProjectId(source, fixture.encryption, 'Other Project')).toBe(
        OTHER_PROJECT_ID
      );
      await expect(resolveProjectId(source, fixture.encryption, 'Nope')).rejects.toThrow(
        'No project with id or name'
      );
    });

    it('rejects a CEK that belongs to someone else', async () => {
      const wrongKey = new EncryptionCore();
      await wrongKey.initializeWithCEK(OTHER_CEK);
      const wrongSource = await openRecordSource(fixture.dbPath, await wrongKey.deriveUserId());
      try {
        await expect(verifyCek(wrongSource, wrongKey)).rejects.toThrow(
          layout === 'server' ? 'does not match this database' : 'has no records in the database'
        );
      } finally {
        wrongSource.close();
      }
      await expect(verifyCek(source, fixture.encryption)).resolves.toBeUndefined();
    });

    describe('command line', () => {
      const run = async (argv: string[], env: Record<string, string> = {}, typedCek = '') => {
        const out: string[] = [];
        const err: string[] = [];
        const code = await main(argv, {
          out: line => out.push(line),
          err: line => err.push(line),
          env,
          readSecret: async () => typedCek,
        });
        return { code, out, err };
      };

      it('lists projects with the CEK from the environment', async () => {
        const { code, out } = await run(['list-projects', '--db', fixture.dbPath], {
          GREMLINOFA_CEK: CEK,
        });

        expect(code).toBe(0);
        expect(out).toEqual([
          `${PROJECT_ID}\t2024-03-01T00:00:00.000Z\t2 chats\tMain Project`,
          `${OTHER_PROJECT_ID}\t2024-01-01T00:00:00.000Z\t1 chats\tOther Project`,
        ]);
      });

      it('asks for the CEK when none is given', async () => {
        const { code, out } = await run(['list-projects', '--db', fixture.dbPath], {}, CEK);

        expect(code).toBe(0);
        expect(out).toHaveLength(2);
      });

      it('exports by project name with the CEK from a file', async () => {
        const cekFile = path.join(tmpDir, 'cek.txt');
        fs.writeFileSync(cekFile, `${CEK}\n`);
        const outDir = path.join(tmpDir, 'cli-out');

        const { code, out, err } = await run([
          'export-project',
          '--db',
          fixture.dbPath,
          '--cek-file',
          cekFile,
          '--project',
          'Main Project',
          '--out',
          outDir,
          '--files',
          'server',
        ]);

        expect(code).toBe(0);
        expect(out[0]).toBe(`Exported "Main Project" (${PROJECT_ID}) to ${outDir}`);
        expect(err).toEqual(['skipped: .odd.ver: collides with a version directory name, skipped']);
        expect(fs.existsSync(path.join(outDir, 'vfs', PROJECT_ID, 'notes', 'todo.md'))).toBe(true);
      });

      it('fails with exit code 1 on a wrong CEK and 2 on bad usage', async () => {
        const wrongCek = await run(['list-projects', '--db', fixture.dbPath, '--cek', OTHER_CEK]);
        expect(wrongCek.code).toBe(1);
        expect(wrongCek.err[0]).toMatch(/^error: /);

        expect((await run(['list-projects', '--db', fixture.dbPath])).code).toBe(2);
        const malformedCek = await run(['list-projects', '--db', fixture.dbPath, '--cek', 'abc']);
        expect(malformedCek.code).toBe(2);
        expect(malformedCek.err[0]).toContain('does not look like a CEK');
        expect((await run(['export-project', '--db', fixture.dbPath, '--cek', CEK])).code).toBe(2);
        expect((await run(['list-projects', '--nope'])).code).toBe(2);
        expect((await run(['frobnicate', '--db', fixture.dbPath])).code).toBe(2);
        expect(
          (
            await run([
              'export-project',
              '--db',
              fixture.dbPath,
              '--cek',
              CEK,
              '--project',
              PROJECT_ID,
              '--out',
              path.join(tmpDir, 'unused'),
              '--files',
              'zip',
            ])
          ).code
        ).toBe(2);
        expect((await run(['--help'])).code).toBe(0);
      });

      it('reports a file that is not a database', async () => {
        const notDb = path.join(tmpDir, 'not-a-db.txt');
        fs.writeFileSync(notDb, 'hello');

        const { code, err } = await run(['list-projects', '--db', notDb, '--cek', CEK]);

        expect(code).toBe(1);
        expect(err[0]).toContain('not-a-db.txt');
      });
    });
  }
);

describe('exportProject attachment extensions and metadata', () => {
  const pdfBytes = Buffer.from('%PDF-1.4\n%sample', 'utf8');
  const mp3Bytes = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00]);
  const textBytes = Buffer.from('plain text attachment\n', 'utf8');
  const zigBytes = Buffer.from('const std = @import("std");\n', 'utf8');

  let suiteDir: string;
  let encryption: EncryptionCore;
  let userId: string;
  let source: RecordSource;

  beforeAll(async () => {
    suiteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gremlin-tools-attachments-'));
    encryption = new EncryptionCore();
    await encryption.initializeWithCEK(CEK);
    userId = await encryption.deriveUserId();

    const dbPath = path.join(suiteDir, 'attachments.db');
    const db = new DatabaseSync(dbPath);
    for (const table of Object.values(Tables)) {
      db.exec(`CREATE TABLE "${table}" (
        id TEXT PRIMARY KEY, encryptedData TEXT NOT NULL,
        timestamp TEXT, parentId TEXT, unencryptedData TEXT)`);
    }

    const insertEncrypted = async (
      table: string,
      id: string,
      record: unknown,
      timestamp: string,
      parentId: string | null
    ) => {
      const encrypted = await encryption.encrypt(JSON.stringify(record));
      db.prepare(`INSERT INTO "${table}" VALUES (?, ?, ?, ?, ?)`).run(
        id,
        encrypted,
        timestamp,
        parentId,
        null
      );
    };

    await insertEncrypted(
      Tables.PROJECTS,
      'proj_files',
      { id: 'proj_files', name: 'Attachments Project', lastUsedAt: '2025-01-01T00:00:00.000Z' },
      '2025-01-01T00:00:00.000Z',
      null
    );
    await insertEncrypted(
      Tables.CHATS,
      'chat_files',
      { id: 'chat_files', projectId: 'proj_files', name: 'Mixed Attachments' },
      '2025-01-01T00:00:00.000Z',
      'proj_files'
    );
    await insertEncrypted(
      Tables.MESSAGES,
      'msg_mixed',
      { id: 'msg_mixed', role: 'user', content: { type: 'text', content: 'see files' } },
      '2025-01-01T00:01:00.000Z',
      'chat_files'
    );

    await insertEncrypted(
      Tables.ATTACHMENTS,
      'att_pdf',
      {
        id: 'att_pdf',
        type: 'document',
        mimeType: 'application/pdf',
        filename: 'report.pdf',
        size: pdfBytes.length,
        data: pdfBytes.toString('base64'),
      },
      '2025-01-01T00:01:01.000Z',
      'msg_mixed'
    );
    await insertEncrypted(
      Tables.ATTACHMENTS,
      'att_audio',
      {
        id: 'att_audio',
        type: 'audio',
        mimeType: 'audio/mpeg',
        filename: 'clip.mp3',
        size: mp3Bytes.length,
        data: mp3Bytes.toString('base64'),
      },
      '2025-01-01T00:01:02.000Z',
      'msg_mixed'
    );
    await insertEncrypted(
      Tables.ATTACHMENTS,
      'att_text',
      {
        id: 'att_text',
        type: 'text',
        mimeType: 'text/plain',
        filename: 'notes.txt',
        size: textBytes.length,
        data: textBytes.toString('base64'),
      },
      '2025-01-01T00:01:03.000Z',
      'msg_mixed'
    );
    await insertEncrypted(
      Tables.ATTACHMENTS,
      'att_custom',
      {
        id: 'att_custom',
        type: 'text',
        mimeType: 'text/x-zig',
        filename: 'main.zig',
        size: zigBytes.length,
        data: zigBytes.toString('base64'),
      },
      '2025-01-01T00:01:04.000Z',
      'msg_mixed'
    );
    await insertEncrypted(
      Tables.ATTACHMENTS,
      'att_legacy_img',
      {
        id: 'att_legacy_img',
        type: 'image',
        mimeType: 'image/png',
        data: PNG_BYTES.toString('base64'),
      },
      '2025-01-01T00:01:05.000Z',
      'msg_mixed'
    );

    db.close();
    source = await openRecordSource(dbPath, userId);
  });

  afterAll(() => {
    source.close();
    fs.rmSync(suiteDir, { recursive: true, force: true });
  });

  it('exports PDF, audio, text, filename-fallback, and legacy image attachments', async () => {
    const outDir = path.join(suiteDir, 'out');
    const summary = await exportProject(source, encryption, userId, {
      projectId: 'proj_files',
      outDir,
      files: 'none',
      withApiDefinitions: false,
    });

    expect(summary.attachments).toBe(5);

    const indexEntries = readLines(path.join(outDir, 'attachments.jsonl'));
    expect(indexEntries).toEqual([
      {
        id: 'att_pdf',
        messageId: 'msg_mixed',
        type: 'document',
        mimeType: 'application/pdf',
        filename: 'report.pdf',
        file: 'attachments/msg_mixed/att_pdf.pdf',
      },
      {
        id: 'att_audio',
        messageId: 'msg_mixed',
        type: 'audio',
        mimeType: 'audio/mpeg',
        filename: 'clip.mp3',
        file: 'attachments/msg_mixed/att_audio.mp3',
      },
      {
        id: 'att_text',
        messageId: 'msg_mixed',
        type: 'text',
        mimeType: 'text/plain',
        filename: 'notes.txt',
        file: 'attachments/msg_mixed/att_text.txt',
      },
      {
        id: 'att_custom',
        messageId: 'msg_mixed',
        type: 'text',
        mimeType: 'text/x-zig',
        filename: 'main.zig',
        file: 'attachments/msg_mixed/att_custom.zig',
      },
      {
        id: 'att_legacy_img',
        messageId: 'msg_mixed',
        type: 'image',
        mimeType: 'image/png',
        file: 'attachments/msg_mixed/att_legacy_img.png',
      },
    ]);
    expect('filename' in indexEntries[4]).toBe(false);

    expect(
      fs.readFileSync(path.join(outDir, 'attachments', 'msg_mixed', 'att_pdf.pdf')).equals(pdfBytes)
    ).toBe(true);
    expect(
      fs
        .readFileSync(path.join(outDir, 'attachments', 'msg_mixed', 'att_audio.mp3'))
        .equals(mp3Bytes)
    ).toBe(true);
    expect(
      fs
        .readFileSync(path.join(outDir, 'attachments', 'msg_mixed', 'att_text.txt'))
        .equals(textBytes)
    ).toBe(true);
    expect(
      fs
        .readFileSync(path.join(outDir, 'attachments', 'msg_mixed', 'att_custom.zig'))
        .equals(zigBytes)
    ).toBe(true);
    expect(
      fs
        .readFileSync(path.join(outDir, 'attachments', 'msg_mixed', 'att_legacy_img.png'))
        .equals(PNG_BYTES)
    ).toBe(true);
  });
});
