/**
 * The grep engine every VFS mode shares: validates a `GrepQuery`, walks a
 * `GrepFileSource`, matches with RE2 and pages the results. Sources only
 * list and read, so the same query gives the same `GrepScan` in worker,
 * server and remote-VFS mode.
 *
 * RE2 (`re2js`) because the pattern comes from the model and the scan runs
 * on the worker or the server's event loop: matching is linear-time, so a
 * pattern like `(a+)+$` can't freeze either. It is loaded on first use.
 *
 * Linear-time is still program size times input length, and one regex
 * call can't be interrupted. So patterns over `GREP_MAX_PROGRAM_SIZE` are
 * refused, and no call gets more than `maxCallSteps / programSize` chars: a
 * file is matched in batches of lines of that size, with a host yield and a
 * deadline check between batches, and a file with a longer line (in
 * multiline mode, a longer file) is skipped and counted. Up to 9
 * instructions (`needle` is 8), one batch holds any file the scan reads.
 *
 * Line mode first tests each batch with the multiline flag and only splits
 * batches that pass. A line that matches alone also matches inside the batch
 * (`^`, `$` and `\b` see a `\n` there, which behaves like the text edge), so
 * the prefilter never drops a hit. Benchmarked on 2 MB of code: 5-10x faster
 * for rare patterns, ~10% slower for patterns hitting most files. Patterns
 * using `\A`, `\z` or an inline `m` flag skip it, since those anchor
 * differently in the two modes.
 */

import type { RE2JS } from 're2js';
import { normalizePath } from '../../../engine/lib/vfsPaths';
import { yieldToHost } from '../../../engine/lib/yieldToHost';
import { VfsError } from '../vfsService';
import type {
  GrepDirEntry,
  GrepFileResult,
  GrepFileSource,
  GrepLine,
  GrepOutputMode,
  GrepQuery,
  GrepScan,
  GrepStats,
  GrepStopReason,
} from './grepTypes';
import { GitignoreStack, GlobFilter, isKnownFileType, unknownFileTypeMessage } from './pathFilters';

export const GREP_MAX_PATTERN_LENGTH = 1_000;
export const GREP_MAX_FILES = 20_000;
export const GREP_MAX_FILE_SIZE = 10 * 1024 * 1024;
export const GREP_DEADLINE_MS = 30_000;
export const GREP_DEFAULT_HEAD_LIMIT = 250;
export const GREP_MAX_OUTPUT_CHARS = 60_000;
/** Longer lines are windowed around their first match; context lines are cut. */
export const GREP_MAX_LINE_CHARS = 500;
/** Globs after brace expansion. */
export const GREP_MAX_GLOBS = 256;
/** The `glob` parameter before expansion. */
export const GREP_MAX_GLOB_CHARS = 1_000;
/**
 * Compiled RE2 instructions. Leaves room for any 1,000-char literal or
 * alternation and a `{0,1000}` repeat; `.{999}.{999}.{999}` is over.
 */
export const GREP_MAX_PROGRAM_SIZE = 2_500;
/**
 * Program size times chars for one regex call. Matching costs up to about
 * 0.01 µs per unit (re2js on Node, `\w.{999}.{999}$` against minified
 * code), so a call stays near 1 s at worst, and the line tests plus
 * match-span searches between two host yields near 2 s.
 */
export const GREP_MAX_CALL_STEPS = 100_000_000;

const READ_CHUNK_SIZE = 32;
/** Longest stretch of matching between host yields. */
const YIELD_INTERVAL_MS = 10;
/** Multiline matches between host yields and deadline checks. */
const MATCH_CHECK_INTERVAL = 256;

const OUTPUT_MODES: readonly GrepOutputMode[] = ['files_with_matches', 'content', 'count'];

/** The scan limits, overridable in tests. */
export interface GrepLimits {
  maxFiles: number;
  /** UTF-8 bytes. */
  maxFileSize: number;
  deadlineMs: number;
  maxOutputChars: number;
  maxCallSteps: number;
}

const DEFAULT_LIMITS: GrepLimits = {
  maxFiles: GREP_MAX_FILES,
  maxFileSize: GREP_MAX_FILE_SIZE,
  deadlineMs: GREP_DEADLINE_MS,
  maxOutputChars: GREP_MAX_OUTPUT_CHARS,
  maxCallSteps: GREP_MAX_CALL_STEPS,
};

export function patternLengthMessage(pattern: string): string | null {
  if (pattern.length <= GREP_MAX_PATTERN_LENGTH) return null;
  return `pattern is ${pattern.length.toLocaleString('en-US')} chars; the limit is ${GREP_MAX_PATTERN_LENGTH.toLocaleString('en-US')}.`;
}

function isCount(value: unknown): boolean {
  return Number.isInteger(value) && (value as number) >= 0;
}

/**
 * Checks a query that may have come over the wire. Returns the problem, or
 * null when the query is usable. The pattern's syntax is checked by `runGrep`.
 */
export function validateGrepQuery(input: unknown): string | null {
  if (!input || typeof input !== 'object') return 'query must be an object';
  const query = input as Record<string, unknown>;
  if (typeof query.pattern !== 'string' || query.pattern === '') {
    return 'pattern must be a non-empty string';
  }
  const tooLong = patternLengthMessage(query.pattern);
  if (tooLong) return tooLong;
  if (typeof query.path !== 'string') return 'path must be a string';
  for (const key of ['ignoreCase', 'multiline', 'respectGitignore']) {
    if (typeof query[key] !== 'boolean') return `${key} must be a boolean`;
  }
  if (!Array.isArray(query.globs) || !query.globs.every(glob => typeof glob === 'string')) {
    return 'globs must be an array of strings';
  }
  if (query.globs.length > GREP_MAX_GLOBS) {
    return `too many globs (${query.globs.length} after brace expansion; the limit is ${GREP_MAX_GLOBS})`;
  }
  if (query.type !== null) {
    if (typeof query.type !== 'string') return 'type must be a string or null';
    if (!isKnownFileType(query.type)) return unknownFileTypeMessage(query.type);
  }
  if (!OUTPUT_MODES.includes(query.mode as GrepOutputMode)) {
    return `mode must be one of ${OUTPUT_MODES.join(', ')}`;
  }
  for (const key of ['before', 'after', 'offset', 'headLimit']) {
    if (!isCount(query[key])) return `${key} must be a non-negative integer`;
  }
  return null;
}

type Re2Module = typeof import('re2js');
let re2Module: Promise<Re2Module> | null = null;

function loadRe2(): Promise<Re2Module> {
  if (!re2Module) {
    const pending = import('re2js');
    re2Module = pending;
    pending.catch(() => {
      if (re2Module === pending) re2Module = null;
    });
  }
  return re2Module;
}

/** `\A`, `\z` and an inline `m` flag anchor differently in a whole-file scan. Over-matching only costs the prefilter. */
const PREFILTER_UNSAFE = /\\[Az]|\(\?[a-zA-Z-]*m/;

interface CompiledPattern {
  /** Line mode: tests one line. Multiline mode: scans the whole text. */
  main: RE2JS;
  /** Line mode: per-batch prefilter, when safe. */
  prefilter: RE2JS | null;
  /** Most chars one regex call may get. */
  maxCallChars: number;
}

function compileRegexes(re2: Re2Module, query: GrepQuery): Omit<CompiledPattern, 'maxCallChars'> {
  const { RE2JS: Re2, RE2JSException } = re2;
  const caseFlag = query.ignoreCase ? Re2.CASE_INSENSITIVE : 0;
  try {
    if (query.multiline) {
      return {
        main: Re2.compile(query.pattern, caseFlag | Re2.MULTILINE | Re2.DOTALL),
        prefilter: null,
      };
    }
    return {
      main: Re2.compile(query.pattern, caseFlag),
      prefilter: PREFILTER_UNSAFE.test(query.pattern)
        ? null
        : Re2.compile(query.pattern, caseFlag | Re2.MULTILINE),
    };
  } catch (error) {
    if (error instanceof RE2JSException) {
      throw new VfsError(
        `Invalid regex: ${error.message} (RE2 syntax: no lookaround or backreferences)`,
        'INVALID_QUERY'
      );
    }
    throw error;
  }
}

function compilePattern(re2: Re2Module, query: GrepQuery, maxCallSteps: number): CompiledPattern {
  const regexes = compileRegexes(re2, query);
  const size = Math.max(regexes.main.programSize(), regexes.prefilter?.programSize() ?? 0);
  if (size > GREP_MAX_PROGRAM_SIZE) {
    throw new VfsError(
      `Pattern too complex: it compiles to ${size.toLocaleString('en-US')} RE2 instructions; the limit is ${GREP_MAX_PROGRAM_SIZE.toLocaleString('en-US')}. Use smaller {n,m} repeat counts.`,
      'INVALID_QUERY'
    );
  }
  return { ...regexes, maxCallChars: Math.max(1, Math.floor(maxCallSteps / size)) };
}

class ScanStop extends Error {
  readonly reason: GrepStopReason;
  constructor(reason: GrepStopReason) {
    super(`grep stopped: ${reason}`);
    this.reason = reason;
  }
}

/** Abort signal, deadline and host yields for one scan. */
class ScanBudget {
  private lastYield = Date.now();
  private readonly signal: AbortSignal | undefined;
  private readonly deadline: number;

  constructor(signal: AbortSignal | undefined, deadline: number) {
    this.signal = signal;
    this.deadline = deadline;
  }

  throwIfSpent(): void {
    if (this.signal?.aborted) throw new ScanStop('aborted');
    if (Date.now() > this.deadline) throw new ScanStop('deadline');
  }

  async pace(): Promise<void> {
    this.throwIfSpent();
    if (Date.now() - this.lastYield >= YIELD_INTERVAL_MS) {
      await yieldToHost();
      this.lastYield = Date.now();
      this.throwIfSpent();
    }
  }
}

interface Candidate {
  path: string;
  mtime: number;
  size: number;
  isBinary?: boolean;
}

interface CandidateStream {
  next(): Promise<Candidate | null>;
}

function joinPath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

/** `/`, `/a`, `/a/b` for `/a/b`. */
function selfAndAncestors(dir: string): string[] {
  const dirs = ['/'];
  if (dir === '/') return dirs;
  let current = '';
  for (const segment of dir.slice(1).split('/')) {
    current += `/${segment}`;
    dirs.push(current);
  }
  return dirs;
}

/** Code-unit order, so Node and browsers agree (`localeCompare` doesn't). */
function byName(a: GrepDirEntry, b: GrepDirEntry): number {
  if (a.name < b.name) return -1;
  return a.name > b.name ? 1 : 0;
}

interface WalkFrame {
  dir: string;
  entries: GrepDirEntry[];
  index: number;
  ignores: GitignoreStack | null;
}

/** Depth-first walk in name order, yielding the files the filters let through. */
class TreeWalker implements CandidateStream {
  private readonly stack: WalkFrame[] = [];
  private readonly source: GrepFileSource;
  private readonly filter: GlobFilter;
  private readonly stats: GrepStats;
  private readonly budget: ScanBudget;

  constructor(source: GrepFileSource, filter: GlobFilter, stats: GrepStats, budget: ScanBudget) {
    this.source = source;
    this.filter = filter;
    this.stats = stats;
    this.budget = budget;
  }

  async open(start: string, respectGitignore: boolean): Promise<void> {
    let ignores: GitignoreStack | null = null;
    if (respectGitignore) {
      ignores = GitignoreStack.empty();
      for (const dir of selfAndAncestors(start)) {
        ignores = ignores.enter(dir, await this.source.readIgnoreInfo(dir));
      }
    }
    await this.push(start, ignores);
  }

  async next(): Promise<Candidate | null> {
    while (this.stack.length > 0) {
      const frame = this.stack[this.stack.length - 1];
      if (frame.index >= frame.entries.length) {
        this.stack.pop();
        continue;
      }
      const entry = frame.entries[frame.index++];
      if (entry.name === '.git') continue;
      const path = joinPath(frame.dir, entry.name);
      const relPath = path.slice(1);
      if (entry.type === 'dir') {
        if (this.filter.excludesDir(relPath)) continue;
        if (frame.ignores?.ignores(path, true)) {
          this.stats.ignored++;
          continue;
        }
        const childIgnores = frame.ignores
          ? frame.ignores.enter(path, await this.source.readIgnoreInfo(path))
          : null;
        await this.push(path, childIgnores);
        continue;
      }
      if (!this.filter.includesFile(relPath, entry.name)) continue;
      if (frame.ignores?.ignores(path, false)) {
        this.stats.ignored++;
        continue;
      }
      return { path, mtime: entry.mtime, size: entry.size, isBinary: entry.isBinary };
    }
    return null;
  }

  private async push(dir: string, ignores: GitignoreStack | null): Promise<void> {
    await this.budget.pace();
    const entries = await this.source.list(dir);
    this.stack.push({ dir, entries: [...entries].sort(byName), index: 0, ignores });
  }
}

function singleFile(candidate: Candidate): CandidateStream {
  let pending: Candidate | null = candidate;
  return {
    next: async () => {
      const next = pending;
      pending = null;
      return next;
    },
  };
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Fits a long line into `width` chars around [start, end), marking the cut
 * ends with `[…N chars]`. A match wider than the window keeps its start.
 */
export function windowLine(line: string, start: number, end: number, width: number): string {
  if (line.length <= width) return line;
  const shown = Math.min(Math.max(end - start, 0), width);
  let from = start - Math.floor((width - shown) / 2);
  from = Math.max(0, Math.min(from, line.length - width));
  let to = from + width;
  if (from > 0 && isLowSurrogate(line.charCodeAt(from))) from--;
  if (to < line.length && isLowSurrogate(line.charCodeAt(to))) to++;
  const head = from > 0 ? `[…${from} chars]` : '';
  const tail = to < line.length ? `[…${line.length - to} chars]` : '';
  return `${head}${line.slice(from, to)}${tail}`;
}

/** Whether `text` takes more than `limit` bytes as UTF-8, the unit disk sizes are in. */
function exceedsUtf8Bytes(text: string, limit: number): boolean {
  if (text.length > limit) return true;
  if (text.length * 3 <= limit) return false;
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) continue;
    // 2 bytes below U+0800, 4 per surrogate pair, else 3.
    bytes += code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 1 : 2;
    if (bytes > limit) return true;
  }
  return false;
}

function splitLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

interface FileHits {
  count: number;
  /** `content` mode: match and context lines, merged, in order. */
  lines: GrepLine[];
}

/** First match span per matching line, by 0-based line index. */
type LineSpans = Map<number, [number, number]>;

class FileMatcher {
  private readonly pattern: CompiledPattern;
  private readonly query: GrepQuery;
  private readonly budget: ScanBudget;

  constructor(pattern: CompiledPattern, query: GrepQuery, budget: ScanBudget) {
    this.pattern = pattern;
    this.query = query;
    this.budget = budget;
  }

  /**
   * Whether `scan` can match `text` within the per-call limit: every line
   * fits in one call (in multiline mode, the whole text does).
   */
  fits(text: string): boolean {
    const max = this.pattern.maxCallChars;
    if (text.length <= max) return true;
    if (this.query.multiline) return false;
    for (let start = 0; start < text.length;) {
      const newline = text.indexOf('\n', start);
      const end = newline < 0 ? text.length : newline;
      if (end - start > max) return false;
      start = end + 1;
    }
    return true;
  }

  /** Call only on text that `fits`. */
  async scan(rawText: string): Promise<FileHits | null> {
    const text = rawText.includes('\r\n') ? rawText.replace(/\r\n/g, '\n') : rawText;
    if (this.query.multiline) return this.scanMultiline(text);

    const { main, prefilter, maxCallChars } = this.pattern;
    const lines = splitLines(text);
    const firstOnly = this.query.mode === 'files_with_matches';
    const spans: LineSpans = new Map();
    // Batches of whole lines, at most `maxCallChars` long joined (a line alone always fits).
    let batchStart = 0;
    let batchOffset = 0;
    while (batchStart < lines.length) {
      if (batchStart > 0) await this.budget.pace();
      let batchEnd = batchStart + 1;
      let batchChars = lines[batchStart].length;
      while (batchEnd < lines.length && batchChars + 1 + lines[batchEnd].length <= maxCallChars) {
        batchChars += 1 + lines[batchEnd].length;
        batchEnd++;
      }
      // A one-line batch goes straight to the line test, which would repeat the prefilter's work.
      let passes = true;
      if (prefilter && batchEnd - batchStart > 1) {
        passes = prefilter.test(text.slice(batchOffset, batchOffset + batchChars));
        if (passes) await this.budget.pace();
      }
      for (let i = batchStart; passes && i < batchEnd; i++) {
        if (!main.test(lines[i])) continue;
        if (firstOnly) return { count: 1, lines: [] };
        spans.set(i, this.firstSpan(lines[i]));
      }
      batchOffset += batchChars + 1;
      batchStart = batchEnd;
    }
    if (spans.size === 0) return null;
    if (this.query.mode !== 'content') return { count: spans.size, lines: [] };
    return { count: spans.size, lines: this.printedLines(lines, spans) };
  }

  /** Where a long line gets windowed; short lines print whole, so they skip the search. */
  private firstSpan(line: string): [number, number] {
    if (this.query.mode !== 'content' || line.length <= GREP_MAX_LINE_CHARS) return [0, 0];
    const m = this.pattern.main.matcher(line);
    return m.find() ? [m.start(), m.end()] : [0, 0];
  }

  private async scanMultiline(text: string): Promise<FileHits | null> {
    const re = this.pattern.main;
    if (this.query.mode === 'files_with_matches') {
      return re.test(text) ? { count: 1, lines: [] } : null;
    }
    const lines = splitLines(text);
    const starts: number[] = [];
    let offset = 0;
    for (const line of lines) {
      starts.push(offset);
      offset += line.length + 1;
    }
    const lineOf = (pos: number): number => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= pos) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };

    const spans: LineSpans = new Map();
    const m = re.matcher(text);
    let count = 0;
    while (m.find()) {
      const start = m.start();
      const end = m.end();
      // An empty match after the final newline sits on no line.
      if (lines.length === 0 || start >= offset) continue;
      count++;
      if (count % MATCH_CHECK_INTERVAL === 0) await this.budget.pace();
      const first = lineOf(start);
      const last = end > start ? lineOf(end - 1) : first;
      for (let i = first; i <= last; i++) {
        if (spans.has(i)) continue;
        const from = i === first ? start - starts[i] : 0;
        spans.set(i, [from, Math.min(end - starts[i], lines[i].length)]);
      }
    }
    if (count === 0) return null;
    if (this.query.mode !== 'content') return { count, lines: [] };
    return { count, lines: this.printedLines(lines, spans) };
  }

  /** Match lines plus context, overlapping windows merged. */
  private printedLines(lines: string[], spans: LineSpans): GrepLine[] {
    const { before, after } = this.query;
    const matchIndexes = [...spans.keys()].sort((a, b) => a - b);
    const printed: GrepLine[] = [];
    let nextUnprinted = 0;
    for (const index of matchIndexes) {
      const from = Math.max(index - before, nextUnprinted);
      const to = Math.min(index + after, lines.length - 1);
      for (let i = from; i <= to; i++) {
        const span = spans.get(i);
        printed.push({
          n: i + 1,
          text: span
            ? windowLine(lines[i], span[0], span[1], GREP_MAX_LINE_CHARS)
            : windowLine(lines[i], 0, 0, GREP_MAX_LINE_CHARS),
          match: span !== undefined,
        });
      }
      nextUnprinted = Math.max(nextUnprinted, to + 1);
    }
    return printed;
  }
}

/** Collects hits and cuts the requested page out of them. */
class ResultCollector {
  private readonly query: GrepQuery;
  private readonly maxChars: number;
  private readonly found: GrepFileResult[] = [];
  private matchedFiles = 0;
  private matchCount = 0;
  // `content` mode pages while scanning, so it can stop early.
  private readonly page: GrepFileResult[] = [];
  private toSkip: number;
  private room: number;
  private pageChars = 0;
  private pageEntries = 0;
  private more = false;

  constructor(query: GrepQuery, maxChars: number) {
    this.query = query;
    this.maxChars = maxChars;
    this.toSkip = query.offset;
    this.room = query.headLimit === 0 ? Infinity : query.headLimit;
  }

  /** Returns false once the `content` page is full and scanning can stop. */
  add(candidate: Candidate, hits: FileHits): boolean {
    this.matchedFiles++;
    this.matchCount += hits.count;
    const { path, mtime } = candidate;
    if (this.query.mode !== 'content') {
      this.found.push({ path, mtime, count: hits.count });
      return true;
    }
    const pageLines: GrepLine[] = [];
    let full = false;
    for (const line of hits.lines) {
      if (this.toSkip > 0) {
        this.toSkip--;
        continue;
      }
      const cost = path.length + line.text.length + String(line.n).length + 2;
      if (this.room === 0 || (this.pageEntries > 0 && this.pageChars + cost > this.maxChars)) {
        full = true;
        break;
      }
      pageLines.push(line);
      this.room--;
      this.pageChars += cost;
      this.pageEntries++;
    }
    if (pageLines.length > 0) {
      this.page.push({ path, mtime, count: hits.count, lines: pageLines });
    }
    if (full) this.more = true;
    return !full;
  }

  finish(stats: GrepStats): GrepScan {
    const totals = { matchedFiles: this.matchedFiles, matchCount: this.matchCount };
    if (this.query.mode === 'content') {
      return { files: this.page, ...totals, more: this.more, stats };
    }
    const ordered =
      this.query.mode === 'files_with_matches'
        ? [...this.found].sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1))
        : this.found;
    const limit = this.query.headLimit === 0 ? Infinity : this.query.headLimit;
    const files: GrepFileResult[] = [];
    let chars = 0;
    for (let i = this.query.offset; i < ordered.length && files.length < limit; i++) {
      const row = ordered[i];
      const cost = row.path.length + String(row.count).length + 2;
      if (files.length > 0 && chars + cost > this.maxChars) break;
      files.push(row);
      chars += cost;
    }
    const more = this.query.offset + files.length < ordered.length;
    return { files, ...totals, more, stats };
  }
}

/**
 * Runs `query` against `source`. Throws `VfsError` INVALID_QUERY for a bad
 * query or pattern and PATH_NOT_FOUND for a missing start path. Limits and
 * `signal` don't throw: they end the scan early with `stats.stopped` set.
 *
 * `limits` exists for tests.
 */
export async function runGrep(
  query: GrepQuery,
  source: GrepFileSource,
  signal?: AbortSignal,
  limits: GrepLimits = DEFAULT_LIMITS
): Promise<GrepScan> {
  const problem = validateGrepQuery(query);
  if (problem) throw new VfsError(problem, 'INVALID_QUERY');
  const pattern = compilePattern(await loadRe2(), query, limits.maxCallSteps);

  const startPath = normalizePath(query.path);
  const start = await source.stat(startPath);
  if (!start) throw new VfsError(`Path not found: ${startPath}`, 'PATH_NOT_FOUND');

  const stats: GrepStats = {
    searched: 0,
    skippedBinary: 0,
    skippedLarge: 0,
    skippedLongLines: 0,
    ignored: 0,
  };
  const budget = new ScanBudget(signal, Date.now() + limits.deadlineMs);
  const matcher = new FileMatcher(pattern, query, budget);
  const collector = new ResultCollector(query, limits.maxOutputChars);

  try {
    let candidates: CandidateStream;
    if (start.type === 'file') {
      // An explicit file is searched whatever the globs, type or .gitignore say.
      candidates = singleFile({
        path: startPath,
        mtime: start.mtime,
        size: start.size,
        isBinary: start.isBinary,
      });
    } else {
      const walker = new TreeWalker(source, new GlobFilter(query.globs, query.type), stats, budget);
      await walker.open(startPath, query.respectGitignore);
      candidates = walker;
    }

    scan: while (true) {
      await budget.pace();
      if (stats.searched >= limits.maxFiles) {
        if (await candidates.next()) stats.stopped = 'files';
        break;
      }
      // A file skipped without a read still takes its place in the chunk and is
      // counted in walk order, so an early stop sees the same counts in every mode.
      const chunk: Candidate[] = [];
      while (chunk.length < READ_CHUNK_SIZE && stats.searched + chunk.length < limits.maxFiles) {
        const candidate = await candidates.next();
        if (!candidate) break;
        chunk.push(candidate);
      }
      if (chunk.length === 0) break;

      // Size first: disk sources can't tell a binary file without reading it.
      const fitsSize = (candidate: Candidate) => candidate.size <= limits.maxFileSize;
      const toRead = chunk.filter(candidate => fitsSize(candidate) && !candidate.isBinary);
      const texts = toRead.length > 0 ? await source.readTexts(toRead.map(c => c.path)) : [];
      let nextText = 0;
      for (const candidate of chunk) {
        if (!fitsSize(candidate)) {
          stats.skippedLarge++;
          continue;
        }
        if (candidate.isBinary) {
          stats.skippedBinary++;
          continue;
        }
        const text = texts[nextText++];
        if (text === null || text === undefined) {
          stats.skippedBinary++;
          continue;
        }
        // Some sources list a text's UTF-16 length (or no size), which can undercount bytes.
        if (exceedsUtf8Bytes(text, limits.maxFileSize)) {
          stats.skippedLarge++;
          continue;
        }
        if (!matcher.fits(text)) {
          stats.skippedLongLines++;
          continue;
        }
        const hits = await matcher.scan(text);
        stats.searched++;
        if (hits && !collector.add(candidate, hits)) break scan;
      }
    }
  } catch (error) {
    if (!(error instanceof ScanStop)) throw error;
    stats.stopped = error.reason;
  }

  return collector.finish(stats);
}
