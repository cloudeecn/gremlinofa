import { describe, expect, it } from 'vitest';
import {
  chatMatchesSearch,
  compileChatSearch,
  findSearchRanges,
  searchSnippet,
} from '../chatSearch';

function compile(query: string): RegExp {
  const matcher = compileChatSearch(query);
  if (!matcher) throw new Error(`blank query: ${JSON.stringify(query)}`);
  return matcher;
}

/**
 * Reference search, written from the stated rules without regexes: the query
 * is a phrase of whitespace-separated words, a hit is the words in order with
 * one or more whitespace characters between them, letters compare by their
 * lowercase form, and hits are leftmost and don't overlap. Only correct for
 * the generator's alphabet, whose lowercase form keeps every UTF-16 offset.
 */
const WHITESPACE = [' ', '\n', '\t', '\u00a0'];
const isWhitespace = (char: string | undefined) => char !== undefined && WHITESPACE.includes(char);

function phraseWords(query: string): string[] {
  const words: string[] = [];
  let word = '';
  for (const char of query) {
    if (isWhitespace(char)) {
      if (word) words.push(word);
      word = '';
    } else {
      word += char;
    }
  }
  if (word) words.push(word);
  return words;
}

// The alphabet has no ς, so any ς here is a word-final Σ that toLowerCase special-cases
const lowerCase = (text: string) => text.toLowerCase().replaceAll('ς', 'σ');

/** Leftmost hits, and how many phrase matches were dropped for starting inside an earlier hit. */
function referenceHits(text: string, words: string[]) {
  const lowerText = lowerCase(text);
  const lowerWords = words.map(lowerCase);
  const phraseEndAt = (start: number) => {
    let pos = start;
    for (let index = 0; index < lowerWords.length; index++) {
      if (index > 0) {
        const gapStart = pos;
        while (isWhitespace(lowerText[pos])) pos++;
        if (pos === gapStart) return -1;
      }
      if (!lowerText.startsWith(lowerWords[index], pos)) return -1;
      pos += lowerWords[index].length;
    }
    return pos;
  };
  const hits: Array<[number, number]> = [];
  let overlapsDropped = 0;
  for (let start = 0; start < text.length; start++) {
    const end = phraseEndAt(start);
    if (end < 0) continue;
    if (start < (hits.at(-1)?.[1] ?? 0)) overlapsDropped++;
    else hits.push([start, end]);
  }
  return { hits, overlapsDropped };
}

type SnippetCut = 'none' | 'at a gap' | 'mid-word' | 'past a surrogate';

/** A first hit past 16 keeps 12 code units of lead-in, trimmed to start after its first gap. */
function referenceSnippet(text: string, firstHit: number | undefined) {
  if (firstHit === undefined || firstHit <= 16) return { snippet: text, cut: 'none' as SnippetCut };
  const leadStart = firstHit - 12;
  let gap = leadStart;
  while (gap < firstHit && !isWhitespace(text[gap])) gap++;
  if (gap < firstHit) {
    while (isWhitespace(text[gap])) gap++;
    return { snippet: `…${text.slice(gap)}`, cut: 'at a gap' as SnippetCut };
  }
  const code = text.charCodeAt(leadStart);
  if (code >= 0xdc00 && code <= 0xdfff) {
    return { snippet: `…${text.slice(leadStart + 1)}`, cut: 'past a surrogate' as SnippetCut };
  }
  return { snippet: `…${text.slice(leadStart)}`, cut: 'mid-word' as SnippetCut };
}

function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

// The Kelvin sign folds to k only under the `u` flag, Σ has two lowercase forms, and the
// specials break a pattern that doesn't escape them
const LETTERS = ['a', 'b', 'k', 'A', 'B', 'K', '\u212a', 'ä', 'Ä', 'σ', 'Σ'];
const SPECIALS = ['.', '*', '(', ')', '[', '$', '\\', '|', '?', '+', '-', '/', '^', '{'];

function chatGenerator(random: () => number) {
  const below = (count: number) => Math.floor(random() * count);
  const pick = <T>(options: readonly T[]) => options[below(options.length)];
  const repeat = (count: number, part: () => string) => {
    let built = '';
    for (let i = 0; i < count; i++) built += part();
    return built;
  };
  const char = (emojiRate: number) => {
    const roll = random();
    if (roll < emojiRate) return '😀';
    return roll < 0.8 ? pick(LETTERS) : pick(SPECIALS);
  };
  // Long words make lead-ins with no gap to cut at; emoji in them, cuts inside a pair
  const word = () => {
    const roll = random();
    // "ababab" holds overlapping matches of "abab"
    if (roll < 0.1) return repeat(1 + below(2), () => pick(LETTERS)).repeat(3 + below(6));
    if (roll < 0.3) return repeat(14 + below(20), () => char(0.35));
    return repeat(1 + below(5), () => char(0.1));
  };
  const gap = () => repeat(1 + below(3), () => pick(WHITESPACE));
  const text = () => {
    let built = word();
    const words = below(9);
    for (let i = 0; i < words; i++) built += gap() + word();
    return built;
  };
  const flipCase = (char: string) =>
    random() < 0.5 ? char : char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase();
  /** A run of `source` with each letter's case and each gap's whitespace changed at random. */
  const queryFrom = (source: string) => {
    const chars = Array.from(source);
    const start = below(chars.length);
    const span = chars.slice(start, start + 1 + below(14));
    let query = random() < 0.3 ? gap() : '';
    for (let i = 0; i < span.length; i++) {
      if (!isWhitespace(span[i])) query += flipCase(span[i]);
      else if (!isWhitespace(span[i - 1])) query += gap();
    }
    return query + (random() < 0.3 ? gap() : '');
  };
  return () => {
    const name = text();
    const summaryRoll = random();
    const summary = summaryRoll < 0.2 ? undefined : summaryRoll < 0.3 ? '' : text();
    const queryRoll = random();
    const query =
      queryRoll < 0.08
        ? pick(['', gap()])
        : queryRoll < 0.7
          ? queryFrom(summary && random() < 0.5 ? summary : name)
          : word();
    return { chat: { name, summary }, query };
  };
}

describe('chat search against a reference on generated chats', () => {
  it('agrees on null queries, hit ranges, matching and snippets for 40 chats', () => {
    const nextCase = chatGenerator(seededRandom(7));
    const mismatches: Array<{ label: string; actual: unknown; expected: unknown }> = [];
    let caseLabel = '';
    const check = (what: string, actual: unknown, expected: unknown) => {
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        mismatches.push({ label: `${caseLabel}: ${what}`, actual, expected });
      }
    };
    const seen = {
      blankQuery: 0,
      noHit: 0,
      severalHitsInOneText: 0,
      hitAcrossAGap: 0,
      hitInAnotherCase: 0,
      hitAfterAnEmoji: 0,
      summaryOnlyHit: 0,
      overlappingMatchDropped: 0,
    };
    const snippetCuts: Record<SnippetCut, number> = {
      none: 0,
      'at a gap': 0,
      'mid-word': 0,
      'past a surrogate': 0,
    };

    for (let index = 0; index < 40; index++) {
      const { chat, query } = nextCase();
      caseLabel = `#${index} ${JSON.stringify({ query, ...chat })}`;
      const words = phraseWords(query);
      const matcher = compileChatSearch(query);
      check('compiles to null only when blank', matcher === null, words.length === 0);
      if (!matcher || words.length === 0) {
        seen.blankQuery++;
        continue;
      }
      check('flags', matcher.flags, 'iu');

      const { hits: nameHits, overlapsDropped: nameDrops } = referenceHits(chat.name, words);
      const { hits: summaryHits, overlapsDropped: summaryDrops } = referenceHits(
        chat.summary ?? '',
        words
      );
      seen.overlappingMatchDropped += nameDrops + summaryDrops;
      check('name ranges', findSearchRanges(chat.name, matcher), nameHits);
      if (chat.summary !== undefined) {
        check('summary ranges', findSearchRanges(chat.summary, matcher), summaryHits);
      }
      const matches = nameHits.length > 0 || summaryHits.length > 0;
      check('matches', chatMatchesSearch(chat, matcher), matches);

      for (const [field, text, hits] of [
        ['name', chat.name, nameHits],
        ['summary', chat.summary ?? '', summaryHits],
      ] as const) {
        const expected = referenceSnippet(text, hits[0]?.[0]);
        const snippet = searchSnippet(text, matcher);
        check(`${field} snippet`, snippet, expected.snippet);
        snippetCuts[expected.cut]++;
        if (expected.cut !== 'none') {
          // Highlighting the snippet finds the same first hit, near the row's start
          const shift = text.length - (snippet.length - '…'.length);
          const [start, end] = [hits[0][0] - shift + 1, hits[0][1] - shift + 1];
          check(`${field} snippet hit`, findSearchRanges(snippet, matcher)[0], [start, end]);
          check(`${field} snippet hit starts by column 13`, start <= 13, true);
        }
        if (hits.length > 1) seen.severalHitsInOneText++;
        for (const [start, end] of hits) {
          const hitText = text.slice(start, end);
          if (WHITESPACE.some(space => hitText.includes(space))) seen.hitAcrossAGap++;
          if (phraseWords(hitText).join('') !== words.join('')) seen.hitInAnotherCase++;
          if (text.slice(0, start).includes('😀')) seen.hitAfterAnEmoji++;
        }
      }
      if (!matches) seen.noHit++;
      if (nameHits.length === 0 && summaryHits.length > 0) seen.summaryOnlyHit++;
    }

    expect(mismatches).toEqual([]);
    // The generator reached every rule, so agreement above means something
    for (const [kind, count] of Object.entries(seen)) {
      expect.soft(count, `generated cases with ${kind}`).toBeGreaterThan(0);
    }
    for (const [cut, count] of Object.entries(snippetCuts)) {
      expect.soft(count, `generated snippets cut ${cut}`).toBeGreaterThan(0);
    }
  });
});

describe('compileChatSearch and chatMatchesSearch', () => {
  it('matches a literal phrase in any case and across any whitespace, in title or summary', () => {
    const cases: Array<
      [label: string, query: string, chat: { name: string; summary?: string }, hit: boolean]
    > = [
      [
        'regex specials are literal',
        'a+b (c) [d] $1.5? x|y {2} ^z \\n -w /v',
        { name: 'say a+b (c) [d] $1.5? x|y {2} ^z \\n -w /v now' },
        true,
      ],
      ['a + is not "one or more"', 'a+b (c)', { name: 'aab (c)' }, false],
      ['.* is not a wildcard', '.*', { name: 'anything' }, false],
      [
        'a space matches a newline run',
        '  fix   the\tbug ',
        { name: 'please fix\nthe  \r\n bug today' },
        true,
      ],
      ['a gap is required', 'fix the bug', { name: 'fix thebug' }, false],
      ['every gap is required', 'fix the bug', { name: 'fixthe bug' }, false],
      [
        'words stay in order',
        'release notes',
        { name: 'Untitled', summary: 'notes on release' },
        false,
      ],
      [
        'the summary counts',
        'release notes',
        { name: 'Untitled', summary: 'Wrote the release\nnotes' },
        true,
      ],
      ['no summary, no title hit', 'release notes', { name: 'Untitled' }, false],
      ['umlauts fold case', 'ärger', { name: 'KEIN ÄRGER' }, true],
      ['Greek folds case', 'σοφος', { name: 'ΣΟΦΟΣ' }, true],
      ['the Kelvin sign folds to k', 'kelvin', { name: '\u212aelvin' }, true],
      ['accents are not ignored', 'cafe', { name: 'Café' }, false],
      ['an accent matches its other case', 'café', { name: 'CAFÉ' }, true],
    ];
    for (const [label, query, chat, hit] of cases) {
      expect.soft(chatMatchesSearch(chat, compile(query)), label).toBe(hit);
    }

    for (const blank of ['', '  \n\t ', '\u00a0']) {
      expect.soft(compileChatSearch(blank), `blank ${JSON.stringify(blank)}`).toBeNull();
    }

    // Not global: `test` keeps no `lastIndex`, so one matcher can test many chats in a row
    const pin = compile('pin');
    expect.soft(pin.flags, 'flags').toBe('iu');
    expect.soft([pin.test('pin'), pin.test('pin')], 'the same chat twice').toEqual([true, true]);
  });

  it('caps the query at 200 code points and drops whitespace left at the cut', () => {
    const word = 'x'.repeat(199);
    const matcher = compile(`${word} tail`);
    // Cut after the space: no trailing `\s+` that would demand one more space
    expect(matcher.test(word)).toBe(true);
    expect(matcher.source).toBe(word);

    expect(compile('😀'.repeat(250)).source).toBe('😀'.repeat(200));
  });
});

describe('findSearchRanges', () => {
  it('returns [start, end) UTF-16 offsets, ignores lastIndex and skips empty matches', () => {
    expect
      .soft(
        findSearchRanges('Fix the bug, then fix\n the  BUG', compile('fix the bug')),
        'two hits'
      )
      .toEqual([
        [0, 11],
        [18, 31],
      ]);
    expect.soft(findSearchRanges('😀 cat', compile('cat')), 'after an emoji').toEqual([[3, 6]]);
    expect.soft(findSearchRanges('dog', compile('cat')), 'no hit').toEqual([]);

    const global = /a/giu;
    global.lastIndex = 2;
    expect.soft(findSearchRanges('aXa', global), 'a global matcher, from the start').toEqual([
      [0, 1],
      [2, 3],
    ]);
    expect.soft(global.lastIndex, "the global matcher's lastIndex").toBe(2);

    expect.soft(findSearchRanges('abc', /x*/u), 'only empty matches').toEqual([]);
    expect.soft(findSearchRanges('axxb', /x*/u), 'empty around a real one').toEqual([[1, 3]]);
  });
});

describe('searchSnippet', () => {
  it('keeps a late hit near the start of a phone-width row', () => {
    const long = 'x'.repeat(40);
    const cases: Array<[label: string, text: string, query: string, snippet: string]> = [
      [
        'hit near the start',
        'A short lead: needle and more',
        'needle',
        'A short lead: needle and more',
      ],
      ['no hit', 'A short lead: needle and more', 'absent', 'A short lead: needle and more'],
      [
        'hit at offset 16 left in place',
        `${'x'.repeat(16)}needle`,
        'needle',
        `${'x'.repeat(16)}needle`,
      ],
      ['hit at offset 17 cut', `${'x'.repeat(17)}needle`, 'needle', `…${'x'.repeat(12)}needle`],
      [
        'hit inside the first 25 characters',
        'Investigated why the vfs remote sync drops writes',
        'remote',
        '…the vfs remote sync drops writes',
      ],
      [
        'cut at a word boundary',
        'This summary talks for a long while before it gets to the needle at last',
        'needle',
        '…to the needle at last',
      ],
      ['cut after a whole whitespace run', `${long}\n\n   needle`, 'needle', '…needle'],
      ['cut mid-word without a space', `${long}needle`, 'needle', `…${'x'.repeat(12)}needle`],
      // 15 emoji + 'a': the cut lands on the low half of an emoji and steps past it
      [
        'never inside a surrogate pair',
        `${'😀'.repeat(15)}aneedle`,
        'needle',
        `…${'😀'.repeat(5)}aneedle`,
      ],
    ];
    for (const [label, text, query, snippet] of cases) {
      expect.soft(searchSnippet(text, compile(query)), label).toBe(snippet);
    }
  });
});
