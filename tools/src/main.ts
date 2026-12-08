import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  decodeCEKString,
  EncryptionCore,
} from '../../src/shared/services/encryption/encryptionCore';
import {
  FILES_MODES,
  exportProject,
  listProjects,
  resolveProjectId,
  verifyCek,
  type ExportSummary,
  type FilesMode,
} from './exportProject';
import { openRecordSource, type RecordSource } from './recordSource';
import { PromptAborted } from './secretPrompt';

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  env: Record<string, string | undefined>;
  /** Ask for a secret without echoing it; '' when there is nobody to ask. */
  readSecret(prompt: string): Promise<string>;
}

export const CEK_ENV_VAR = 'GREMLINOFA_CEK';

const USAGE = `gremlin-tools: offline tools for GremlinOFA databases

Usage:
  gremlin-tools list-projects  --db <file> [key options]
  gremlin-tools export-project --db <file> --project <id | name> --out <dir> [options] [key options]

--db takes a storage-backend database (data.db) or a server-mode one (gremlin.db).
It is opened read-only.

export-project options:
  --files <mode>            plain       files/ with real mtimes; history stays in project.csv (default)
                            remote-vfs  vfs/<userId>/<projectId>/ with version history, for a VFS server's DATA_DIR
                            server      vfs/<projectId>/ with version history, for server mode's VFS_BASE_PATH
                            none        no files
  --vfs-dir <dir>           read files from an on-disk VFS (server mode's VFS_BASE_PATH, or a
                            VFS server's DATA_DIR) instead of the database
  --with-api-definitions    add the API definitions the project refers to (keys included,
                            encrypted) to project.csv

Key options (the data is encrypted; the CEK is the key shown in the app's Data Manager):
  (none)                    asks for it without echo, like a password; piped stdin works too
  --cek-file <file>         file holding the CEK
  ${CEK_ENV_VAR}=<cek>      environment variable
  --cek <cek>               on the command line, where shell history will remember it
`;

class UsageError extends Error {}

async function readCek(values: { cek?: string; 'cek-file'?: string }, io: CliIo): Promise<string> {
  const cekFile = values['cek-file'];
  if (cekFile !== undefined) {
    const fromFile = (await fs.readFile(cekFile, 'utf8')).trim();
    if (!fromFile) throw new UsageError(`${cekFile} is empty.`);
    return fromFile;
  }
  const given = values.cek ?? io.env[CEK_ENV_VAR];
  if (given) return given.trim();
  const entered = await io.readSecret('CEK: ');
  if (!entered) {
    throw new UsageError(
      `No CEK given. Type it at the prompt, pipe it in, or use --cek-file, ${CEK_ENV_VAR} or --cek.`
    );
  }
  return entered;
}

async function openVerified(
  dbPath: string,
  cek: string
): Promise<{ source: RecordSource; encryption: EncryptionCore; userId: string }> {
  let keyLength = 0;
  try {
    keyLength = decodeCEKString(cek).length;
  } catch {
    // not base32 or base64 at all; reported below
  }
  if (keyLength !== 32) {
    throw new UsageError('That does not look like a CEK (expected 52 base32 characters).');
  }
  const encryption = new EncryptionCore();
  await encryption.initializeWithCEK(cek);
  const userId = await encryption.deriveUserId();
  const source = await openRecordSource(dbPath, userId);
  // EncryptionCore logs every failed decrypt with a stack trace. Here a failure
  // is the expected answer to "is this the right key?", reported as one line.
  const consoleError = console.error;
  console.error = () => {};
  try {
    await verifyCek(source, encryption);
  } catch (error) {
    source.close();
    throw error;
  } finally {
    console.error = consoleError;
  }
  return { source, encryption, userId };
}

function printSummary(summary: ExportSummary, outDir: string, io: CliIo): void {
  io.out(`Exported "${summary.projectName}" (${summary.projectId}) to ${outDir}`);
  io.out(`  chats         ${summary.chats} (+ ${summary.minionChats} minion chats)`);
  io.out(`  messages      ${summary.messages}`);
  io.out(`  attachments   ${summary.attachments}`);
  if (summary.apiDefinitions > 0) io.out(`  API defs      ${summary.apiDefinitions}`);
  if (summary.filesDir) {
    const from = summary.filesSource === 'disk' ? 'on-disk VFS' : 'database';
    io.out(
      `  files         ${summary.files} (+ ${summary.fileVersions} older versions) from the ${from} -> ${summary.filesDir}`
    );
  } else {
    io.out('  files         none');
  }
  const { deleted, orphans, hidden, problems } = summary.vfs;
  if (deleted + orphans > 0) {
    io.out(`  left out      ${deleted} deleted, ${orphans} orphaned files`);
  }
  if (hidden.length > 0) {
    io.out(`  dot-prefixed  ${hidden.length} paths exported; the filesystem VFS hides these:`);
    for (const hiddenPath of hidden) io.out(`                ${hiddenPath}`);
  }
  for (const warning of summary.warnings) io.err(`warning: ${warning}`);
  for (const problem of problems) io.err(`skipped: ${problem}`);
}

async function runCommand(argv: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      db: { type: 'string' },
      cek: { type: 'string' },
      'cek-file': { type: 'string' },
      project: { type: 'string' },
      out: { type: 'string' },
      files: { type: 'string', default: 'plain' },
      'vfs-dir': { type: 'string' },
      'with-api-definitions': { type: 'boolean', default: false },
    },
  });
  const [command, ...extra] = positionals;
  if (values.help || command === undefined || command === 'help') {
    io.out(USAGE);
    return values.help || command === 'help' ? 0 : 2;
  }
  if (extra.length > 0) throw new UsageError(`Unexpected argument: ${extra[0]}`);
  if (command !== 'list-projects' && command !== 'export-project') {
    throw new UsageError(`Unknown command: ${command}`);
  }
  if (!values.db) throw new UsageError('--db is required.');

  if (command === 'list-projects') {
    const { source, encryption } = await openVerified(values.db, await readCek(values, io));
    try {
      const projects = await listProjects(source, encryption);
      for (const project of projects) {
        io.out(`${project.id}\t${project.lastUsedAt}\t${project.chats} chats\t${project.name}`);
      }
      if (projects.length === 0) io.err('No projects in this database.');
    } finally {
      source.close();
    }
    return 0;
  }

  if (!values.project) throw new UsageError('--project is required.');
  if (!values.out) throw new UsageError('--out is required.');
  if (!(FILES_MODES as readonly string[]).includes(values.files)) {
    throw new UsageError(`--files must be one of: ${FILES_MODES.join(', ')}`);
  }
  const outDir = path.resolve(values.out);
  const { source, encryption, userId } = await openVerified(values.db, await readCek(values, io));
  try {
    const projectId = await resolveProjectId(source, encryption, values.project);
    const summary = await exportProject(source, encryption, userId, {
      projectId,
      outDir,
      files: values.files as FilesMode,
      vfsDir: values['vfs-dir'],
      withApiDefinitions: values['with-api-definitions'],
    });
    printSummary(summary, outDir, io);
  } finally {
    source.close();
  }
  return 0;
}

/** Runs one CLI invocation and returns its exit code. */
export async function main(argv: string[], io: CliIo): Promise<number> {
  try {
    return await runCommand(argv, io);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.err(`error: ${message}`);
    // parseArgs rejects unknown flags with a TypeError carrying this code prefix.
    if (error instanceof PromptAborted) return 130;
    const isUsage =
      error instanceof UsageError ||
      String((error as { code?: string }).code).startsWith('ERR_PARSE_ARGS');
    if (isUsage) io.err('Run gremlin-tools --help for usage.');
    return isUsage ? 2 : 1;
  }
}
