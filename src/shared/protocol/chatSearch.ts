/**
 * Chat search over titles and summaries. The engine (`searchChats`) filters
 * with it and the UI highlights with it, so both agree on what a hit is.
 * No imports: the frontend may only reach `shared/protocol/**`.
 */

/** Longest chat title the metadata tool stores and the title editor accepts. */
export const MAX_CHAT_TITLE_LENGTH = 200;

/** In code points. A longer query is cut, not refused. */
const MAX_QUERY_LENGTH = 200;

/**
 * A hit starting further in than this gets a snippet that drops the lead-in.
 * A list row's summary line shows about 25 characters on a 375px phone, so
 * the hit has to start well inside that.
 */
const SNIPPET_LEAD_LIMIT = 16;
/** How much text a snippet keeps before the hit, give or take a word. */
const SNIPPET_CONTEXT = 12;

/**
 * Compile a search box query into a case-insensitive phrase matcher. The query
 * is literal text: regex specials are escaped, and each whitespace run matches
 * any whitespace run, so "fix the bug" also finds "fix\nthe  bug". A blank
 * query gives null.
 *
 * The flags are `iu` and never `g`: `test` on a global regex carries
 * `lastIndex` from one call to the next and would miss hits when one matcher
 * runs over many chats. `findSearchRanges` makes its own global copy.
 */
export function compileChatSearch(query: string): RegExp | null {
  const phrase = Array.from(query.trim()).slice(0, MAX_QUERY_LENGTH).join('').trim();
  if (!phrase) return null;
  const pattern = phrase.split(/\s+/u).map(escapeRegExp).join('\\s+');
  return new RegExp(pattern, 'iu');
}

function escapeRegExp(text: string): string {
  // Only syntax characters: under the `u` flag escaping anything else
  // (`\-`, `\ `) is a SyntaxError.
  return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

export function chatMatchesSearch(chat: { name: string; summary?: string }, re: RegExp): boolean {
  return (
    chat.name.search(re) !== -1 || (chat.summary !== undefined && chat.summary.search(re) !== -1)
  );
}

/**
 * Every hit of `re` in `text` as `[start, end)` UTF-16 offsets, in order.
 * Zero-length matches are skipped, so a caller-built regex that can match
 * empty text yields no empty highlights (and no endless loop).
 */
export function findSearchRanges(text: string, re: RegExp): Array<[start: number, end: number]> {
  const everyHit = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  const ranges: Array<[start: number, end: number]> = [];
  for (const match of text.matchAll(everyHit)) {
    if (match[0].length === 0) continue;
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

/**
 * The text a one-line row shows so its first hit stays visible. A hit near
 * the start leaves the text as it is; a later one cuts the lead-in at a word
 * boundary about `SNIPPET_CONTEXT` characters before the hit and marks the cut
 * with a leading `…`. The UI truncates the tail itself.
 */
export function searchSnippet(text: string, re: RegExp): string {
  // `search` ignores and restores `lastIndex`, so a global regex is safe here.
  const hit = text.search(re);
  if (hit <= SNIPPET_LEAD_LIMIT) return text;

  let from = hit - SNIPPET_CONTEXT;
  const gap = /\s+/u.exec(text.slice(from, hit));
  if (gap) {
    from += gap.index + gap[0].length;
  } else if (isLowSurrogate(text.charCodeAt(from))) {
    // No space to cut at: cut mid-word, but not mid-emoji.
    from += 1;
  }
  return `…${text.slice(from)}`;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
