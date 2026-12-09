/**
 * Turns the `grep` tool's input into a `GrepQuery`, or the message the model
 * gets back. Parameter names follow Claude Code's Grep tool, snake_cased.
 */

import { normalizePath } from '../../../engine/lib/vfsPaths';
import {
  GREP_DEFAULT_HEAD_LIMIT,
  GREP_MAX_GLOB_CHARS,
  GREP_MAX_GLOBS,
  patternLengthMessage,
} from './grepEngine';
import type { GrepOutputMode, GrepQuery } from './grepTypes';
import { isKnownFileType, unknownFileTypeMessage } from './pathFilters';

export interface GrepToolInput {
  pattern?: unknown;
  path?: unknown;
  glob?: unknown;
  type?: unknown;
  output_mode?: unknown;
  context_before?: unknown;
  context_after?: unknown;
  context?: unknown;
  ignore_case?: unknown;
  multiline?: unknown;
  head_limit?: unknown;
  offset?: unknown;
}

export type GrepQueryParse = { query: GrepQuery } | { error: string };

class InputError extends Error {}

function readCount(input: GrepToolInput, key: keyof GrepToolInput): number | undefined {
  const raw = input[key];
  if (raw === undefined || raw === null || raw === '') return undefined;
  const count = typeof raw === 'string' ? Number(raw) : raw;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
    throw new InputError(`${key} must be a non-negative integer`);
  }
  return count;
}

function readFlag(input: GrepToolInput, key: keyof GrepToolInput): boolean {
  const raw = input[key];
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === 'false') return raw === 'true';
  throw new InputError(`${key} must be a boolean`);
}

function readMode(input: GrepToolInput): GrepOutputMode {
  const raw = input.output_mode ?? 'files_with_matches';
  if (raw === 'files_with_matches' || raw === 'content' || raw === 'count') return raw;
  throw new InputError('output_mode must be files_with_matches, content or count');
}

/** Index of the `}` closing the `{` at `open`, and the top-level commas between them. */
function findBraceGroup(glob: string, open: number): { close: number; commas: number[] } | null {
  let depth = 0;
  const commas: number[] = [];
  for (let i = open; i < glob.length; i++) {
    const char = glob[i];
    if (char === '\\') {
      i++;
    } else if (char === '{') {
      depth++;
    } else if (char === '}') {
      depth--;
      if (depth === 0) return { close: i, commas };
    } else if (char === ',' && depth === 1) {
      commas.push(i);
    }
  }
  return null;
}

/**
 * Shell-style `{a,b}` expansion, nesting included, since gitignore globs
 * have none. Whitespace around an alternative is dropped (`{ts, tsx}`). A
 * brace without a matching `}` or a top-level comma stays literal, and `\{`
 * is never a group. Throws past `GREP_MAX_GLOBS` results, duplicates
 * included: `{a,a}` repeated dedupes to one glob but takes 2^n steps to get there.
 */
export function expandBraces(glob: string): string[] {
  const expanded = new Set<string>();
  const pending = [glob];
  let results = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    let group: { open: number; close: number; commas: number[] } | null = null;
    for (let i = 0; i < current.length && !group; i++) {
      if (current[i] === '\\') {
        i++;
      } else if (current[i] === '{') {
        const found = findBraceGroup(current, i);
        if (found && found.commas.length > 0) group = { open: i, ...found };
      }
    }
    if (!group) {
      if (++results > GREP_MAX_GLOBS) {
        throw new InputError(`glob expands to more than ${GREP_MAX_GLOBS} patterns`);
      }
      expanded.add(current);
      continue;
    }
    const prefix = current.slice(0, group.open);
    const suffix = current.slice(group.close + 1);
    const bounds = [group.open, ...group.commas, group.close];
    // Pushed in reverse so the pops come out in written order.
    for (let k = bounds.length - 2; k >= 0; k--) {
      pending.push(prefix + current.slice(bounds[k] + 1, bounds[k + 1]).trim() + suffix);
    }
  }
  return [...expanded];
}

/**
 * Splits the `glob` parameter on whitespace and commas outside braces, then
 * expands braces. A leading `!` carries over to every expansion.
 */
export function parseGlobList(globList: string): string[] {
  const tokens: string[] = [];
  let token = '';
  let depth = 0;
  for (let i = 0; i < globList.length; i++) {
    const char = globList[i];
    if (char === '\\' && i + 1 < globList.length) {
      token += char + globList[++i];
      continue;
    }
    if (char === '{') depth++;
    else if (char === '}' && depth > 0) depth--;
    if (depth === 0 && (char === ',' || /\s/.test(char))) {
      if (token) tokens.push(token);
      token = '';
    } else {
      token += char;
    }
  }
  if (token) tokens.push(token);

  const globs: string[] = [];
  for (const raw of tokens) {
    const negated = raw.startsWith('!');
    const body = negated ? raw.slice(1) : raw;
    if (!body) continue;
    for (const glob of expandBraces(body)) {
      globs.push(negated ? `!${glob}` : glob);
      if (globs.length > GREP_MAX_GLOBS) {
        throw new InputError(`glob expands to more than ${GREP_MAX_GLOBS} patterns`);
      }
    }
  }
  return globs;
}

export function parseGrepInput(
  input: GrepToolInput,
  options: { respectGitignore: boolean }
): GrepQueryParse {
  try {
    if (typeof input.pattern !== 'string' || input.pattern === '') {
      return { error: 'pattern is required' };
    }
    const tooLong = patternLengthMessage(input.pattern);
    if (tooLong) return { error: tooLong };

    if (input.path !== undefined && input.path !== null && typeof input.path !== 'string') {
      return { error: 'path must be a string' };
    }
    if (input.glob !== undefined && input.glob !== null && typeof input.glob !== 'string') {
      return { error: 'glob must be a string' };
    }
    if (typeof input.glob === 'string' && input.glob.length > GREP_MAX_GLOB_CHARS) {
      return {
        error: `glob is ${input.glob.length.toLocaleString('en-US')} chars; the limit is ${GREP_MAX_GLOB_CHARS.toLocaleString('en-US')}.`,
      };
    }
    let type: string | null = null;
    if (input.type !== undefined && input.type !== null && input.type !== '') {
      if (typeof input.type !== 'string') return { error: 'type must be a string' };
      if (!isKnownFileType(input.type)) return { error: unknownFileTypeMessage(input.type) };
      type = input.type;
    }

    const mode = readMode(input);
    const context = readCount(input, 'context');
    const before = readCount(input, 'context_before') ?? context ?? 0;
    const after = readCount(input, 'context_after') ?? context ?? 0;
    const isContent = mode === 'content';

    return {
      query: {
        pattern: input.pattern,
        ignoreCase: readFlag(input, 'ignore_case'),
        multiline: readFlag(input, 'multiline'),
        path: normalizePath(typeof input.path === 'string' ? input.path : '/'),
        globs: typeof input.glob === 'string' ? parseGlobList(input.glob) : [],
        type,
        mode,
        before: isContent ? before : 0,
        after: isContent ? after : 0,
        offset: readCount(input, 'offset') ?? 0,
        headLimit: readCount(input, 'head_limit') ?? GREP_DEFAULT_HEAD_LIMIT,
        respectGitignore: options.respectGitignore,
      },
    };
  } catch (error) {
    if (error instanceof InputError) return { error: error.message };
    throw error;
  }
}
