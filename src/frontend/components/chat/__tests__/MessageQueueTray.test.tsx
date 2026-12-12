import { describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import MessageQueueTray, { type MessageQueueTrayProps } from '../MessageQueueTray';
import type { QueuedMessageSummary } from '../../../../shared/protocol/types';

function makeItem(overrides: Partial<QueuedMessageSummary> = {}): QueuedMessageSummary {
  return {
    id: 'qmsg_1',
    content: 'First queued follow-up',
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function renderTray(overrides: Partial<MessageQueueTrayProps> = {}) {
  const props: MessageQueueTrayProps = {
    items: [makeItem()],
    paused: false,
    resolvedMidLoopMode: 'beside-tool-result',
    supportsAttachments: true,
    isRunning: true,
    onUpdate: vi.fn(async () => true),
    onRemove: vi.fn(async () => true),
    onClear: vi.fn(async () => true),
    onResume: vi.fn(async () => true),
    ...overrides,
  };
  const view = render(<MessageQueueTray {...props} />);
  return { ...view, props };
}

describe('MessageQueueTray', () => {
  it('renders nothing when queue is empty and not paused', () => {
    const { container } = renderTray({ items: [], paused: false });
    expect(container).toBeEmptyDOMElement();
  });

  it('shows count and Next turn / After reply mode pills when active', () => {
    const { rerender, props } = renderTray({
      items: [makeItem(), makeItem({ id: 'qmsg_2', content: 'Second' })],
      resolvedMidLoopMode: 'beside-tool-result',
    });
    expect(screen.getByText('Queued (2)')).toBeInTheDocument();
    expect(screen.getByText('Next turn')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send all' })).not.toBeInTheDocument();

    rerender(<MessageQueueTray {...props} resolvedMidLoopMode="not-supported" />);
    expect(screen.getByText('After reply')).toBeInTheDocument();
  });

  it('shows paused amber badge and Send all / Clear controls when paused and idle', async () => {
    const { props } = renderTray({
      items: [makeItem()],
      paused: true,
      pauseReason: 'error',
      isRunning: false,
    });
    expect(screen.getByText('Paused (after error)')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send all' }));
    });
    expect(props.onResume).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    });
    expect(props.onClear).toHaveBeenCalledTimes(1);
  });

  it('disables Send all when resumeDisabled is true and hides controls while running', () => {
    const { rerender, props } = renderTray({
      paused: true,
      pauseReason: 'aborted',
      isRunning: false,
      resumeDisabled: true,
    });
    expect(screen.getByText('Paused (after abort)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send all' })).toBeDisabled();

    rerender(<MessageQueueTray {...props} isRunning={true} />);
    expect(screen.queryByRole('button', { name: 'Send all' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();
  });

  it('also exposes Send all and Clear when idle with unpaused queued items', async () => {
    const { props } = renderTray({
      items: [makeItem()],
      paused: false,
      isRunning: false,
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send all' }));
    });
    expect(props.onResume).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument();
  });

  it('shows attachment badge and deferral notice when mode does not support attachments', () => {
    renderTray({
      items: [
        makeItem({
          id: 'qmsg_att',
          content: 'Inspect this image',
          attachments: [
            { id: 'att_1', type: 'image', mimeType: 'image/png', fileName: 'screen.png' },
          ],
        }),
      ],
      resolvedMidLoopMode: 'mid-system-message',
      supportsAttachments: false,
    });

    expect(screen.getByText('screen.png')).toBeInTheDocument();
    expect(screen.getByText('Will send after reply')).toBeInTheDocument();
  });

  it('supports inline edit (save and cancel) and remove', async () => {
    const { props } = renderTray({
      items: [makeItem({ id: 'qmsg_1', content: 'Original text' })],
    });

    // Open inline edit and cancel
    fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }));
    const editor = screen.getByRole('textbox', { name: 'Edit queued message text' });
    expect(editor).toHaveValue('Original text');
    fireEvent.change(editor, { target: { value: 'Discarded' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(props.onUpdate).not.toHaveBeenCalled();

    // Open again and save
    fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit queued message text' }), {
      target: { value: '  Updated text  ' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    });
    expect(props.onUpdate).toHaveBeenCalledWith('qmsg_1', 'Updated text');

    // Remove item
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remove queued message' }));
    });
    expect(props.onRemove).toHaveBeenCalledWith('qmsg_1');
  });

  it('collapses and expands the item list', () => {
    renderTray({ items: [makeItem({ content: 'Visible message' })] });
    expect(screen.getByText('Visible message')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Queued \(1\)/ }));
    expect(screen.queryByText('Visible message')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Queued \(1\)/ }));
    expect(screen.getByText('Visible message')).toBeInTheDocument();
  });
});
