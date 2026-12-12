import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { LIVE_REFRESH_MS, useMinionChat } from '../useMinionChat';
import type { MinionChat, Message, TokenUsage } from '../../../shared/protocol/types';

// The hook's only collaborator is the GremlinClient surface; each test backs
// it with an in-memory minion store, so assertions read what the backend
// holds instead of which stub got called.
vi.mock('../../client', () => ({
  gremlinClient: {
    getMinionChat: vi.fn(),
    getMinionMessages: vi.fn(),
    deleteSingleMessage: vi.fn(),
    deleteMessageAndAfter: vi.fn(),
    cloneMinionChat: vi.fn(),
  },
}));

import { gremlinClient } from '../../client';

const baseRow: MinionChat = {
  id: 'mc_1',
  parentChatId: 'chat_1',
  projectId: 'proj_1',
  createdAt: new Date('2025-01-01'),
  lastModifiedAt: new Date('2025-01-01'),
  totalInputTokens: 5000,
  totalOutputTokens: 2000,
  totalReasoningTokens: 1000,
  totalCacheCreationTokens: 500,
  totalCacheReadTokens: 3000,
  totalCost: 0.05,
};

const turn = (id: string, role: 'user' | 'assistant', second: number): Message<unknown> => ({
  id,
  role,
  content: { type: 'text', content: `${role} ${id}` },
  timestamp: new Date(Date.UTC(2025, 0, 1, 10, 0, second)),
});

const transcript = [
  turn('msg_1', 'user', 0),
  turn('msg_2', 'assistant', 1),
  turn('msg_3', 'user', 2),
  turn('msg_4', 'assistant', 3),
  turn('msg_5', 'user', 4),
];

/**
 * Minion rows and transcripts as the engine stores them. A rollback rewinds
 * the row's provider session like the engine's minion rollback: the live agy
 * session becomes the pending fork source. Writes can be held (to race a poll
 * against them) or refused once.
 */
function createMinionBackend(rows: MinionChat[], transcripts: Record<string, Message<unknown>[]>) {
  const rowsById = new Map(rows.map(row => [row.id, { ...row }]));
  const stored = new Map(Object.entries(transcripts).map(([id, msgs]) => [id, [...msgs]]));
  let refusal: Error | null = null;
  let hold: Promise<void> | null = null;

  const write = async (apply: () => void) => {
    const err = refusal;
    refusal = null;
    if (err) throw err;
    if (hold) await hold;
    apply();
  };

  // Fresh objects per read, like the RPC's structured clone
  vi.mocked(gremlinClient.getMinionChat).mockImplementation(async id => {
    const row = rowsById.get(id);
    return row ? { ...row } : null;
  });
  vi.mocked(gremlinClient.getMinionMessages).mockImplementation(async id =>
    (stored.get(id) ?? []).map(m => ({ ...m }))
  );
  vi.mocked(gremlinClient.deleteSingleMessage).mockImplementation((messageId, minionChatId) =>
    write(() => {
      const kept = (stored.get(minionChatId!) ?? []).filter(m => m.id !== messageId);
      stored.set(minionChatId!, kept);
    })
  );
  vi.mocked(gremlinClient.deleteMessageAndAfter).mockImplementation((minionChatId, messageId) =>
    write(() => {
      const msgs = stored.get(minionChatId)!;
      const cut = msgs.findIndex(m => m.id === messageId);
      stored.set(minionChatId, msgs.slice(0, cut));
      const { agySessionId, ...row } = rowsById.get(minionChatId)!;
      if (agySessionId) rowsById.set(minionChatId, { ...row, agyForkFromSessionId: agySessionId });
    })
  );

  return {
    row: (id: string) => rowsById.get(id) ?? null,
    ids: (id: string) => (stored.get(id) ?? []).map(m => m.id),
    append(id: string, message: Message<unknown>) {
      stored.get(id)!.push(message);
    },
    update(id: string, fields: Partial<MinionChat>) {
      rowsById.set(id, { ...rowsById.get(id)!, ...fields });
    },
    refuseNextWrite(err: Error) {
      refusal = err;
    },
    /** Writes wait until the returned function runs. */
    holdWrites() {
      let release: () => void = () => {};
      hold = new Promise(resolve => (release = resolve));
      return () => {
        hold = null;
        release();
      };
    },
  };
}

const flush = () => act(async () => {});
const ids = (messages: Message<unknown>[]) => messages.map(m => m.id);

describe('useMinionChat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the transcript in step with the backend through deletes, every rollback and refusals', async () => {
    const backend = createMinionBackend([{ ...baseRow, agySessionId: 'agy-1' }], {
      mc_1: transcript,
    });
    const { result } = renderHook(() => useMinionChat('mc_1'));
    expect(result.current.isLoading).toBe(true);
    await flush();

    const inStep = (label: string) => {
      expect.soft(ids(result.current.messages), label).toEqual(backend.ids('mc_1'));
      expect.soft(result.current.minionChat, label).toEqual(backend.row('mc_1'));
    };
    expect(result.current.isLoading).toBe(false);
    inStep('loaded');
    expect(gremlinClient.getMinionChat).toHaveBeenCalledWith('mc_1');
    expect(gremlinClient.getMinionMessages).toHaveBeenCalledWith('mc_1');

    // The minion chat id lets the backend refuse while a minion call may run
    await act(() => result.current.deleteMessage('msg_5'));
    expect(gremlinClient.deleteSingleMessage).toHaveBeenLastCalledWith('msg_5', 'mc_1');
    inStep('after deleting msg_5');

    backend.refuseNextWrite(new Error('busy'));
    await act(async () => {
      await expect(result.current.deleteMessage('msg_4')).rejects.toThrow('busy');
    });
    inStep('after a refused delete');
    expect(ids(result.current.messages)).toContain('msg_4');

    await act(() => result.current.deleteMessage('nonexistent'));
    inStep('after deleting an unknown id');

    // Nothing after the last message: no backend call
    await act(() => result.current.rollbackToMessage('msg_4'));
    expect(gremlinClient.deleteMessageAndAfter).not.toHaveBeenCalled();

    backend.refuseNextWrite(new Error('blocked'));
    await act(async () => {
      await expect(result.current.rollbackToMessage('msg_1')).rejects.toThrow('blocked');
    });
    inStep('after a refused rollback');
    expect(result.current.minionChat?.agySessionId).toBe('agy-1');

    // The row reload after a rollback may fail; the cut still stands
    vi.mocked(gremlinClient.getMinionChat).mockRejectedValueOnce(new Error('offline'));
    await act(() => result.current.rollbackToMessage('msg_3'));
    expect(ids(result.current.messages)).toEqual(['msg_1', 'msg_2', 'msg_3']);
    expect(result.current.minionChat?.agySessionId).toBe('agy-1');
    expect(backend.row('mc_1')?.agyForkFromSessionId).toBe('agy-1');

    // Every remaining rollback point, newest first, each on the state the last left
    for (let keep = 1; keep >= 0; keep--) {
      const target = transcript[keep].id;
      await act(() => result.current.rollbackToMessage(target));
      expect
        .soft(gremlinClient.deleteMessageAndAfter, `roll back to ${target}`)
        .toHaveBeenLastCalledWith('mc_1', transcript[keep + 1].id);
      expect
        .soft(backend.ids('mc_1'), `roll back to ${target}`)
        .toEqual(ids(transcript.slice(0, keep + 1)));
      inStep(`after rolling back to ${target}`);
    }
    // The reload picked up the session the first rollback moved
    expect(result.current.minionChat?.agySessionId).toBeUndefined();
    expect(result.current.minionChat?.agyForkFromSessionId).toBe('agy-1');
  });

  it('flags isCloning while promoting the transcript to a chat', async () => {
    createMinionBackend([baseRow], { mc_1: transcript });
    let finishClone: (answer: { newChatId: string; notes: string[] }) => void = () => {};
    vi.mocked(gremlinClient.cloneMinionChat).mockReturnValueOnce(
      new Promise(resolve => (finishClone = resolve))
    );
    const { result } = renderHook(() => useMinionChat('mc_1'));
    await flush();

    let cloning!: Promise<{ newChatId: string; notes: string[] }>;
    act(() => {
      cloning = result.current.cloneToChat('Promoted');
    });
    expect(result.current.isCloning).toBe(true);
    expect(gremlinClient.cloneMinionChat).toHaveBeenCalledWith('mc_1', { name: 'Promoted' });
    await act(async () => finishClone({ newChatId: 'chat_new', notes: ['kept tools'] }));
    await expect(cloning).resolves.toEqual({ newChatId: 'chat_new', notes: ['kept tools'] });
    expect(result.current.isCloning).toBe(false);

    vi.mocked(gremlinClient.cloneMinionChat).mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await expect(result.current.cloneToChat()).rejects.toThrow('offline');
    });
    expect(result.current.isCloning).toBe(false);
  });

  it('derives token usage and remoteness from each row it loads', async () => {
    const zeroed = {
      ...baseRow,
      id: 'mc_zero',
      totalReasoningTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheReadTokens: 0,
    };
    const fullUsage: TokenUsage = {
      input: 5000,
      output: 2000,
      reasoning: 1000,
      cacheCreation: 500,
      cacheRead: 3000,
      cost: 0.05,
    };
    // Each row loads over the one before it, so a missing row follows a full transcript
    const rows: { id: string; row: MinionChat | null; remote: boolean; tokenUsage: TokenUsage }[] =
      [
        { id: 'mc_1', row: baseRow, remote: false, tokenUsage: fullUsage },
        {
          id: 'nonexistent',
          row: null,
          remote: false,
          tokenUsage: { input: 0, output: 0, cost: 0 },
        },
        {
          id: 'mc_zero',
          row: zeroed,
          remote: false,
          tokenUsage: { input: 5000, output: 2000, cost: 0.05 },
        },
        // Human-operated: the sticky flag, or only a session id (created before the flag)
        {
          id: 'mc_flag',
          row: { ...baseRow, id: 'mc_flag', remote: true },
          remote: true,
          tokenUsage: fullUsage,
        },
        {
          id: 'mc_session',
          row: { ...baseRow, id: 'mc_session', remoteSessionId: 'tg_1' },
          remote: true,
          tokenUsage: fullUsage,
        },
      ];
    const backend = createMinionBackend(
      rows.flatMap(({ row }) => (row ? [row] : [])),
      { mc_1: transcript, mc_zero: [], mc_flag: transcript, mc_session: transcript }
    );
    const { result, rerender } = renderHook(({ id }) => useMinionChat(id), {
      initialProps: { id: rows[0].id },
    });

    for (const { id, row, remote, tokenUsage } of rows) {
      rerender({ id });
      await flush();
      expect.soft(result.current.isLoading, id).toBe(false);
      expect.soft(result.current.minionChat, id).toEqual(row);
      expect.soft(ids(result.current.messages), id).toEqual(backend.ids(id));
      expect.soft(result.current.tokenUsage, id).toEqual(tokenUsage);
      expect.soft(result.current.isRemote, id).toBe(remote);
      if (!remote) continue;
      // A remote transcript stays in step with the human's copy: no local edits
      await act(async () => {
        await result.current.deleteMessage('msg_1');
        await result.current.rollbackToMessage('msg_1');
      });
      expect.soft(result.current.messages, id).toEqual(transcript);
    }
    expect(result.current.messages).toEqual(transcript);
    expect(gremlinClient.deleteSingleMessage).not.toHaveBeenCalled();
    expect(gremlinClient.deleteMessageAndAfter).not.toHaveBeenCalled();
  });

  describe('live refresh', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    // waitFor polls with setInterval, which these tests fake: settle by hand
    const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
    const tick = () => act(() => vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS));

    it('polls only while the parent loop runs, keeps known objects, and never undoes a delete', async () => {
      const backend = createMinionBackend([baseRow], { mc_1: transcript.slice(0, 2) });
      const reads = () => vi.mocked(gremlinClient.getMinionMessages).mock.calls.length;
      const { result, rerender } = renderHook(({ live }) => useMinionChat('mc_1', { live }), {
        initialProps: { live: false },
      });
      await settle();
      expect(result.current.isLoading).toBe(false);

      await tick();
      await tick();
      expect(reads(), 'idle parent: no polling').toBe(1);

      rerender({ live: true });
      const unchanged = result.current.messages;
      await tick();
      expect(reads()).toBe(2);
      expect(result.current.messages, 'nothing new: same array').toBe(unchanged);

      // The running minion's totals grow along with its transcript
      backend.append('mc_1', transcript[2]);
      backend.update('mc_1', { totalOutputTokens: 2500, totalCost: 0.06 });
      await tick();
      expect(ids(result.current.messages)).toEqual(['msg_1', 'msg_2', 'msg_3']);
      expect(result.current.minionChat).toEqual(backend.row('mc_1'));
      expect(result.current.tokenUsage).toMatchObject({ output: 2500, cost: 0.06 });
      expect(result.current.messages[0], 'known objects are kept').toBe(unchanged[0]);
      expect(result.current.messages[1]).toBe(unchanged[1]);

      // A poll reads the old list while the delete is still in flight
      const release = backend.holdWrites();
      let deleting: Promise<void> = Promise.resolve();
      act(() => {
        deleting = result.current.deleteMessage('msg_3');
      });
      await tick();
      await act(async () => {
        release();
        await deleting;
      });
      expect(ids(result.current.messages), 'raced poll dropped').toEqual(['msg_1', 'msg_2']);

      // The loop ends: one last read catches the final messages, then polling stops
      backend.append('mc_1', transcript[3]);
      rerender({ live: false });
      await settle();
      expect(ids(result.current.messages)).toEqual(['msg_1', 'msg_2', 'msg_4']);
      const finalReads = reads();
      await tick();
      expect(reads()).toBe(finalReads);
    });
  });
});
