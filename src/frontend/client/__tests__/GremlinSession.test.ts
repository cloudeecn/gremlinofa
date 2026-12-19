// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GremlinSession } from '../GremlinSession';
import type { GremlinClient } from '../GremlinClient';
import type {
  LoopEvent,
  RunLoopParams,
  StreamEndEnvelope,
  StreamEventEnvelope,
} from '../../../shared/protocol/protocol';
import { ProtocolError } from '../../../shared/protocol/protocolError';
import type {
  CarriedInjection,
  MessageAttachment,
  ToolUseBlock,
} from '../../../shared/protocol/types';

/** Drain pending microtasks so async generator pumps settle without real timers. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
  }
}

/**
 * GremlinSession's new model: a long-lived `attachChat` subscription delivers
 * snapshot + live events; commands like `send`/`resend` fire `startLoop`
 * one-shot RPCs that are picked up via the same subscription. The mock
 * client below exposes a manual `attachController` so each test can drive
 * its own sequence of events through the attach stream.
 */
function makeAttachController() {
  const queue: (StreamEventEnvelope<'attachChat'> | StreamEndEnvelope)[] = [];
  let resolveNext: (() => void) | null = null;
  let cancelled = false;

  function push(env: StreamEventEnvelope<'attachChat'> | StreamEndEnvelope): void {
    queue.push(env);
    if (resolveNext) {
      const r = resolveNext;
      resolveNext = null;
      r();
    }
  }

  async function* gen(): AsyncGenerator<
    StreamEventEnvelope<'attachChat'> | StreamEndEnvelope,
    void,
    void
  > {
    try {
      while (!cancelled) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        await new Promise<void>(resolve => {
          resolveNext = resolve;
        });
      }
    } finally {
      cancelled = true;
    }
  }

  return {
    pushEvent(event: LoopEvent, seq = 0) {
      push({ kind: 'stream_event', requestId: 'attach_1', seq, event });
    },
    pushEnd(status: 'complete' | 'error' | 'aborted' = 'complete') {
      push({ kind: 'stream_end', requestId: 'attach_1', status });
    },
    cancel() {
      cancelled = true;
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r();
      }
    },
    iterable: { [Symbol.asyncIterator]: () => gen() },
  };
}

function makeReconnectController() {
  let cb: (() => void) | null = null;
  const onReconnect = vi.fn((handler: () => void) => {
    cb = handler;
    return () => {
      cb = null;
    };
  });
  return {
    onReconnect,
    /** Simulate a transport reconnect. No-op if the callback was unsubscribed. */
    fireReconnect() {
      cb?.();
    },
  };
}

function makeMockClient(
  attach: ReturnType<typeof makeAttachController>,
  reconnect = makeReconnectController()
) {
  return {
    client: {
      stream: vi.fn((method: string) => {
        if (method !== 'attachChat') {
          throw new Error(`unexpected stream method in test: ${method}`);
        }
        return attach.iterable;
      }),
      startLoop: vi.fn(async () => ({ loopId: 'loop_test' })),
      abortLoop: vi.fn(async () => {}),
      softStopLoop: vi.fn(async () => {}),
      enqueueMessage: vi.fn(async () => ({
        item: { id: 'qmsg_1', content: 'queued', createdAt: 1000 },
      })),
      updateQueuedMessage: vi.fn(async () => ({ ok: true })),
      removeQueuedMessage: vi.fn(async () => ({ ok: true })),
      clearMessageQueue: vi.fn(async () => ({ ok: true })),
      resumeMessageQueue: vi.fn(async () => ({ loopId: 'loop_resumed' })),
      onReconnect: reconnect.onReconnect,
    } as unknown as GremlinClient,
    reconnect,
  };
}

describe('GremlinSession', () => {
  let received: LoopEvent[];
  let endStatuses: { status: string; detail?: string }[];

  beforeEach(() => {
    received = [];
    endStatuses = [];
  });

  it('attach() pumps events from the attachChat stream into the handler', async () => {
    const attach = makeAttachController();
    const { client } = makeMockClient(attach);
    const session = new GremlinSession(client, 'chat_1');
    session.onEvent(ev => received.push(ev));
    session.onEnd((status, detail) => endStatuses.push({ status, detail }));
    void session.attach();

    // Drain the microtask queue so the first iterator.next() is in flight.
    await Promise.resolve();

    attach.pushEvent({ type: 'loop_started', loopId: 'loop_42' });
    attach.pushEvent({ type: 'streaming_delta', ops: [{ op: 'reset' }] }, 1);
    attach.pushEvent({ type: 'loop_ended', loopId: 'loop_42', status: 'complete' }, 2);
    // Let the events drain into the handler.
    await flushMicrotasks();

    expect(received.map(e => e.type)).toEqual(['loop_started', 'streaming_delta', 'loop_ended']);
    // The session forwards loop_ended to the endHandler so the chat-view
    // hook still sees its idle-transition signal.
    expect(endStatuses).toEqual([{ status: 'complete', detail: undefined }]);
    expect(session.loopId).toBeNull();

    session.dispose();
  });

  it('drops a stale loop_ended for an earlier loop that attachChat replays after naming the running one', async () => {
    // Loop A ended and loop B started while attachChat read storage. The
    // snapshot names B (synthetic loop_started), then replays the queued
    // events, A's loop_ended among them, then B's streaming_snapshot.
    // Handling the loop_ended would idle the chat while B runs.
    const attach = makeAttachController();
    const { client } = makeMockClient(attach);
    const session = new GremlinSession(client, 'chat_1');
    session.onEvent(ev => received.push(ev));
    session.onEnd((status, detail) => endStatuses.push({ status, detail }));
    void session.attach();
    await Promise.resolve();

    const snapshotGroups = [
      { category: 'text' as const, blocks: [{ type: 'text' as const, text: 'B so far' }] },
    ];
    attach.pushEvent({ type: 'loop_started', loopId: 'loop_B' });
    attach.pushEvent({ type: 'snapshot_complete' }, 1);
    attach.pushEvent({ type: 'loop_ended', loopId: 'loop_A', status: 'complete' }, 2);
    attach.pushEvent({ type: 'loop_started', loopId: 'loop_B' }, 3);
    attach.pushEvent({ type: 'streaming_snapshot', groups: snapshotGroups }, 4);
    attach.pushEvent(
      { type: 'streaming_delta', ops: [{ op: 'append', g: 0, b: 0, text: '!' }] },
      5
    );
    await flushMicrotasks();

    expect(received.map(e => e.type)).toEqual([
      'loop_started',
      'snapshot_complete',
      'loop_started',
      'streaming_snapshot',
      'streaming_delta',
    ]);
    expect(endStatuses).toEqual([]);
    expect(session.loopId).toBe('loop_B');

    // B's own loop_ended still goes through.
    attach.pushEvent({ type: 'loop_ended', loopId: 'loop_B', status: 'complete' }, 6);
    await flushMicrotasks();
    expect(received.at(-1)?.type).toBe('loop_ended');
    expect(endStatuses).toEqual([{ status: 'complete', detail: undefined }]);
    expect(session.loopId).toBeNull();

    // With no loop tracked, any loop_ended is taken at face value.
    attach.pushEvent({ type: 'loop_ended', loopId: 'loop_C', status: 'aborted' }, 7);
    await flushMicrotasks();
    expect(endStatuses.at(-1)).toEqual({ status: 'aborted', detail: undefined });

    session.dispose();
  });

  it('reports a loop ending once even if its loop_ended arrives twice', async () => {
    const attach = makeAttachController();
    const { client } = makeMockClient(attach);
    const session = new GremlinSession(client, 'chat_1');
    session.onEvent(ev => received.push(ev));
    session.onEnd((status, detail) => endStatuses.push({ status, detail }));
    void session.attach();
    await Promise.resolve();

    attach.pushEvent({ type: 'loop_started', loopId: 'loop_X' });
    attach.pushEvent({ type: 'loop_ended', loopId: 'loop_X', status: 'error', detail: 'boom' }, 1);
    attach.pushEvent({ type: 'loop_ended', loopId: 'loop_X', status: 'error', detail: 'boom' }, 2);
    await flushMicrotasks();

    expect(endStatuses).toEqual([{ status: 'error', detail: 'boom' }]);
    expect(received.filter(e => e.type === 'loop_ended')).toHaveLength(1);

    session.dispose();
  });

  describe('commands', () => {
    const attachments = [
      { id: 'att_1', type: 'image', mimeType: 'image/png', data: 'iVBOR' },
    ] as MessageAttachment[];
    const injection: CarriedInjection = {
      mode: 'inline',
      before: [],
      after: [],
      endMarker: false,
    };
    const pendingToolUseBlocks: ToolUseBlock[] = [
      { type: 'tool_use', id: 'tu_1', name: 'memory', input: {} },
    ];
    /** Every command and the startLoop params it sends for chat_1. */
    const commands: [string, (session: GremlinSession) => Promise<void>, RunLoopParams][] = [
      [
        'send',
        s => s.send('hello there'),
        { chatId: 'chat_1', mode: 'send', content: 'hello there' },
      ],
      [
        'send with attachments and a carried injection',
        s => s.send('look', attachments, injection),
        { chatId: 'chat_1', mode: 'send', content: 'look', attachments, injection },
      ],
      [
        'send replacing an edited message',
        s => s.send('edited', undefined, undefined, { afterEdit: true }),
        { chatId: 'chat_1', mode: 'send', content: 'edited', afterEdit: true },
      ],
      [
        'resend',
        s => s.resend('again', attachments),
        { chatId: 'chat_1', mode: 'resend', content: 'again', attachments },
      ],
      ['retry', s => s.retry('msg_7'), { chatId: 'chat_1', mode: 'retry', fromMessageId: 'msg_7' }],
      ['continueLoop', s => s.continueLoop(), { chatId: 'chat_1', mode: 'continue' }],
      [
        'resolveContinue',
        s => s.resolveContinue(pendingToolUseBlocks, 'and then', attachments),
        {
          chatId: 'chat_1',
          mode: 'continue',
          pendingToolUseBlocks,
          pendingTrailingContent: 'and then',
          pendingTrailingAttachments: attachments,
        },
      ],
    ];

    it('each command starts its loop with its own params, and stop and abort reach that loop', async () => {
      const { client } = makeMockClient(makeAttachController());
      const startLoop = vi.mocked(client.startLoop);
      const session = new GremlinSession(client, 'chat_1');

      // Nothing running yet: nothing to stop
      await session.softStop();
      await session.abort();
      expect(client.softStopLoop).not.toHaveBeenCalled();
      expect(client.abortLoop).not.toHaveBeenCalled();
      expect(session.isRunning).toBe(false);

      for (const [label, run, params] of commands) {
        const loopId = `loop ${label}`;
        startLoop.mockResolvedValueOnce({ loopId });
        await run(session);

        const sent = startLoop.mock.lastCall?.[0];
        expect.soft(sent, label).toEqual(params);
        // Only an edit's send carries the flag, not even as `false`
        expect.soft(sent && 'afterEdit' in sent, label).toBe('afterEdit' in params);
        expect.soft(session.loopId, label).toBe(loopId);
        expect.soft(session.isRunning, label).toBe(true);
        await session.softStop();
        await session.abort();
        expect.soft(client.softStopLoop, label).toHaveBeenLastCalledWith(loopId);
        expect.soft(client.abortLoop, label).toHaveBeenLastCalledWith(loopId);
      }

      session.dispose();
    });

    it('a refused start reaches onError and onEnd, then rejects, for every command', async () => {
      const { client } = makeMockClient(makeAttachController());
      const startLoop = vi.mocked(client.startLoop);
      const session = new GremlinSession(client, 'chat_1');
      const errors: Error[] = [];
      session.onError(err => errors.push(err));
      session.onEnd((status, detail) => endStatuses.push({ status, detail }));

      for (const [label, run] of commands) {
        startLoop.mockRejectedValueOnce(new ProtocolError('CHAT_BUSY', `busy: ${label}`));
        await expect.soft(run(session), label).rejects.toThrow(`busy: ${label}`);
      }
      // A transport can reject with a bare string; it still arrives as an Error
      startLoop.mockRejectedValueOnce('socket closed');
      await expect(session.continueLoop()).rejects.toThrow('socket closed');

      const details = [...commands.map(([label]) => `busy: ${label}`), 'socket closed'];
      expect(errors.map(err => err.message)).toEqual(details);
      expect(errors.slice(0, -1).every(err => (err as ProtocolError).code === 'CHAT_BUSY')).toBe(
        true
      );
      expect(endStatuses).toEqual(details.map(detail => ({ status: 'error', detail })));
      expect(session.isRunning).toBe(false);

      session.dispose();
    });

    it('forwards message queue commands with chatId and tracks loopId on resumeMessageQueue', async () => {
      const { client } = makeMockClient(makeAttachController());
      const session = new GremlinSession(client, 'chat_1');

      const queuedItem = await session.enqueueMessage('follow up', attachments);
      expect(queuedItem).toEqual({ id: 'qmsg_1', content: 'queued', createdAt: 1000 });
      expect(client.enqueueMessage).toHaveBeenCalledWith('chat_1', 'follow up', attachments);

      expect(await session.updateQueuedMessage('qmsg_1', 'edited')).toBe(true);
      expect(client.updateQueuedMessage).toHaveBeenCalledWith('chat_1', 'qmsg_1', 'edited');

      expect(await session.removeQueuedMessage('qmsg_1')).toBe(true);
      expect(client.removeQueuedMessage).toHaveBeenCalledWith('chat_1', 'qmsg_1');

      expect(await session.clearMessageQueue()).toBe(true);
      expect(client.clearMessageQueue).toHaveBeenCalledWith('chat_1');

      await session.resumeMessageQueue();
      expect(client.resumeMessageQueue).toHaveBeenCalledWith('chat_1');
      expect(session.loopId).toBe('loop_resumed');
      expect(session.isRunning).toBe(true);

      session.dispose();
    });

    it('routes resumeMessageQueue failures through onError and onEnd', async () => {
      const { client } = makeMockClient(makeAttachController());
      vi.mocked(client.resumeMessageQueue).mockRejectedValueOnce(
        new ProtocolError('CHAT_INCOMPLETE_TAIL', 'tail locked')
      );
      const session = new GremlinSession(client, 'chat_1');
      const errors: Error[] = [];
      session.onError(err => errors.push(err));
      session.onEnd((status, detail) => endStatuses.push({ status, detail }));

      await expect(session.resumeMessageQueue()).rejects.toThrow('tail locked');
      expect(errors).toHaveLength(1);
      expect((errors[0] as ProtocolError).code).toBe('CHAT_INCOMPLETE_TAIL');
      expect(endStatuses).toEqual([{ status: 'error', detail: 'tail locked' }]);
      expect(session.isRunning).toBe(false);

      session.dispose();
    });
  });

  it('dispose() drops handlers so post-unmount events do nothing', async () => {
    const attach = makeAttachController();
    const { client } = makeMockClient(attach);
    const session = new GremlinSession(client, 'chat_1');
    const calls: string[] = [];
    session.onEvent(ev => calls.push(ev.type));
    void session.attach();
    await Promise.resolve();
    session.dispose();
    // Pushing events after dispose should be a no-op since the iterator's
    // return() has been called.
    attach.pushEvent({ type: 'loop_started', loopId: 'loop_x' });
    await flushMicrotasks();
    expect(calls).toHaveLength(0);
  });

  it('onReconnect re-attaches after the stream dies from a disconnect', async () => {
    const attach1 = makeAttachController();
    const reconnect = makeReconnectController();
    const { client } = makeMockClient(attach1, reconnect);

    const session = new GremlinSession(client, 'chat_1');
    session.onEvent(ev => received.push(ev));
    void session.attach();
    await Promise.resolve();

    // Deliver an event on the first stream so we know it's alive.
    attach1.pushEvent({ type: 'snapshot_complete' });
    await flushMicrotasks();
    expect(received).toHaveLength(1);
    expect(client.stream).toHaveBeenCalledTimes(1);

    // Simulate disconnect: cancel the stream (like rejectInflight pushing
    // stream_end), then wait for consumeAttach to unwind.
    attach1.cancel();
    await flushMicrotasks();

    // Swap in a fresh attach controller for the second subscription.
    const attach2 = makeAttachController();
    (client.stream as ReturnType<typeof vi.fn>).mockImplementation((method: string) => {
      if (method !== 'attachChat') throw new Error(`unexpected: ${method}`);
      return attach2.iterable;
    });

    // Fire reconnect — the session should re-attach.
    reconnect.fireReconnect();
    await flushMicrotasks();

    expect(client.stream).toHaveBeenCalledTimes(2);

    // The new stream delivers events normally.
    attach2.pushEvent({ type: 'loop_started', loopId: 'loop_reattach' });
    await flushMicrotasks();
    expect(received.map(e => e.type)).toContain('loop_started');
    expect(session.loopId).toBe('loop_reattach');

    session.dispose();
  });

  it('onReconnect is a no-op after dispose()', async () => {
    const attach = makeAttachController();
    const reconnect = makeReconnectController();
    const { client } = makeMockClient(attach, reconnect);

    const session = new GremlinSession(client, 'chat_1');
    void session.attach();
    await Promise.resolve();

    session.dispose();
    await flushMicrotasks();

    // Reconnect after dispose should not re-subscribe.
    reconnect.fireReconnect();
    await flushMicrotasks();
    expect(client.stream).toHaveBeenCalledTimes(1);
  });

  it('onReconnect is a no-op if attach() was never called', async () => {
    const attach = makeAttachController();
    const reconnect = makeReconnectController();
    const { client } = makeMockClient(attach, reconnect);

    new GremlinSession(client, 'chat_1');

    reconnect.fireReconnect();
    await flushMicrotasks();
    expect(client.stream).not.toHaveBeenCalled();
  });
});
