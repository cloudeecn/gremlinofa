import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import VfsDiffView from '../VfsDiffView';
import type { DiffHunk, DiffLine } from '../../../../shared/protocol/lcsDiff';

function gutterAndPrefixOf(text: string) {
  const row = screen.getByText(text).parentElement!;
  return {
    row,
    oldLine: row.children[0].textContent,
    newLine: row.children[1].textContent,
    prefix: row.children[2].textContent,
    gutterWidth: (row.children[0] as HTMLElement).style.width,
  };
}

describe('VfsDiffView', () => {
  it('shows "No differences" for an empty diff or an unchanged-only diff', () => {
    const { rerender } = render(<VfsDiffView diff={[]} hunks={null} />);
    expect(screen.getByText('No differences')).toBeInTheDocument();

    rerender(
      <VfsDiffView
        diff={[
          { type: 'same', content: 'line 1' },
          { type: 'same', content: 'line 2' },
        ]}
        hunks={null}
      />
    );
    expect(screen.getByText('No differences')).toBeInTheDocument();
  });

  it('renders full diff lines with accurate old/new line numbers, prefixes, styling, and non-breaking blank lines', () => {
    const diff: DiffLine[] = [
      { type: 'same', content: 'header' },
      { type: 'remove', content: 'old line' },
      { type: 'add', content: 'new line' },
      { type: 'add', content: '' },
      { type: 'same', content: 'footer' },
    ];

    const { container } = render(<VfsDiffView diff={diff} hunks={null} />);

    const header = gutterAndPrefixOf('header');
    expect(header).toMatchObject({ oldLine: '1', newLine: '1', prefix: ' ', gutterWidth: '2ch' });
    expect(header.row).toHaveClass('bg-white');

    const removed = gutterAndPrefixOf('old line');
    expect(removed).toMatchObject({ oldLine: '2', newLine: '', prefix: '-' });
    expect(removed.row).toHaveClass('bg-red-50');

    const added = gutterAndPrefixOf('new line');
    expect(added).toMatchObject({ oldLine: '', newLine: '2', prefix: '+' });
    expect(added.row).toHaveClass('bg-green-50');

    // Blank added line renders as NBSP so the row preserves height
    const rows = container.querySelectorAll('.font-mono > div');
    expect(rows[3].children[3].textContent).toBe('\u00A0');

    const footer = gutterAndPrefixOf('footer');
    expect(footer).toMatchObject({ oldLine: '3', newLine: '4', prefix: ' ' });
  });

  it('widens gutter columns to 3ch when line numbers reach three digits', () => {
    const diff: DiffLine[] = [
      ...Array.from({ length: 100 }, (_, i) => ({
        type: 'same' as const,
        content: `line ${i + 1}`,
      })),
      { type: 'add', content: 'line 101' },
    ];

    render(<VfsDiffView diff={diff} hunks={null} />);

    expect(gutterAndPrefixOf('line 101')).toMatchObject({
      oldLine: '',
      newLine: '101',
      gutterWidth: '3ch',
    });
  });

  it('renders hunk mode with separator rows only between hunks and preserves original line numbers', () => {
    const diff: DiffLine[] = [
      { type: 'remove', content: 'old top' },
      { type: 'add', content: 'new top' },
      { type: 'same', content: 'middle hidden' },
      { type: 'same', content: 'before bottom' },
      { type: 'add', content: 'new bottom' },
    ];
    const hunks: DiffHunk[] = [
      { startLine: 0, lines: diff.slice(0, 2) },
      { startLine: 3, lines: diff.slice(3, 5) },
    ];

    render(<VfsDiffView diff={diff} hunks={hunks} />);

    expect(screen.queryByText('middle hidden')).not.toBeInTheDocument();
    // One separator row (rendered with three `···` cells) between the two hunks
    expect(screen.getAllByText('···')).toHaveLength(3);
    expect(gutterAndPrefixOf('old top')).toMatchObject({ oldLine: '1', newLine: '', prefix: '-' });
    expect(gutterAndPrefixOf('before bottom')).toMatchObject({
      oldLine: '3',
      newLine: '3',
      prefix: ' ',
    });
    expect(gutterAndPrefixOf('new bottom')).toMatchObject({
      oldLine: '',
      newLine: '4',
      prefix: '+',
    });
  });
});
