/**
 * `buildRequest` must return what `sendMessageStream` hands the SDK. Each case
 * makes the real SDK's send method throw, so nothing leaves the process while
 * the arguments are still recorded. Google's case lives in googleClient.test.ts:
 * its SDK method is an instance property, so it needs that file's module mock.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import type { APIDefinition, APIType, Message, MessageAttachment } from '../../../protocol/types';
import type { UnifiedStorage } from '../../storage/unifiedStorage';
import type { APIService } from '../apiService';
import type { APIClient } from '../baseClient';
import { AnthropicClient } from '../anthropicClient';
import { BedrockClient } from '../bedrockClient';
import { ChatgptSubscriptionClient } from '../chatgptSubscriptionClient';
import { OpenAIClient } from '../openaiClient';
import { ResponsesClient } from '../responsesClient';
import { stubApiDeps } from './testStubs';

const storage = {
  getModel: vi.fn(async () => undefined),
  getAPIDefinition: vi.fn(),
  saveAPIDefinition: vi.fn(),
};
const deps = { ...stubApiDeps, storage: storage as unknown as UnifiedStorage };

function apiDef(apiType: APIType): APIDefinition {
  return {
    id: `def_${apiType}`,
    apiType,
    name: apiType,
    baseUrl: '',
    apiKey: 'test-key',
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

const messages: Message<unknown>[] = [
  { id: 'u1', role: 'user', content: { type: 'text', content: 'Hi' }, timestamp: new Date(0) },
  {
    id: 'a1',
    role: 'assistant',
    content: { type: 'text', content: 'Hello' },
    timestamp: new Date(0),
  },
  { id: 'u2', role: 'user', content: { type: 'text', content: 'Again' }, timestamp: new Date(0) },
];

/** What the loop passes: the service's option set, wider than any one client's. */
type LoopOptions = Parameters<APIService['sendMessageStream']>[3] & { temperature: number };

function options(overrides: Partial<LoopOptions> = {}): LoopOptions {
  return {
    temperature: 0.5,
    maxTokens: 1024,
    enableReasoning: false,
    reasoningBudgetTokens: 0,
    systemPrompt: 'Be brief.',
    enabledTools: [],
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function send(client: APIClient, modelId: string, def: APIDefinition, opts: LoopOptions) {
  const gen = client.sendMessageStream(messages, modelId, def, opts);
  let next = await gen.next();
  while (!next.done) next = await gen.next();
}

const refuse = () => {
  throw new Error('not sent');
};

/** Prototype of an SDK resource, reached through a throwaway client. */
function protoOf<T extends object>(resource: T): T {
  return Object.getPrototypeOf(resource) as T;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('buildRequest matches the SDK call', () => {
  it('anthropic: messages.stream params', async () => {
    const beta = protoOf(
      new Anthropic({ apiKey: 'k', dangerouslyAllowBrowser: true }).beta.messages
    );
    const sdk = vi.spyOn(beta, 'stream').mockImplementation(refuse);
    const client = new AnthropicClient(deps);
    const def = apiDef('anthropic');
    const opts = options({ cacheRoutingKey: 'route' });

    await send(client, 'claude-sonnet-5-5', def, opts);
    const built = await client.buildRequest(messages as never, 'claude-sonnet-5-5', def, opts);

    expect(sdk.mock.calls[0][0]).toEqual(built.params);
    expect(built.call).toBe('client.beta.messages.stream');
    expect(built.params.metadata).toEqual({ user_id: 'route' });
  });

  it.each([
    [false, { stream: true, stream_options: { include_usage: true } }],
    [true, { stream: false }],
  ])('chat completions: create params (disableStream=%s)', async (disableStream, flags) => {
    const completions = protoOf(
      new OpenAI({ apiKey: 'k', dangerouslyAllowBrowser: true }).chat.completions
    );
    const sdk = vi.spyOn(completions, 'create').mockImplementation(refuse);
    const client = new OpenAIClient(deps);
    const def = apiDef('chatgpt');
    const opts = options({ disableStream });

    await send(client, 'gpt-6', def, opts);
    const built = await client.buildRequest(messages, 'gpt-6', def, opts);

    expect(sdk.mock.calls[0][0]).toEqual(built.params);
    expect(built.params).toMatchObject(flags);
  });

  it('responses: stream params and call name', async () => {
    const responses = protoOf(new OpenAI({ apiKey: 'k', dangerouslyAllowBrowser: true }).responses);
    const sdk = vi.spyOn(responses, 'stream').mockImplementation(refuse);
    const client = new ResponsesClient(deps);
    const def = apiDef('responses_api');
    const opts = options();

    await send(client, 'gpt-6', def, opts);
    const built = await client.buildRequest(messages as never, 'gpt-6', def, opts);

    expect(sdk.mock.calls[0][0]).toEqual(built.params);
    expect(built.call).toBe('client.responses.stream');
    expect(built.headers).toBeUndefined();
  });

  it('responses: non-streaming goes to create', async () => {
    const client = new ResponsesClient(deps);
    const built = await client.buildRequest(
      messages as never,
      'gpt-6',
      apiDef('responses_api'),
      options({ disableStream: true })
    );

    expect(built.call).toBe('client.responses.create');
    expect(built.params.stream).toBe(false);
  });

  it('chatgpt-subscription: applies its hooks without touching the login', async () => {
    const client = new ChatgptSubscriptionClient(deps);
    const built = await client.buildRequest(
      messages as never,
      'gpt-6',
      apiDef('chatgpt-subscription'),
      options({ cacheRoutingKey: 'route', disableStream: true })
    );

    expect(storage.getAPIDefinition).not.toHaveBeenCalled();
    expect(built.call).toBe('client.responses.create');
    expect(built.headers).toEqual({ session_id: 'route', conversation_id: 'route' });
    expect(built.params).toMatchObject({ instructions: 'Be brief.', stream: true, store: false });
    expect(built.params).not.toHaveProperty('max_output_tokens');
  });

  it.each([
    [false, 'new ConverseStreamCommand'],
    [true, 'new ConverseCommand'],
  ])('bedrock: command input (disableStream=%s)', async (disableStream, call) => {
    const sdk = vi.spyOn(BedrockRuntimeClient.prototype, 'send').mockImplementation(refuse);
    const client = new BedrockClient(deps);
    const def = { ...apiDef('bedrock'), baseUrl: 'bedrock:us-east-1' };
    const opts = options({ disableStream });

    await send(client, 'anthropic.claude-sonnet-5-5', def, opts);
    const built = await client.buildRequest(
      messages as never,
      'anthropic.claude-sonnet-5-5',
      def,
      opts
    );

    const command = sdk.mock.calls[0][0] as { input: unknown };
    expect(command.input).toEqual(built.params);
    expect(built.call).toBe(call);
  });

  describe('multi-type attachments match SDK params across all direct clients', () => {
    const sampleAttachments: MessageAttachment[] = [
      { id: 'img1', type: 'image', mimeType: 'image/png', data: 'iVBORw==' },
      {
        id: 'doc1',
        type: 'document',
        mimeType: 'application/pdf',
        data: 'JVBERi0=',
        filename: 'report.pdf',
      },
      {
        id: 'txt1',
        type: 'text',
        mimeType: 'text/plain',
        data: Buffer.from('hello', 'utf8').toString('base64'),
        filename: 'note.txt',
      },
      {
        id: 'aud1',
        type: 'audio',
        mimeType: 'audio/mpeg',
        data: 'SUQz',
        filename: 'clip.mp3',
      },
      {
        id: 'vid1',
        type: 'video',
        mimeType: 'video/mp4',
        data: 'AAAA',
        filename: 'demo.mp4',
      },
    ];

    const attachmentMessages: Message<unknown>[] = [
      {
        id: 'u1',
        role: 'user',
        content: { type: 'text', content: 'Review all five' },
        attachments: sampleAttachments,
        timestamp: new Date(0),
      },
    ];

    async function sendWithAttachments(
      client: APIClient,
      modelId: string,
      def: APIDefinition,
      opts: LoopOptions
    ) {
      const gen = client.sendMessageStream(attachmentMessages, modelId, def, opts);
      let next = await gen.next();
      while (!next.done) next = await gen.next();
    }

    it('anthropic', async () => {
      const beta = protoOf(
        new Anthropic({ apiKey: 'k', dangerouslyAllowBrowser: true }).beta.messages
      );
      const sdk = vi.spyOn(beta, 'stream').mockImplementation(refuse);
      const client = new AnthropicClient(deps);
      const def = apiDef('anthropic');
      const opts = options();

      await sendWithAttachments(client, 'claude-sonnet-5-5', def, opts);
      const built = await client.buildRequest(
        attachmentMessages as never,
        'claude-sonnet-5-5',
        def,
        opts
      );

      expect(sdk.mock.calls[0][0]).toEqual(built.params);
      expect(built.params.messages[0].content).toHaveLength(6);
    });

    it('chat completions', async () => {
      const completions = protoOf(
        new OpenAI({ apiKey: 'k', dangerouslyAllowBrowser: true }).chat.completions
      );
      const sdk = vi.spyOn(completions, 'create').mockImplementation(refuse);
      const client = new OpenAIClient(deps);
      const def = apiDef('chatgpt');
      const opts = options();

      await sendWithAttachments(client, 'gpt-6', def, opts);
      const built = await client.buildRequest(attachmentMessages, 'gpt-6', def, opts);

      expect(sdk.mock.calls[0][0]).toEqual(built.params);
      expect(
        (built.params.messages[1].content as Array<{ type: string }>).map(part => part.type)
      ).toEqual(['image_url', 'file', 'file', 'input_audio', 'video_url', 'text']);
    });

    it('responses', async () => {
      const responses = protoOf(
        new OpenAI({ apiKey: 'k', dangerouslyAllowBrowser: true }).responses
      );
      const sdk = vi.spyOn(responses, 'stream').mockImplementation(refuse);
      const client = new ResponsesClient(deps);
      const def = apiDef('responses_api');
      const opts = options();

      await sendWithAttachments(client, 'gpt-6', def, opts);
      const built = await client.buildRequest(attachmentMessages as never, 'gpt-6', def, opts);

      expect(sdk.mock.calls[0][0]).toEqual(built.params);
      const userContent = (built.params.input as Array<{ content?: Array<{ type: string }> }>)[1]
        .content;
      expect(userContent?.map(part => part.type)).toEqual([
        'input_image',
        'input_file',
        'input_file',
        'input_audio',
        'input_file',
        'input_text',
      ]);
    });

    it('chatgpt-subscription', async () => {
      const client = new ChatgptSubscriptionClient(deps);
      const built = await client.buildRequest(
        attachmentMessages as never,
        'gpt-6',
        apiDef('chatgpt-subscription'),
        options()
      );
      const userContent = (built.params.input as Array<{ content?: Array<{ type: string }> }>)[0]
        .content;
      expect(userContent?.map(part => part.type)).toEqual([
        'input_image',
        'input_file',
        'input_file',
        'input_audio',
        'input_file',
        'input_text',
      ]);
    });

    it('bedrock', async () => {
      const sdk = vi.spyOn(BedrockRuntimeClient.prototype, 'send').mockImplementation(refuse);
      const client = new BedrockClient(deps);
      const def = { ...apiDef('bedrock'), baseUrl: 'bedrock:us-east-1' };
      const opts = options();

      await sendWithAttachments(client, 'amazon.nova-pro-v1:0', def, opts);
      const built = await client.buildRequest(
        attachmentMessages as never,
        'amazon.nova-pro-v1:0',
        def,
        opts
      );

      const command = sdk.mock.calls[0][0] as { input: unknown };
      expect(command.input).toEqual(built.params);
      const blockKeys = (built.params.messages?.[0].content ?? []).map(
        block => Object.keys(block)[0]
      );
      expect(blockKeys).toEqual(['image', 'document', 'document', 'audio', 'video', 'text']);
    });
  });
});
