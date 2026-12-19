import { describe, expect, it, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import type { Content, Part } from '@google/genai';
import type { ContentBlock, Message as BedrockMessage } from '@aws-sdk/client-bedrock-runtime';
import type {
  APIDefinition,
  APIType,
  Message,
  MessageAttachment,
  MidLoopUserMessageMode,
  ToolResultBlock,
  ToolUseBlock,
} from '../../../protocol/types';
import type { UnifiedStorage } from '../../storage/unifiedStorage';
import { AnthropicClient } from '../anthropicClient';
import { BedrockClient, type BedrockFullContent } from '../bedrockClient';
import { ChatgptSubscriptionClient } from '../chatgptSubscriptionClient';
import { GoogleClient, type GoogleFullContent } from '../googleClient';
import {
  extractGoogleMidLoopPlainText,
  extractMidLoopPlainText,
  frameMidLoopUserText,
  MID_LOOP_BRIDGE_TEXT,
  shouldSkipMidLoopInThinkingBoundary,
} from '../midLoopWireHelper';
import { OpenAIClient } from '../openaiClient';
import { ResponsesClient } from '../responsesClient';
import { stubApiDeps } from './testStubs';

const storage = {
  getModel: vi.fn(async () => undefined),
  getAPIDefinition: vi.fn(),
  saveAPIDefinition: vi.fn(),
};
const deps = { ...stubApiDeps, storage: storage as unknown as UnifiedStorage };

function makeApiDef(
  apiType: APIType,
  mode?: MidLoopUserMessageMode,
  extra?: Partial<APIDefinition>
): APIDefinition {
  return {
    id: `def_${apiType}`,
    apiType,
    name: `Test ${apiType}`,
    baseUrl: apiType === 'bedrock' ? 'bedrock:us-east-1' : '',
    apiKey: 'test-key',
    ...(mode ? { advancedSettings: { midLoopUserMessageMode: mode } } : {}),
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...extra,
  };
}

function userMsg(
  id: string,
  content: string,
  opts?: {
    injectedMidLoop?: true;
    attachments?: MessageAttachment[];
    toolResults?: ToolResultBlock[];
    modelFamily?: APIType;
    fullContent?: unknown;
    injectedFiles?: Array<{ path: string; content: string }>;
    injectionMode?: 'inline' | 'separate-block' | 'as-file' | 'mock-tool-call';
  }
): Message<unknown> {
  return {
    id,
    role: 'user',
    content: {
      type: 'text',
      content,
      injectedMidLoop: opts?.injectedMidLoop,
      toolResults: opts?.toolResults,
      modelFamily: opts?.modelFamily,
      fullContent: opts?.fullContent,
      injectedFiles: opts?.injectedFiles,
      injectionMode: opts?.injectionMode,
    },
    attachments: opts?.attachments,
    timestamp: new Date(0),
  };
}

function asstMsg(
  id: string,
  content: string,
  opts?: {
    toolCalls?: ToolUseBlock[];
    modelFamily?: APIType;
    fullContent?: unknown;
  }
): Message<unknown> {
  return {
    id,
    role: 'assistant',
    content: {
      type: 'text',
      content,
      toolCalls: opts?.toolCalls,
      modelFamily: opts?.modelFamily,
      fullContent: opts?.fullContent,
    },
    timestamp: new Date(0),
  };
}

const sampleImage: MessageAttachment = {
  id: 'img_1',
  type: 'image',
  mimeType: 'image/png',
  data: 'iVBORw==',
};

const samplePdf: MessageAttachment = {
  id: 'pdf_1',
  type: 'document',
  mimeType: 'application/pdf',
  data: 'JVBERi0=',
  filename: 'spec.pdf',
};

const sampleAudio: MessageAttachment = {
  id: 'aud_1',
  type: 'audio',
  mimeType: 'audio/mpeg',
  data: 'SUQz',
  filename: 'clip.mp3',
};

const parallelToolCalls: ToolUseBlock[] = [
  { type: 'tool_use', id: 'call_1', name: 'fs', input: { path: 'a.ts' } },
  { type: 'tool_use', id: 'call_2', name: 'fs', input: { path: 'b.ts' } },
];

const parallelToolResults: ToolResultBlock[] = [
  { type: 'tool_result', tool_use_id: 'call_1', name: 'fs', content: 'result-1' },
  { type: 'tool_result', tool_use_id: 'call_2', name: 'fs', content: 'result-2' },
];

const baseOptions = {
  temperature: 0.5,
  maxTokens: 1024,
  enableReasoning: false,
  reasoningBudgetTokens: 0,
  signal: new AbortController().signal,
};

describe('midLoopWireHelper', () => {
  it('frames user text with <user-message> tags', () => {
    expect(frameMidLoopUserText('Focus on perf')).toBe(
      '\n\n<user-message>\nFocus on perf\n</user-message>'
    );
  });

  it('skips mid-loop user messages in thinking boundary only for append-to-tool-result and mid-system-message', () => {
    expect(shouldSkipMidLoopInThinkingBoundary('append-to-tool-result')).toBe(true);
    expect(shouldSkipMidLoopInThinkingBoundary('mid-system-message')).toBe(true);
    expect(shouldSkipMidLoopInThinkingBoundary('beside-tool-result')).toBe(false);
    expect(shouldSkipMidLoopInThinkingBoundary('synthetic-assistant-bridge')).toBe(false);
    expect(shouldSkipMidLoopInThinkingBoundary('not-supported')).toBe(false);
  });

  it('flattens separate-block and as-file injected files into plain text', () => {
    const plain = userMsg('u1', 'Check this');
    expect(extractMidLoopPlainText(plain, 'anthropic')).toBe('Check this');

    const withFiles = userMsg('u2', 'Check this', {
      injectionMode: 'as-file',
      injectedFiles: [{ path: '/a.ts', content: 'const x = 1;' }],
    });
    expect(extractMidLoopPlainText(withFiles, 'anthropic')).toBe(
      '=== /a.ts ===\nconst x = 1;\n\nCheck this'
    );
    expect(extractGoogleMidLoopPlainText(withFiles)).toBe(
      '=== /a.ts ===\nconst x = 1;\n\nCheck this'
    );
  });
});

describe('AnthropicClient mid-loop wire serialization', () => {
  const client = new AnthropicClient(deps);

  const hasCacheControl = (msg: Anthropic.Beta.BetaMessageParam): boolean =>
    Array.isArray(msg.content) &&
    msg.content.some(
      b => typeof b === 'object' && 'cache_control' in b && Boolean(b.cache_control)
    );

  it('beside-tool-result merges tool_results first followed by attachments, injected files, and text; merges consecutive user turns', async () => {
    const history = [
      userMsg('u0', 'Initial'),
      userMsg('u0_extra', 'Extra initial'),
      asstMsg('a1', 'Calling tools', { toolCalls: parallelToolCalls }),
      userMsg('tr1', '', { toolResults: parallelToolResults }),
      userMsg('mid1', 'Steer 1', {
        injectedMidLoop: true,
        attachments: [sampleImage],
        injectionMode: 'separate-block',
        injectedFiles: [{ path: '/notes.md', content: 'hi' }],
      }),
      userMsg('nudge2', 'Trailing nudge'),
    ];

    const built = await client.buildRequest(
      history as never,
      'claude-sonnet-4-6',
      makeApiDef('anthropic', 'beside-tool-result'),
      baseOptions
    );

    // 3 wire messages total: merged u0+u0_extra, a1, merged tr1+mid1+nudge2
    expect(built.params.messages).toHaveLength(3);
    expect(built.params.messages.map(m => m.role)).toEqual(['user', 'assistant', 'user']);

    const mergedBlocks = built.params.messages[2].content as Array<{ type: string; text?: string }>;
    expect(mergedBlocks.map(b => b.type)).toEqual([
      'tool_result',
      'tool_result',
      'image',
      'text',
      'text',
      'text',
    ]);
    expect(mergedBlocks[4].text).toBe('Steer 1');
    expect(mergedBlocks[5].text).toBe('Trailing nudge');
    expect(built.params.betas).not.toContain('mid-conversation-system-2026-04-07');
  });

  it('not-supported safely falls back to beside-tool-result for historical [toolResults, user]', async () => {
    const history = [
      userMsg('u0', 'Start'),
      asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
      userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
      userMsg('mid1', 'Historical steer'),
    ];

    const built = await client.buildRequest(
      history as never,
      'claude-sonnet-4-6',
      makeApiDef('anthropic', 'not-supported'),
      baseOptions
    );

    expect(built.params.messages).toHaveLength(3);
    const mergedBlocks = built.params.messages[2].content as Array<{ type: string; text?: string }>;
    expect(mergedBlocks.map(b => b.type)).toEqual(['tool_result', 'text']);
    expect(mergedBlocks[1].text).toBe('Historical steer');
  });

  it('append-to-tool-result converts last tool_result string content to array with framed text + attachments without mutating stored history', async () => {
    const storedToolBlocks: Anthropic.Beta.BetaContentBlockParam[] = [
      { type: 'tool_result', tool_use_id: 'call_1', content: 'first-out' },
      { type: 'tool_result', tool_use_id: 'call_2', content: 'second-out' },
    ];
    const history = [
      userMsg('u0', 'Start'),
      asstMsg('a1', '', { toolCalls: parallelToolCalls }),
      userMsg('tr1', '', {
        modelFamily: 'anthropic',
        fullContent: storedToolBlocks,
        toolResults: parallelToolResults,
      }),
      userMsg('mid1', 'Please check edge case', {
        injectedMidLoop: true,
        attachments: [sampleImage, samplePdf],
      }),
    ];

    const built = await client.buildRequest(
      history as never,
      'claude-sonnet-4-6',
      makeApiDef('anthropic', 'append-to-tool-result'),
      baseOptions
    );

    expect(built.params.messages).toHaveLength(3);
    const wireBlocks = built.params.messages[2]
      .content as Anthropic.Beta.BetaToolResultBlockParam[];
    expect(wireBlocks).toHaveLength(2);
    // First parallel tool_result untouched
    expect(wireBlocks[0].content).toBe('first-out');
    // Last tool_result converted to block array with original + framed user text + attachments
    expect(wireBlocks[1].content).toEqual([
      { type: 'text', text: 'second-out' },
      { type: 'text', text: '\n\n<user-message>\nPlease check edge case\n</user-message>' },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'iVBORw==' },
      },
      {
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
        title: 'spec.pdf',
      },
    ]);
    // Stored fullContent was never mutated
    expect((storedToolBlocks[1] as Anthropic.Beta.BetaToolResultBlockParam).content).toBe(
      'second-out'
    );
  });

  it('mid-system-message emits role:system without clear_at and adds beta ONLY when emitted; falls back attachments to beside-tool-result', async () => {
    const def = makeApiDef('anthropic', 'mid-system-message');

    // 1. Plain conversation with no mid-loop messages -> beta NOT added
    const plainBuilt = await client.buildRequest(
      [userMsg('u0', 'Hello')] as never,
      'claude-sonnet-4-6',
      def,
      baseOptions
    );
    expect(plainBuilt.params.betas).not.toContain('mid-conversation-system-2026-04-07');

    // 2. Mid-loop text message -> emits role:system + adds beta
    const textBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'Switch to plan B', { injectedMidLoop: true }),
      ] as never,
      'claude-sonnet-4-6',
      def,
      baseOptions
    );
    expect(textBuilt.params.messages).toHaveLength(4);
    expect(textBuilt.params.messages[3]).toEqual({
      role: 'system',
      content: 'Switch to plan B',
    });
    expect(textBuilt.params.messages[3]).not.toHaveProperty('clear_at');
    expect(textBuilt.params.betas).toContain('mid-conversation-system-2026-04-07');

    // 3. Historical attachment-bearing message -> falls back to beside-tool-result, beta NOT added
    const attBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid_att', 'Look at screenshot', {
          injectedMidLoop: true,
          attachments: [sampleImage],
        }),
      ] as never,
      'claude-sonnet-4-6',
      def,
      baseOptions
    );
    expect(attBuilt.params.messages).toHaveLength(3);
    expect(attBuilt.params.messages[2].role).toBe('user');
    const blocks = attBuilt.params.messages[2].content as Array<{ type: string }>;
    expect(blocks.map(b => b.type)).toEqual(['tool_result', 'image', 'text']);
    expect(attBuilt.params.betas).not.toContain('mid-conversation-system-2026-04-07');
  });

  it('synthetic-assistant-bridge inserts one minimal assistant bridge before consecutive mid-loop user messages', async () => {
    const history = [
      userMsg('u0', 'Start'),
      asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
      userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
      userMsg('mid1', 'Steer A', { injectedMidLoop: true }),
      userMsg('mid2', 'Steer B'),
    ];

    const built = await client.buildRequest(
      history as never,
      'claude-sonnet-4-6',
      makeApiDef('anthropic', 'synthetic-assistant-bridge'),
      baseOptions
    );

    expect(built.params.messages.map(m => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
    ]);
    expect(built.params.messages[3].content).toEqual([
      { type: 'text', text: MID_LOOP_BRIDGE_TEXT },
    ]);
    const tailBlocks = built.params.messages[4].content as Array<{ type: string; text?: string }>;
    expect(tailBlocks.map(b => b.text)).toEqual(['Steer A', 'Steer B']);
  });

  it('preserves active tool loop thinking under pruneThinkingKeepTurns:1 for append-to-tool-result and mid-system-message', async () => {
    const history = [
      userMsg('u0', 'Old turn'),
      asstMsg('a0', 'Old answer', {
        modelFamily: 'anthropic',
        fullContent: [
          { type: 'thinking', thinking: 'old thought', signature: 'sig0' },
          { type: 'text', text: 'Old answer' },
        ],
      }),
      userMsg('u1', 'Active turn'),
      asstMsg('a1', '', {
        modelFamily: 'anthropic',
        fullContent: [
          { type: 'thinking', thinking: 'active loop thought', signature: 'sig1' },
          { type: 'tool_use', id: 'call_1', name: 'fs', input: {} },
        ],
      }),
      userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
      userMsg('mid1', 'Mid-loop steer', { injectedMidLoop: true }),
    ];

    for (const mode of ['append-to-tool-result', 'mid-system-message'] as const) {
      const built = await client.buildRequest(
        history as never,
        'claude-sonnet-4-6',
        makeApiDef('anthropic', mode),
        { ...baseOptions, enableReasoning: true, pruneThinkingKeepTurns: 1 }
      );

      // Old turn's thinking was pruned
      const a0Blocks = built.params.messages[1].content as Array<{ type: string }>;
      expect(a0Blocks.some(b => b.type === 'thinking')).toBe(false);

      // Active tool loop's thinking survived!
      const a1Blocks = built.params.messages[3].content as Array<{
        type: string;
        thinking?: string;
      }>;
      expect(
        a1Blocks.some(b => b.type === 'thinking' && b.thinking === 'active loop thought')
      ).toBe(true);
    }
  });

  it('maps checkpointMessageId anchor via messageToWireIdx when earlier [toolResults, midLoopUser] merged', async () => {
    const history = [
      userMsg('u0', 'Initial'),
      asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
      userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
      userMsg('mid1', 'Merged steer', { injectedMidLoop: true }),
      asstMsg('cp_asst', 'Checkpoint summary'),
      userMsg('u2', 'Post-checkpoint question'),
    ];

    const built = await client.buildRequest(
      history as never,
      'claude-sonnet-4-6',
      makeApiDef('anthropic', 'beside-tool-result'),
      { ...baseOptions, checkpointMessageId: 'cp_asst' }
    );

    // Wire indices: 0=u0, 1=a1, 2=merged(tr1+mid1), 3=cp_asst, 4=u2
    expect(built.params.messages).toHaveLength(5);
    // Slot 2 (checkpoint anchor) must land on wire index 2 (merged tr1+mid1), NOT wire index 3 (cp_asst)!
    expect(hasCacheControl(built.params.messages[2])).toBe(true);
    expect(hasCacheControl(built.params.messages[3])).toBe(false);
    // Slot 4 (tail) lands on wire index 4 (u2)
    expect(hasCacheControl(built.params.messages[4])).toBe(true);
  });

  it('places checkpoint anchor before a string-content mid-system-message and shifts tail off nudged merged turn', async () => {
    // 1. Checkpoint right after mid-system-message: walks back to wire index 2 (tr1)
    const cpSysBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Initial'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'First sys steer', { injectedMidLoop: true }),
        userMsg('mid2', 'Second sys steer'),
        asstMsg('cp_asst', 'Checkpoint summary'),
        userMsg('u2', 'Follow-up'),
      ] as never,
      'claude-sonnet-4-6',
      makeApiDef('anthropic', 'mid-system-message'),
      { ...baseOptions, checkpointMessageId: 'cp_asst' }
    );
    // Wire: 0=u0, 1=a1, 2=tr1, 3=coalesced system(mid1+mid2), 4=cp_asst, 5=u2
    expect(cpSysBuilt.params.messages).toHaveLength(6);
    expect(cpSysBuilt.params.messages[3]).toEqual({
      role: 'system',
      content: 'First sys steer\n\nSecond sys steer',
    });
    expect(hasCacheControl(cpSysBuilt.params.messages[2])).toBe(true);
    expect(hasCacheControl(cpSysBuilt.params.messages[4])).toBe(false);
    expect(hasCacheControl(cpSysBuilt.params.messages[5])).toBe(true);

    // 2. nudgeThinking shifts tail breakpoint off merged [tool_result, midLoop] onto a1
    const nudgeBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Initial'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'Steer\n\n<<NUDGE>>', { injectedMidLoop: true }),
      ] as never,
      'claude-sonnet-4-6',
      makeApiDef('anthropic', 'beside-tool-result'),
      { ...baseOptions, nudgeThinking: '<<NUDGE>>' }
    );
    // Wire: 0=u0 (Slot 3 prev real user), 1=a1 (Slot 4 shifted off nudged merged msg), 2=merged(tr1+mid1)
    expect(hasCacheControl(nudgeBuilt.params.messages[0])).toBe(true);
    expect(hasCacheControl(nudgeBuilt.params.messages[1])).toBe(true);
    expect(hasCacheControl(nudgeBuilt.params.messages[2])).toBe(false);
  });
});

describe('BedrockClient mid-loop wire serialization', () => {
  const client = new BedrockClient(deps);

  it('beside-tool-result and not-supported merge toolResult blocks first and merge consecutive user messages', async () => {
    const history = [
      userMsg('u0', 'First'),
      userMsg('u0b', 'Second'),
      asstMsg('a1', '', { toolCalls: parallelToolCalls }),
      userMsg('tr1', '', { toolResults: parallelToolResults }),
      userMsg('mid1', 'Steer', { injectedMidLoop: true, attachments: [sampleImage] }),
    ];

    for (const mode of ['beside-tool-result', 'not-supported'] as const) {
      const built = await client.buildRequest(
        history as Message<BedrockFullContent>[],
        'anthropic.claude-sonnet-4-6-v1:0',
        makeApiDef('bedrock', mode),
        baseOptions
      );

      const msgs = built.params.messages as BedrockMessage[];
      expect(msgs).toHaveLength(3);
      expect(msgs.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
      const keys = (msgs[2].content ?? []).map(b => Object.keys(b)[0]);
      expect(keys).toEqual(['toolResult', 'toolResult', 'image', 'text']);
    }
  });

  it('append-to-tool-result appends framed text + image/doc into last toolResult.content[] and falls back audio to sibling block without mutating stored history', async () => {
    const storedToolBlocks: ContentBlock[] = [
      { toolResult: { toolUseId: 'call_1', content: [{ text: 'out-1' }], status: 'success' } },
      { toolResult: { toolUseId: 'call_2', content: [{ text: 'out-2' }], status: 'success' } },
    ];
    const history = [
      userMsg('u0', 'Start'),
      asstMsg('a1', '', { toolCalls: parallelToolCalls }),
      userMsg('tr1', '', {
        modelFamily: 'bedrock',
        fullContent: storedToolBlocks,
        toolResults: parallelToolResults,
      }),
      userMsg('mid1', 'Check this image & audio', {
        injectedMidLoop: true,
        attachments: [sampleImage, samplePdf, sampleAudio],
      }),
    ];

    const built = await client.buildRequest(
      history as Message<BedrockFullContent>[],
      'anthropic.claude-sonnet-4-6-v1:0',
      makeApiDef('bedrock', 'append-to-tool-result'),
      baseOptions
    );

    const msgs = built.params.messages as BedrockMessage[];
    expect(msgs).toHaveLength(3);
    const wireContent = msgs[2].content!;
    // 2 toolResult blocks + 1 sibling audio fallback block
    expect(wireContent).toHaveLength(3);
    const firstTr = (wireContent[0] as ContentBlock.ToolResultMember).toolResult;
    const secondTr = (wireContent[1] as ContentBlock.ToolResultMember).toolResult;
    expect(firstTr.content).toEqual([{ text: 'out-1' }]);
    expect(secondTr.content?.map(c => Object.keys(c)[0])).toEqual([
      'text',
      'text',
      'image',
      'document',
    ]);
    expect((secondTr.content?.[1] as { text: string }).text).toBe(
      '\n\n<user-message>\nCheck this image & audio\n</user-message>'
    );
    expect(Object.keys(wireContent[2])[0]).toBe('audio');
    // Original stored fullContent untouched
    expect((storedToolBlocks[1] as ContentBlock.ToolResultMember).toolResult.content).toHaveLength(
      1
    );
  });

  it('synthetic-assistant-bridge emits assistant bridge then user turn, merging consecutive mid-loop users', async () => {
    const history = [
      userMsg('u0', 'Start'),
      asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
      userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
      userMsg('mid1', 'One', { injectedMidLoop: true }),
      userMsg('mid2', 'Two'),
    ];

    const built = await client.buildRequest(
      history as Message<BedrockFullContent>[],
      'anthropic.claude-sonnet-4-6-v1:0',
      makeApiDef('bedrock', 'synthetic-assistant-bridge'),
      baseOptions
    );

    const msgs = built.params.messages as BedrockMessage[];
    expect(msgs.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(msgs[3].content).toEqual([{ text: MID_LOOP_BRIDGE_TEXT }]);
    expect(msgs[4].content).toEqual([{ text: 'One' }, { text: 'Two' }]);
  });

  it('preserves active tool loop reasoning under pruneThinkingKeepTurns:1 for append-to-tool-result', async () => {
    const history = [
      userMsg('u0', 'Old'),
      asstMsg('a0', 'Old reply', {
        modelFamily: 'bedrock',
        fullContent: [
          { reasoningContent: { reasoningText: { text: 'old thought' } } },
          { text: 'Old reply' },
        ],
      }),
      userMsg('u1', 'Active'),
      asstMsg('a1', '', {
        modelFamily: 'bedrock',
        fullContent: [
          { reasoningContent: { reasoningText: { text: 'active thought' } } },
          { toolUse: { toolUseId: 'call_1', name: 'fs', input: {} } },
        ],
      }),
      userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
      userMsg('mid1', 'Steer', { injectedMidLoop: true }),
    ];

    const built = await client.buildRequest(
      history as Message<BedrockFullContent>[],
      'anthropic.claude-sonnet-4-6-v1:0',
      makeApiDef('bedrock', 'append-to-tool-result'),
      { ...baseOptions, enableReasoning: true, pruneThinkingKeepTurns: 1 }
    );

    const msgs = built.params.messages as BedrockMessage[];
    expect(msgs[1].content?.some(b => 'reasoningContent' in b)).toBe(false);
    expect(msgs[3].content?.some(b => 'reasoningContent' in b)).toBe(true);
  });
});

describe('GoogleClient mid-loop wire serialization', () => {
  const client = new GoogleClient(deps);

  it('beside-tool-result and not-supported merge functionResponse parts first and merge consecutive user turns', async () => {
    const history = [
      userMsg('u0', 'Hi'),
      userMsg('u0b', 'Again'),
      asstMsg('a1', '', { toolCalls: parallelToolCalls }),
      userMsg('tr1', '', { toolResults: parallelToolResults }),
      userMsg('mid1', 'Steer', { injectedMidLoop: true, attachments: [sampleImage] }),
    ];

    for (const mode of ['beside-tool-result', 'not-supported'] as const) {
      const built = await client.buildRequest(
        history as Message<GoogleFullContent>[],
        'gemini-3.5-flash-lite',
        makeApiDef('google', mode),
        baseOptions
      );

      const contents = built.params.contents as Content[];
      expect(contents).toHaveLength(3);
      expect(contents.map(c => c.role)).toEqual(['user', 'model', 'user']);
      const parts = contents[2].parts!;
      expect(parts.map(p => Object.keys(p)[0])).toEqual([
        'functionResponse',
        'functionResponse',
        'inlineData',
        'text',
      ]);
      expect(parts[3].text).toBe('Steer');
    }
  });

  it('append-to-tool-result merges framed text into last functionResponse.response (content, output/result, and structured user_message) and preserves attachments as inlineData', async () => {
    // 1. Standard GremlinOFA response `{ content: string }` + historical attachment fallback
    const builtStandard = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: parallelToolCalls }),
        userMsg('tr1', '', { toolResults: parallelToolResults }),
        userMsg('mid1', 'Focus on errors', {
          injectedMidLoop: true,
          attachments: [sampleImage],
        }),
      ] as Message<GoogleFullContent>[],
      'gemini-3.5-flash-lite',
      makeApiDef('google', 'append-to-tool-result'),
      baseOptions
    );

    const stdParts = builtStandard.params.contents[2].parts!;
    expect(stdParts).toHaveLength(3);
    expect(stdParts[0].functionResponse?.response).toEqual({ content: 'result-1' });
    expect(stdParts[1].functionResponse?.response).toEqual({
      content: 'result-2\n\n<user-message>\nFocus on errors\n</user-message>',
    });
    expect(stdParts[2].inlineData).toEqual({ mimeType: 'image/png', data: 'iVBORw==' });

    // 2. Structured response object (no string content/output/result) -> adds `user_message` cleanly without mutating stored object
    const storedFrParts: Part[] = [
      {
        functionResponse: {
          id: 'call_1',
          name: 'search',
          response: { status: 200, hits: [1, 2] },
        },
      },
    ];
    const builtStructured = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { modelFamily: 'google', fullContent: storedFrParts }),
        userMsg('mid1', 'Filter by date', { injectedMidLoop: true }),
      ] as Message<GoogleFullContent>[],
      'gemini-3.5-flash-lite',
      makeApiDef('google', 'append-to-tool-result'),
      baseOptions
    );

    expect(builtStructured.params.contents[2].parts?.[0].functionResponse?.response).toEqual({
      status: 200,
      hits: [1, 2],
      user_message: 'Filter by date',
    });
    // Stored fullContent untouched
    expect(storedFrParts[0].functionResponse?.response).toEqual({ status: 200, hits: [1, 2] });

    // 3. String `output` or `result` field preserves sibling fields and appends framed text
    for (const key of ['output', 'result'] as const) {
      const builtKey = await client.buildRequest(
        [
          userMsg('u0', 'Start'),
          asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
          userMsg('tr1', '', {
            modelFamily: 'google',
            fullContent: [
              {
                functionResponse: {
                  id: 'call_1',
                  name: 'tool',
                  response: { [key]: 'raw-val', meta: true },
                },
              },
            ],
          }),
          userMsg('mid1', 'Extra hint', { injectedMidLoop: true }),
        ] as Message<GoogleFullContent>[],
        'gemini-3.5-flash-lite',
        makeApiDef('google', 'append-to-tool-result'),
        baseOptions
      );
      expect(builtKey.params.contents[2].parts?.[0].functionResponse?.response).toEqual({
        [key]: 'raw-val\n\n<user-message>\nExtra hint\n</user-message>',
        meta: true,
      });
    }
  });

  it('synthetic-assistant-bridge emits model bridge then user turn, merging consecutive mid-loop users', async () => {
    const built = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'First steer', { injectedMidLoop: true }),
        userMsg('mid2', 'Second steer'),
      ] as Message<GoogleFullContent>[],
      'gemini-3.5-flash-lite',
      makeApiDef('google', 'synthetic-assistant-bridge'),
      baseOptions
    );

    expect(built.params.contents.map(c => c.role)).toEqual([
      'user',
      'model',
      'user',
      'model',
      'user',
    ]);
    expect(built.params.contents[3].parts).toEqual([{ text: MID_LOOP_BRIDGE_TEXT }]);
    expect(built.params.contents[4].parts).toEqual([
      { text: 'First steer' },
      { text: 'Second steer' },
    ]);
  });

  it('preserves active tool loop thoughts under pruneThinkingKeepTurns:1 for append-to-tool-result', async () => {
    const history = [
      userMsg('u0', 'Old'),
      asstMsg('a0', 'Old answer', {
        modelFamily: 'google',
        fullContent: [
          { thought: true, text: 'old thought', thoughtSignature: 'sig0' },
          { text: 'Old answer' },
        ],
      }),
      userMsg('u1', 'Active'),
      asstMsg('a1', '', {
        modelFamily: 'google',
        fullContent: [
          { thought: true, text: 'active thought', thoughtSignature: 'sig1' },
          { functionCall: { id: 'call_1', name: 'fs', args: {} } },
        ],
      }),
      userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
      userMsg('mid1', 'Steer', { injectedMidLoop: true }),
    ];

    const built = await client.buildRequest(
      history as Message<GoogleFullContent>[],
      'gemini-3.5-flash-lite',
      makeApiDef('google', 'append-to-tool-result'),
      { ...baseOptions, enableReasoning: true, pruneThinkingKeepTurns: 1 }
    );

    expect(built.params.contents[1].parts?.some(p => p.thought)).toBe(false);
    expect(
      built.params.contents[3].parts?.some(p => p.thought && p.text === 'active thought')
    ).toBe(true);
  });
});

describe('ResponsesClient & ChatgptSubscriptionClient mid-loop wire serialization', () => {
  const client = new ResponsesClient(deps);
  const subClient = new ChatgptSubscriptionClient(deps);

  const hasBreakpoint = (item: unknown): boolean => {
    if (!item || typeof item !== 'object') return false;
    const rec = item as { content?: unknown; output?: unknown };
    const parts = Array.isArray(rec.content)
      ? rec.content
      : Array.isArray(rec.output)
        ? rec.output
        : [];
    return parts.some(
      p =>
        typeof p === 'object' &&
        p !== null &&
        (p as { prompt_cache_breakpoint?: unknown }).prompt_cache_breakpoint !== undefined
    );
  };

  it('beside-tool-result emits function_call_output items followed immediately by user message', async () => {
    const built = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: parallelToolCalls }),
        userMsg('tr1', '', { toolResults: parallelToolResults }),
        userMsg('mid1', 'Steer', { injectedMidLoop: true, attachments: [sampleImage] }),
      ] as never,
      'gpt-5.6',
      makeApiDef('responses_api', 'beside-tool-result'),
      baseOptions
    );

    const input = built.params.input as unknown as Array<Record<string, unknown>>;
    // 0: u0, 1: fc1, 2: fc2, 3: fco1, 4: fco2, 5: mid1 user
    expect(input[3].type).toBe('function_call_output');
    expect(input[4].type).toBe('function_call_output');
    expect(input[5]).toMatchObject({
      role: 'user',
      content: [
        { type: 'input_image', image_url: 'data:image/png;base64,iVBORw==' },
        { type: 'input_text', text: 'Steer' },
      ],
    });
  });

  it('append-to-tool-result appends framed string for text-only, converts to array for image/file attachments, and keeps audio in fallback user item without mutating stored fullContent', async () => {
    // 1. Text-only fast path stays a string
    const textBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: parallelToolCalls }),
        userMsg('tr1', '', { toolResults: parallelToolResults }),
        userMsg('mid1', 'Keep going', { injectedMidLoop: true }),
      ] as never,
      'gpt-5.6',
      makeApiDef('responses_api', 'append-to-tool-result'),
      baseOptions
    );
    const textInput = textBuilt.params.input as unknown as Array<Record<string, unknown>>;
    expect(textInput).toHaveLength(5);
    expect(textInput[3].output).toBe('result-1');
    expect(textInput[4].output).toBe('result-2\n\n<user-message>\nKeep going\n</user-message>');

    // 2. Attachments + injectedFiles converts string output to array (and audio falls back to user item)
    const storedFco = {
      type: 'function_call_output',
      call_id: 'call_1',
      output: 'raw-out',
    } as OpenAI.Responses.ResponseInputItem;
    const attBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { modelFamily: 'responses_api', fullContent: [storedFco] }),
        userMsg('mid1', 'Inspect this', {
          injectedMidLoop: true,
          attachments: [sampleImage, samplePdf, sampleAudio],
          injectionMode: 'separate-block',
          injectedFiles: [{ path: '/a.ts', content: 'x' }],
        }),
      ] as never,
      'gpt-5.6',
      makeApiDef('responses_api', 'append-to-tool-result'),
      baseOptions
    );
    const attInput = attBuilt.params.input as unknown as Array<Record<string, unknown>>;
    expect(attInput).toHaveLength(4);
    expect(attInput[2].output).toEqual([
      { type: 'input_text', text: 'raw-out' },
      { type: 'input_text', text: '=== /a.ts ===\nx' },
      { type: 'input_text', text: '\n\n<user-message>\nInspect this\n</user-message>' },
      { type: 'input_image', image_url: 'data:image/png;base64,iVBORw==' },
      {
        type: 'input_file',
        filename: 'spec.pdf',
        file_data: 'data:application/pdf;base64,JVBERi0=',
      },
    ]);
    expect(attInput[3]).toMatchObject({
      role: 'user',
      content: [{ type: 'input_audio' }],
    });
    // Stored fullContent untouched
    expect((storedFco as { output: unknown }).output).toBe('raw-out');
  });

  it('mid-system-message emits role:developer for text and falls back to role:user for attachments', async () => {
    const def = makeApiDef('responses_api', 'mid-system-message');

    const textBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'Change direction', { injectedMidLoop: true }),
      ] as never,
      'gpt-5.6',
      def,
      baseOptions
    );
    const textInput = textBuilt.params.input as unknown as Array<Record<string, unknown>>;
    expect(textInput[3]).toEqual({ role: 'developer', content: 'Change direction' });

    const attBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid_att', 'See image', { injectedMidLoop: true, attachments: [sampleImage] }),
      ] as never,
      'gpt-5.6',
      def,
      baseOptions
    );
    const attInput = attBuilt.params.input as unknown as Array<Record<string, unknown>>;
    expect(attInput[3].role).toBe('user');
  });

  it('synthetic-assistant-bridge emits one assistant bridge before consecutive mid-loop user messages', async () => {
    const built = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'First', { injectedMidLoop: true }),
        userMsg('mid2', 'Second'),
      ] as never,
      'gpt-5.6',
      makeApiDef('responses_api', 'synthetic-assistant-bridge'),
      baseOptions
    );
    const input = built.params.input as unknown as Array<Record<string, unknown>>;
    expect(input[2].type).toBe('function_call_output');
    expect(input[3]).toEqual({ role: 'assistant', content: MID_LOOP_BRIDGE_TEXT });
    expect(input[4].role).toBe('user');
    expect(input[5].role).toBe('user');
  });

  it('preserves active tool loop reasoning under pruneThinkingKeepTurns:1 for append-to-tool-result and mid-system-message', async () => {
    const history = [
      userMsg('u0', 'Old'),
      asstMsg('a0', 'Old answer', {
        modelFamily: 'responses_api',
        fullContent: [
          { type: 'reasoning', id: 'rs_0', summary: [{ type: 'summary_text', text: 'old' }] },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Old' }] },
        ],
      }),
      userMsg('u1', 'Active'),
      asstMsg('a1', '', {
        modelFamily: 'responses_api',
        fullContent: [
          { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'active' }] },
          { type: 'function_call', call_id: 'call_1', name: 'fs', arguments: '{}' },
        ],
      }),
      userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
      userMsg('mid1', 'Steer', { injectedMidLoop: true }),
    ];

    for (const mode of ['append-to-tool-result', 'mid-system-message'] as const) {
      const built = await client.buildRequest(
        history as never,
        'gpt-5.6',
        makeApiDef('responses_api', mode),
        { ...baseOptions, enableReasoning: true, pruneThinkingKeepTurns: 1 }
      );
      const input = built.params.input as Array<{ type?: string; id?: string }>;
      expect(input.some(it => it.id === 'rs_0')).toBe(false);
      expect(input.some(it => it.id === 'rs_1')).toBe(true);
    }
  });

  it('places GPT explicit cache breakpoints accurately across append-to-tool-result, mid-system-message, and nudgeThinking', async () => {
    // 1. append-to-tool-result with nudgeThinking on last mid-loop user:
    //    nudge mutates the folded function_call_output, so tail breakpoint must shift BEFORE it!
    const nudgeAppendBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Initial'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'Steer\n\n<<NUDGE>>', { injectedMidLoop: true }),
      ] as never,
      'gpt-5.6',
      makeApiDef('responses_api', 'append-to-tool-result'),
      { ...baseOptions, useGptPromptCacheBreakpoints: true, nudgeThinking: '<<NUDGE>>' }
    );
    const nudgeInput = nudgeAppendBuilt.params.input as unknown as Array<Record<string, unknown>>;
    // 0: u0 (Slot 4 shifted off mutated fco onto u0 since a1 is function_call!), 1: fc, 2: fco(mutated)
    expect(hasBreakpoint(nudgeInput[0])).toBe(true);
    expect(hasBreakpoint(nudgeInput[2])).toBe(false);

    // 2. mid-system-message tail breakpoint lands cleanly on developer item, and checkpoint anchor works after mid-system-message
    const midSysBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Initial'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'Dev steer', { injectedMidLoop: true }),
        asstMsg('cp_asst', 'Checkpoint reply'),
        userMsg('u2', 'Follow-up'),
      ] as never,
      'gpt-5.6',
      makeApiDef('responses_api', 'mid-system-message'),
      { ...baseOptions, checkpointMessageId: 'cp_asst', useGptPromptCacheBreakpoints: true }
    );
    const midSysInput = midSysBuilt.params.input as unknown as Array<Record<string, unknown>>;
    // 0: u0, 1: fc, 2: fco, 3: developer (Slot 2 checkpoint anchor!), 4: cp_asst, 5: u2 (Slot 4 tail)
    expect(midSysInput[3].role).toBe('developer');
    expect(hasBreakpoint(midSysInput[3])).toBe(true);
    expect(hasBreakpoint(midSysInput[4])).toBe(false);
    expect(hasBreakpoint(midSysInput[5])).toBe(true);

    // 3. synthetic-assistant-bridge checkpoint anchor lands on mid1 user item (accounting for inserted bridge item)
    const bridgeCpBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Initial'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'Bridged steer', { injectedMidLoop: true }),
        asstMsg('cp_asst', 'Checkpoint reply'),
        userMsg('u2', 'Follow-up'),
      ] as never,
      'gpt-5.6',
      makeApiDef('responses_api', 'synthetic-assistant-bridge'),
      { ...baseOptions, checkpointMessageId: 'cp_asst', useGptPromptCacheBreakpoints: true }
    );
    const bridgeInput = bridgeCpBuilt.params.input as unknown as Array<Record<string, unknown>>;
    // 0: u0, 1: fc, 2: fco, 3: bridge assistant, 4: mid1 user (Slot 2 anchor!), 5: cp_asst, 6: u2 (Slot 4 tail)
    expect(bridgeInput[3]).toEqual({ role: 'assistant', content: MID_LOOP_BRIDGE_TEXT });
    expect(bridgeInput[4].role).toBe('user');
    expect(hasBreakpoint(bridgeInput[4])).toBe(true);
    expect(hasBreakpoint(bridgeInput[5])).toBe(false);
    expect(hasBreakpoint(bridgeInput[6])).toBe(true);
  });

  it('ChatgptSubscriptionClient inherits mid-loop modes cleanly (preserves mid-conversation developer while lifting leading system to instructions, strips ids, and clamps synthetic-assistant-bridge)', async () => {
    // 1. mid-system-message: leading system -> instructions, mid-conversation developer stays in input[]
    const subMidSys = await subClient.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', {
          modelFamily: 'chatgpt-subscription',
          fullContent: [
            {
              id: 'fco_server_id',
              type: 'function_call_output',
              call_id: 'call_1',
              output: 'tool-out',
            },
          ],
        }),
        userMsg('mid1', 'Sub steer', { injectedMidLoop: true }),
      ] as never,
      'gpt-5.6',
      makeApiDef('chatgpt-subscription', 'mid-system-message'),
      { ...baseOptions, systemPrompt: 'Top instructions' }
    );
    expect(subMidSys.params.instructions).toBe('Top instructions');
    const subInput = subMidSys.params.input as unknown as Array<Record<string, unknown>>;
    expect(subInput[2]).toEqual({
      type: 'function_call_output',
      call_id: 'call_1',
      output: 'tool-out',
    });
    expect(subInput[2]).not.toHaveProperty('id');
    expect(subInput[3]).toEqual({ role: 'developer', content: 'Sub steer' });

    // 2. append-to-tool-result works and strips server-minted id
    const subAppend = await subClient.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', {
          modelFamily: 'chatgpt-subscription',
          fullContent: [
            {
              id: 'fco_server_id',
              type: 'function_call_output',
              call_id: 'call_1',
              output: 'tool-out',
            },
          ],
        }),
        userMsg('mid1', 'Append sub steer', { injectedMidLoop: true }),
      ] as never,
      'gpt-5.6',
      makeApiDef('chatgpt-subscription', 'append-to-tool-result'),
      baseOptions
    );
    const subAppendInput = subAppend.params.input as unknown as Array<Record<string, unknown>>;
    expect(subAppendInput).toHaveLength(3);
    expect(subAppendInput[2]).toEqual({
      type: 'function_call_output',
      call_id: 'call_1',
      output: 'tool-out\n\n<user-message>\nAppend sub steer\n</user-message>',
    });

    // 3. Unsupported synthetic-assistant-bridge on chatgpt-subscription clamps to not-supported -> beside-tool-result
    const subClamped = await subClient.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'Clamped steer', { injectedMidLoop: true }),
      ] as never,
      'gpt-5.6',
      makeApiDef('chatgpt-subscription', 'synthetic-assistant-bridge'),
      baseOptions
    );
    const clampedInput = subClamped.params.input as unknown as Array<Record<string, unknown>>;
    expect(clampedInput).toHaveLength(4);
    expect(clampedInput[2].type).toBe('function_call_output');
    expect(clampedInput[3].role).toBe('user');
  });
});

describe('OpenAIClient mid-loop wire serialization', () => {
  const client = new OpenAIClient(deps);

  const hasBp = (msg: OpenAI.ChatCompletionMessageParam): boolean =>
    'content' in msg &&
    Array.isArray(msg.content) &&
    msg.content.some(
      p =>
        typeof p === 'object' &&
        p !== null &&
        'prompt_cache_breakpoint' in p &&
        Boolean((p as { prompt_cache_breakpoint?: unknown }).prompt_cache_breakpoint)
    );

  it('beside-tool-result emits role:tool messages followed by role:user message', async () => {
    const built = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: parallelToolCalls }),
        userMsg('tr1', '', { toolResults: parallelToolResults }),
        userMsg('mid1', 'Steer', { injectedMidLoop: true }),
      ],
      'gpt-5.6',
      makeApiDef('chatgpt', 'beside-tool-result'),
      baseOptions
    );

    expect(built.params.messages.map(m => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
    ]);
    expect(built.params.messages[4]).toEqual({ role: 'user', content: 'Steer' });
  });

  it('append-to-tool-result appends framed text to last role:tool string content and emits historical attachments in a following user message', async () => {
    const built = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: parallelToolCalls }),
        userMsg('tr1', '', { toolResults: parallelToolResults }),
        userMsg('mid1', 'Also check image', {
          injectedMidLoop: true,
          attachments: [sampleImage],
        }),
      ],
      'gpt-5.6',
      makeApiDef('chatgpt', 'append-to-tool-result'),
      baseOptions
    );

    expect(built.params.messages.map(m => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
    ]);
    expect(built.params.messages[2].content).toBe('result-1');
    expect(built.params.messages[3].content).toBe(
      'result-2\n\n<user-message>\nAlso check image\n</user-message>'
    );
    expect(built.params.messages[4]).toEqual({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw==' } }],
    });
  });

  it('mid-system-message uses systemPromptRole(modelId) and falls back attachment-bearing messages to role:user', async () => {
    const def = makeApiDef('chatgpt', 'mid-system-message');

    // Default OpenAIClient uses 'system'
    const sysBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'Steer via system', { injectedMidLoop: true }),
      ],
      'gpt-5.6',
      def,
      baseOptions
    );
    expect(sysBuilt.params.messages[3]).toEqual({
      role: 'system',
      content: 'Steer via system',
    });

    // Subclass overriding systemPromptRole -> 'developer'
    class DeveloperRoleOpenAIClient extends OpenAIClient {
      protected override systemPromptRole(): 'developer' | 'system' {
        return 'developer';
      }
    }
    const devClient = new DeveloperRoleOpenAIClient(deps);
    const devBuilt = await devClient.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'Steer via developer', { injectedMidLoop: true }),
      ],
      'gpt-5.6',
      def,
      baseOptions
    );
    expect(devBuilt.params.messages[3]).toEqual({
      role: 'developer',
      content: 'Steer via developer',
    });

    // Attachment fallback -> role:'user'
    const attBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid_att', 'Look', { injectedMidLoop: true, attachments: [sampleImage] }),
      ],
      'gpt-5.6',
      def,
      baseOptions
    );
    expect(attBuilt.params.messages[3].role).toBe('user');
  });

  it('synthetic-assistant-bridge emits one assistant bridge before consecutive mid-loop user messages', async () => {
    const built = await client.buildRequest(
      [
        userMsg('u0', 'Start'),
        asstMsg('a1', '', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'Steer A', { injectedMidLoop: true }),
        userMsg('mid2', 'Steer B'),
      ],
      'gpt-5.6',
      makeApiDef('chatgpt', 'synthetic-assistant-bridge'),
      baseOptions
    );

    expect(built.params.messages.map(m => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
      'user',
    ]);
    expect(built.params.messages[3]).toEqual({
      role: 'assistant',
      content: MID_LOOP_BRIDGE_TEXT,
    });
  });

  it('preserves active tool loop reasoning under pruneThinkingKeepTurns:1 for append-to-tool-result and mid-system-message', async () => {
    const history = [
      userMsg('u0', 'Old'),
      asstMsg('a0', 'Old answer', {
        modelFamily: 'chatgpt',
        fullContent: {
          role: 'assistant',
          content: 'Old answer',
          reasoning_content: 'old thought',
        },
      }),
      userMsg('u1', 'Active'),
      asstMsg('a1', '', {
        modelFamily: 'chatgpt',
        fullContent: {
          role: 'assistant',
          content: null,
          reasoning_content: 'active thought',
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'fs', arguments: '{}' } },
          ],
        },
      }),
      userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
      userMsg('mid1', 'Steer', { injectedMidLoop: true }),
    ];

    for (const mode of ['append-to-tool-result', 'mid-system-message'] as const) {
      const built = await client.buildRequest(history, 'gpt-5.6', makeApiDef('chatgpt', mode), {
        ...baseOptions,
        enableReasoning: true,
        pruneThinkingKeepTurns: 1,
      });
      expect(built.params.messages[1]).not.toHaveProperty('reasoning_content');
      expect((built.params.messages[3] as { reasoning_content?: string }).reasoning_content).toBe(
        'active thought'
      );
    }
  });

  it('places GPT cache breakpoints accurately across append-to-tool-result with nudgeThinking and checkpoint anchors', async () => {
    // 1. append-to-tool-result + nudgeThinking shifts tail breakpoint off mutated role:tool message
    const nudgeBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Initial'),
        asstMsg('a1', 'Running tool', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'Steer\n\n<<NUDGE>>', { injectedMidLoop: true }),
      ],
      'gpt-5.6',
      makeApiDef('chatgpt', 'append-to-tool-result'),
      { ...baseOptions, useGptPromptCacheBreakpoints: true, nudgeThinking: '<<NUDGE>>' }
    );
    // 0: u0, 1: a1 (Slot 4 shifted off mutated tool msg!), 2: tool(mutated)
    expect(hasBp(nudgeBuilt.params.messages[1])).toBe(true);
    expect(hasBp(nudgeBuilt.params.messages[2])).toBe(false);

    // 2. checkpoint anchor right after append-to-tool-result lands on the merged role:tool message
    const cpBuilt = await client.buildRequest(
      [
        userMsg('u0', 'Initial'),
        asstMsg('a1', 'Running tool', { toolCalls: [parallelToolCalls[0]] }),
        userMsg('tr1', '', { toolResults: [parallelToolResults[0]] }),
        userMsg('mid1', 'Merged steer', { injectedMidLoop: true }),
        asstMsg('cp_asst', 'Checkpoint reply'),
        userMsg('u2', 'Follow-up'),
      ],
      'gpt-5.6',
      makeApiDef('chatgpt', 'append-to-tool-result'),
      { ...baseOptions, checkpointMessageId: 'cp_asst', useGptPromptCacheBreakpoints: true }
    );
    // 0: u0, 1: a1, 2: tool(merged -> Slot 2 anchor!), 3: cp_asst, 4: u2 (Slot 4 tail)
    expect(hasBp(cpBuilt.params.messages[2])).toBe(true);
    expect(hasBp(cpBuilt.params.messages[3])).toBe(false);
    expect(hasBp(cpBuilt.params.messages[4])).toBe(true);
  });
});
