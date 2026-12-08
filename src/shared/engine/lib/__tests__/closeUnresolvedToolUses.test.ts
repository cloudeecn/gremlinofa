import { describe, it, expect } from 'vitest';
import { unresolvedTailToolUses, buildToolResultClosureMessage } from '../closeUnresolvedToolUses';
import type { Message, ToolUseBlock } from '../../../protocol/types';

function assistantMessage(
  contentOverrides: Partial<Message<unknown>['content']> = {},
  messageOverrides: Partial<Message<unknown>> = {}
): Message<unknown> {
  return {
    id: 'msg_asst_1',
    role: 'assistant',
    content: {
      type: 'text',
      content: '',
      ...contentOverrides,
    },
    timestamp: new Date('2026-06-01T12:00:00.000Z'),
    ...messageOverrides,
  };
}

function userMessage(text = 'hello'): Message<unknown> {
  return {
    id: 'msg_user_1',
    role: 'user',
    content: { type: 'text', content: text },
    timestamp: new Date('2026-06-01T12:00:01.000Z'),
  };
}

describe('unresolvedTailToolUses', () => {
  const returnBlock: ToolUseBlock = {
    type: 'tool_use',
    id: 'toolu_return',
    name: 'return',
    input: { result: 'done' },
  };
  const siblingBlock: ToolUseBlock = {
    type: 'tool_use',
    id: 'toolu_fs',
    name: 'filesystem',
    input: { command: 'view', path: '/notes.md' },
  };

  it('returns empty for an empty transcript', () => {
    expect(unresolvedTailToolUses([])).toEqual([]);
  });

  it('returns empty when the tail message is a user message', () => {
    const messages = [
      assistantMessage({ toolCalls: [returnBlock] }),
      userMessage('already answered'),
    ];
    expect(unresolvedTailToolUses(messages)).toEqual([]);
  });

  it('refuses to close an incomplete tail assistant message (preserves incomplete-tail lock)', () => {
    const aborted = assistantMessage({ toolCalls: [returnBlock] }, { incomplete: true });
    expect(unresolvedTailToolUses([userMessage(), aborted])).toEqual([]);
  });

  it('returns empty when the tail assistant has no tool calls', () => {
    expect(unresolvedTailToolUses([assistantMessage()])).toEqual([]);
    expect(unresolvedTailToolUses([assistantMessage({ toolCalls: [] })])).toEqual([]);
    expect(unresolvedTailToolUses([assistantMessage({ toolUseBlocks: [] })])).toEqual([]);
  });

  it('returns a copy of persisted content.toolCalls on the tail assistant', () => {
    const persistedCalls = [returnBlock, siblingBlock];
    const tail = assistantMessage({ toolCalls: persistedCalls });

    const unresolved = unresolvedTailToolUses([userMessage(), tail]);

    expect(unresolved).toEqual([returnBlock, siblingBlock]);
    expect(unresolved).not.toBe(persistedCalls);
    unresolved.pop();
    expect(tail.content.toolCalls).toHaveLength(2);
  });

  it('falls back to content.toolUseBlocks when content.toolCalls is absent', () => {
    const tail = assistantMessage({ toolUseBlocks: [siblingBlock] });
    expect(unresolvedTailToolUses([tail])).toEqual([siblingBlock]);
  });

  it('prefers content.toolCalls over content.toolUseBlocks when both exist', () => {
    const tail = assistantMessage({
      toolCalls: [returnBlock],
      toolUseBlocks: [siblingBlock],
    });
    expect(unresolvedTailToolUses([tail])).toEqual([returnBlock]);

    const emptyPersisted = assistantMessage({
      toolCalls: [],
      toolUseBlocks: [siblingBlock],
    });
    expect(unresolvedTailToolUses([emptyPersisted])).toEqual([]);
  });
});

describe('buildToolResultClosureMessage', () => {
  const blocks: ToolUseBlock[] = [
    { type: 'tool_use', id: 'toolu_1', name: 'return', input: { result: 'ok' } },
    { type: 'tool_use', id: 'toolu_2', name: 'filesystem', input: { path: '/x' } },
  ];

  it('builds a model-agnostic user message 1ms after the tail timestamp with success and error results', () => {
    const tailTimestamp = new Date('2026-06-01T12:00:00.500Z');
    const closure = buildToolResultClosureMessage(blocks, 'anthropic', tailTimestamp, block =>
      block.name === 'return'
        ? { content: 'Returned value handed to caller.' }
        : { content: 'Cancelled sibling call.', isError: true }
    );

    expect(closure.id).toMatch(/^msg_user_/);
    expect(closure.role).toBe('user');
    expect(closure.timestamp.getTime()).toBe(tailTimestamp.getTime() + 1);
    expect(closure.content.type).toBe('text');
    expect(closure.content.content).toBe('');
    expect(closure.content.modelFamily).toBe('anthropic');

    expect(closure.content.toolResults).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'toolu_1',
        name: 'return',
        content: 'Returned value handed to caller.',
      },
      {
        type: 'tool_result',
        tool_use_id: 'toolu_2',
        name: 'filesystem',
        content: 'Cancelled sibling call.',
        is_error: true,
      },
    ]);
    // Non-error tool_result omits is_error rather than setting is_error: false.
    expect('is_error' in closure.content.toolResults![0]).toBe(false);

    expect(closure.content.renderingContent).toEqual([
      {
        category: 'backstage',
        blocks: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            name: 'return',
            content: 'Returned value handed to caller.',
            is_error: undefined,
            icon: '✅',
            renderedContent: 'Returned value handed to caller.',
          },
          {
            type: 'tool_result',
            tool_use_id: 'toolu_2',
            name: 'filesystem',
            content: 'Cancelled sibling call.',
            is_error: true,
            icon: '❌',
            renderedContent: 'Cancelled sibling call.',
          },
        ],
      },
    ]);
  });

  it('handles undefined modelFamily and explicit isError: false', () => {
    const after = new Date(1_700_000_000_000);
    const closure = buildToolResultClosureMessage([blocks[0]], undefined, after, () => ({
      content: 'closed',
      isError: false,
    }));

    expect(closure.content.modelFamily).toBeUndefined();
    expect(closure.timestamp.getTime()).toBe(1_700_000_000_001);
    expect(closure.content.toolResults).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'toolu_1',
        name: 'return',
        content: 'closed',
      },
    ]);
    expect(closure.content.renderingContent![0].blocks[0]).toMatchObject({
      icon: '✅',
      is_error: false,
    });
  });

  it('handles empty blocks array', () => {
    const after = new Date(0);
    const closure = buildToolResultClosureMessage([], 'chatgpt', after, () => ({ content: '' }));

    expect(closure.content.toolResults).toEqual([]);
    expect(closure.content.renderingContent).toEqual([{ category: 'backstage', blocks: [] }]);
    expect(closure.timestamp.getTime()).toBe(1);
  });
});
