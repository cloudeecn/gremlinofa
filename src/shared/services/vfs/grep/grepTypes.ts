/**
 * Types shared by the grep engine, its file sources and the `grep` tool.
 *
 * `GrepQuery` and `GrepScan` are plain JSON: the remote VFS adapter sends
 * the query to the VFS server and gets the scan back over HTTP.
 */

export type GrepOutputMode = 'files_with_matches' | 'content' | 'count';

export interface GrepQuery {
  /** RE2 syntax. */
  pattern: string;
  ignoreCase: boolean;
  /** Match across line breaks (`.` matches `\n`) instead of line by line. */
  multiline: boolean;
  /** Absolute VFS path of the file or directory to search. */
  path: string;
  /**
   * Gitignore-style globs, braces already expanded, matched against the
   * path relative to `/`. A leading `!` excludes files and prunes directories;
   * with at least one plain glob, a file must match one of them.
   */
  globs: string[];
  /** Key of `GREP_FILE_TYPES`, or null for any file. */
  type: string | null;
  mode: GrepOutputMode;
  /** Context lines before and after each match (`content` mode only). */
  before: number;
  after: number;
  /** Entries to skip: paths, printed lines or count rows, by mode. */
  offset: number;
  /** Entries to return after `offset`; 0 means no entry cap. */
  headLimit: number;
  respectGitignore: boolean;
}

export interface GrepLine {
  /** 1-based line number. */
  n: number;
  /** Line text; lines over the width limit arrive already windowed or cut. */
  text: string;
  /** False for a context line. */
  match: boolean;
}

export interface GrepFileResult {
  path: string;
  mtime: number;
  /**
   * Matching lines, or matches in multiline mode. `files_with_matches` stops
   * reading a file at its first hit, so the count there is 1.
   */
  count: number;
  /** `content` mode: this file's lines on the requested page. */
  lines?: GrepLine[];
}

export type GrepStopReason = 'files' | 'deadline' | 'aborted';

export interface GrepStats {
  /** Files read and matched. */
  searched: number;
  skippedBinary: number;
  /** Over the size limit, in UTF-8 bytes. */
  skippedLarge: number;
  /**
   * Holding a line too long for this pattern's size to match in one bounded
   * call (in multiline mode, too long as a whole).
   */
  skippedLongLines: number;
  /** Files and directories left out by `.gitignore` (an ignored directory counts once). */
  ignored: number;
  /** Set when a limit or the abort signal cut the scan short: results are partial. */
  stopped?: GrepStopReason;
}

export interface GrepScan {
  /** The requested page, in output order. */
  files: GrepFileResult[];
  /** Files with at least one match (so far, when `content` mode stopped early). */
  matchedFiles: number;
  /** Sum of `count` over those files. */
  matchCount: number;
  /** Entries exist past this page. */
  more: boolean;
  stats: GrepStats;
}

export interface GrepStat {
  type: 'file' | 'dir';
  mtime: number;
  /**
   * UTF-8 bytes. A text's UTF-16 length also works (it never exceeds the
   * byte count, and the engine counts bytes after the read); a binary file
   * needs its decoded size, since it is never read.
   */
  size: number;
  /** Set when the source knows without reading the file. */
  isBinary?: boolean;
}

export interface GrepDirEntry extends GrepStat {
  name: string;
}

export interface GrepIgnoreInfo {
  /** The directory's `.gitignore` text. */
  gitignore: string | null;
  /** The directory holds a `.git` entry (a directory, or a file for worktrees and submodules). */
  isRepoRoot: boolean;
  /** `.git/info/exclude` text, read only for a repo root. */
  infoExclude: string | null;
}

/**
 * What the engine needs from a VFS mode. Paths are absolute in the caller's
 * path space; each source keeps its own namespace or disk mapping inside.
 */
export interface GrepFileSource {
  /** Null when the path doesn't exist. */
  stat(path: string): Promise<GrepStat | null>;
  /** The entries `view` would list in this mode (dotfiles hidden where `view` hides them). */
  list(dir: string): Promise<GrepDirEntry[]>;
  /** Must work where dotfiles are hidden from `list`. */
  readIgnoreInfo(dir: string): Promise<GrepIgnoreInfo>;
  /** One entry per path, in order; null for a binary file or one that vanished. */
  readTexts(paths: string[]): Promise<(string | null)[]>;
}
