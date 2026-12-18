import type { ReactNode } from 'react';
import { findSearchRanges } from '../../../shared/protocol/chatSearch';

interface HighlightedTextProps {
  text: string;
  /** From `compileChatSearch`; null renders the text as it is. */
  matcher: RegExp | null;
}

/**
 * `text` with every hit of `matcher` wrapped in `<mark>`. The mark has no
 * padding, so a highlighted line breaks and truncates exactly like the plain
 * one (a search snippet relies on its hit staying inside the visible line).
 */
export default function HighlightedText({ text, matcher }: HighlightedTextProps) {
  if (!matcher) return text;
  const ranges = findSearchRanges(text, matcher);
  if (ranges.length === 0) return text;

  const parts: ReactNode[] = [];
  let plainFrom = 0;
  for (const [start, end] of ranges) {
    if (start > plainFrom) parts.push(text.slice(plainFrom, start));
    parts.push(
      <mark key={start} className="rounded-sm bg-yellow-200 text-inherit">
        {text.slice(start, end)}
      </mark>
    );
    plainFrom = end;
  }
  if (plainFrom < text.length) parts.push(text.slice(plainFrom));
  return parts;
}
