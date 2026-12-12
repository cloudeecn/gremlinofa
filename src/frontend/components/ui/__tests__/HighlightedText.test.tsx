import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import HighlightedText from '../HighlightedText';
import { compileChatSearch } from '../../../../shared/protocol/chatSearch';

type Segment = { marked: boolean; text: string };

/** Renders every case in one tree; returns each case's segments, one per child node. */
function renderCases(cases: Array<{ text: string; matcher: RegExp | null }>): Segment[][] {
  const { container } = render(
    <>
      {cases.map(({ text, matcher }, index) => (
        <p key={index}>
          <HighlightedText text={text} matcher={matcher} />
        </p>
      ))}
    </>
  );
  // Bare text and <mark> only: a wrapper would change how the row truncates
  expect(
    container.querySelectorAll('p :not(mark), mark *'),
    'elements besides <mark>'
  ).toHaveLength(0);
  return Array.from(container.querySelectorAll('p'), paragraph =>
    Array.from(paragraph.childNodes, node => ({
      marked: node.nodeName === 'MARK',
      text: node.textContent ?? '',
    }))
  );
}

const isSpace = (char: string) => /\s/.test(char);

/**
 * The search rule, scanned by hand: a hit is the query's words in order,
 * case-insensitive, with any whitespace run between them. Hits don't overlap;
 * the scan resumes after each one. ASCII and caseless scripts only, where
 * toLowerCase agrees with the regex's case folding.
 */
function expectedSegments(text: string, query: string): Segment[] {
  const words = query.trim().toLowerCase().split(/\s+/);
  const lower = text.toLowerCase();
  const hitEnd = (start: number) => {
    let at = start;
    for (const [index, word] of words.entries()) {
      if (index > 0) {
        const gapStart = at;
        while (at < text.length && isSpace(text[at])) at++;
        if (at === gapStart) return -1;
      }
      if (!lower.startsWith(word, at)) return -1;
      at += word.length;
    }
    return at;
  };

  const segments: Segment[] = [];
  let plain = '';
  for (let at = 0; at < text.length;) {
    const end = hitEnd(at);
    if (end < 0) {
      plain += text[at++];
      continue;
    }
    if (plain) segments.push({ marked: false, text: plain });
    segments.push({ marked: true, text: text.slice(at, end) });
    plain = '';
    at = end;
  }
  if (plain) segments.push({ marked: false, text: plain });
  return segments;
}

describe('HighlightedText', () => {
  const texts = [
    'Fix the drawer',
    'Notch tint: the notch goes white',
    'fix\nthe   bug today, then fix the bug tomorrow',
    'Costs $5.00 (or c++ [beta]?)',
    'ログ検索のログ',
    'Emoji 🦊 fox and 🦊 again',
    'aaaa',
  ];
  /**
   * Queries from the text itself: its first word in capitals (a hit at the
   * start, maybe more), its last word (a hit that ends the text), and its
   * second and third words as a phrase (across whatever whitespace run).
   */
  const queriesFor = (text: string) => {
    const words = text.split(/\s+/);
    return [words[0].toUpperCase(), words.at(-1)!, words.slice(1, 3).join(' ')];
  };
  const cases = [
    ...texts.flatMap(text =>
      [...new Set(queriesFor(text))].filter(Boolean).map(query => ({ text, query }))
    ),
    { text: texts[0], query: null },
    { text: texts[0], query: 'zebra' },
    // Back-to-back hits, and a repeat inside an unspaced script
    { text: 'aaaa', query: 'aa' },
    { text: 'ログ検索のログ', query: 'ログ' },
  ];

  it('marks exactly the hits of every query, keeping the text between them', () => {
    const rendered = renderCases(
      cases.map(({ text, query }) => ({
        text,
        matcher: query === null ? null : compileChatSearch(query),
      }))
    );
    cases.forEach(({ text, query }, index) => {
      const label = `${query === null ? 'no matcher' : `"${query}"`} in ${JSON.stringify(text)}`;
      const expected = query === null ? [{ marked: false, text }] : expectedSegments(text, query);
      expect.soft(rendered[index], label).toEqual(expected);
      expect
        .soft(rendered[index].map(segment => segment.text).join(''), `${label}: text`)
        .toBe(text);
    });
  });

  it('skips empty hits of a caller-built matcher instead of looping on them', () => {
    expect(renderCases([{ text: 'ab ab', matcher: /b*/g }])[0]).toEqual([
      { marked: false, text: 'a' },
      { marked: true, text: 'b' },
      { marked: false, text: ' a' },
      { marked: true, text: 'b' },
    ]);
  });
});
