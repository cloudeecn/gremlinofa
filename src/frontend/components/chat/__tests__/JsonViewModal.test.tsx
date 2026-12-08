import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import JsonViewModal from '../JsonViewModal';
import { copyText } from '../../../lib/clipboard';

vi.mock('../../../lib/clipboard', () => ({ copyText: vi.fn(async () => true) }));

describe('JsonViewModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders a head of oversized text but copies all of it', async () => {
    const text = 'x'.repeat(200_500);
    render(<JsonViewModal title="Big" onClose={() => {}} load={() => ({ text })} />);

    await act(async () => {});
    expect(screen.getByText(/Showing the first 200,000 of 200,500 characters/)).toBeInTheDocument();
    expect(document.querySelector('pre')?.textContent).toHaveLength(200_000);

    await act(async () => {
      fireEvent.click(screen.getByTitle('Copy JSON'));
    });
    expect(copyText).toHaveBeenCalledWith(text);
  });

  it('shows Loading until the content resolves', async () => {
    let resolve!: (content: { text: string }) => void;
    const pending = new Promise<{ text: string }>(r => (resolve = r));
    render(<JsonViewModal title="Slow" onClose={() => {}} load={() => pending} />);

    expect(screen.getByText('Loading…')).toBeInTheDocument();
    await act(async () => {
      resolve({ text: '{"ok":true}' });
    });
    expect(screen.getByText('{"ok":true}')).toBeInTheDocument();
  });
});
