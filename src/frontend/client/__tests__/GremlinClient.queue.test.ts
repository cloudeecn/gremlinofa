// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import type { Transport } from '../../../shared/protocol/protocol';
import type { MessageAttachment } from '../../../shared/protocol/types';
import { GremlinClient } from '../GremlinClient';

function makeClient() {
  const request = vi.fn(async (method: string, _params: unknown) => {
    switch (method) {
      case 'enqueueMessage':
        return { item: { id: 'qmsg_1', content: 'hi', createdAt: 123 } };
      case 'updateQueuedMessage':
      case 'removeQueuedMessage':
      case 'clearMessageQueue':
        return { ok: true };
      case 'resumeMessageQueue':
        return { loopId: 'loop_99' };
      default:
        throw new Error(`unexpected method: ${method}`);
    }
  });
  const transport = {
    request,
    stream: vi.fn(),
    getConnectionState: vi.fn(() => 'connected' as const),
    onConnectionStateChange: vi.fn(() => () => {}),
    onReconnect: vi.fn(() => () => {}),
    dispose: vi.fn(),
  } as unknown as Transport;
  return { client: new GremlinClient(transport), request };
}

describe('GremlinClient message queue wrappers', () => {
  it('dispatches all 5 queue RPCs with exact method names and payloads', async () => {
    const { client, request } = makeClient();
    const attachments: MessageAttachment[] = [
      { id: 'att_1', type: 'image', mimeType: 'image/png', data: 'AAA' },
    ];

    const res1 = await client.enqueueMessage('chat_1', 'first');
    expect(res1.item.id).toBe('qmsg_1');
    expect(request).toHaveBeenLastCalledWith('enqueueMessage', {
      chatId: 'chat_1',
      content: 'first',
    });

    await client.enqueueMessage('chat_1', 'with file', attachments);
    expect(request).toHaveBeenLastCalledWith('enqueueMessage', {
      chatId: 'chat_1',
      content: 'with file',
      attachments,
    });

    expect(await client.updateQueuedMessage('chat_1', 'qmsg_1', 'edited')).toEqual({ ok: true });
    expect(request).toHaveBeenLastCalledWith('updateQueuedMessage', {
      chatId: 'chat_1',
      itemId: 'qmsg_1',
      content: 'edited',
    });

    expect(await client.removeQueuedMessage('chat_1', 'qmsg_1')).toEqual({ ok: true });
    expect(request).toHaveBeenLastCalledWith('removeQueuedMessage', {
      chatId: 'chat_1',
      itemId: 'qmsg_1',
    });

    expect(await client.clearMessageQueue('chat_1')).toEqual({ ok: true });
    expect(request).toHaveBeenLastCalledWith('clearMessageQueue', { chatId: 'chat_1' });

    expect(await client.resumeMessageQueue('chat_1')).toEqual({ loopId: 'loop_99' });
    expect(request).toHaveBeenLastCalledWith('resumeMessageQueue', { chatId: 'chat_1' });
  });
});
