/**
 * Format file content with line numbers.
 * Line numbers are 6 characters, right-aligned, followed by tab.
 *
 * Shared across fsTool and memoryTool (and anything else that needs
 * the same `=== /path ===` + numbered-lines format).
 */
export function formatFileWithLineNumbers(
  content: string,
  startLine = 1,
  endLine?: number
): string {
  const lines = content.split('\n');
  const start = startLine - 1;
  const end = endLine !== undefined ? endLine : lines.length;
  const selectedLines = lines.slice(start, end);

  return selectedLines.map((line, i) => `${String(start + i + 1).padStart(6)}\t${line}`).join('\n');
}

/**
 * Resolve the effective `noLineNumbers` (negative) from the three-level
 * precedence: per-call tool input > loop option > project setting.
 *
 * `withLineNumbers` and `fileLineNumbers` are positive booleans (true = show);
 * `projectNoLineNumbers` keeps the existing negative polarity. `undefined` at a
 * level defers to the next one down.
 */
export function resolveNoLineNumbers(
  withLineNumbers: boolean | undefined,
  fileLineNumbers: boolean | undefined,
  projectNoLineNumbers: boolean | undefined
): boolean {
  if (withLineNumbers !== undefined) return !withLineNumbers;
  if (fileLineNumbers !== undefined) return !fileLineNumbers;
  return !!projectNoLineNumbers;
}

/**
 * A text file's body as the view command prints it: an optional 1-based
 * inclusive `[start, end]` range, with or without line numbers.
 */
export function formatViewContent(
  content: string,
  viewRange?: [number, number],
  noLineNumbers?: boolean
): string {
  if (noLineNumbers) {
    if (!viewRange) return content;
    const [start, end] = viewRange;
    return content
      .split('\n')
      .slice(start - 1, end)
      .join('\n');
  }
  return viewRange
    ? formatFileWithLineNumbers(content, viewRange[0], viewRange[1])
    : formatFileWithLineNumbers(content);
}

/** Byte count for listings: plain below 1K, then one decimal with K or M. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}
