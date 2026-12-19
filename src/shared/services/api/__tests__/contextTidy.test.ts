import { describe, it, expect } from 'vitest';
import {
  findCheckpointIndex,
  findThinkingBoundary,
  findThinkingBoundaryN,
  hasNonTextContent,
  isMidLoopUserMessage,
  isToolResultUserMessage,
  tidyAgnosticMessage,
} from '../contextTidy';
import type {
  Message,
  MessageAttachment,
  StoredInjectedFile,
  ToolUseBlock,
  ToolResultBlock,
} from '../../../protocol/types';

function msg(
  id: string,
  role: 'user' | 'assistant',
  opts?: {
    toolCalls?: ToolUseBlock[];
    toolResults?: ToolResultBlock[];
    text?: string;
    attachments?: MessageAttachment[];
    attachmentIds?: string[];
    injectedFiles?: StoredInjectedFile[];
    injectedFilesAfter?: StoredInjectedFile[];
    injectedMidLoop?: true;
    fullContent?: unknown;
  }
): Message<unknown> {
  return {
    id,
    role,
    content: {
      type: 'text',
      content: opts?.text ?? `text-${id}`,
      toolCalls: opts?.toolCalls,
      toolResults: opts?.toolResults,
      attachmentIds: opts?.attachmentIds,
      injectedFiles: opts?.injectedFiles,
      injectedFilesAfter: opts?.injectedFilesAfter,
      injectedMidLoop: opts?.injectedMidLoop,
      fullContent: opts?.fullContent,
    },
    attachments: opts?.attachments,
    timestamp: new Date(),
  };
}

describe('findCheckpointIndex', () => {
  it('returns -1 when id is undefined', () => {
    expect(findCheckpointIndex([msg('m1', 'user')], undefined)).toBe(-1);
  });

  it('returns -1 when id not found', () => {
    expect(findCheckpointIndex([msg('m1', 'user')], 'nope')).toBe(-1);
  });

  it('finds checkpoint scanning newest first', () => {
    const messages = [msg('a', 'user'), msg('b', 'assistant'), msg('c', 'user')];
    expect(findCheckpointIndex(messages, 'b')).toBe(1);
  });
});

describe('findThinkingBoundary', () => {
  it('returns -1 when no user messages', () => {
    expect(findThinkingBoundary([msg('a1', 'assistant')])).toBe(-1);
  });

  it('returns index of last text user message', () => {
    const messages = [msg('u1', 'user'), msg('a1', 'assistant'), msg('u2', 'user')];
    expect(findThinkingBoundary(messages)).toBe(2);
  });

  it('skips user messages with tool results', () => {
    const messages = [
      msg('u1', 'user'),
      msg('a1', 'assistant'),
      msg('u2', 'user', {
        toolResults: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'result' }],
      }),
    ];
    expect(findThinkingBoundary(messages)).toBe(0);
  });
});

describe('isToolResultUserMessage and isMidLoopUserMessage', () => {
  it('detects provider-agnostic and legacy provider-specific tool-result user messages', () => {
    expect(
      isToolResultUserMessage(
        msg('tr1', 'user', {
          toolResults: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
        })
      )
    ).toBe(true);
    expect(
      isToolResultUserMessage(
        msg('tr2', 'user', { fullContent: [{ type: 'tool_result', tool_use_id: 't1' }] })
      )
    ).toBe(true);
    expect(
      isToolResultUserMessage(
        msg('tr3', 'user', { fullContent: [{ type: 'function_call_output', call_id: 'c1' }] })
      )
    ).toBe(true);
    expect(
      isToolResultUserMessage(
        msg('tr4', 'user', { fullContent: [{ toolResult: { toolUseId: 'b1' } }] })
      )
    ).toBe(true);
    expect(
      isToolResultUserMessage(
        msg('tr5', 'user', { fullContent: [{ functionResponse: { name: 'fn', response: {} } }] })
      )
    ).toBe(true);
    expect(isToolResultUserMessage(msg('u1', 'user'))).toBe(false);
    expect(
      isToolResultUserMessage(
        msg('a1', 'assistant', {
          toolResults: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
        })
      )
    ).toBe(false);
  });

  it('detects mid-loop user messages by injectedMidLoop flag or tool-result predecessor run', () => {
    const toolRes = msg('tr1', 'user', {
      toolResults: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
    });
    const messages = [
      msg('u0', 'user'),
      msg('a0', 'assistant'),
      toolRes,
      msg('mid_explicit', 'user', { injectedMidLoop: true }),
      msg('mid_nudge', 'user'),
      msg('a1', 'assistant'),
      msg('u2', 'user'),
      msg('u3', 'user'),
    ];

    expect(isMidLoopUserMessage(messages, 0)).toBe(false);
    expect(isMidLoopUserMessage(messages, 2)).toBe(false);
    expect(isMidLoopUserMessage(messages, 3)).toBe(true);
    expect(isMidLoopUserMessage(messages, 4)).toBe(true);
    expect(isMidLoopUserMessage(messages, 6)).toBe(false);
    expect(isMidLoopUserMessage(messages, 7)).toBe(false);
  });

  it('skips mid-loop user messages in findThinkingBoundaryN only when skipMidLoopUserMessages is true', () => {
    const messages = [
      msg('u0', 'user'),
      msg('a0', 'assistant'),
      msg('u1', 'user'),
      msg('a1', 'assistant'),
      msg('tr1', 'user', {
        toolResults: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
      }),
      msg('mid1', 'user', { injectedMidLoop: true }),
      msg('nudge2', 'user'),
    ];

    // Default counts mid-loop user messages as normal turn boundaries
    expect(findThinkingBoundaryN(messages, 1)).toBe(6);
    expect(findThinkingBoundaryN(messages, 1, { skipMidLoopUserMessages: false })).toBe(6);
    // Skipping mid-loop keeps the boundary on u1 (index 2) so a1's active thinking survives
    expect(findThinkingBoundaryN(messages, 1, { skipMidLoopUserMessages: true })).toBe(2);
    expect(findThinkingBoundaryN(messages, 2, { skipMidLoopUserMessages: true })).toBe(0);
  });

  it('skips legacy/cross-session mid-loop user messages without injectedMidLoop flag', () => {
    const messages = [
      msg('u0', 'user'),
      msg('a0', 'assistant'),
      msg('tr1', 'user', {
        toolResults: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
      }),
      msg('legacy_mid', 'user'),
    ];

    expect(findThinkingBoundaryN(messages, 1)).toBe(3);
    expect(findThinkingBoundaryN(messages, 1, { skipMidLoopUserMessages: true })).toBe(0);
  });
});

describe('tidyAgnosticMessage', () => {
  it('returns checkpoint message unchanged', () => {
    const m = msg('cp', 'assistant', {
      toolCalls: [{ type: 'tool_use', id: 't1', name: 'fs', input: {} }],
    });
    const { message, newRemovedIds } = tidyAgnosticMessage(m, new Set(['fs']), new Set(), true);
    expect(message).toBe(m);
    expect(newRemovedIds).toEqual([]);
  });

  it('filters toolCalls by name and collects removed IDs', () => {
    const removedIds = new Set<string>();
    const m = msg('a1', 'assistant', {
      toolCalls: [
        { type: 'tool_use', id: 't1', name: 'filesystem', input: {} },
        { type: 'tool_use', id: 't2', name: 'memory', input: {} },
      ],
    });
    const { message, newRemovedIds } = tidyAgnosticMessage(
      m,
      new Set(['filesystem']),
      removedIds,
      false
    );
    expect(message!.content.toolCalls).toEqual([
      { type: 'tool_use', id: 't2', name: 'memory', input: {} },
    ]);
    expect(newRemovedIds).toEqual(['t1']);
  });

  it('filters toolResults by removedToolUseIds', () => {
    const removedIds = new Set(['t1']);
    const m = msg('u1', 'user', {
      toolResults: [
        { type: 'tool_result', tool_use_id: 't1', content: 'fs' },
        { type: 'tool_result', tool_use_id: 't2', content: 'mem' },
      ],
    });
    const { message } = tidyAgnosticMessage(m, new Set(), removedIds, false);
    expect(message!.content.toolResults).toEqual([
      { type: 'tool_result', tool_use_id: 't2', content: 'mem' },
    ]);
  });

  it('drops message when all tools removed and no text', () => {
    const m = msg('a1', 'assistant', {
      text: '',
      toolCalls: [{ type: 'tool_use', id: 't1', name: 'filesystem', input: {} }],
    });
    const { message } = tidyAgnosticMessage(m, new Set(['filesystem']), new Set(), false);
    expect(message).toBeNull();
  });

  it('keeps message with text even when all tools removed', () => {
    const m = msg('a1', 'assistant', {
      text: 'some text',
      toolCalls: [{ type: 'tool_use', id: 't1', name: 'filesystem', input: {} }],
    });
    const { message } = tidyAgnosticMessage(m, new Set(['filesystem']), new Set(), false);
    expect(message).not.toBeNull();
    expect(message!.content.toolCalls).toBeUndefined();
  });

  it('drops message with no text and no tools', () => {
    const m = msg('a1', 'assistant', { text: '' });
    const { message } = tidyAgnosticMessage(m, new Set(), new Set(), false);
    expect(message).toBeNull();
  });

  it('keeps message with text and no tools', () => {
    const m = msg('a1', 'assistant', { text: 'hello' });
    const { message } = tidyAgnosticMessage(m, new Set(), new Set(), false);
    expect(message).toBe(m);
  });

  it('does not mutate original toolCalls array', () => {
    const originalCalls: ToolUseBlock[] = [
      { type: 'tool_use', id: 't1', name: 'filesystem', input: {} },
      { type: 'tool_use', id: 't2', name: 'memory', input: {} },
    ];
    const m = msg('a1', 'assistant', { toolCalls: originalCalls });
    tidyAgnosticMessage(m, new Set(['filesystem']), new Set(), false);
    expect(originalCalls).toHaveLength(2);
  });

  it('keeps attachment-only user message when text is empty', () => {
    const attachmentOnly = msg('u1', 'user', {
      text: '',
      attachments: [
        { id: 'att_1', type: 'document', mimeType: 'application/pdf', data: 'JVBERi0=' },
      ],
    });
    const { message } = tidyAgnosticMessage(attachmentOnly, new Set(), new Set(), false);
    expect(message).toBe(attachmentOnly);
  });

  it('keeps empty-text message carrying attachmentIds or injected files', () => {
    const withAttachmentId = msg('u1', 'user', { text: '', attachmentIds: ['att_1'] });
    const withInjectedBefore = msg('u2', 'user', {
      text: '',
      injectedFiles: [{ path: '/a.ts', content: 'x' }],
    });
    const withInjectedAfter = msg('u3', 'user', {
      text: '',
      injectedFilesAfter: [{ path: '/b.ts', content: 'y' }],
    });

    expect(tidyAgnosticMessage(withAttachmentId, new Set(), new Set(), false).message).toBe(
      withAttachmentId
    );
    expect(tidyAgnosticMessage(withInjectedBefore, new Set(), new Set(), false).message).toBe(
      withInjectedBefore
    );
    expect(tidyAgnosticMessage(withInjectedAfter, new Set(), new Set(), false).message).toBe(
      withInjectedAfter
    );
  });

  it('keeps message with attachments even when all tool blocks are removed', () => {
    const removedIds = new Set(['t1']);
    const attachmentWithRemovedTool = msg('u1', 'user', {
      text: '',
      toolResults: [{ type: 'tool_result', tool_use_id: 't1', content: 'removed' }],
      attachments: [{ id: 'att_1', type: 'image', mimeType: 'image/png', data: 'iVBORw==' }],
    });

    const { message } = tidyAgnosticMessage(
      attachmentWithRemovedTool,
      new Set(),
      removedIds,
      false
    );
    expect(message).not.toBeNull();
    expect(message!.content.toolResults).toBeUndefined();
    expect(message!.attachments).toHaveLength(1);
  });
});

describe('hasNonTextContent', () => {
  it('returns false when message has no attachments or injected files', () => {
    expect(hasNonTextContent(msg('u1', 'user', { text: '' }))).toBe(false);
    expect(hasNonTextContent(msg('u2', 'user', { text: 'hello' }))).toBe(false);
  });

  it('returns true for loaded attachments, attachmentIds, or injected files', () => {
    expect(
      hasNonTextContent(
        msg('u1', 'user', {
          text: '',
          attachments: [{ id: 'a', type: 'image', mimeType: 'image/png', data: 'AA==' }],
        })
      )
    ).toBe(true);
    expect(hasNonTextContent(msg('u2', 'user', { text: '', attachmentIds: ['a'] }))).toBe(true);
    expect(
      hasNonTextContent(
        msg('u3', 'user', { text: '', injectedFiles: [{ path: '/f.txt', content: 'hi' }] })
      )
    ).toBe(true);
    expect(
      hasNonTextContent(
        msg('u4', 'user', { text: '', injectedFilesAfter: [{ path: '/f.txt', content: 'hi' }] })
      )
    ).toBe(true);
  });
});
