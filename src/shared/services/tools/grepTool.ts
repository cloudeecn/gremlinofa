/**
 * Grep Tool
 *
 * Read-only regex search over the project's VFS, modelled on Claude Code's
 * Grep tool with its ripgrep flags in snake_case. Parsing, walking, matching
 * and paging live in `../vfs/grep/` and every VFS mode answers
 * `VfsAdapter.grep`; this file validates the input and turns the `GrepScan`
 * into ripgrep's no-heading text.
 *
 * Description and schema are static, so the `respectGitignore` option never
 * changes the prompt (and never busts the prompt cache).
 */

import type {
  ClientSideTool,
  ToolContext,
  ToolInputSchema,
  ToolOptions,
  ToolResult,
  ToolStreamEvent,
} from '../../protocol/types';
import { resolveNoLineNumbers } from '../../engine/lib/formatFileContent';
import { VfsError } from '../vfs';
import {
  GREP_DEADLINE_MS,
  GREP_DEFAULT_HEAD_LIMIT,
  GREP_FILE_TYPES,
  GREP_MAX_FILES,
  GREP_MAX_FILE_SIZE,
  GREP_MAX_OUTPUT_CHARS,
  parseGrepInput,
  type GrepQuery,
  type GrepScan,
  type GrepStats,
} from '../vfs/grep';
import { FILESYSTEM_TOOL_GROUP } from './toolGroups';

export const RESPECT_GITIGNORE_OPTION_ID = 'respectGitignore';

/** Room kept for the continuation line when the output cap cuts the body. */
const CONTINUATION_RESERVE = 120;

const FILE_TYPE_NAMES = Object.keys(GREP_FILE_TYPES).join(', ');
const MAX_FILE_SIZE_LABEL = `${GREP_MAX_FILE_SIZE / (1024 * 1024)} MiB`;

function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${formatCount(n)} ${n === 1 ? singular : pluralForm}`;
}

function footerLines(stats: GrepStats): string[] {
  const lines: string[] = [];
  const skipped: string[] = [];
  if (stats.skippedBinary > 0) skipped.push(`${formatCount(stats.skippedBinary)} binary`);
  if (stats.skippedLarge > 0) {
    skipped.push(`${formatCount(stats.skippedLarge)} over ${MAX_FILE_SIZE_LABEL}`);
  }
  if (stats.skippedLongLines > 0) {
    skipped.push(
      `${formatCount(stats.skippedLongLines)} with lines too long for a pattern this complex`
    );
  }
  if (stats.ignored > 0) skipped.push(`${formatCount(stats.ignored)} ignored by .gitignore`);
  if (skipped.length > 0) lines.push(`Skipped: ${skipped.join(', ')}.`);

  switch (stats.stopped) {
    case 'files':
      lines.push(
        `Search stopped after ${formatCount(GREP_MAX_FILES)} files: results are partial; narrow path, glob or type.`
      );
      break;
    case 'deadline':
      lines.push(
        `Search stopped after ${GREP_DEADLINE_MS / 1000} s: results are partial; narrow path, glob or type.`
      );
      break;
    case 'aborted':
      lines.push('Search aborted: results are partial.');
      break;
    case undefined:
      break;
  }
  return lines;
}

interface BodyRow {
  text: string;
  /** False for a `--` separator, which doesn't count towards head_limit / offset. */
  entry: boolean;
}

function bodyRows(scan: GrepScan, query: GrepQuery, noLineNumbers: boolean): BodyRow[] {
  if (query.mode === 'files_with_matches') {
    return scan.files.map(file => ({ text: file.path, entry: true }));
  }
  if (query.mode === 'count') {
    return scan.files.map(file => ({ text: `${file.path}:${file.count}`, entry: true }));
  }
  const withContext = query.before > 0 || query.after > 0;
  const rows: BodyRow[] = [];
  let previous: { path: string; n: number } | null = null;
  for (const file of scan.files) {
    for (const line of file.lines ?? []) {
      if (withContext && previous && (previous.path !== file.path || line.n !== previous.n + 1)) {
        rows.push({ text: '--', entry: false });
      }
      const sep = line.match ? ':' : '-';
      const text = noLineNumbers
        ? `${file.path}${sep}${line.text}`
        : `${file.path}${sep}${line.n}${sep}${line.text}`;
      rows.push({ text, entry: true });
      previous = { path: file.path, n: line.n };
    }
  }
  return rows;
}

export interface FormatGrepOptions {
  noLineNumbers: boolean;
  /** Output cap; tests lower it. */
  maxChars?: number;
}

/**
 * Turns a scan into ripgrep's no-heading format with absolute VFS paths:
 *
 * - `files_with_matches`: `Found N files`, then one path per line, in the
 *   engine's order (newest first).
 * - `content`: `path:line:text` for matches, `path-line-text` for context,
 *   `--` between non-adjacent groups when context is on.
 * - `count`: `path:N` rows, then `Found N matching lines in M files`.
 *
 * A continuation line says which offset gives the next page, and a footer
 * reports skipped files and early stops. The whole text stays within
 * `maxChars`: the engine already caps the page, and this cuts whatever the
 * framing lines push over.
 */
export function formatGrepScan(
  scan: GrepScan,
  query: GrepQuery,
  { noLineNumbers, maxChars = GREP_MAX_OUTPUT_CHARS }: FormatGrepOptions
): string {
  const footer = footerLines(scan.stats);

  if (scan.matchedFiles === 0) {
    const searched = plural(scan.stats.searched, 'file');
    return [
      `No matches for "${query.pattern}" in ${query.path} (searched ${searched}).`,
      ...footer,
    ].join('\n');
  }

  const header: string[] = [];
  const trailer: string[] = [];
  if (query.mode === 'files_with_matches') {
    header.push(`Found ${plural(scan.matchedFiles, 'file')}`);
  } else if (query.mode === 'count') {
    const unit = query.multiline
      ? plural(scan.matchCount, 'match', 'matches')
      : plural(scan.matchCount, 'matching line');
    trailer.push(`Found ${unit} in ${plural(scan.matchedFiles, 'file')}`);
  }

  const rows = bodyRows(scan, query, noLineNumbers);
  const framing = [...header, ...trailer, ...footer].reduce(
    (sum, line) => sum + line.length + 1,
    0
  );
  const budget = maxChars - framing - CONTINUATION_RESERVE;
  const shown: string[] = [];
  let shownEntries = 0;
  let used = 0;
  let cut = false;
  for (const row of rows) {
    if (shownEntries > 0 && used + row.text.length + 1 > budget) {
      cut = true;
      break;
    }
    shown.push(row.text);
    used += row.text.length + 1;
    if (row.entry) shownEntries++;
  }
  if (cut && shown[shown.length - 1] === '--') shown.pop();

  const continuation: string[] = [];
  if (shownEntries === 0) {
    continuation.push(`Nothing past offset ${query.offset}: the results end before it.`);
  } else if (scan.more || cut) {
    const from = query.offset + 1;
    const to = query.offset + shownEntries;
    const moreNote = query.mode === 'content' ? 'more matches exist; ' : '';
    continuation.push(`[showing ${from}–${to}; ${moreNote}pass offset: ${to} for more]`);
  }

  return [...header, ...shown, ...continuation, ...trailer, ...footer].join('\n');
}

// eslint-disable-next-line require-yield -- Simple tool: generator for interface compatibility, no streaming events
async function* executeGrep(
  input: Record<string, unknown>,
  toolOptions?: ToolOptions,
  context?: ToolContext
): AsyncGenerator<ToolStreamEvent, ToolResult, void> {
  if (!context?.vfsAdapter) {
    return { content: 'Error: vfsAdapter is required in context', isError: true };
  }

  const parsed = parseGrepInput(input, {
    // Unset means on: option defaults are only filled in when the tool is toggled on in settings.
    respectGitignore: toolOptions?.[RESPECT_GITIGNORE_OPTION_ID] !== false,
  });
  if ('error' in parsed) return { content: `Error: ${parsed.error}`, isError: true };
  const { query } = parsed;

  let scan: GrepScan;
  try {
    scan = await context.vfsAdapter.grep(query, context.signal);
  } catch (error) {
    if (!(error instanceof VfsError)) throw error;
    if (error.code === 'PATH_NOT_FOUND' || error.code === 'IS_DELETED') {
      return {
        content: `The path ${query.path} does not exist. Please provide a valid path.`,
        isError: true,
      };
    }
    return { content: `Error: ${error.message}`, isError: true };
  }

  const noLineNumbers = resolveNoLineNumbers(
    typeof input.withLineNumbers === 'boolean' ? input.withLineNumbers : undefined,
    context.fileLineNumbers,
    context.noLineNumbers
  );
  return { content: formatGrepScan(scan, query, { noLineNumbers }) };
}

function renderGrepInput(input: Record<string, unknown>): string {
  return Object.entries(input)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join('\n');
}

const GREP_DESCRIPTION = `Search file contents in the project's virtual filesystem with a regular expression. Read-only. Use it to find where something is defined or used instead of viewing files one by one.
- pattern uses RE2 syntax, close to ripgrep's: no lookaround or backreferences. Escape regex metacharacters to match them literally, e.g. interface\\{\\} finds "interface{}".
- path is a file or directory (default /). Directories are searched recursively. Binary files, files over ${MAX_FILE_SIZE_LABEL} and .git directories are skipped, and so are paths ignored by .gitignore files unless the project turned that off.
- Narrow the search with glob (gitignore-style, e.g. "*.ts", "src/**/*.{ts,tsx}", "!*.test.ts"; separate several with spaces or commas) or type (one of: ${FILE_TYPE_NAMES}).
- output_mode: "files_with_matches" (default) lists matching files, most recently modified first; "content" prints matching lines as path:line:text, context lines as path-line-text, and -- between groups; "count" prints path:count per file.
- context_before, context_after and context add lines around each match in content mode.
- A match stays within one line. Set multiline to true to let . match newlines and patterns span lines.
- Results are paged: head_limit (default ${GREP_DEFAULT_HEAD_LIMIT}, 0 for no limit) caps the entries returned (paths, lines or count rows) and offset skips entries. The output says which offset gives the next page.`;

const GREP_INPUT_SCHEMA: ToolInputSchema = {
  type: 'object',
  properties: {
    pattern: {
      type: 'string',
      description: 'Regular expression to search for (RE2 syntax)',
    },
    path: {
      type: 'string',
      description: 'File or directory to search (absolute, e.g., /src). Default: /',
    },
    glob: {
      type: 'string',
      description:
        'Only search files matching these gitignore-style globs, e.g. "*.ts" or "src/**/*.{ts,tsx} !*.test.ts". A leading ! excludes.',
    },
    type: {
      type: 'string',
      description: `Only search files of this type: ${FILE_TYPE_NAMES}`,
    },
    output_mode: {
      type: 'string',
      enum: ['files_with_matches', 'content', 'count'],
      description:
        'files_with_matches (default): paths of matching files; content: matching lines; count: matches per file',
    },
    context_before: {
      type: 'number',
      description: 'Lines to show before each match (content mode only)',
    },
    context_after: {
      type: 'number',
      description: 'Lines to show after each match (content mode only)',
    },
    context: {
      type: 'number',
      description: 'Lines to show before and after each match (content mode only)',
    },
    withLineNumbers: {
      type: 'boolean',
      description:
        'Optional override for content mode: true shows line numbers, false strips them. Omit to use the project setting.',
    },
    ignore_case: {
      type: 'boolean',
      description: 'Case-insensitive search. Default: false',
    },
    multiline: {
      type: 'boolean',
      description: 'Let . match newlines and patterns span lines. Default: false',
    },
    head_limit: {
      type: 'number',
      description: `Entries to return: paths, lines or count rows, by output_mode. Default ${GREP_DEFAULT_HEAD_LIMIT}; 0 for no limit`,
    },
    offset: {
      type: 'number',
      description: 'Entries to skip before head_limit applies, to fetch the next page. Default: 0',
    },
  },
  required: ['pattern'],
};

export const grepTool: ClientSideTool = {
  name: 'grep',
  displayName: 'Search (grep)',
  displaySubtitle: 'Regex search across the VFS, ripgrep-style',
  group: FILESYSTEM_TOOL_GROUP,
  hostBridgeable: true,
  optionDefinitions: [
    {
      type: 'boolean',
      id: RESPECT_GITIGNORE_OPTION_ID,
      label: 'Respect .gitignore',
      subtitle:
        'Skip paths that .gitignore files ignore, each git repo by its own rules. Off searches everything but .git directories.',
      default: true,
    },
  ],
  description: GREP_DESCRIPTION,
  inputSchema: GREP_INPUT_SCHEMA,
  iconInput: '🔍',
  renderInput: renderGrepInput,
  execute: executeGrep,
};
