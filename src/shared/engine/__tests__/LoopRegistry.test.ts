import { describe, it, expect, vi } from 'vitest';
import { coalesceQueuedMessages, LoopRegistry, summarizeQueuedItem } from '../LoopRegistry';
import type { ActiveLoop, ActiveLoopsChange, LoopEvent } from '../../protocol/protocol';
import type {
  Chat,
  Message,
  MessageAttachment,
  RenderingBlockGroup,
  StreamingGroupsOp,
  ToolGroupsDelta,
} from '../../protocol/types';

const mkLoop = (overrides: Partial<ActiveLoop> = {}): ActiveLoop => ({
  loopId: `loop_${Math.random().toString(36).slice(2, 8)}`,
  chatId: 'chat_1',
  startedAt: Date.now(),
  status: 'running',
  apiDefinitionId: 'api_1',
  modelId: 'model_1',
  ...overrides,
});

describe('LoopRegistry', () => {
  it('walks loops through register, soft stop, abort and end as subscribers and waiters see them', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const reg = new LoopRegistry();
      const changes: ActiveLoopsChange[] = [];
      const takeChanges = () => changes.splice(0);
      reg.subscribe(change => changes.push(change));
      expect(takeChanges(), 'initial snapshot').toEqual([{ type: 'snapshot', loops: [] }]);

      // Unknown ids: every call says so and broadcasts nothing.
      expect.soft(reg.abort('nope'), 'abort unknown').toBe(false);
      expect.soft(reg.softStop('nope'), 'soft stop unknown').toBe(false);
      expect.soft(reg.isSoftStopRequested('nope'), 'soft stop flag unknown').toBe(false);
      reg.updateStatus('nope', 'aborting');
      reg.end('nope', 'complete');
      expect.soft(await reg.whenEnded('nope', 1000), 'waiting on unknown').toBe(true);
      expect.soft(takeChanges(), 'unknown ids').toEqual([]);

      const controllerA = new AbortController();
      const loopA = mkLoop({ loopId: 'loop_a', chatId: 'chat_1' });
      const loopB = mkLoop({ loopId: 'loop_b', chatId: 'chat_2' });
      reg.register(loopA, controllerA);
      reg.register(loopB, new AbortController());
      expect(() => reg.register(loopA, new AbortController())).toThrow(/duplicate loopId/);
      expect.soft(takeChanges(), 'register').toEqual([
        { type: 'started', loop: loopA },
        { type: 'started', loop: loopB },
      ]);
      expect.soft(reg.get('loop_a'), 'get').toEqual(loopA);
      expect.soft(reg.list().map(l => [l.loopId, l.softStopRequested])).toEqual([
        ['loop_a', false],
        ['loop_b', false],
      ]);
      expect.soft(reg.hasRunningLoopForChat('chat_1'), 'chat_1 running').toBe(true);
      expect.soft(reg.hasRunningLoopForChat('chat_3'), 'chat_3 running').toBe(false);

      // A subscriber joining now gets the running loops, then nothing after it leaves.
      const late = vi.fn();
      const unsubscribeLate = reg.subscribe(late);
      expect.soft(late, 'late snapshot').toHaveBeenCalledWith({
        type: 'snapshot',
        loops: [
          expect.objectContaining({ loopId: 'loop_a' }),
          expect.objectContaining({ loopId: 'loop_b' }),
        ],
      });
      unsubscribeLate();

      // Soft stop: one delta carrying the flag; the loop keeps running.
      expect.soft(reg.softStop('loop_a'), 'soft stop').toBe(true);
      expect.soft(reg.softStop('loop_a'), 'soft stop again').toBe(true);
      expect
        .soft(takeChanges(), 'soft stop')
        .toEqual([
          { type: 'updated', loopId: 'loop_a', status: 'running', softStopRequested: true },
        ]);
      expect.soft(reg.isSoftStopRequested('loop_a'), 'soft stop flag').toBe(true);
      expect.soft(reg.list()[0].softStopRequested, 'soft stop in list').toBe(true);
      expect.soft(reg.get('loop_a')?.status, 'status after soft stop').toBe('running');
      expect.soft(controllerA.signal.aborted, 'aborted by soft stop').toBe(false);

      reg.updateStatus('loop_b', 'running');
      expect.soft(takeChanges(), 'same status again').toEqual([]);

      // Abort fires the controller once and flips the status; the loop stays
      // registered until its runner ends it, which settles every waiter.
      const firstWaiter = reg.whenEnded('loop_a', 1000);
      const secondWaiter = reg.whenEnded('loop_a', 5000);
      expect.soft(reg.abort('loop_a'), 'abort').toBe(true);
      expect.soft(reg.abort('loop_a'), 'abort again').toBe(true);
      expect.soft(controllerA.signal.aborted, 'aborted').toBe(true);
      expect.soft(reg.get('loop_a')?.status, 'status after abort').toBe('aborting');
      expect
        .soft(takeChanges(), 'abort')
        .toEqual([{ type: 'updated', loopId: 'loop_a', status: 'aborting' }]);
      reg.end('loop_a', 'aborted');
      expect.soft(await firstWaiter, 'first waiter').toBe(true);
      expect.soft(await secondWaiter, 'second waiter').toBe(true);
      reg.end('loop_a', 'complete');
      expect
        .soft(takeChanges(), 'end')
        .toEqual([{ type: 'ended', loopId: 'loop_a', status: 'aborted' }]);
      expect.soft(reg.get('loop_a'), 'get after end').toBeUndefined();
      expect.soft(reg.hasRunningLoopForChat('chat_1'), 'chat_1 after end').toBe(false);

      // A loop that doesn't unwind: the waiter gives up, and a later end still
      // settles the next one. No timer outlives its waiter.
      reg.updateStatus('loop_b', 'aborting');
      const stuck = reg.whenEnded('loop_b', 1000);
      await vi.advanceTimersByTimeAsync(1000);
      expect.soft(await stuck, 'timed-out waiter').toBe(false);
      const later = reg.whenEnded('loop_b', 1000);
      reg.end('loop_b', 'complete');
      expect.soft(await later, 'waiter after a timeout').toBe(true);
      expect.soft(vi.getTimerCount(), 'timers left').toBe(0);
      expect.soft(takeChanges(), 'loop_b').toEqual([
        { type: 'updated', loopId: 'loop_b', status: 'aborting' },
        { type: 'ended', loopId: 'loop_b', status: 'complete' },
      ]);
      expect.soft(reg.list(), 'list after both ended').toEqual([]);
      expect.soft(late, 'unsubscribed listener').toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps delivering to the other subscribers when one throws', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const reg = new LoopRegistry();
      const broken = () => {
        throw new Error('boom');
      };
      const loopChanges = vi.fn();
      reg.subscribe(broken);
      reg.subscribe(loopChanges);
      const chatEvents = vi.fn();
      reg.subscribeChatEvents('chat_1', broken);
      reg.subscribeChatEvents('chat_1', chatEvents);

      reg.register(mkLoop({ loopId: 'loop_iso' }), new AbortController());
      reg.broadcastChatEvent('chat_1', { type: 'first_chunk' });

      expect.soft(loopChanges.mock.calls.map(([c]) => c.type)).toEqual(['snapshot', 'started']);
      expect.soft(chatEvents).toHaveBeenCalledWith({ type: 'first_chunk' });
      expect
        .soft(errorSpy.mock.calls.map(([message]) => message))
        .toEqual([
          '[LoopRegistry] subscriber threw on initial snapshot:',
          '[LoopRegistry] subscriber threw:',
          '[LoopRegistry] chat subscriber threw:',
        ]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('fans chat events out per chat, relaying only chat rows and titles to the loop list', () => {
    const reg = new LoopRegistry();
    const loopChanges = vi.fn();
    reg.subscribe(loopChanges);
    const first = vi.fn();
    const second = vi.fn();
    const otherChat = vi.fn();
    const unsubscribeFirst = reg.subscribeChatEvents('chat_1', first);
    const unsubscribeSecond = reg.subscribeChatEvents('chat_1', second);
    reg.subscribeChatEvents('chat_2', otherChat);
    const chat: Chat = {
      id: 'chat_1',
      projectId: 'p1',
      name: 'Live',
      createdAt: new Date(),
      lastModifiedAt: new Date(),
      apiDefinitionId: null,
      modelId: null,
      messageCount: 7,
    };

    reg.broadcastChatEvent('chat_1', { type: 'chat_updated', chat });
    reg.broadcastChatEvent('chat_1', { type: 'chat_metadata_updated', name: 'Live' });
    // A summary-only update leaves the title alone.
    reg.broadcastChatEvent('chat_1', { type: 'chat_metadata_updated', summary: 'About' });
    reg.broadcastChatEvent('chat_1', { type: 'streaming_delta', ops: [{ op: 'reset' }] });
    unsubscribeFirst();
    unsubscribeFirst();
    reg.broadcastChatEvent('chat_1', { type: 'first_chunk' });
    unsubscribeSecond();
    reg.broadcastChatEvent('chat_1', { type: 'first_chunk' });

    expect.soft(loopChanges.mock.calls.slice(1).map(([change]) => change)).toEqual([
      { type: 'chat_updated', chat },
      { type: 'chat_title_changed', chatId: 'chat_1', title: 'Live' },
    ]);
    expect
      .soft(
        first.mock.calls.map(([e]) => e.type),
        'first subscriber'
      )
      .toEqual([
        'chat_updated',
        'chat_metadata_updated',
        'chat_metadata_updated',
        'streaming_delta',
      ]);
    expect
      .soft(
        second.mock.calls.map(([e]) => e.type),
        'second subscriber'
      )
      .toEqual([
        'chat_updated',
        'chat_metadata_updated',
        'chat_metadata_updated',
        'streaming_delta',
        'first_chunk',
      ]);
    expect.soft(otherChat, 'other chat').not.toHaveBeenCalled();
  });

  // The replay caches feed attachChat: a user who navigates away mid-turn and
  // comes back sees the in-flight placeholder and bubble at once instead of an
  // empty backstage until the turn finishes.
  describe('replay caches', () => {
    const toolResultMessage = (msgId: string, toolUseIds: string[]): Message<unknown> => ({
      id: msgId,
      role: 'user',
      timestamp: new Date(),
      content: {
        type: 'text',
        content: '',
        modelFamily: 'anthropic',
        toolResults: toolUseIds.map(id => ({
          type: 'tool_result' as const,
          tool_use_id: id,
          name: 'minion',
          content: '',
        })),
      },
    });

    const assistantMessage = (id: string): Message<unknown> => ({
      id,
      role: 'assistant',
      timestamp: new Date(),
      content: { type: 'text', content: '' },
    });

    it('replays a tool round per tool call until its results land or the loop ends', () => {
      const reg = new LoopRegistry();
      const send = (chatId: string, event: LoopEvent) => reg.broadcastChatEvent(chatId, event);
      const pendingIds = (chatId: string) =>
        reg.getPendingToolResults(chatId).map(entry => entry.toolUseId);
      const groupsDelta = (toolUseId: string, delta: ToolGroupsDelta): LoopEvent => ({
        type: 'tool_groups_delta',
        toolUseId,
        delta,
      });
      const init: ToolGroupsDelta = {
        kind: 'init',
        infoGroup: { category: 'backstage', blocks: [{ type: 'tool_info', input: 'go' }] },
        accumulatedGroups: [],
        streamingGroups: [{ category: 'text', blocks: [{ type: 'text', text: 'He' }] }],
      };

      // Updates with nothing to land on, and a placeholder with no tool calls.
      send('chat_1', { type: 'tool_block_update', toolUseId: 'tu_orphan', block: {} });
      send('chat_1', groupsDelta('tu_orphan', init));
      send('chat_1', { type: 'message_created', message: toolResultMessage('m0', ['tu_orphan']) });
      send('chat_1', { type: 'pending_tool_result', message: toolResultMessage('m0', []) });
      expect.soft(reg.getPendingToolResults('chat_1'), 'before any placeholder').toEqual([]);

      const placeholder = toolResultMessage('msg_1', ['tu_a', 'tu_b']);
      send('chat_1', { type: 'pending_tool_result', message: placeholder });
      send('chat_1', {
        type: 'pending_tool_result',
        message: toolResultMessage('msg_1b', ['tu_c']),
      });
      send('chat_2', {
        type: 'pending_tool_result',
        message: toolResultMessage('msg_2', ['tu_z']),
      });
      expect
        .soft(reg.getPendingToolResults('chat_1'), 'placeholders')
        .toEqual([
          { toolUseId: 'tu_a', message: placeholder, mergedBlock: {}, groupsState: undefined },
          { toolUseId: 'tu_b', message: placeholder, mergedBlock: {}, groupsState: undefined },
          expect.objectContaining({ toolUseId: 'tu_c' }),
        ]);

      // Block updates merge per call; updates for unknown calls are dropped.
      const renderingGroups: RenderingBlockGroup[] = [
        { category: 'text', blocks: [{ type: 'text', text: 'hi' }] },
      ];
      send('chat_1', {
        type: 'tool_block_update',
        toolUseId: 'tu_a',
        block: { status: 'running' },
      });
      send('chat_1', { type: 'tool_block_update', toolUseId: 'tu_a', block: { renderingGroups } });
      send('chat_1', { type: 'tool_block_update', toolUseId: 'tu_nope', block: {} });
      send('chat_1', groupsDelta('tu_nope', init));
      send('chat_1', groupsDelta('tu_a', init));
      const before = reg.getPendingToolResults('chat_1')[0];
      send(
        'chat_1',
        groupsDelta('tu_a', {
          kind: 'streaming_ops',
          ops: [{ op: 'append', g: 0, b: 0, text: 'llo' }],
        })
      );
      // What a reader got earlier is a copy: later deltas don't reach it, and
      // its own edits don't reach the cache.
      expect
        .soft(before.groupsState?.streamingGroups, 'an earlier snapshot')
        .toEqual(init.streamingGroups);
      before.mergedBlock.status = 'error';
      const tuA = reg.getPendingToolResults('chat_1')[0];
      expect.soft(tuA, 'tu_a after its updates').toEqual({
        toolUseId: 'tu_a',
        message: placeholder,
        mergedBlock: { status: 'running', renderingGroups },
        groupsState: {
          infoGroup: init.infoGroup,
          accumulatedGroups: [],
          streamingGroups: [{ category: 'text', blocks: [{ type: 'text', text: 'Hello' }] }],
        },
      });

      // Persisted results supersede their placeholders; other messages don't.
      send('chat_1', { type: 'message_created', message: assistantMessage('msg_reply') });
      expect
        .soft(pendingIds('chat_1'), 'after an assistant message')
        .toEqual(['tu_a', 'tu_b', 'tu_c']);
      send('chat_1', { type: 'message_created', message: toolResultMessage('msg_1', ['tu_a']) });
      expect.soft(pendingIds('chat_1'), 'after a partial result').toEqual(['tu_b', 'tu_c']);
      send('chat_1', {
        type: 'message_created',
        message: toolResultMessage('msg_1', ['tu_b', 'tu_c']),
      });
      expect.soft(pendingIds('chat_1'), 'after the rest').toEqual([]);

      // loop_ended drops whatever is left, for that chat only.
      send('chat_1', {
        type: 'pending_tool_result',
        message: toolResultMessage('msg_3', ['tu_x']),
      });
      send('chat_1', { type: 'loop_ended', loopId: 'loop_1', status: 'aborted' });
      expect.soft(pendingIds('chat_1'), 'after loop_ended').toEqual([]);
      expect.soft(pendingIds('chat_2'), 'other chat').toEqual(['tu_z']);
    });

    it('rebuilds the in-flight assistant bubble per chat until a reply or the loop end replaces it', () => {
      const reg = new LoopRegistry();
      const send = (chatId: string, ops: StreamingGroupsOp[]) =>
        reg.broadcastChatEvent(chatId, { type: 'streaming_delta', ops });
      const textGroup = (text: string): RenderingBlockGroup => ({
        category: 'text',
        blocks: [{ type: 'text', text }],
      });
      const startStream = (chatId: string, text: string) => {
        send(chatId, [{ op: 'reset' }]);
        send(chatId, [{ op: 'add', g: 0, category: 'text', block: { type: 'text', text } }]);
      };

      expect.soft(reg.getStreamingGroups('chat_1'), 'nothing streamed yet').toBeUndefined();
      startStream('chat_1', 'hel');
      startStream('chat_2', 'b');
      send('chat_1', [{ op: 'append', g: 0, b: 0, text: 'lo' }]);
      send('chat_1', [
        { op: 'add', g: 1, category: 'backstage', block: { type: 'thinking', thinking: 'x' } },
      ]);
      const thinking: RenderingBlockGroup = {
        category: 'backstage',
        blocks: [{ type: 'thinking', thinking: 'x' }],
      };
      const snapshot = reg.getStreamingGroups('chat_1');
      expect.soft(snapshot, 'streamed').toEqual([textGroup('hello'), thinking]);

      send('chat_1', [{ op: 'append', g: 0, b: 0, text: ' there' }]);
      send('chat_1', [
        { op: 'add', g: 1, category: 'backstage', block: { type: 'thinking', thinking: 'y' } },
      ]);
      expect.soft(snapshot, 'an earlier snapshot').toEqual([textGroup('hello'), thinking]);
      const appended = [
        textGroup('hello there'),
        { ...thinking, blocks: [...thinking.blocks, { type: 'thinking', thinking: 'y' }] },
      ];
      expect.soft(reg.getStreamingGroups('chat_1'), 'after more deltas').toEqual(appended);

      // A tool-result message is not the reply the bubble is waiting for.
      reg.broadcastChatEvent('chat_1', {
        type: 'message_created',
        message: toolResultMessage('msg_tr', []),
      });
      expect.soft(reg.getStreamingGroups('chat_1'), 'after a tool result').toEqual(appended);

      send('chat_1', [{ op: 'reset' }]);
      expect.soft(reg.getStreamingGroups('chat_1'), 'next iteration').toEqual([]);

      startStream('chat_1', 'hi');
      reg.broadcastChatEvent('chat_1', {
        type: 'message_created',
        message: assistantMessage('msg_1'),
      });
      expect.soft(reg.getStreamingGroups('chat_1'), 'after the reply').toBeUndefined();
      expect.soft(reg.getStreamingGroups('chat_2'), 'other chat').toEqual([textGroup('b')]);

      startStream('chat_1', 'next');
      reg.broadcastChatEvent('chat_2', { type: 'loop_ended', loopId: 'loop_2', status: 'aborted' });
      expect.soft(reg.getStreamingGroups('chat_2'), 'other chat after loop_ended').toBeUndefined();
      expect
        .soft(reg.getStreamingGroups('chat_1'), 'after the other chat ended')
        .toEqual([textGroup('next')]);
    });
  });

  describe('fan-out order', () => {
    // attachChat drops the deltas it queued before its cache read, which is
    // only right if a subscriber never sees a delta the caches lack.
    it('folds a delta into the caches before subscribers receive it', () => {
      const reg = new LoopRegistry();
      reg.broadcastChatEvent('chat_1', {
        type: 'pending_tool_result',
        message: {
          id: 'msg_1',
          role: 'user',
          timestamp: new Date(),
          content: {
            type: 'text',
            content: '',
            toolResults: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '' }],
          },
        } as unknown as Message<unknown>,
      });
      const seen: unknown[] = [];
      reg.subscribeChatEvents('chat_1', event => {
        if (event.type === 'streaming_delta') seen.push(reg.getStreamingGroups('chat_1'));
        if (event.type === 'tool_groups_delta') {
          seen.push(reg.getPendingToolResults('chat_1')[0].groupsState?.streamingGroups);
        }
      });

      reg.broadcastChatEvent('chat_1', {
        type: 'streaming_delta',
        ops: [{ op: 'add', g: 0, category: 'text', block: { type: 'text', text: 'hi' } }],
      });
      const toolGroups: RenderingBlockGroup[] = [
        { category: 'text', blocks: [{ type: 'text', text: 'minion' }] },
      ];
      reg.broadcastChatEvent('chat_1', {
        type: 'tool_groups_delta',
        toolUseId: 'tu_1',
        delta: {
          kind: 'init',
          infoGroup: { category: 'backstage', blocks: [] },
          accumulatedGroups: [],
          streamingGroups: toolGroups,
        },
      });

      expect(seen).toEqual([
        [{ category: 'text', blocks: [{ type: 'text', text: 'hi' }] }],
        toolGroups,
      ]);
    });
  });

  it('holds each minion chat for one caller at a time', () => {
    const reg = new LoopRegistry();
    expect(() => reg.releaseMinionChat('minion_x')).not.toThrow();
    const steps: [label: string, acquired: boolean, expected: boolean][] = [];
    const acquire = (id: string, label: string, expected: boolean) =>
      steps.push([label, reg.acquireMinionChat(id), expected]);

    acquire('minion_x', 'after releasing an unheld id', true);
    acquire('minion_1', 'first caller', true);
    acquire('minion_1', 'second caller while held', false);
    acquire('minion_2', 'another minion chat', true);
    reg.releaseMinionChat('minion_1');
    acquire('minion_1', 'after release', true);
    acquire('minion_2', 'the other hold is untouched', false);

    for (const [label, acquired, expected] of steps) expect.soft(acquired, label).toBe(expected);
  });

  describe('per-chat message queue', () => {
    const mkAttachment = (id: string, filename = 'pic.png'): MessageAttachment => ({
      id,
      type: 'image',
      mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
      filename,
      size: 128,
    });

    it('enqueues, summarizes without base64 data, updates, removes, and broadcasts queue_updated', () => {
      const reg = new LoopRegistry();
      const events: LoopEvent[] = [];
      const takeEvents = () => events.splice(0);
      reg.subscribeChatEvents('c1', e => events.push(e));

      expect(reg.hasQueuedMessages('c1')).toBe(false);
      expect(reg.getQueueSnapshot('c1')).toEqual({ items: [], paused: false });

      const att = mkAttachment('att_1', 'chart.png');
      const first = reg.enqueueMessage('c1', 'First message', [att]);
      const second = reg.enqueueMessage('c1', 'Second message');

      expect(first.id).toMatch(/^qmsg_/);
      expect(first.content).toBe('First message');
      expect(first.attachments).toEqual([
        { id: 'att_1', type: 'image', mimeType: 'image/png', fileName: 'chart.png', size: 128 },
      ]);
      // Wire summary must never leak base64 payload.
      expect(Object.keys(first.attachments![0])).not.toContain('data');
      expect(reg.hasQueuedMessages('c1')).toBe(true);
      expect(reg.peekQueue('c1')).toHaveLength(2);
      expect(reg.peekQueue('c1')[0].attachments?.[0].data).toBe(att.data);

      // Update existing and unknown items.
      expect(reg.updateQueuedMessage('c1', second.id, 'Edited second')).toBe(true);
      expect(reg.updateQueuedMessage('c1', 'qmsg_missing', 'nope')).toBe(false);
      expect(reg.getQueueSnapshot('c1').items[1].content).toBe('Edited second');

      // Remove one item, then the other.
      expect(reg.removeQueuedMessage('c1', first.id)).toBe(true);
      expect(reg.removeQueuedMessage('c1', first.id)).toBe(false);
      expect(reg.getQueueSnapshot('c1').items).toHaveLength(1);
      expect(reg.removeQueuedMessage('c1', second.id)).toBe(true);
      expect(reg.hasQueuedMessages('c1')).toBe(false);

      const broadcastEvents = takeEvents();
      expect(broadcastEvents.map(e => e.type)).toEqual([
        'queue_updated', // enqueue first
        'queue_updated', // enqueue second
        'queue_updated', // update second
        'queue_updated', // remove first
        'queue_updated', // remove second
      ]);
      const finalBroadcast = broadcastEvents.at(-1);
      expect(finalBroadcast).toEqual({ type: 'queue_updated', items: [], paused: false });
    });

    it('pauses, unpauses, clears pause on last removal, and drains/requeues in FIFO order', () => {
      const reg = new LoopRegistry();
      const events: LoopEvent[] = [];
      reg.subscribeChatEvents('c1', e => events.push(e));

      // Pausing an empty queue is a no-op (never broadcasts an empty paused state).
      reg.pauseQueue('c1', 'error');
      expect(reg.isQueuePaused('c1')).toBe(false);
      expect(events).toEqual([]);

      const a = reg.enqueueMessage('c1', 'A');
      const b = reg.enqueueMessage('c1', 'B');
      events.length = 0;

      reg.pauseQueue('c1', 'soft_stopped');
      // Idempotent repeat does not re-broadcast.
      reg.pauseQueue('c1', 'soft_stopped');
      expect(reg.isQueuePaused('c1')).toBe(true);
      expect(reg.getQueueSnapshot('c1')).toMatchObject({
        paused: true,
        pauseReason: 'soft_stopped',
      });
      expect(events).toHaveLength(1);

      // Removing the last remaining item clears paused automatically.
      reg.removeQueuedMessage('c1', a.id);
      expect(reg.isQueuePaused('c1')).toBe(true);
      reg.removeQueuedMessage('c1', b.id);
      expect(reg.isQueuePaused('c1')).toBe(false);
      expect(reg.getQueueSnapshot('c1')).toEqual({ items: [], paused: false });

      // Drain and requeueFront preserve chronological order ahead of newer arrivals.
      reg.enqueueMessage('c1', 'One');
      reg.enqueueMessage('c1', 'Two');
      const drained = reg.drainQueue('c1');
      expect(drained.map(i => i.content)).toEqual(['One', 'Two']);
      expect(reg.hasQueuedMessages('c1')).toBe(false);
      expect(reg.drainQueue('c1')).toEqual([]);

      reg.enqueueMessage('c1', 'Three');
      reg.requeueFront('c1', drained);
      expect(reg.peekQueue('c1').map(i => i.content)).toEqual(['One', 'Two', 'Three']);

      // Unpause & clearQueue.
      reg.pauseQueue('c1', 'aborted');
      reg.unpauseQueue('c1');
      expect(reg.isQueuePaused('c1')).toBe(false);
      expect(reg.clearQueue('c1')).toBe(true);
      expect(reg.clearQueue('c1')).toBe(false);
      expect(reg.hasQueuedMessages('c1')).toBe(false);
    });

    it('notifies queue arrival listeners on unpaused enqueue only, and isolates listener errors', () => {
      const reg = new LoopRegistry();
      const throwing = vi.fn(() => {
        throw new Error('listener boom');
      });
      const healthy = vi.fn();
      const unsub1 = reg.subscribeQueueArrival('c1', throwing);
      const unsub2 = reg.subscribeQueueArrival('c1', healthy);

      reg.enqueueMessage('c1', 'First');
      expect(throwing).toHaveBeenCalledTimes(1);
      expect(healthy).toHaveBeenCalledTimes(1);

      // Paused queue does not wake arrival listeners.
      reg.pauseQueue('c1', 'error');
      reg.enqueueMessage('c1', 'While paused');
      expect(healthy).toHaveBeenCalledTimes(1);

      // requeueFront does not wake arrival listeners.
      reg.unpauseQueue('c1');
      const drained = reg.drainQueue('c1');
      reg.requeueFront('c1', drained);
      expect(healthy).toHaveBeenCalledTimes(1);

      // Unsubscribe stops notifications.
      unsub1();
      unsub2();
      reg.enqueueMessage('c1', 'After unsub');
      expect(healthy).toHaveBeenCalledTimes(1);
    });

    it('coalesces queued messages with double newlines and concatenates attachments', () => {
      const att1 = mkAttachment('a1', 'one.png');
      const att2 = mkAttachment('a2', 'two.png');
      const coalesced = coalesceQueuedMessages([
        { id: 'q1', content: '  First point  ', attachments: [att1], createdAt: 1 },
        { id: 'q2', content: '   ', attachments: [att2], createdAt: 2 },
        { id: 'q3', content: 'Second point', createdAt: 3 },
      ]);
      expect(coalesced.content).toBe('First point\n\nSecond point');
      expect(coalesced.attachments).toEqual([att1, att2]);

      const summary = summarizeQueuedItem({
        id: 'q1',
        content: 'Hi',
        attachments: [att1],
        createdAt: 100,
      });
      expect(summary).toEqual({
        id: 'q1',
        content: 'Hi',
        attachments: [
          { id: 'a1', type: 'image', mimeType: 'image/png', fileName: 'one.png', size: 128 },
        ],
        createdAt: 100,
      });
    });
  });
});
