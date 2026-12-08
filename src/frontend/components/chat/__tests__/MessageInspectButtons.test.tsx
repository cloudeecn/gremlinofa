import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import MessageInspectButtons from '../MessageInspectButtons';
import { gremlinClient } from '../../../client';
import { copyText } from '../../../lib/clipboard';
import type { Message } from '../../../../shared/protocol/types';

vi.mock('../../../client', () => ({
  gremlinClient: { previewChatRequest: vi.fn() },
}));

vi.mock('../../../lib/clipboard', () => ({ copyText: vi.fn(async () => true) }));

const message: Message<unknown> = {
  id: 'msg_assistant_1',
  role: 'assistant',
  content: { type: 'text', content: 'hello' },
  timestamp: new Date('2024-01-01'),
};

const previewChatRequest = vi.mocked(gremlinClient.previewChatRequest);

describe('MessageInspectButtons', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens the stored record in a modal and copies it from there', async () => {
    render(<MessageInspectButtons message={message} />);

    await act(async () => {
      fireEvent.click(screen.getByTitle('View message JSON'));
    });

    expect(screen.getByRole('heading', { name: 'Message JSON' })).toBeInTheDocument();
    expect(copyText).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByTitle('Copy JSON'));
    });
    expect(JSON.parse(vi.mocked(copyText).mock.calls[0][0]).id).toBe('msg_assistant_1');
  });

  it('hides the request view without a chat id', () => {
    render(<MessageInspectButtons message={message} />);
    expect(screen.queryByTitle('View request context')).not.toBeInTheDocument();
  });

  it('shows the request for the context ending at the message', async () => {
    previewChatRequest.mockResolvedValue({
      apiType: 'google',
      modelId: 'gemini-4-carbon',
      call: 'ai.models.generateContentStream',
      json: '{\n  "model": "gemini-4-carbon"\n}',
    });
    render(<MessageInspectButtons message={message} chatId="chat_1" />);

    await act(async () => {
      fireEvent.click(screen.getByTitle('View request context'));
    });

    expect(previewChatRequest).toHaveBeenCalledWith('chat_1', 'msg_assistant_1');
    expect(
      screen.getByText('ai.models.generateContentStream(…) · google · gemini-4-carbon')
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTitle('Copy JSON'));
    });
    expect(copyText).toHaveBeenCalledWith('{\n  "model": "gemini-4-carbon"\n}');
  });

  it('lists per-request headers beside the call', async () => {
    previewChatRequest.mockResolvedValue({
      apiType: 'chatgpt-subscription',
      modelId: 'gpt-6',
      call: 'client.responses.create',
      headers: { session_id: 'abc' },
      json: '{}',
    });
    render(<MessageInspectButtons message={message} chatId="chat_1" />);

    await act(async () => {
      fireEvent.click(screen.getByTitle('View request context'));
    });

    expect(screen.getByText(/headers \{"session_id":"abc"\}/)).toBeInTheDocument();
  });

  it('shows the backend error and no copy button when there is no request', async () => {
    previewChatRequest.mockRejectedValue(new Error('No request to show for the agy provider'));
    render(<MessageInspectButtons message={message} chatId="chat_1" />);

    await act(async () => {
      fireEvent.click(screen.getByTitle('View request context'));
    });

    expect(screen.getByText('No request to show for the agy provider')).toBeInTheDocument();
    expect(screen.queryByTitle('Copy JSON')).not.toBeInTheDocument();
  });

  it('closes on ✕ and refetches on the next open', async () => {
    previewChatRequest.mockResolvedValue({
      apiType: 'google',
      modelId: 'm',
      call: 'c',
      json: '{}',
    });
    render(<MessageInspectButtons message={message} chatId="chat_1" />);

    await act(async () => {
      fireEvent.click(screen.getByTitle('View request context'));
    });
    fireEvent.click(screen.getByTitle('Close'));
    expect(screen.queryByRole('heading', { name: 'Request context' })).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTitle('View request context'));
    });
    expect(previewChatRequest).toHaveBeenCalledTimes(2);
  });
});
