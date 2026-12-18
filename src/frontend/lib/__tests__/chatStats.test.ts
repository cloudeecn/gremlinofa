import { describe, expect, it } from 'vitest';
import { formatChatCost, formatContextTokens } from '../chatStats';

/** Values spread evenly on a log scale, plus each edge with a value just below and above it. */
function logSweep(
  [fromExponent, toExponent]: [number, number],
  edges: Array<[below: number, edge: number, above: number]>,
  snap: (value: number) => number = value => value
): number[] {
  const values = new Set(edges.flat());
  for (let exponent = fromExponent; exponent <= toExponent; exponent += 0.05) {
    values.add(snap(10 ** exponent));
  }
  return [...values].sort((a, b) => a - b);
}

/** One labelled entry per case, so a failure diff names every case that went wrong. */
function byLabel<Input>(
  cases: Array<[label: string, input: Input, text: string]>,
  format: (input: Input, text: string) => string
): Record<string, string> {
  return Object.fromEntries(cases.map(([label, input, text]) => [label, format(input, text)]));
}

/**
 * Formats each value in ascending order and lists every one that breaks a
 * rule. `check` returns the amount the text shows, or the broken rule.
 */
function sweepViolations(
  values: number[],
  format: (value: number) => string,
  check: (value: number, text: string) => number | string
): string[] {
  const violations: string[] = [];
  let previousShown = 0;
  for (const value of values) {
    const text = format(value);
    const shown = check(value, text);
    if (typeof shown === 'string') {
      violations.push(`${value} -> ${text}: ${shown}`);
    } else if (shown < previousShown) {
      violations.push(`${value} -> ${text}: shows less than a smaller value`);
    } else {
      previousShown = shown;
    }
  }
  return violations;
}

describe('formatChatCost', () => {
  it('formats the documented examples', () => {
    const cases: Array<[label: string, cost: number | undefined, text: string]> = [
      ['no cost', undefined, '$0.00'],
      ['zero', 0, '$0.00'],
      ['negative', -1, '$0.00'],
      ['NaN', NaN, '$0.00'],
      ['one cent', 0.01, '$0.01'],
      ['cents', 0.25, '$0.25'],
      ['rounded to cents', 1.842, '$1.84'],
      ['dollars', 1234.5, '$1234.50'],
      ['below a cent', 0.0068, '$0.0068'],
      ['smallest four-decimal cost', 0.0001, '$0.0001'],
      ['just below the cent edge', 0.00994, '$0.0099'],
      ['rounds up into cents', 0.00995, '$0.01'],
      ['would print $0.0000', 0.00004, '<$0.0001'],
      ['rounds up to $0.0001', 0.00005, '$0.0001'],
    ];
    expect(byLabel(cases, formatChatCost)).toEqual(byLabel(cases, (_, text) => text));
  });

  it('shows four decimals exactly while they read between $0.0001 and a cent', () => {
    const twoDecimals = /^\$\d+\.\d{2}$/;
    const fourDecimals = /^\$0\.\d{4}$/;
    const costs = logSweep(
      [-7, 4],
      [0.00005, 0.00995].map(edge => [edge * (1 - 1e-12), edge, edge * (1 + 1e-12)])
    );
    const violations = sweepViolations(costs, formatChatCost, (cost, text) => {
      const atFourDecimals = Number(cost.toFixed(4));
      if (atFourDecimals === 0) return text === '<$0.0001' ? 0 : 'want <$0.0001';
      const decimals = atFourDecimals < 0.01 ? 4 : 2;
      if (!(decimals === 4 ? fourDecimals : twoDecimals).test(text)) {
        return `want ${decimals} decimals`;
      }
      const shown = Number(text.slice(1));
      return Math.abs(shown - cost) <= 0.5 * 10 ** -decimals + 1e-12 ? shown : 'not the nearest';
    });
    expect(violations).toEqual([]);
  });
});

describe('formatContextTokens', () => {
  it('formats the documented examples', () => {
    const cases: Array<[label: string, tokens: number | undefined, text: string]> = [
      ['no usage', undefined, '0'],
      ['zero', 0, '0'],
      ['below a thousand', 950, '950'],
      ['last plain count', 999, '999'],
      ['a fraction rounds to the nearest count', 949.6, '950'],
      ['first thousand', 1000, '1.0k'],
      ['thousands with a decimal', 41213, '41.2k'],
      ['last decimal thousands', 99949, '99.9k'],
      ['would print 100.0k', 99950, '100k'],
      ['whole thousands', 184321, '184k'],
      ['last whole thousands', 999499, '999k'],
      ['would print 1000k', 999500, '1.0M'],
      ['millions', 1234567, '1.2M'],
    ];
    expect(byLabel(cases, formatContextTokens)).toEqual(byLabel(cases, (_, text) => text));
  });

  it('moves to the next form exactly where the current one would spill past three digits', () => {
    const counts = logSweep(
      [0, 7.5],
      [1000, 99_950, 999_500].map(edge => [edge - 1, edge, edge + 1]),
      Math.round
    );
    const forms = {
      plain: { pattern: /^\d{1,3}$/, unit: 1, step: 1 },
      decimalThousands: { pattern: /^\d{1,2}\.\dk$/, unit: 1e3, step: 100 },
      wholeThousands: { pattern: /^\d{3}k$/, unit: 1e3, step: 1e3 },
      decimalMillions: { pattern: /^\d+\.\dM$/, unit: 1e6, step: 1e5 },
    };
    const violations = sweepViolations(counts, formatContextTokens, (tokens, text) => {
      const thousands = tokens / 1000;
      const form =
        tokens < 1000
          ? forms.plain
          : Number(thousands.toFixed(1)) < 100
            ? forms.decimalThousands
            : Math.round(thousands) < 1000
              ? forms.wholeThousands
              : forms.decimalMillions;
      if (!form.pattern.test(text)) return `want ${form.pattern}`;
      const shown = Number.parseFloat(text) * form.unit;
      return Math.abs(shown - tokens) <= form.step / 2 ? shown : 'not the nearest';
    });
    expect(violations).toEqual([]);
  });
});
