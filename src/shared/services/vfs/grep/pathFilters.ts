/**
 * Which paths a grep walk visits: the `glob` / `type` filters and the
 * `.gitignore` stack. Both use gitignore-style matching from the `ignore`
 * package, case-sensitive like ripgrep and the VFS itself.
 */

import ignore from 'ignore';
import type { GrepIgnoreInfo } from './grepTypes';

/** ripgrep's built-in types, trimmed to what a model asks for. */
export const GREP_FILE_TYPES: Readonly<Record<string, readonly string[]>> = {
  c: ['*.c', '*.h'],
  cpp: ['*.cpp', '*.cc', '*.cxx', '*.c++', '*.hpp', '*.hh', '*.hxx', '*.h++', '*.h', '*.inl'],
  css: ['*.css', '*.scss'],
  go: ['*.go'],
  html: ['*.html', '*.htm', '*.ejs'],
  java: ['*.java'],
  js: ['*.js', '*.jsx', '*.mjs', '*.cjs', '*.vue'],
  json: ['*.json', '*.jsonc', '*.jsonl'],
  md: ['*.md', '*.markdown', '*.mdx'],
  py: ['*.py', '*.pyi'],
  rust: ['*.rs'],
  sh: ['*.sh', '*.bash', '*.zsh'],
  ts: ['*.ts', '*.tsx', '*.mts', '*.cts'],
  txt: ['*.txt'],
  yaml: ['*.yaml', '*.yml'],
};

export function isKnownFileType(type: string): boolean {
  return Object.hasOwn(GREP_FILE_TYPES, type);
}

export function unknownFileTypeMessage(type: string): string {
  return `Unknown type "${type}". Known types: ${Object.keys(GREP_FILE_TYPES).join(', ')}.`;
}

function rules(patterns: readonly string[] | string): ignore.Ignore {
  return ignore({ ignorecase: false }).add(patterns);
}

/**
 * The `glob` and `type` filters. Globs follow ripgrep's `--glob`: matched
 * against the path relative to `/` (a glob without a slash matches the
 * basename at any depth), plain globs whitelist files, `!` globs exclude
 * files and prune directories. One difference: an exclusion always beats a
 * whitelist, where ripgrep lets the later glob win.
 *
 * `ignore` treats a path under a matching directory as matching too, so a
 * whitelisted `src` takes everything below it. That's friendlier than
 * ripgrep (which wants `src/**`) and harmless for exclusions, whose
 * directories are pruned anyway.
 */
export class GlobFilter {
  private readonly include: ignore.Ignore | null;
  private readonly exclude: ignore.Ignore | null;
  private readonly typeRules: ignore.Ignore | null;

  constructor(globs: readonly string[], type: string | null) {
    const included: string[] = [];
    const excluded: string[] = [];
    for (const glob of globs) {
      if (glob.startsWith('!')) excluded.push(glob.slice(1));
      else included.push(glob);
    }
    this.include = included.length > 0 ? rules(included) : null;
    this.exclude = excluded.length > 0 ? rules(excluded) : null;
    this.typeRules = type ? rules(GREP_FILE_TYPES[type] ?? []) : null;
  }

  /**
   * `relPath`: the directory's path relative to `/`. Not `checkIgnore`: for
   * a glob excluding the directories inside `src` (`src/*` plus a trailing
   * slash) it would prune `src` too, losing the files directly in it.
   */
  excludesDir(relPath: string): boolean {
    return this.exclude?.test(`${relPath}/`).ignored ?? false;
  }

  /** `relPath`: the file's path relative to `/`. */
  includesFile(relPath: string, name: string): boolean {
    if (this.typeRules && !this.typeRules.test(name).ignored) return false;
    if (this.exclude?.test(relPath).ignored) return false;
    if (this.include && !this.include.test(relPath).ignored) return false;
    return true;
  }
}

interface IgnoreFrame {
  /** Directory the rules are relative to. */
  base: string;
  /** The ignore file's lines; a rule dropped for this subtree is blanked. */
  lines: readonly string[];
  rules: ignore.Ignore;
  /** Next frame to ask, one level shallower. */
  parent: IgnoreFrame | null;
}

function relativeTo(base: string, path: string): string {
  return base === '/' ? path.slice(1) : path.slice(base.length + 1);
}

/** Each rule is marked with its line index, so a verdict names the line to drop. */
function compileLines(lines: readonly string[]): ignore.Ignore {
  return ignore({ ignorecase: false }).add(
    lines.map((pattern, i) => ({ pattern, mark: String(i) }))
  );
}

/** Line index of the rule that ignores `relPath`, or null when nothing does. */
function ignoringMark(rules: ignore.Ignore, relPath: string): number | null {
  const { rule } = rules.test(relPath);
  return rule?.mark === undefined ? null : Number(rule.mark);
}

function newFrame(base: string, text: string, parent: IgnoreFrame | null): IgnoreFrame {
  const lines = text.split(/\r?\n/);
  return { base, lines, rules: compileLines(lines), parent };
}

/**
 * The `.gitignore` rules in force for one directory's entries: a frame per
 * ignore file from the repo root down, asked deepest first. The first frame
 * with a verdict (a rule that ignores or a `!` rule that re-includes) decides,
 * which is git's precedence. `.git/info/exclude` sits under the repo root's
 * `.gitignore`. A directory holding `.git` starts a fresh stack, so rules from
 * above a repo never leak into it.
 *
 * Paths are checked with `ignore`'s `test`, which, like git, lets `dir/*`
 * ignore what's in `dir` but not `dir` itself, so `dir/*` + `!dir/keep` works.
 * (`checkIgnore('dir/')` also matches the literal `dir/` against `dir/*`.)
 *
 * Immutable: `enter` returns the stack for a subdirectory's entries.
 */
export class GitignoreStack {
  private readonly top: IgnoreFrame | null;

  private constructor(top: IgnoreFrame | null) {
    this.top = top;
  }

  static empty(): GitignoreStack {
    return new GitignoreStack(null);
  }

  /**
   * The stack for the entries of `dir`, given that `dir` itself was let
   * through by this stack (or is the explicit start path or one of its
   * ancestors).
   *
   * `ignore` reports everything under an ignored directory as ignored. That
   * matches git for a walk, which prunes such directories, but a frame that
   * ignores `dir` itself would then hide its whole subtree: when the search
   * starts inside an ignored directory, or a deeper `.gitignore` re-included
   * `dir`. Below `dir`, such a frame loses the rules that ignore `dir` and
   * keeps the rest. A dropped rule also stops matching deeper paths it would
   * match on its own (a `node_modules/` inside a searched `node_modules`
   * package), so the walk errs towards searching there.
   */
  enter(dir: string, info: GrepIgnoreInfo): GitignoreStack {
    let top = info.isRepoRoot ? null : this.withoutRulesIgnoring(dir);
    if (info.isRepoRoot && info.infoExclude) top = newFrame(dir, info.infoExclude, top);
    if (info.gitignore) top = newFrame(dir, info.gitignore, top);
    return top === this.top ? this : new GitignoreStack(top);
  }

  ignores(path: string, isDir: boolean): boolean {
    for (let frame = this.top; frame; frame = frame.parent) {
      const rel = relativeTo(frame.base, path);
      const verdict = frame.rules.test(isDir ? `${rel}/` : rel);
      if (verdict.ignored) return true;
      if (verdict.unignored) return false;
    }
    return false;
  }

  /** This stack's frames, each without the rules that ignore `dir`; shared where none do. */
  private withoutRulesIgnoring(dir: string): IgnoreFrame | null {
    const frames: IgnoreFrame[] = [];
    for (let frame = this.top; frame; frame = frame.parent) frames.push(frame);
    let top: IgnoreFrame | null = null;
    let changed = false;
    for (const frame of frames.reverse()) {
      const rel = `${relativeTo(frame.base, dir)}/`;
      let { lines, rules } = frame;
      // Blank the rule that ignores `dir` (or its highest ignored ancestor) until none does.
      for (let mark = ignoringMark(rules, rel); mark !== null; mark = ignoringMark(rules, rel)) {
        lines = lines.map((line, index) => (index === mark ? '' : line));
        rules = compileLines(lines);
      }
      if (rules !== frame.rules || changed) {
        changed = true;
        top = { base: frame.base, lines, rules, parent: top };
      } else {
        top = frame;
      }
    }
    return changed ? top : this.top;
  }
}
