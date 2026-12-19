import { describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicBedrock } from '@anthropic-ai/bedrock-sdk';
import type { APIDefinition, Message, MessageAttachment } from '../../../protocol/types';
import {
  AnthropicClient,
  applyCacheBreakpoints,
  buildAnthropicAttachmentBlock,
  buildAnthropicBetas,
  buildAnthropicClientOptions,
  buildBedrockClientOptions,
  describeAnthropicFallback,
  findLastAssistantMessageIdx,
  findPreviousUserMessageIdx,
  joinTextBlocks,
  mapAnthropicCacheDiagnostics,
  parseBedrockEndpoint,
  placeCacheControlOnMessage,
  validateAnthropicResponse,
} from '../anthropicClient';
import { stubApiDeps } from './testStubs';

describe('applyCacheBreakpoints', () => {
  it('should skip empty text blocks when placing breakpoints', () => {
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Real content' },
          { type: 'text', text: '' },
        ],
      },
    ];
    applyCacheBreakpoints(messages);

    const content = messages[0].content as Anthropic.Beta.BetaContentBlockParam[];
    // Breakpoint should be on the non-empty text block, not the empty one
    expect(content[0]).toHaveProperty('cache_control');
    expect(content[1]).not.toHaveProperty('cache_control');
  });

  it('should skip whitespace-only text blocks', () => {
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Hello' },
          { type: 'text', text: '   ' },
        ],
      },
    ];
    applyCacheBreakpoints(messages);

    const content = messages[0].content as Anthropic.Beta.BetaContentBlockParam[];
    expect(content[0]).toHaveProperty('cache_control');
    expect(content[1]).not.toHaveProperty('cache_control');
  });

  it('should skip message when all blocks are empty or thinking', () => {
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Cacheable' }],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking' as 'text', text: '' },
          { type: 'text', text: '' },
        ],
      },
    ];
    applyCacheBreakpoints(messages);

    // Second message skipped, first message gets breakpoint
    const first = messages[0].content as Anthropic.Beta.BetaContentBlockParam[];
    const second = messages[1].content as Anthropic.Beta.BetaContentBlockParam[];
    expect(first[0]).toHaveProperty('cache_control');
    expect(second[0]).not.toHaveProperty('cache_control');
    expect(second[1]).not.toHaveProperty('cache_control');
  });

  it('should place breakpoint on tool_use block after empty text', () => {
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_1', name: 'test', input: {} },
          { type: 'text', text: '' },
        ],
      },
    ];
    applyCacheBreakpoints(messages);

    const content = messages[0].content as Anthropic.Beta.BetaContentBlockParam[];
    expect(content[0]).toHaveProperty('cache_control');
    expect(content[1]).not.toHaveProperty('cache_control');
  });
});

describe('placeCacheControlOnMessage', () => {
  it('places cache_control on last eligible block', () => {
    const msg: Anthropic.Beta.BetaMessageParam = {
      role: 'user',
      content: [
        { type: 'text', text: 'First' },
        { type: 'text', text: 'Second' },
      ],
    };
    expect(placeCacheControlOnMessage(msg)).toBe(true);
    const content = msg.content as Anthropic.Beta.BetaContentBlockParam[];
    expect(content[1]).toHaveProperty('cache_control');
    expect(content[0]).not.toHaveProperty('cache_control');
  });

  it('returns false for string content', () => {
    const msg: Anthropic.Beta.BetaMessageParam = {
      role: 'user',
      content: 'plain string',
    };
    expect(placeCacheControlOnMessage(msg)).toBe(false);
  });

  it('skips messages that already have cache_control', () => {
    const msg: Anthropic.Beta.BetaMessageParam = {
      role: 'user',
      content: [{ type: 'text', text: 'Hello', cache_control: { type: 'ephemeral' } }],
    };
    expect(placeCacheControlOnMessage(msg)).toBe(false);
  });

  it('skips thinking and empty text blocks', () => {
    const msg: Anthropic.Beta.BetaMessageParam = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Real' },
        { type: 'thinking' as 'text', text: 'thought' },
        { type: 'text', text: '' },
      ],
    };
    expect(placeCacheControlOnMessage(msg)).toBe(true);
    const content = msg.content as Anthropic.Beta.BetaContentBlockParam[];
    expect(content[0]).toHaveProperty('cache_control');
  });

  it('returns false when no eligible block exists', () => {
    const msg: Anthropic.Beta.BetaMessageParam = {
      role: 'assistant',
      content: [
        { type: 'thinking' as 'text', text: 'thought' },
        { type: 'text', text: '  ' },
      ],
    };
    expect(placeCacheControlOnMessage(msg)).toBe(false);
  });

  it('omits ttl when called with default (5m)', () => {
    const msg: Anthropic.Beta.BetaMessageParam = {
      role: 'user',
      content: [{ type: 'text', text: 'Hello' }],
    };
    placeCacheControlOnMessage(msg);
    const block = (msg.content as Anthropic.Beta.BetaContentBlockParam[])[0] as {
      cache_control: { type: string; ttl?: string };
    };
    expect(block.cache_control).toEqual({ type: 'ephemeral' });
  });

  it("emits ttl: '1h' when called with '1h'", () => {
    const msg: Anthropic.Beta.BetaMessageParam = {
      role: 'user',
      content: [{ type: 'text', text: 'Hello' }],
    };
    placeCacheControlOnMessage(msg, '1h');
    const block = (msg.content as Anthropic.Beta.BetaContentBlockParam[])[0] as {
      cache_control: { type: string; ttl?: string };
    };
    expect(block.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  it("omits ttl when called with '5m' (default behavior, smaller payload)", () => {
    const msg: Anthropic.Beta.BetaMessageParam = {
      role: 'user',
      content: [{ type: 'text', text: 'Hello' }],
    };
    placeCacheControlOnMessage(msg, '5m');
    const block = (msg.content as Anthropic.Beta.BetaContentBlockParam[])[0] as {
      cache_control: { type: string; ttl?: string };
    };
    expect(block.cache_control).toEqual({ type: 'ephemeral' });
  });
});

describe('applyCacheBreakpoints with startIdx', () => {
  it('restricts breakpoints to messages at/after startIdx', () => {
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      { role: 'user', content: [{ type: 'text', text: 'msg-0' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'msg-1' }] },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result' as 'text',
            text: 'anchored',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'msg-3' }] },
      { role: 'user', content: [{ type: 'text', text: 'msg-4' }] },
    ];
    // startIdx=3 means only msg[3] and msg[4] are eligible
    applyCacheBreakpoints(messages, 3);

    const msg0 = messages[0].content as Anthropic.Beta.BetaContentBlockParam[];
    const msg1 = messages[1].content as Anthropic.Beta.BetaContentBlockParam[];
    const msg3 = messages[3].content as Anthropic.Beta.BetaContentBlockParam[];
    const msg4 = messages[4].content as Anthropic.Beta.BetaContentBlockParam[];

    // Messages before startIdx untouched
    expect(msg0[0]).not.toHaveProperty('cache_control');
    expect(msg1[0]).not.toHaveProperty('cache_control');

    // Only the last eligible message gets the breakpoint
    expect(msg4[0]).toHaveProperty('cache_control');
    expect(msg3[0]).not.toHaveProperty('cache_control');
  });

  it('places 0 breakpoints when startIdx is past all messages', () => {
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      { role: 'user', content: [{ type: 'text', text: 'msg-0' }] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'anchored', cache_control: { type: 'ephemeral' } }],
      },
    ];
    // startIdx past end — no sliding breakpoints placed
    applyCacheBreakpoints(messages, 2);

    const msg0 = messages[0].content as Anthropic.Beta.BetaContentBlockParam[];
    expect(msg0[0]).not.toHaveProperty('cache_control');
    // Anchor's pre-existing cache_control remains
    const msg1 = messages[1].content as Anthropic.Beta.BetaContentBlockParam[];
    expect(msg1[0]).toHaveProperty('cache_control');
  });

  it("propagates ttl: '1h' to the breakpoint it places", () => {
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      { role: 'user', content: [{ type: 'text', text: 'msg-0' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'msg-1' }] },
    ];
    applyCacheBreakpoints(messages, 0, '1h');
    const last = messages[1].content as Anthropic.Beta.BetaContentBlockParam[];
    expect((last[0] as { cache_control: { ttl?: string } }).cache_control).toEqual({
      type: 'ephemeral',
      ttl: '1h',
    });
  });
});

describe('buildAnthropicBetas', () => {
  it('always includes interleaved-thinking', () => {
    const betas = buildAnthropicBetas({});
    expect(betas).toContain('interleaved-thinking-2025-05-14');
  });

  it('includes web-fetch beta when web search is enabled', () => {
    const betas = buildAnthropicBetas({ webSearchEnabled: true });
    expect(betas).toContain('web-fetch-2025-09-10');
  });

  it('does not include web-fetch beta when web search is disabled', () => {
    const betas = buildAnthropicBetas({ webSearchEnabled: false });
    expect(betas).not.toContain('web-fetch-2025-09-10');
  });

  it('includes context-management beta when memory tool is enabled', () => {
    const betas = buildAnthropicBetas({ enabledTools: ['memory'] });
    expect(betas).toContain('context-management-2025-06-27');
  });

  it('includes context-management beta when thinkingKeepTurns is set', () => {
    const betas = buildAnthropicBetas({ thinkingKeepTurns: 2 });
    expect(betas).toContain('context-management-2025-06-27');
  });

  it('never sends the retired context-1m beta (1M is the default window)', () => {
    const betas = buildAnthropicBetas({
      webSearchEnabled: true,
      enabledTools: ['memory'],
      thinkingKeepTurns: 3,
    });
    expect(betas).not.toContain('context-1m-2025-08-07');
  });

  it('includes all betas when all options are enabled', () => {
    const betas = buildAnthropicBetas({
      webSearchEnabled: true,
      enabledTools: ['memory'],
      thinkingKeepTurns: 3,
    });
    expect(betas).toContain('interleaved-thinking-2025-05-14');
    expect(betas).toContain('web-fetch-2025-09-10');
    expect(betas).toContain('context-management-2025-06-27');
    expect(betas).toHaveLength(3);
  });
  it('includes mid-conversation-system beta only when hasMidConversationSystem is true', () => {
    const withoutFlag = buildAnthropicBetas({});
    expect(withoutFlag).not.toContain('mid-conversation-system-2026-04-07');

    const withFalse = buildAnthropicBetas({ hasMidConversationSystem: false });
    expect(withFalse).not.toContain('mid-conversation-system-2026-04-07');

    const withTrue = buildAnthropicBetas({ hasMidConversationSystem: true });
    expect(withTrue).toContain('mid-conversation-system-2026-04-07');
  });
});

describe('validateAnthropicResponse', () => {
  it('passes with valid cache read activity', () => {
    expect(() =>
      validateAnthropicResponse(
        { input_tokens: 5000, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000 },
        [{ type: 'text' }]
      )
    ).not.toThrow();
  });

  it('passes with valid cache write activity', () => {
    expect(() =>
      validateAnthropicResponse(
        { input_tokens: 5000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 0 },
        [{ type: 'text' }]
      )
    ).not.toThrow();
  });

  it('throws on zero cache activity with >4096 input tokens', () => {
    expect(() =>
      validateAnthropicResponse(
        { input_tokens: 5000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        [{ type: 'text' }]
      )
    ).toThrow('Cache enforcement failed');
  });

  it('throws when cache fields are null', () => {
    expect(() =>
      validateAnthropicResponse(
        { input_tokens: 5000, cache_creation_input_tokens: null, cache_read_input_tokens: null },
        [{ type: 'text' }]
      )
    ).toThrow('Cache enforcement failed');
  });

  it('passes when input tokens are <=4096', () => {
    expect(() =>
      validateAnthropicResponse(
        { input_tokens: 4096, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        [{ type: 'text' }]
      )
    ).not.toThrow();
  });

  it('passes when thinking blocks have valid signatures', () => {
    expect(() =>
      validateAnthropicResponse(
        { input_tokens: 5000, cache_creation_input_tokens: 100, cache_read_input_tokens: 0 },
        [{ type: 'thinking', signature: 'abc123signaturedata' }, { type: 'text' }]
      )
    ).not.toThrow();
  });

  it('throws when thinking blocks have empty signatures', () => {
    expect(() =>
      validateAnthropicResponse(
        { input_tokens: 5000, cache_creation_input_tokens: 100, cache_read_input_tokens: 0 },
        [{ type: 'thinking', signature: '' }, { type: 'text' }]
      )
    ).toThrow('Thinking signature check failed');
  });

  it('throws when thinking blocks have no signature field', () => {
    expect(() =>
      validateAnthropicResponse(
        { input_tokens: 5000, cache_creation_input_tokens: 100, cache_read_input_tokens: 0 },
        [{ type: 'thinking' }, { type: 'text' }]
      )
    ).toThrow('Thinking signature check failed');
  });

  it('passes when no thinking blocks exist', () => {
    expect(() =>
      validateAnthropicResponse(
        { input_tokens: 5000, cache_creation_input_tokens: 100, cache_read_input_tokens: 0 },
        [{ type: 'text' }, { type: 'redacted_thinking' }]
      )
    ).not.toThrow();
  });

  it('only checks thinking blocks, not redacted_thinking', () => {
    expect(() =>
      validateAnthropicResponse(
        { input_tokens: 5000, cache_creation_input_tokens: 100, cache_read_input_tokens: 0 },
        [{ type: 'thinking', signature: 'valid' }, { type: 'redacted_thinking' }]
      )
    ).not.toThrow();
  });
});

describe('findPreviousUserMessageIdx', () => {
  const userMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({
    role: 'user',
    content: [{ type: 'text', text }],
  });
  const asstMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({
    role: 'assistant',
    content: [{ type: 'text', text }],
  });
  const toolUseMsg = (id: string): Anthropic.Beta.BetaMessageParam => ({
    role: 'assistant',
    content: [{ type: 'tool_use', id, name: 't', input: {} }],
  });
  const toolResultMsg = (id: string): Anthropic.Beta.BetaMessageParam => ({
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
  });

  it('returns the user message before the latest in a user/assistant/user flow', () => {
    const messages = [userMsg('first'), asstMsg('reply'), userMsg('second')];
    expect(findPreviousUserMessageIdx(messages)).toBe(0);
  });

  it('skips tool_result user-role messages when finding the previous real user message', () => {
    // Typical agentic loop: user, assistant(tool_use), user(tool_result),
    // assistant(final), user(new turn). Previous real user = index 0.
    const messages = [
      userMsg('first real'),
      toolUseMsg('tu_1'),
      toolResultMsg('tu_1'),
      asstMsg('final reply'),
      userMsg('latest real'),
    ];
    expect(findPreviousUserMessageIdx(messages)).toBe(0);
  });

  it('returns -1 when only one real user message exists', () => {
    const messages = [userMsg('only')];
    expect(findPreviousUserMessageIdx(messages)).toBe(-1);
  });

  it('returns -1 when only one real user exists alongside tool_result messages', () => {
    const messages = [userMsg('only real'), toolUseMsg('tu_1'), toolResultMsg('tu_1')];
    expect(findPreviousUserMessageIdx(messages)).toBe(-1);
  });

  it('returns -1 when no user messages exist', () => {
    const messages = [asstMsg('a'), asstMsg('b')];
    expect(findPreviousUserMessageIdx(messages)).toBe(-1);
  });

  it('respects startIdx — never returns indices before the anchor', () => {
    // user@0 would be the previous, but startIdx excludes it. Only user@2 is left ⇒ -1.
    const messages = [userMsg('pre-anchor'), asstMsg('anchored'), userMsg('latest')];
    expect(findPreviousUserMessageIdx(messages, 1)).toBe(-1);
  });

  it('counts a merged [tool_result, text] user message as a real user message', () => {
    const mergedMsg: Anthropic.Beta.BetaMessageParam = {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' },
        { type: 'text', text: 'mid-loop steer' },
      ],
    };
    // Turn 1 (0), tool_use (1), merged [tool_result + steer] (2), reply (3), latest user (4)
    const messages = [
      userMsg('first'),
      toolUseMsg('tu_1'),
      mergedMsg,
      asstMsg('done'),
      userMsg('next'),
    ];
    expect(findPreviousUserMessageIdx(messages)).toBe(2);

    // When merged is the latest user message, previous real user is index 0
    expect(findPreviousUserMessageIdx([userMsg('first'), toolUseMsg('tu_1'), mergedMsg])).toBe(0);
  });
});

describe('findLastAssistantMessageIdx', () => {
  const userMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({
    role: 'user',
    content: [{ type: 'text', text }],
  });
  const asstMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({
    role: 'assistant',
    content: [{ type: 'text', text }],
  });

  it('returns the last assistant message index in mixed arrays', () => {
    const messages = [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2'), userMsg('u3')];
    expect(findLastAssistantMessageIdx(messages)).toBe(3);
  });

  it('returns -1 when no assistant messages exist', () => {
    const messages = [userMsg('only')];
    expect(findLastAssistantMessageIdx(messages)).toBe(-1);
  });

  it('respects startIdx — never returns indices before the anchor', () => {
    const messages = [asstMsg('pre-anchor'), userMsg('u'), userMsg('latest')];
    expect(findLastAssistantMessageIdx(messages, 1)).toBe(-1);
  });
});

describe('parseBedrockEndpoint', () => {
  it('detects the "bedrock:region" shorthand and lets the SDK build the URL', () => {
    expect(parseBedrockEndpoint('bedrock:us-east-2')).toEqual({
      isBedrock: true,
      region: 'us-east-2',
      url: undefined,
    });
  });

  it('detects a full bedrock-runtime URL and keeps it as the baseURL', () => {
    const url = 'https://bedrock-runtime.us-west-2.amazonaws.com';
    expect(parseBedrockEndpoint(url)).toEqual({ isBedrock: true, region: 'us-west-2', url });
  });

  it('treats a non-Bedrock baseUrl as a passthrough', () => {
    expect(parseBedrockEndpoint('https://api.anthropic.com')).toEqual({
      isBedrock: false,
      region: 'us-east-1',
      url: 'https://api.anthropic.com',
    });
  });
});

describe('buildBedrockClientOptions', () => {
  const def = (apiKey: string): APIDefinition => ({
    id: 'd',
    apiType: 'anthropic',
    name: 'Bedrock Claude',
    baseUrl: 'bedrock:us-west-2',
    apiKey,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  it('passes the key via the native apiKey option and never sets skipAuth', () => {
    const opts = buildBedrockClientOptions(
      def('bedrock-key'),
      parseBedrockEndpoint('bedrock:us-west-2')
    );
    expect(opts.apiKey).toBe('bedrock-key');
    expect(opts.awsRegion).toBe('us-west-2');
    // Regression guard: skipAuth deletes the Authorization header → 403 "Authorization header is missing".
    expect('skipAuth' in opts).toBe(false);
    // A defaultHeaders Authorization gets stripped the same way; only the version goes there.
    expect(opts.defaultHeaders).toEqual({ 'anthropic-version': 'bedrock-2023-05-31' });
  });

  it('omits apiKey when no key is set so the SDK can fall back to SigV4', () => {
    const opts = buildBedrockClientOptions(def(''), parseBedrockEndpoint('bedrock:us-west-2'));
    expect('apiKey' in opts).toBe(false);
  });

  it('forwards a full bedrock-runtime URL as baseURL', () => {
    const url = 'https://bedrock-runtime.eu-central-1.amazonaws.com';
    const opts = buildBedrockClientOptions(def('k'), parseBedrockEndpoint(url));
    expect(opts.baseURL).toBe(url);
  });
});

type CapturedRequest = { url: string; headers: Headers; body: string | undefined };

function captureFetch(captured: CapturedRequest[]): typeof fetch {
  return async (input, init) => {
    captured.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return new Response(JSON.stringify({ data: [], has_more: false }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

describe('buildAnthropicClientOptions', () => {
  const def = (overrides: Partial<APIDefinition> = {}): APIDefinition => ({
    id: 'd',
    apiType: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-test',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });

  // SDK 1.x defaults to 2026-10-21 + `Authorization: Bearer`; these pin the 0.x wire.
  it('sends the 2023-06-01 version and the key in X-Api-Key only', async () => {
    const captured: CapturedRequest[] = [];
    const client = new Anthropic({
      ...buildAnthropicClientOptions(def(), 'https://api.anthropic.com'),
      fetch: captureFetch(captured),
    });
    await client.models.list();

    expect(captured).toHaveLength(1);
    const { headers } = captured[0];
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
    expect(headers.get('x-api-key')).toBe('sk-test');
    expect(headers.get('authorization')).toBeNull();
  });

  it('keeps the CORS proxy target and auth headers next to the pinned ones', async () => {
    const captured: CapturedRequest[] = [];
    const client = new Anthropic({
      ...buildAnthropicClientOptions(
        def({ proxyUrl: 'https://proxy.example', proxyAuthToken: 'proxy-secret' }),
        undefined
      ),
      fetch: captureFetch(captured),
    });
    await client.models.list();

    const { url, headers } = captured[0];
    expect(url.startsWith('https://proxy.example/')).toBe(true);
    expect(headers.get('x-proxy-target')).toBe('https://api.anthropic.com');
    expect(headers.get('x-proxy-auth')).toBe('proxy-secret');
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
    expect(headers.get('x-api-key')).toBe('sk-test');
  });

  it('leaves auth headers to the SDK when the definition has no key', () => {
    const opts = buildAnthropicClientOptions(def({ apiKey: '' }), undefined);
    expect(opts.defaultHeaders).toEqual({ 'anthropic-version': '2023-06-01' });
  });
});

describe('AnthropicBedrock wire shape', () => {
  it('puts bedrock-2023-05-31 in the body and sends the key as a bearer token', async () => {
    const captured: CapturedRequest[] = [];
    const def: APIDefinition = {
      id: 'd',
      apiType: 'anthropic',
      name: 'Bedrock Claude',
      baseUrl: 'bedrock:us-west-2',
      apiKey: 'bedrock-key',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const client = new AnthropicBedrock({
      ...buildBedrockClientOptions(def, parseBedrockEndpoint(def.baseUrl)),
      fetch: captureFetch(captured),
      maxRetries: 0,
    });
    await client.messages
      .create({
        model: 'anthropic.claude-haiku-4-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      })
      .catch(() => undefined); // the stub's body isn't a Message; only the request matters

    expect(captured).toHaveLength(1);
    const { headers, body } = captured[0];
    expect(headers.get('authorization')).toBe('Bearer bedrock-key');
    expect(headers.get('anthropic-version')).toBeNull();
    expect(JSON.parse(body ?? '{}').anthropic_version).toBe('bedrock-2023-05-31');
  });
});

describe('joinTextBlocks', () => {
  const text = (value: string) => ({ type: 'text', text: value });
  const serverToolUse = { type: 'server_tool_use' };

  it('joins citation-split text blocks without a break', () => {
    expect(joinTextBlocks([text('Rain, '), text('high 11'), text('.')])).toBe('Rain, high 11.');
  });

  it('puts a paragraph break where a non-text block sits between text', () => {
    expect(
      joinTextBlocks([text("I'll search."), serverToolUse, text('Rain, '), text('high 11.')])
    ).toBe("I'll search.\n\nRain, high 11.");
  });

  it('adds no leading break when the response starts with a non-text block', () => {
    expect(joinTextBlocks([serverToolUse, text('Rain.')])).toBe('Rain.');
  });
});

describe('buildAnthropicAttachmentBlock', () => {
  const encodeUtf8Base64 = (plainText: string) => Buffer.from(plainText, 'utf8').toString('base64');

  it('maps image attachments (including legacy rows without filename) to base64 image blocks', () => {
    const legacyImage: MessageAttachment = {
      id: 'att_img',
      type: 'image',
      mimeType: 'image/png',
      data: 'iVBORw0KGgo=',
    };
    expect(buildAnthropicAttachmentBlock(legacyImage)).toEqual({
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: 'iVBORw0KGgo=',
      },
    });
  });

  it('maps text attachments to UTF-8 plain-text document blocks with optional title', () => {
    const codeText = 'const greeting = "héllo 🌍";\n';
    const textAttachment: MessageAttachment = {
      id: 'att_txt',
      type: 'text',
      mimeType: 'text/typescript',
      data: encodeUtf8Base64(codeText),
      filename: 'greet.ts',
    };
    expect(buildAnthropicAttachmentBlock(textAttachment)).toEqual({
      type: 'document',
      source: {
        type: 'text',
        media_type: 'text/plain',
        data: codeText,
      },
      title: 'greet.ts',
    });

    const unnamedText: MessageAttachment = {
      id: 'att_txt_legacy',
      type: 'text',
      mimeType: 'text/plain',
      data: encodeUtf8Base64('plain'),
    };
    const unnamedBlock = buildAnthropicAttachmentBlock(unnamedText);
    expect(unnamedBlock).toEqual({
      type: 'document',
      source: { type: 'text', media_type: 'text/plain', data: 'plain' },
    });
    expect(unnamedBlock).not.toHaveProperty('title');
  });

  it('maps document, audio, and video attachments to base64 document blocks', () => {
    const pdfAttachment: MessageAttachment = {
      id: 'att_pdf',
      type: 'document',
      mimeType: 'application/pdf',
      data: 'JVBERi0=',
      filename: 'report.pdf',
    };
    const audioAttachment: MessageAttachment = {
      id: 'att_aud',
      type: 'audio',
      mimeType: 'audio/mpeg',
      data: 'SUQz',
      filename: 'clip.mp3',
    };
    const videoAttachment: MessageAttachment = {
      id: 'att_vid',
      type: 'video',
      mimeType: 'video/mp4',
      data: 'AAAA',
    };

    expect(buildAnthropicAttachmentBlock(pdfAttachment)).toEqual({
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
      title: 'report.pdf',
    });
    expect(buildAnthropicAttachmentBlock(audioAttachment)).toEqual({
      type: 'document',
      source: { type: 'base64', media_type: 'audio/mpeg', data: 'SUQz' },
      title: 'clip.mp3',
    });
    const videoBlock = buildAnthropicAttachmentBlock(videoAttachment);
    expect(videoBlock).toEqual({
      type: 'document',
      source: { type: 'base64', media_type: 'video/mp4', data: 'AAAA' },
    });
    expect(videoBlock).not.toHaveProperty('title');
  });
});

describe('AnthropicClient attachments and context tidy', () => {
  const client = new AnthropicClient(stubApiDeps);
  const apiDef: APIDefinition = {
    id: 'def_anth',
    apiType: 'anthropic',
    name: 'Anthropic',
    baseUrl: '',
    apiKey: 'sk-test',
    advancedSettings: { pruneThinking: true, pruneEmptyText: true },
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };

  const baseOptions = {
    temperature: 0.5,
    maxTokens: 1024,
    enableReasoning: false,
    reasoningBudgetTokens: 0,
    signal: new AbortController().signal,
  };

  it('builds content blocks for all five AttachmentKinds in buildRequest', async () => {
    const messages: Message<Anthropic.Beta.BetaContentBlock[]>[] = [
      {
        id: 'u1',
        role: 'user',
        content: { type: 'text', content: 'Review these files' },
        attachments: [
          { id: 'img1', type: 'image', mimeType: 'image/jpeg', data: 'IMG_B64' },
          {
            id: 'doc1',
            type: 'document',
            mimeType: 'application/pdf',
            data: 'PDF_B64',
            filename: 'spec.pdf',
          },
          {
            id: 'txt1',
            type: 'text',
            mimeType: 'text/markdown',
            data: Buffer.from('# Notes', 'utf8').toString('base64'),
            filename: 'notes.md',
          },
          {
            id: 'aud1',
            type: 'audio',
            mimeType: 'audio/wav',
            data: 'WAV_B64',
            filename: 'voice.wav',
          },
          {
            id: 'vid1',
            type: 'video',
            mimeType: 'video/webm',
            data: 'VID_B64',
            filename: 'demo.webm',
          },
        ],
        timestamp: new Date(0),
      },
    ];

    const built = await client.buildRequest(messages, 'claude-sonnet-4-5', apiDef, baseOptions);
    const userContent = built.params.messages[0].content as Anthropic.Beta.BetaContentBlockParam[];

    expect(userContent).toHaveLength(6);
    expect(userContent[0]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: 'IMG_B64' },
    });
    expect(userContent[1]).toEqual({
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: 'PDF_B64' },
      title: 'spec.pdf',
    });
    expect(userContent[2]).toEqual({
      type: 'document',
      source: { type: 'text', media_type: 'text/plain', data: '# Notes' },
      title: 'notes.md',
    });
    expect(userContent[3]).toEqual({
      type: 'document',
      source: { type: 'base64', media_type: 'audio/wav', data: 'WAV_B64' },
      title: 'voice.wav',
    });
    expect(userContent[4]).toEqual({
      type: 'document',
      source: { type: 'base64', media_type: 'video/webm', data: 'VID_B64' },
      title: 'demo.webm',
    });
    expect(userContent[5]).toMatchObject({ type: 'text', text: 'Review these files' });
  });

  it('preserves attachment-only user messages across thinking pruning and checkpoint tidying', async () => {
    const messages: Message<Anthropic.Beta.BetaContentBlock[]>[] = [
      {
        id: 'u1',
        role: 'user',
        content: { type: 'text', content: '' },
        attachments: [
          {
            id: 'doc1',
            type: 'document',
            mimeType: 'application/pdf',
            data: 'PDF_B64',
            filename: 'early.pdf',
          },
        ],
        timestamp: new Date(0),
      },
      {
        id: 'a1',
        role: 'assistant',
        content: {
          type: 'text',
          content: 'Read it.',
          modelFamily: 'anthropic',
          fullContent: [{ type: 'text', text: 'Read it.' } as Anthropic.Beta.BetaContentBlock],
        },
        timestamp: new Date(0),
      },
      {
        id: 'u2',
        role: 'user',
        content: { type: 'text', content: '' },
        attachments: [{ id: 'img2', type: 'image', mimeType: 'image/png', data: 'IMG_B64' }],
        timestamp: new Date(0),
      },
      {
        id: 'a2',
        role: 'assistant',
        content: {
          type: 'text',
          content: 'Saw the image.',
          modelFamily: 'anthropic',
          fullContent: [
            { type: 'text', text: 'Saw the image.' } as Anthropic.Beta.BetaContentBlock,
          ],
        },
        timestamp: new Date(0),
      },
      {
        id: 'u3',
        role: 'user',
        content: { type: 'text', content: 'Summarize both' },
        timestamp: new Date(0),
      },
    ];

    const built = await client.buildRequest(messages, 'claude-sonnet-4-5', apiDef, {
      ...baseOptions,
      checkpointMessageId: 'a1',
      tidyToolNames: new Set(['filesystem']),
      pruneThinkingKeepTurns: 1,
    });

    // u1 (inside checkpoint range, also the checkpoint anchor) and u2 (inside thinking pruning
    // range, also the previous real user turn) must both survive and accept cache_control
    expect(built.params.messages).toHaveLength(5);
    expect(built.params.messages[0].content).toEqual([
      {
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: 'PDF_B64' },
        title: 'early.pdf',
        cache_control: { type: 'ephemeral' },
      },
    ]);
    expect(built.params.messages[2].content).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'IMG_B64' },
        cache_control: { type: 'ephemeral' },
      },
    ]);
  });
});

describe('Anthropic thinking display, server-side fallbacks, and cache diagnostics', () => {
  const client = new AnthropicClient(stubApiDeps);
  const directDef: APIDefinition = {
    id: 'def_anth_direct',
    apiType: 'anthropic',
    name: 'Anthropic Direct',
    baseUrl: '',
    apiKey: 'sk-test',
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const bedrockDef: APIDefinition = {
    ...directDef,
    id: 'def_anth_bedrock',
    baseUrl: 'bedrock:us-east-2',
  };
  const baseOptions = {
    temperature: 0.5,
    maxTokens: 2048,
    enableReasoning: true,
    reasoningBudgetTokens: 0,
    signal: new AbortController().signal,
  };
  const userMessage: Message<Anthropic.Beta.BetaContentBlock[]> = {
    id: 'u1',
    role: 'user',
    content: { type: 'text', content: 'Hello' },
    timestamp: new Date(0),
  };

  it('placeCacheControlOnMessage skips fallback blocks', () => {
    const msg: Anthropic.Beta.BetaMessageParam = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Answer' },
        {
          type: 'fallback',
          from: { model: 'claude-fable-5' },
          to: { model: 'claude-opus-4-8' },
        },
      ],
    };
    expect(placeCacheControlOnMessage(msg)).toBe(true);
    const content = msg.content as Anthropic.Beta.BetaContentBlockParam[];
    expect(content[0]).toHaveProperty('cache_control');
    expect(content[1]).not.toHaveProperty('cache_control');
  });

  it('buildAnthropicBetas adds updates, cache-diagnosis, and server-side-fallback betas only when active', () => {
    expect(buildAnthropicBetas({})).toEqual(['interleaved-thinking-2025-05-14']);
    expect(
      buildAnthropicBetas({
        thinkingDisplay: 'updates',
        enableCacheDiagnostics: true,
        useServerSideFallbacks: true,
      })
    ).toEqual([
      'interleaved-thinking-2025-05-14',
      'thinking-display-updates-2026-08-18',
      'cache-diagnosis-2026-04-07',
      'server-side-fallback-2026-07-01',
    ]);
    expect(buildAnthropicBetas({ thinkingDisplay: 'summarized' })).not.toContain(
      'thinking-display-updates-2026-08-18'
    );
  });

  it('maps reasoningSummary onto thinking.display and updates beta in buildRequest', async () => {
    const detailed = await client.buildRequest([userMessage], 'claude-opus-4-7', directDef, {
      ...baseOptions,
      reasoningSummary: 'detailed',
    });
    expect(detailed.params.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(detailed.params.betas).not.toContain('thinking-display-updates-2026-08-18');

    const concise = await client.buildRequest([userMessage], 'claude-opus-4-7', directDef, {
      ...baseOptions,
      reasoningSummary: 'concise',
    });
    expect(concise.params.thinking).toEqual({ type: 'adaptive', display: 'updates' });
    expect(concise.params.betas).toContain('thinking-display-updates-2026-08-18');

    const omit = await client.buildRequest([userMessage], 'claude-opus-4-7', directDef, {
      ...baseOptions,
      reasoningSummary: 'omit',
    });
    expect(omit.params.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
    expect(omit.params.betas).not.toContain('thinking-display-updates-2026-08-18');

    const auto = await client.buildRequest([userMessage], 'claude-opus-4-7', directDef, {
      ...baseOptions,
      reasoningSummary: 'auto',
    });
    expect(auto.params.thinking).toEqual({ type: 'adaptive' });

    // Reasoning off: concise must not leak the updates beta
    const disabled = await client.buildRequest([userMessage], 'claude-sonnet-4-5', directDef, {
      ...baseOptions,
      enableReasoning: false,
      reasoningSummary: 'concise',
    });
    expect(disabled.params.betas).not.toContain('thinking-display-updates-2026-08-18');
  });

  it('sends fallbacks:default and beta on direct Anthropic, skipped on Bedrock', async () => {
    const withFallbacks = { ...directDef, advancedSettings: { useServerSideFallbacks: true } };
    const built = await client.buildRequest([userMessage], 'claude-opus-4-7', withFallbacks, {
      ...baseOptions,
      enableReasoning: false,
    });
    expect(built.params.fallbacks).toBe('default');
    expect(built.params.betas).toContain('server-side-fallback-2026-07-01');

    const bedrockBuilt = await client.buildRequest(
      [userMessage],
      'us.anthropic.claude-opus-4-7',
      { ...bedrockDef, advancedSettings: { useServerSideFallbacks: true } },
      { ...baseOptions, enableReasoning: false }
    );
    expect(bedrockBuilt.params.fallbacks).toBeUndefined();
    expect(bedrockBuilt.params.betas).not.toContain('server-side-fallback-2026-07-01');
  });

  it('sends diagnostics.previous_message_id (null on turn 1, prior id on turn 2) and skips Bedrock', async () => {
    const withDiag = { ...directDef, advancedSettings: { enableCacheDiagnostics: true } };
    const turn1 = await client.buildRequest([userMessage], 'claude-opus-4-7', withDiag, {
      ...baseOptions,
      enableReasoning: false,
    });
    expect(turn1.params.diagnostics).toEqual({ previous_message_id: null });
    expect(turn1.params.betas).toContain('cache-diagnosis-2026-04-07');

    const prevAsst: Message<Anthropic.Beta.BetaContentBlock[]> = {
      id: 'a1',
      role: 'assistant',
      content: {
        type: 'text',
        content: 'Hi',
        modelFamily: 'anthropic',
        fullContent: [{ type: 'text', text: 'Hi' } as Anthropic.Beta.BetaContentBlock],
      },
      metadata: { providerResponseId: 'msg_prev_01' },
      timestamp: new Date(0),
    };
    const turn2 = await client.buildRequest(
      [userMessage, prevAsst, { ...userMessage, id: 'u2' }],
      'claude-opus-4-7',
      withDiag,
      { ...baseOptions, enableReasoning: false }
    );
    expect(turn2.params.diagnostics).toEqual({ previous_message_id: 'msg_prev_01' });

    const bedrockTurn = await client.buildRequest(
      [userMessage, prevAsst, { ...userMessage, id: 'u2' }],
      'us.anthropic.claude-opus-4-7',
      { ...bedrockDef, advancedSettings: { enableCacheDiagnostics: true } },
      { ...baseOptions, enableReasoning: false }
    );
    expect(bedrockTurn.params.diagnostics).toBeUndefined();
    expect(bedrockTurn.params.betas).not.toContain('cache-diagnosis-2026-04-07');
  });

  it('mapAnthropicCacheDiagnostics covers hit, turn-1 null, pending, miss reasons, not_found, and unavailable', () => {
    expect(mapAnthropicCacheDiagnostics(null, undefined)).toBeUndefined();
    expect(mapAnthropicCacheDiagnostics(null, 'msg_1')).toEqual({
      status: 'hit',
      comparedToId: 'msg_1',
    });
    expect(mapAnthropicCacheDiagnostics({ cache_miss_reason: null }, 'msg_1')).toEqual({
      status: 'unavailable',
      reason: 'pending',
      comparedToId: 'msg_1',
    });
    expect(
      mapAnthropicCacheDiagnostics(
        { cache_miss_reason: { type: 'system_changed', cache_missed_input_tokens: 4200 } },
        'msg_1'
      )
    ).toEqual({
      status: 'miss',
      reason: 'system_changed',
      missedTokens: 4200,
      comparedToId: 'msg_1',
    });
    expect(
      mapAnthropicCacheDiagnostics(
        { cache_miss_reason: { type: 'previous_message_not_found' } },
        'msg_1'
      )
    ).toEqual({
      status: 'not_found',
      reason: 'previous_message_not_found',
      comparedToId: 'msg_1',
    });
    expect(
      mapAnthropicCacheDiagnostics({ cache_miss_reason: { type: 'unavailable' } }, 'msg_1')
    ).toEqual({
      status: 'unavailable',
      reason: 'unavailable',
      comparedToId: 'msg_1',
    });
  });

  it('describeAnthropicFallback formats model handoff neutrally', () => {
    expect(describeAnthropicFallback('claude-fable-5', 'claude-opus-4-8')).toBe(
      'anthropic: request handled by claude-opus-4-8 instead of claude-fable-5'
    );
    expect(describeAnthropicFallback(undefined, 'claude-opus-4-8')).toBe(
      'anthropic: request handled by claude-opus-4-8'
    );
    expect(describeAnthropicFallback()).toBe('anthropic: request handled by a different model');
  });

  it('sendMessageStream surfaces providerResponseId, cacheDiagnostics, and fallback blocks / iterations', async () => {
    const prevAsst: Message<Anthropic.Beta.BetaContentBlock[]> = {
      id: 'a1',
      role: 'assistant',
      content: {
        type: 'text',
        content: 'Earlier',
        modelFamily: 'anthropic',
        fullContent: [{ type: 'text', text: 'Earlier' } as Anthropic.Beta.BetaContentBlock],
      },
      metadata: { providerResponseId: 'msg_prev' },
      timestamp: new Date(0),
    };

    const runStream = async (
      apiDef: APIDefinition,
      events: unknown[],
      finalMessage: Record<string, unknown>
    ) => {
      const spy = vi.spyOn(Anthropic.Beta.Messages.prototype, 'stream').mockReturnValue({
        [Symbol.asyncIterator]: async function* () {
          for (const e of events) yield e;
        },
        finalMessage: async () => finalMessage,
      } as never);
      try {
        const chunks: unknown[] = [];
        const gen = client.sendMessageStream(
          [userMessage, prevAsst, userMessage],
          'claude-fable-5',
          apiDef,
          {
            ...baseOptions,
            enableReasoning: false,
          }
        );
        while (true) {
          const next = await gen.next();
          if (next.done) return { chunks, result: next.value };
          chunks.push(next.value);
        }
      } finally {
        spy.mockRestore();
      }
    };

    // 1. Mid-stream fallback block + cache miss diagnostics (treatFallbackAsError off)
    const fallbackDef: APIDefinition = {
      ...directDef,
      advancedSettings: { enableCacheDiagnostics: true, useServerSideFallbacks: true },
    };
    const r1 = await runStream(
      fallbackDef,
      [
        {
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'fallback',
            from: { model: 'claude-fable-5' },
            to: { model: 'claude-opus-4-8' },
            trigger: { type: 'refusal' },
          },
        },
        { type: 'content_block_stop', index: 0 },
      ],
      {
        id: 'msg_resp_1',
        model: 'claude-opus-4-8',
        stop_reason: 'end_turn',
        content: [
          {
            type: 'fallback',
            from: { model: 'claude-fable-5' },
            to: { model: 'claude-opus-4-8' },
            trigger: { type: 'refusal' },
          },
          { type: 'text', text: 'Handled' },
        ],
        diagnostics: {
          cache_miss_reason: { type: 'tools_changed', cache_missed_input_tokens: 900 },
        },
        usage: { input_tokens: 1000, output_tokens: 20 },
      }
    );
    expect(r1.chunks).toContainEqual({
      type: 'fallback',
      fromModel: 'claude-fable-5',
      toModel: 'claude-opus-4-8',
    });
    expect(r1.result.error).toBeUndefined();
    expect(r1.result.providerResponseId).toBe('msg_resp_1');
    expect(r1.result.cacheDiagnostics).toEqual({
      status: 'miss',
      reason: 'tools_changed',
      missedTokens: 900,
      comparedToId: 'msg_prev',
    });

    // 2. Fallback via usage.iterations (no fallback block) + treatFallbackAsError on + cache hit
    const errFallbackDef: APIDefinition = {
      ...directDef,
      advancedSettings: {
        enableCacheDiagnostics: true,
        useServerSideFallbacks: true,
        treatFallbackAsError: true,
      },
    };
    const r2 = await runStream(errFallbackDef, [], {
      id: 'msg_resp_2',
      model: 'claude-opus-4-8',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Fallback text' }],
      diagnostics: null,
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        iterations: [
          {
            type: 'fallback_message',
            model: 'claude-opus-4-8',
            input_tokens: 100,
            output_tokens: 20,
          },
        ],
      },
    });
    expect(r2.chunks.some(c => (c as { type: string }).type === 'fallback')).toBe(false);
    expect(r2.result.error?.message).toBe(
      'anthropic: request handled by claude-opus-4-8 instead of claude-fable-5'
    );
    expect(r2.result.cacheDiagnostics).toEqual({ status: 'hit', comparedToId: 'msg_prev' });

    // 3. Fallback via usage.iterations with treatFallbackAsError off emits synthetic fallback chunk
    const r3 = await runStream(fallbackDef, [], {
      id: 'msg_resp_3',
      model: 'claude-opus-4-8',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Fallback text' }],
      diagnostics: null,
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        iterations: [
          {
            type: 'fallback_message',
            model: 'claude-opus-4-8',
            input_tokens: 100,
            output_tokens: 20,
          },
        ],
      },
    });
    expect(r3.chunks).toContainEqual({
      type: 'fallback',
      fromModel: 'claude-fable-5',
      toModel: 'claude-opus-4-8',
    });
    expect(r3.result.error).toBeUndefined();
  });
});
