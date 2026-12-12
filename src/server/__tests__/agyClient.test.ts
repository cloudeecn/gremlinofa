// @vitest-environment node
/**
 * AgyClient against a scripted fake `agy acp` child: JSON-RPC over PassThrough
 * streams, no real process. Covers session open / reuse / restart, stream
 * mapping, usage math, cancel, the failure shapes, prompt blocks, and the tool
 * bridge (the fake child calls back over the real loopback MCP endpoint).
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import {
  AGY_PROMPT_TEXT_BYTES,
  AgyClient,
  buildAgyPrompt,
  groupAgyModels,
  parseAgyExtraArgs,
  parseAgyModels,
  parseAgyUsage,
  resolveAgyModelId,
} from '../agyClient';
import { AgySessionPool, agyVersionAtLeast } from '../agySessionPool';
import { AGY_EAGER_TOOL_META, AGY_HOOK_TOKEN_ENV, AGY_HOOK_URL_ENV } from '../agyMcpEndpoint';
import type { AgyChild } from '../agyAcpProcess';
import { ClientSideToolRegistry } from '../../shared/services/tools/clientSideTools';
import type {
  APIDefinition,
  ClientSideTool,
  Message,
  ToolContext,
} from '../../shared/protocol/types';
import type { StreamChunk, StreamResult } from '../../shared/services/api/baseClient';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

interface RpcRequest {
  id?: number;
  method: string;
  params: Record<string, unknown>;
}

type Handler = (request: RpcRequest, agy: FakeAgy) => void;

class FakeAgy extends EventEmitter implements AgyChild {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  received: RpcRequest[] = [];
  /** Raw replies the client sent to our own (agent → client) requests. */
  clientReplies: Record<string, unknown>[] = [];
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  private readonly handler: Handler;

  constructor(
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
    handler: Handler
  ) {
    super();
    this.command = command;
    this.args = args;
    this.cwd = options.cwd;
    this.env = options.env;
    this.handler = handler;
    let buffer = '';
    this.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        const message = JSON.parse(line) as Record<string, unknown>;
        if (typeof message.method === 'string') {
          const request = message as unknown as RpcRequest;
          this.received.push(request);
          this.handler(request, this);
        } else {
          this.clientReplies.push(message);
        }
      }
    });
  }

  send(message: unknown): void {
    this.stdout.write(JSON.stringify(message) + '\n');
  }
  reply(request: RpcRequest, result: unknown): void {
    this.send({ jsonrpc: '2.0', id: request.id, result });
  }
  fail(request: RpcRequest, code: number, message: string): void {
    this.send({ jsonrpc: '2.0', id: request.id, error: { code, message } });
  }
  update(sessionId: string, update: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  }
  kill(): boolean {
    if (!this.killed) {
      this.killed = true;
      setImmediate(() => this.emit('exit', null, 'SIGTERM'));
    }
    return true;
  }
  methods(): string[] {
    return this.received.map(r => r.method);
  }
  find(method: string): RpcRequest | undefined {
    return this.received.find(r => r.method === method);
  }
}

const SID = 'sess-1';
const INIT_RESULT = {
  protocolVersion: 1,
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.29' },
  agentCapabilities: {
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {}, fork: {} },
    _meta: { antigravity: { systemPrompt: { append: true } } },
  },
};

/** Answers the handshake; `onPrompt` scripts the turn itself. */
function scripted(
  onPrompt: Handler,
  opts: {
    newSessionId?: () => string;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    /** Replaces `INIT_RESULT.agentInfo`; `null` drops it. */
    agentInfo?: Record<string, unknown> | null;
    sessionCapabilities?: Record<string, unknown>;
  } = {}
): Handler {
  return (request, agy) => {
    switch (request.method) {
      case 'initialize': {
        const { agentInfo: defaultAgentInfo, ...initRest } = INIT_RESULT;
        const agentInfo = opts.agentInfo === undefined ? defaultAgentInfo : opts.agentInfo;
        agy.reply(request, {
          ...initRest,
          ...(agentInfo ? { agentInfo } : {}),
          agentCapabilities: {
            ...INIT_RESULT.agentCapabilities,
            ...(opts.promptCapabilities ? { promptCapabilities: opts.promptCapabilities } : {}),
            ...(opts.sessionCapabilities ? { sessionCapabilities: opts.sessionCapabilities } : {}),
          },
        });
        break;
      }
      case 'session/new':
        agy.reply(request, { sessionId: opts.newSessionId ? opts.newSessionId() : SID });
        break;
      case 'session/fork':
        agy.reply(request, {
          sessionId: opts.newSessionId ? opts.newSessionId() : `${SID}-fork`,
        });
        break;
      case 'session/resume':
      case 'session/close':
      case 'session/set_model':
        agy.reply(request, {});
        break;
      case 'session/prompt':
        onPrompt(request, agy);
        break;
    }
  };
}

const simpleReply: Handler = (request, agy) => {
  const sessionId = (request.params.sessionId as string) || SID;
  agy.update(sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'hi' },
  });
  agy.reply(request, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } });
};

function makeApiDef(overrides: Partial<APIDefinition> = {}): APIDefinition {
  return {
    id: 'def_agy',
    apiType: 'agy',
    name: 'agy',
    baseUrl: '',
    apiKey: '',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function userMessage(text: string): Message<unknown> {
  return {
    id: 'm1',
    role: 'user',
    content: { type: 'text', content: text },
    timestamp: new Date(),
  };
}

interface Harness {
  client: AgyClient;
  children: FakeAgy[];
  dir: string;
}

const MODEL_LISTING = [
  'Fetching available models...',
  'model-a\tModel A',
  'model-b\tModel B',
  'flash-high\tFlash (High)',
  'flash-low\tFlash (Low)',
  'flash-medium\tFlash (Medium)',
  'gapped-low\tGapped (Low)',
  'gapped-high\tGapped (High)',
  'offable-none\tOffable (None)',
  'offable-low\tOffable (Low)',
  'offable-high\tOffable (High)',
  'solo-xhigh\tSolo (XHigh)',
  '',
].join('\n');

let sharedTempDir = '';
const loopbackAgent = new http.Agent({ keepAlive: true });

beforeAll(() => {
  sharedTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-'));
});

afterAll(() => {
  loopbackAgent.destroy();
  if (sharedTempDir) {
    fs.rmSync(sharedTempDir, { recursive: true, force: true });
    sharedTempDir = '';
  }
});

interface LoopbackResponse {
  status: number;
  body: string;
}

/** Direct loopback HTTP request over a keep-alive agent (avoids undici fetch cold-start). */
function sendLoopbackRequest(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {}
): Promise<LoopbackResponse> {
  return new Promise((resolve, reject) => {
    const payload = options.body;
    const headers: Record<string, string | number> = { ...(options.headers ?? {}) };
    if (payload !== undefined && headers['content-length'] === undefined) {
      headers['content-length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      url,
      {
        method: options.method ?? 'GET',
        agent: loopbackAgent,
        headers,
      },
      res => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          out += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: out }));
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.end(payload);
    else req.end();
  });
}

async function postHookEvent(agy: FakeAgy, payload: Record<string, unknown>): Promise<unknown> {
  const res = await sendLoopbackRequest(agy.env[AGY_HOOK_URL_ENV]!, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${agy.env[AGY_HOOK_TOKEN_ENV]}`,
    },
    body: JSON.stringify(payload),
  });
  return JSON.parse(res.body);
}

function makeHarness(
  handler: Handler,
  options: {
    idleTimeoutMs?: number;
    maxProcesses?: number;
    closeGraceMs?: number;
    cancelGraceMs?: number;
    listModels?: () => Promise<string>;
    getUsage?: (binary: string) => Promise<string>;
    deleteSession?: (binary: string, sessionId: string) => Promise<void>;
    toolWaitMs?: number;
  } = {}
): Harness {
  const dir = sharedTempDir;
  const children: FakeAgy[] = [];
  const client = new AgyClient({
    sessionDir: () => dir,
    idleTimeoutMs: options.idleTimeoutMs ?? 60_000,
    maxProcesses: options.maxProcesses,
    closeGraceMs: options.closeGraceMs,
    cancelGraceMs: options.cancelGraceMs ?? 60_000,
    spawn: (command, args, spawnOptions) => {
      const child = new FakeAgy(command, args, spawnOptions, handler);
      children.push(child);
      return child;
    },
    listModels: options.listModels ?? (async () => MODEL_LISTING),
    getUsage: options.getUsage,
    deleteSession: options.deleteSession ?? (async () => {}),
    toolWaitMs: options.toolWaitMs,
  });
  onTestFinished(() => client.dispose());
  return { client, children, dir };
}

interface TurnOptions {
  text?: string;
  sessionId?: string;
  forkFromSessionId?: string;
  forkFromMessageId?: string | null;
  systemPrompt?: string;
  signal?: AbortSignal;
  apiDef?: APIDefinition;
  model?: string;
  enableReasoning?: boolean;
  effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  message?: Message<unknown>;
  enabledTools?: string[];
  toolContext?: ToolContext;
  webSearch?: boolean;
}

function startTurn(
  client: AgyClient,
  opts: TurnOptions = {}
): AsyncGenerator<StreamChunk, StreamResult<unknown>, unknown> {
  const options: Parameters<AgyClient['sendMessageStream']>[3] & {
    agyForkFromMessageId?: string | null;
  } = {
    maxTokens: 0,
    enableReasoning: opts.enableReasoning ?? true,
    reasoningBudgetTokens: 0,
    signal: opts.signal ?? new AbortController().signal,
    systemPrompt: opts.systemPrompt,
    agySessionId: opts.sessionId,
    agyForkFromSessionId: opts.forkFromSessionId,
    agyForkFromMessageId: opts.forkFromMessageId,
    reasoningEffort: opts.effort,
    enabledTools: opts.enabledTools,
    toolContext: opts.toolContext,
    webSearchEnabled: opts.webSearch,
  };
  return client.sendMessageStream(
    [opts.message ?? userMessage(opts.text ?? 'hello')],
    opts.model ?? 'model-a',
    opts.apiDef ?? makeApiDef(),
    options
  );
}

async function runTurn(
  client: AgyClient,
  opts: TurnOptions = {}
): Promise<{ chunks: StreamChunk[]; result: StreamResult<unknown> }> {
  const stream = startTurn(client, opts);
  const chunks: StreamChunk[] = [];
  let next = await stream.next();
  while (!next.done) {
    chunks.push(next.value);
    next = await stream.next();
  }
  return { chunks, result: next.value };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('parseAgyModels', () => {
  it('parses JSON output from `agy --output-format json models`', () => {
    const stdout = JSON.stringify({
      conversation_id: 'c1',
      status: 'SUCCESS',
      response: 'ignored\tIgnored\n',
      command: {
        name: 'models',
        data: {
          models: [
            { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
            { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
          ],
        },
      },
    });
    expect(parseAgyModels(stdout)).toEqual([
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
    ]);
  });

  it('falls back to legacy TSV rows and skips status lines', () => {
    expect(
      parseAgyModels('Fetching available models...\ngemini-x-low\tGemini X (Low)\n\nnot a row\n')
    ).toEqual([{ id: 'gemini-x-low', name: 'Gemini X (Low)' }]);
  });
});

describe('parseAgyExtraArgs', () => {
  it('splits flags while preserving quoted values with spaces', () => {
    expect(parseAgyExtraArgs(undefined)).toEqual([]);
    expect(parseAgyExtraArgs('   ')).toEqual([]);
    expect(parseAgyExtraArgs('--sandbox  --foo bar')).toEqual(['--sandbox', '--foo', 'bar']);
    expect(parseAgyExtraArgs(`--settings '{"showThinking":true,"a":"b c"}' --verbose`)).toEqual([
      '--settings',
      '{"showThinking":true,"a":"b c"}',
      '--verbose',
    ]);
    expect(parseAgyExtraArgs('--add-dir "/path/with spaces/dir" --key="x \\"y\\""')).toEqual([
      '--add-dir',
      '/path/with spaces/dir',
      '--key=x "y"',
    ]);
  });
});

describe('parseAgyUsage', () => {
  it('maps snake_case buckets to camelCase and preserves optional descriptions', () => {
    const stdout = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          description: 'Account quota',
          groups: [
            {
              name: 'Gemini Models',
              description: 'Gemini family',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly',
                  description: 'Weekly limit',
                  window: 'weekly',
                  remaining_fraction: 0.75,
                  reset_time: '2026-12-10T00:00:00Z',
                },
                {
                  id: 'gemini-5h',
                  name: '5-hour',
                  window: '5h',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                },
              ],
            },
          ],
        },
      },
    });
    expect(parseAgyUsage(stdout, 1700000000000)).toEqual({
      description: 'Account quota',
      fetchedAt: 1700000000000,
      groups: [
        {
          name: 'Gemini Models',
          description: 'Gemini family',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly',
              description: 'Weekly limit',
              window: 'weekly',
              remainingFraction: 0.75,
              resetTime: '2026-12-10T00:00:00Z',
            },
            {
              id: 'gemini-5h',
              name: '5-hour',
              window: '5h',
              remainingFraction: 1,
              resetTime: '1970-01-01T00:00:00Z',
            },
          ],
        },
      ],
    });
  });

  it('throws on invalid JSON or unexpected payload', () => {
    expect(() => parseAgyUsage('not json')).toThrow(/invalid JSON/);
    expect(() => parseAgyUsage(JSON.stringify({ status: 'SUCCESS' }))).toThrow(
      /unexpected payload/
    );
  });
});

describe('agy effort folding', () => {
  const rows = parseAgyModels(MODEL_LISTING);

  it('folds per-effort ids into one family with its levels weakest first', () => {
    expect(groupAgyModels(rows)).toEqual([
      { id: 'model-a', name: 'Model A', efforts: [] },
      { id: 'model-b', name: 'Model B', efforts: [] },
      { id: 'flash', name: 'Flash', efforts: ['low', 'medium', 'high'] },
      { id: 'gapped', name: 'Gapped', efforts: ['low', 'high'] },
      { id: 'offable', name: 'Offable', efforts: ['none', 'low', 'high'] },
      { id: 'solo', name: 'Solo', efforts: ['xhigh'] },
    ]);
  });

  it.each([
    // Auto effort (reasoning enabled) sends bare family id so agy picks its server default.
    ['flash', undefined, true, 'flash'],
    ['flash', 'high', true, 'flash-high'],
    // Reasoning off clamps to lowest offered effort (none if offered, else lowest).
    ['flash', undefined, false, 'flash-low'],
    ['flash', 'high', false, 'flash-low'],
    ['offable', undefined, false, 'offable-none'],
    ['solo', undefined, false, 'solo-xhigh'],
    // Out of range clamps; gapped ladder rounds UP (matching mapReasoningEffort).
    ['flash', 'max', true, 'flash-high'],
    ['flash', 'none', true, 'flash-low'],
    ['gapped', 'medium', true, 'gapped-high'],
    ['solo', 'low', true, 'solo-xhigh'],
    // Ids agy lists verbatim pass through, whatever the effort or toggle.
    ['model-a', 'high', true, 'model-a'],
    ['flash-low', 'high', true, 'flash-low'],
    ['flash-high', undefined, false, 'flash-high'],
    ['unknown', 'high', true, 'unknown'],
  ] as const)(
    'resolves %s at effort=%s enableReasoning=%s to %s',
    (modelId, effort, enableReasoning, expected) => {
      expect(resolveAgyModelId(rows, modelId, effort, enableReasoning)).toBe(expected);
    }
  );
});

describe('AgyClient', () => {
  it('lists models from the host CLI, one per family, setting optional reasoningMode when efforts exist', async () => {
    const { client } = makeHarness(scripted(simpleReply));
    const models = await client.discoverModels(makeApiDef());
    expect(models.map(m => [m.id, m.name, m.supportedReasoningEfforts, m.reasoningMode])).toEqual([
      ['model-a', 'Model A', undefined, undefined],
      ['model-b', 'Model B', undefined, undefined],
      ['flash', 'Flash', ['low', 'medium', 'high'], 'optional'],
      ['gapped', 'Gapped', ['low', 'high'], 'optional'],
      ['offable', 'Offable', ['none', 'low', 'high'], 'optional'],
      ['solo', 'Solo', ['xhigh'], 'optional'],
    ]);
    expect(models[0].apiType).toBe('agy');
  });

  it('sets the per-effort agy model id for explicit effort, bare id for auto, and lowest for off', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));
    await runTurn(client, { model: 'flash', effort: 'high', enableReasoning: true });
    expect(children[0].find('session/set_model')!.params).toEqual({
      sessionId: SID,
      modelId: 'flash-high',
    });

    await runTurn(client, { sessionId: SID, model: 'flash', enableReasoning: true });
    expect(children[0].received.filter(r => r.method === 'session/set_model')[1].params).toEqual({
      sessionId: SID,
      modelId: 'flash',
    });

    await runTurn(client, {
      sessionId: SID,
      model: 'flash',
      effort: 'high',
      enableReasoning: false,
    });
    expect(children[0].received.filter(r => r.method === 'session/set_model')[2].params).toEqual({
      sessionId: SID,
      modelId: 'flash-low',
    });
  });

  it('fails the turn when agy cannot list its models, and asks again next time', async () => {
    let calls = 0;
    const { client, children } = makeHarness(scripted(simpleReply), {
      listModels: async () => {
        if (++calls === 1) throw new Error('`agy models` failed: boom');
        return MODEL_LISTING;
      },
    });
    const failed = await runTurn(client, { model: 'flash' });
    expect(failed.result.error?.message).toBe('agy: `agy models` failed: boom');
    expect(children).toHaveLength(0);

    const { result } = await runTurn(client, { model: 'flash' });
    expect(result.error).toBeUndefined();
    expect(children[0].find('session/set_model')!.params).toEqual({
      sessionId: SID,
      modelId: 'flash',
    });
  });

  it('opens a tool-less session in the shared workspace and sends only the last user message', async () => {
    const { client, children, dir } = makeHarness(scripted(simpleReply));
    const { chunks, result } = await runTurn(client, { systemPrompt: 'Be terse.', text: 'hello' });

    expect(children).toHaveLength(1);
    const agy = children[0];
    const workspace = path.join(dir, 'workspace');
    expect(agy.command).toBe('agy');
    expect(agy.args).toEqual([
      'acp',
      '--agent',
      'gremlin',
      '--include-default-customizations=false',
    ]);
    expect(agy.cwd).toBe(workspace);
    expect(agy.env[AGY_HOOK_URL_ENV]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/hook\/[0-9a-f]{64}$/);
    expect(agy.env[AGY_HOOK_TOKEN_ENV]).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.existsSync(path.join(workspace, '.git'))).toBe(true);
    const agentFile = fs.readFileSync(path.join(workspace, '.agents/agents/gremlin.md'), 'utf8');
    expect(agentFile).toContain('tools: [search_web]');
    expect(agentFile).toContain('excludeDefaultComponents: true');
    expect(agentFile).not.toContain('inheritCustomizations:');
    expect(agentFile).toContain('mcpServers:\n  - name: gremlin\n');

    expect(agy.methods()).toEqual([
      'initialize',
      'session/new',
      'session/set_model',
      'session/prompt',
    ]);
    expect(agy.find('session/new')!.params).toEqual({
      cwd: workspace,
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: 'Be terse.' } } },
    });
    expect(agy.find('session/set_model')!.params).toEqual({ sessionId: SID, modelId: 'model-a' });
    expect(agy.find('session/prompt')!.params).toEqual({
      sessionId: SID,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    // The session id comes first so an aborted turn still persists it.
    expect(chunks[0]).toEqual({ type: 'agy_session', sessionId: SID });
    expect(result.textContent).toBe('hi');
    expect(result.servedModel).toBe('model-a');
    expect(result.error).toBeUndefined();
    expect(result.stopReason).toBe('end_turn');
  });

  it('passes the definition binary path and quote-aware extra args to the spawn', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));
    await runTurn(client, {
      apiDef: makeApiDef({
        binaryPath: ' /opt/agy ',
        extraArgs: `--sandbox  --settings '{"showThinking":true}' --foo "bar baz"`,
      }),
    });
    expect(children[0].command).toBe('/opt/agy');
    expect(children[0].args).toEqual([
      'acp',
      '--agent',
      'gremlin',
      '--include-default-customizations=false',
      '--sandbox',
      '--settings',
      '{"showThinking":true}',
      '--foo',
      'bar baz',
    ]);
  });

  it('wraps thinking and text in start/end pairs, splits usage, and reports contextWindow and servedModel', async () => {
    const { client } = makeHarness(
      scripted((request, agy) => {
        const chunk = (kind: string, text: string) =>
          agy.update(SID, { sessionUpdate: kind, content: { type: 'text', text } });
        agy.update(SID, {
          sessionUpdate: 'config_option_update',
          configOptions: [
            { id: 'model', category: 'model', type: 'select', currentValue: 'flash' },
            {
              id: 'thought_level',
              category: 'thought_level',
              type: 'select',
              currentValue: 'high',
            },
          ],
        });
        chunk('agent_thought_chunk', 'hmm ');
        chunk('agent_thought_chunk', 'ok');
        chunk('agent_message_chunk', 'The ');
        chunk('agent_message_chunk', 'answer');
        agy.update('other-session', {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'not ours' },
        });
        agy.update(SID, { sessionUpdate: 'usage_update', used: 1234, size: 1_048_576 });
        agy.reply(request, {
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 50, cachedReadTokens: 40, thoughtTokens: 30 },
        });
      })
    );
    const { chunks, result } = await runTurn(client, { model: 'flash', effort: 'high' });

    expect(chunks.slice(1, -1)).toEqual([
      { type: 'thinking.start' },
      { type: 'thinking', content: 'hmm ' },
      { type: 'thinking', content: 'ok' },
      { type: 'thinking.end' },
      { type: 'content.start' },
      { type: 'content', content: 'The ' },
      { type: 'content', content: 'answer' },
      { type: 'content.end' },
    ]);
    expect(chunks.at(-1)).toMatchObject({ type: 'token_usage', outputTokens: 20 });
    expect(result).toMatchObject({
      textContent: 'The answer',
      thinkingContent: 'hmm ok',
      hasCoT: true,
      servedModel: 'flash',
      inputTokens: 100,
      // agy reports thinking inside outputTokens; the app keeps them apart.
      outputTokens: 20,
      reasoningTokens: 30,
      cacheReadTokens: 40,
      contextWindow: 1_048_576,
      contextWindowUsage: 1234,
    });
  });

  it('surfaces servedModel mismatch from config_option_update and avoids false mismatch on effort ids', async () => {
    const { client } = makeHarness(
      scripted((request, agy) => {
        if (agy.received.filter(r => r.method === 'session/prompt').length === 2) {
          agy.update(SID, {
            sessionUpdate: 'config_option_update',
            configOptions: [{ id: 'model', currentValue: 'neon' }],
          });
        }
        simpleReply(request, agy);
      })
    );
    // Without config_option_update, flash-high resolves servedModel back to requested family 'flash'.
    const first = await runTurn(client, { model: 'flash', effort: 'high' });
    expect(first.result.servedModel).toBe('flash');

    // When agy reports a different model in config_option_update, surface it verbatim.
    const second = await runTurn(client, { sessionId: SID, model: 'flash', effort: 'high' });
    expect(second.result.servedModel).toBe('neon');
  });

  it('reuses the live process for the next turn of the same session', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));
    await runTurn(client, { systemPrompt: 'P' });
    await runTurn(client, { systemPrompt: 'P', sessionId: SID, model: 'model-b' });

    expect(children).toHaveLength(1);
    expect(children[0].methods()).toEqual([
      'initialize',
      'session/new',
      'session/set_model',
      'session/prompt',
      'session/set_model',
      'session/prompt',
    ]);
    expect(children[0].received[4].params).toEqual({ sessionId: SID, modelId: 'model-b' });
  });

  it('restarts the process and resumes with the new text when the system prompt changes', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));
    await runTurn(client, { systemPrompt: 'old' });
    await runTurn(client, { systemPrompt: 'new', sessionId: SID });

    expect(children).toHaveLength(2);
    expect(children[0].methods()).toContain('session/close');
    expect(children[0].killed).toBe(true);
    expect(children[1].methods()).toEqual([
      'initialize',
      'session/resume',
      'session/set_model',
      'session/prompt',
    ]);
    expect(children[1].find('session/resume')!.params).toMatchObject({
      sessionId: SID,
      _meta: { antigravity: { systemPrompt: { append: 'new' } } },
    });
  });

  it('closes an idle process with session/close after the timeout and resumes on the next turn', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, children } = makeHarness(scripted(simpleReply), { idleTimeoutMs: 5000 });
    await runTurn(client);
    expect(children[0].killed).toBe(false);

    await vi.advanceTimersByTimeAsync(4999);
    expect(children[0].killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(children[0].find('session/close')?.params).toEqual({ sessionId: SID });
    expect(children[0].killed).toBe(true);

    await runTurn(client, { sessionId: SID });
    expect(children).toHaveLength(2);
    expect(children[1].methods()).toContain('session/resume');
  });

  it('evicts the least-recently-used idle process at maxProcesses without killing busy turns', async () => {
    let seq = 0;
    const { client, children } = makeHarness(
      scripted(simpleReply, { newSessionId: () => `sess-${++seq}` }),
      { maxProcesses: 2 }
    );
    await runTurn(client); // sess-1 -> children[0]
    await runTurn(client); // sess-2 -> children[1]
    // Reuse sess-1 so sess-2 becomes the LRU idle process.
    await runTurn(client, { sessionId: 'sess-1' });
    expect(children).toHaveLength(2);
    expect(children[0].killed).toBe(false);
    expect(children[1].killed).toBe(false);

    // Opening sess-3 evicts sess-2 (LRU) with session/close, keeping sess-1 alive.
    await runTurn(client); // sess-3 -> children[2]
    expect(children).toHaveLength(3);
    expect(children[1].find('session/close')?.params).toEqual({ sessionId: 'sess-2' });
    expect(children[1].killed).toBe(true);
    expect(children[0].killed).toBe(false);
  });

  it('opens each kind of session with its ACP request and reports the session first', async () => {
    let opened = 0;
    const { client, children, dir } = makeHarness(
      scripted(simpleReply, { newSessionId: () => `opened-${++opened}` })
    );
    // Ids are unique per case, so every case opens its own process.
    let caseIndex = 0;
    const REQUESTS: Record<string, (n: number) => TurnOptions> = {
      'a new chat': () => ({}),
      'a stored session': n => ({ sessionId: `stored-${n}` }),
      'a whole-session fork': n => ({ forkFromSessionId: `source-${n}` }),
      'a fork after a turn': n => ({
        forkFromSessionId: `source-${n}`,
        forkFromMessageId: 'step-3',
      }),
      'a fresh-session rewind': n => ({
        forkFromSessionId: `source-${n}`,
        forkFromMessageId: null,
      }),
      'a live session with stale fork fields': n => ({
        sessionId: `stored-${n}`,
        forkFromSessionId: `source-${n}`,
        forkFromMessageId: 'step-3',
      }),
    };

    for (const [requestLabel, requestFor] of Object.entries(REQUESTS)) {
      for (const systemPrompt of [undefined, 'Be terse.']) {
        const request = requestFor(++caseIndex);
        const openedBefore = opened;
        const { chunks, result } = await runTurn(client, { ...request, systemPrompt });
        const agy = children.at(-1)!;

        // A live session id wins over fork fields; a fork needs a source and a
        // fork point other than "fresh session" (null).
        const method = request.sessionId
          ? 'session/resume'
          : request.forkFromSessionId && request.forkFromMessageId !== null
            ? 'session/fork'
            : 'session/new';
        const sessionId = request.sessionId ?? `opened-${openedBefore + 1}`;
        const meta = {
          ...(systemPrompt ? { antigravity: { systemPrompt: { append: systemPrompt } } } : {}),
          ...(method === 'session/fork' && request.forkFromMessageId
            ? { jetbrains: { air: { fork: { messageId: request.forkFromMessageId } } } }
            : {}),
        };
        expect
          .soft(
            {
              processes: children.length,
              methods: agy.methods(),
              open: agy.find(method)?.params,
              model: agy.find('session/set_model')?.params,
              first: chunks[0],
              error: result.error,
              text: result.textContent,
            },
            `${requestLabel}${systemPrompt ? ' with a system prompt' : ''}`
          )
          .toEqual({
            processes: caseIndex,
            methods: ['initialize', method, 'session/set_model', 'session/prompt'],
            open: {
              cwd: path.join(dir, 'workspace'),
              mcpServers: [],
              ...(method === 'session/resume' ? { sessionId: request.sessionId } : {}),
              ...(method === 'session/fork' ? { sessionId: request.forkFromSessionId } : {}),
              ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
            },
            model: { sessionId, modelId: 'model-a' },
            first: { type: 'agy_session', sessionId },
            error: undefined,
            text: 'hi',
          });
      }
    }
  });

  it('forks at a message only on agy 1.5.28 or newer, and whole sessions on any agy that forks', async () => {
    // 1.5.28 and 1.5.27 pin the gate's minimum; agyVersionAtLeast's own table
    // covers how versions compare.
    const AGENTS: {
      label: string;
      agentInfo: Record<string, unknown> | null;
      canFork?: false;
      /** The version the refusal names; undefined when a per-turn fork works. */
      tooOld?: string;
    }[] = [
      { label: 'agy 1.5.28', agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' } },
      { label: 'agy 1.5.27', agentInfo: { version: '1.5.27' }, tooOld: '1.5.27' },
      { label: 'agy without agentInfo', agentInfo: null, tooOld: 'unknown' },
      { label: 'agy without session/fork', agentInfo: { version: '1.5.22' }, canFork: false },
    ];
    let agent = AGENTS[0];
    let forked = 0;
    const { client, children } = makeHarness((request, agy) =>
      scripted(simpleReply, {
        agentInfo: agent.agentInfo,
        sessionCapabilities: agent.canFork === false ? { resume: {}, close: {} } : undefined,
        newSessionId: () => `forked-${++forked}`,
      })(request, agy)
    );

    let caseIndex = 0;
    for (agent of AGENTS) {
      for (const forkFromMessageId of ['step-3', undefined]) {
        const source = `source-${++caseIndex}`;
        const { chunks, result } = await runTurn(client, {
          forkFromSessionId: source,
          forkFromMessageId,
        });
        const agy = children.at(-1)!;
        const refusal =
          agent.canFork === false
            ? 'agy: agy 1.5.23 or newer is required to fork an agy session (ACP session/fork is not supported)'
            : forkFromMessageId && agent.tooOld
              ? `agy: agy 1.5.28 or newer is required to roll back or fork an agy chat at a message (found ${agent.tooOld}). Run \`agy update\`.`
              : undefined;
        expect
          .soft(
            {
              error: result.error?.message,
              // A refused fork reports no session, and nothing else either.
              first: chunks[0],
              forkedFrom: agy.find('session/fork')?.params.sessionId,
              killed: agy.killed,
            },
            `${agent.label}, ${forkFromMessageId ? 'fork at a message' : 'whole-session fork'}`
          )
          .toEqual(
            refusal
              ? { error: refusal, first: undefined, forkedFrom: undefined, killed: true }
              : {
                  error: undefined,
                  first: { type: 'agy_session', sessionId: `forked-${forked}` },
                  forkedFrom: source,
                  killed: false,
                }
          );
      }
    }
  });

  it('maps an unknown fork message id to a clear error', async () => {
    const { client } = makeHarness((request, agy) => {
      if (request.method === 'session/fork') agy.fail(request, -32602, 'message not found');
      else scripted(simpleReply)(request, agy);
    });
    const { result } = await runTurn(client, {
      forkFromSessionId: 'source-1',
      forkFromMessageId: 'step-7',
    });
    expect(result.error?.message).toBe(
      'agy: agy has no message step-7 in session source-1 to fork at: message not found'
    );
  });

  it('waits for a cancelling fork source to settle before forking it, leaving its process alone', async () => {
    const controller = new AbortController();
    const cancelReceived = createDeferred<() => void>();
    let pendingPrompt: RpcRequest | undefined;
    const { client, children } = makeHarness((request, agy) => {
      if (request.method === 'session/cancel') {
        cancelReceived.resolve(() => agy.reply(pendingPrompt!, { stopReason: 'cancelled' }));
        return;
      }
      scripted(
        (prompt, self) => {
          if (pendingPrompt) return simpleReply(prompt, self);
          pendingPrompt = prompt;
          self.update(SID, {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'step-1',
            content: { type: 'text', text: 'partial' },
          });
          setImmediate(() => controller.abort());
        },
        { newSessionId: () => (children.length === 1 ? SID : 'forked-1') }
      )(request, agy);
    });

    const stopped = runTurn(client, { signal: controller.signal });
    const releaseCancel = await cancelReceived.promise;

    const forkTurn = runTurn(client, { forkFromSessionId: SID, forkFromMessageId: 'step-0' });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    expect(children).toHaveLength(1);

    releaseCancel();
    const [first, forked] = await Promise.all([stopped, forkTurn]);
    expect(first.result.stopReason).toBe('cancelled');
    expect(forked.result.error).toBeUndefined();
    expect(children).toHaveLength(2);
    expect(children[1].find('session/fork')!.params).toMatchObject({
      sessionId: SID,
      _meta: { jetbrains: { air: { fork: { messageId: 'step-0' } } } },
    });
    expect(children[0].killed).toBe(false);
  });

  it('never evicts a busy session at maxProcesses', async () => {
    let seq = 0;
    const prompts: [RpcRequest, FakeAgy][] = [];
    const prompted = [createDeferred(), createDeferred()];
    const { client, children } = makeHarness(
      scripted(
        (request, agy) => {
          const idx = prompts.push([request, agy]) - 1;
          prompted[idx]?.resolve();
        },
        { newSessionId: () => `busy-${++seq}` }
      ),
      { maxProcesses: 1 }
    );
    const first = runTurn(client);
    await prompted[0].promise;

    const second = runTurn(client);
    await prompted[1].promise;

    expect(children[0].killed).toBe(false);
    expect(children[1].killed).toBe(false);
    for (const [req, agy] of prompts) simpleReply(req, agy);
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.result.error).toBeUndefined();
    expect(r2.result.error).toBeUndefined();
  });

  it('supports snake_case session_capabilities for session/fork and session/close', async () => {
    const { client, children } = makeHarness((request, agy) => {
      if (request.method === 'initialize') {
        agy.reply(request, {
          protocolVersion: 1,
          agentCapabilities: { session_capabilities: { fork: {}, close: {} } },
        });
      } else {
        scripted(simpleReply, { newSessionId: () => 'fork-snake' })(request, agy);
      }
    });
    const { chunks, result } = await runTurn(client, { forkFromSessionId: 'src-1' });
    expect(result.error).toBeUndefined();
    expect(chunks[0]).toEqual({ type: 'agy_session', sessionId: 'fork-snake' });
    await client.deleteProviderSession('fork-snake');
    expect(children[0].find('session/close')?.params).toEqual({ sessionId: 'fork-snake' });
  });

  it('aborts a follow-up turn cleanly if cancelled while waiting for a previous cancel', async () => {
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const cancelReceived = createDeferred<() => void>();
    let pendingPrompt: RpcRequest | undefined;
    const { client } = makeHarness((request, agy) => {
      if (request.method === 'session/cancel') {
        cancelReceived.resolve(() => agy.reply(pendingPrompt!, { stopReason: 'cancelled' }));
        return;
      }
      scripted(prompt => {
        pendingPrompt = prompt;
        setImmediate(() => firstAbort.abort());
      })(request, agy);
    });

    const firstTurn = runTurn(client, { signal: firstAbort.signal });
    const releaseCancel = await cancelReceived.promise;

    const secondTurn = runTurn(client, { sessionId: SID, signal: secondAbort.signal });
    setImmediate(() => secondAbort.abort());
    const second = await secondTurn;
    expect(second.result.error?.message).toMatch(/aborted while waiting/);

    releaseCancel();
    await firstTurn;
  });

  it('waits for an in-flight cancel to settle on a follow-up turn instead of failing immediately', async () => {
    const controller = new AbortController();
    const cancelReceived = createDeferred<() => void>();
    let pendingPrompt: RpcRequest | undefined;
    const { client, children } = makeHarness((request, agy) => {
      if (request.method === 'session/cancel') {
        cancelReceived.resolve(() => agy.reply(pendingPrompt!, { stopReason: 'cancelled' }));
        return;
      }
      scripted((prompt, self) => {
        if (pendingPrompt) return simpleReply(prompt, self);
        pendingPrompt = prompt;
        setImmediate(() => controller.abort());
      })(request, agy);
    });

    const firstTurn = runTurn(client, { signal: controller.signal });
    // Wait until session/cancel has been delivered while the first turn is still settling.
    const releaseCancel = await cancelReceived.promise;

    // Start follow-up turn BEFORE the cancelled turn finishes!
    const secondTurn = runTurn(client, { sessionId: SID, text: 'follow up' });
    setImmediate(() => releaseCancel());

    const [first, second] = await Promise.all([firstTurn, secondTurn]);
    expect(first.result.stopReason).toBe('cancelled');
    expect(second.result.error).toBeUndefined();
    expect(second.result.textContent).toBe('hi');
    // Reused the exact same live process without restarting.
    expect(children).toHaveLength(1);
  });

  it('cancels the prompt on abort and keeps the session usable', async () => {
    const controller = new AbortController();
    let pendingPrompt: RpcRequest | undefined;
    const { client, children } = makeHarness((request, agy) => {
      if (request.method === 'session/cancel') {
        agy.reply(pendingPrompt!, { stopReason: 'cancelled' });
        return;
      }
      scripted((prompt, self) => {
        if (pendingPrompt) return simpleReply(prompt, self);
        pendingPrompt = prompt;
        self.update(SID, {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'step-1',
          content: { type: 'text', text: 'partial' },
        });
        setImmediate(() => controller.abort());
      })(request, agy);
    });

    const { result } = await runTurn(client, { signal: controller.signal });
    expect(children[0].find('session/cancel')!.params).toEqual({ sessionId: SID });
    expect(result.stopReason).toBe('cancelled');
    expect(result.textContent).toBe('partial');
    // agy dropped the partial reply, so its step is no fork point.
    expect(result.providerExtra).toBeUndefined();
    expect(children[0].killed).toBe(false);

    const second = await runTurn(client, { sessionId: SID });
    expect(children).toHaveLength(1);
    expect(second.result.textContent).toBe('hi');
  });

  it('kills the process when a cancelled prompt never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const controller = new AbortController();
    const cancelReceived = createDeferred();
    const { client, children } = makeHarness(
      (request, agy) => {
        if (request.method === 'session/cancel') {
          cancelReceived.resolve();
          return;
        }
        scripted(() => setImmediate(() => controller.abort()))(request, agy);
      },
      { cancelGraceMs: 20 }
    );
    const turnPromise = runTurn(client, { signal: controller.signal });
    await cancelReceived.promise;
    await vi.advanceTimersByTimeAsync(20);
    const { result } = await turnPromise;
    expect(children[0].methods()).toContain('session/cancel');
    expect(children[0].killed).toBe(true);
    expect(result.error?.message).toMatch(/agy acp exited/);
  });

  it('refuses permission requests from the agent', async () => {
    const { client, children } = makeHarness(
      scripted((request, agy) => {
        agy.send({
          jsonrpc: '2.0',
          id: 900,
          method: 'session/request_permission',
          params: { sessionId: SID, options: [{ optionId: 'allow', kind: 'allow_once' }] },
        });
        setImmediate(() => simpleReply(request, agy));
      })
    );
    await runTurn(client);
    expect(children[0].clientReplies).toContainEqual({
      jsonrpc: '2.0',
      id: 900,
      result: { outcome: { outcome: 'cancelled' } },
    });
  });

  it('reports how each turn ended on one process, stamping only a finished turn', async () => {
    const chunk = (messageId: string, text: string) => ({
      sessionUpdate: 'agent_message_chunk',
      messageId,
      content: { type: 'text', text },
    });
    const thought = (messageId: string, text: string) => ({
      sessionUpdate: 'agent_thought_chunk',
      messageId,
      content: { type: 'text', text },
    });
    // Each id rule gets the last word in one script, so breaking it changes the stamp.
    const ENDINGS: Record<string, { script: Handler; expected: Record<string, unknown> }> = {
      'finished, ids streamed': {
        script: (request, agy) => {
          agy.update(SID, thought('step-1', 'hmm'));
          agy.update(SID, chunk('step-2', 'calling'));
          // A chunk with no text still names its step.
          agy.update(SID, chunk('step-4', ''));
          // Only message and thought chunks name a fork point; an empty id names none.
          agy.update(SID, { sessionUpdate: 'tool_call', toolCallId: 't1', messageId: 'step-9' });
          agy.update(SID, { sessionUpdate: 'agent_message_chunk', messageId: '', content: {} });
          agy.reply(request, { stopReason: 'end_turn' });
        },
        expected: { text: 'calling', providerExtra: { agyMessageId: 'step-4' } },
      },
      'finished on a thought': {
        script: (request, agy) => {
          agy.update(SID, chunk('step-1', 'calling'));
          agy.update(SID, thought('step-2', 'done'));
          agy.reply(request, { stopReason: 'end_turn' });
        },
        expected: { text: 'calling', providerExtra: { agyMessageId: 'step-2' } },
      },
      'finished, no ids streamed': {
        script: simpleReply,
        expected: { text: 'hi', providerExtra: undefined },
      },
      refused: {
        script: (request, agy) => {
          agy.update(SID, chunk('step-1', 'no'));
          agy.reply(request, { stopReason: 'refusal' });
        },
        expected: {
          error: expect.stringMatching(/refused the turn/),
          text: 'no',
          providerExtra: undefined,
        },
      },
      'failed with a JSON-RPC error': {
        script: (request, agy) => {
          agy.update(SID, chunk('step-1', 'half'));
          agy.fail(request, -32603, 'RESOURCE_EXHAUSTED (code 429): quota');
        },
        expected: {
          error: 'agy: RESOURCE_EXHAUSTED (code 429): quota',
          text: 'half',
          providerExtra: undefined,
        },
      },
      // agy keeps a cancelled turn's prompt but drops its reply.
      'cancelled by agy': {
        script: (request, agy) => {
          agy.update(SID, chunk('step-1', 'partial'));
          agy.reply(request, { stopReason: 'cancelled' });
        },
        expected: { stopReason: 'cancelled', text: 'partial', providerExtra: undefined },
      },
    };
    let script: Handler = simpleReply;
    const { client, children } = makeHarness(scripted((request, agy) => script(request, agy)));
    const unclosed = (chunks: StreamChunk[], block: 'content' | 'thinking') =>
      chunks.filter(c => c.type === `${block}.start`).length -
      chunks.filter(c => c.type === `${block}.end`).length;

    for (const [label, ending] of Object.entries(ENDINGS)) {
      script = ending.script;
      const { chunks, result } = await runTurn(client, {
        sessionId: children.length > 0 ? SID : undefined,
      });
      expect
        .soft(
          {
            error: result.error?.message,
            stopReason: result.stopReason,
            text: result.textContent,
            providerExtra: result.providerExtra,
            unclosedBlocks: unclosed(chunks, 'content') + unclosed(chunks, 'thinking'),
          },
          label
        )
        .toEqual({
          error: undefined,
          stopReason: ending.expected.error ? undefined : 'end_turn',
          unclosedBlocks: 0,
          ...ending.expected,
        });
    }
    // A failed turn doesn't cost the process.
    expect(children).toHaveLength(1);
    expect(children[0].killed).toBe(false);
  });

  it('reports a process that dies mid-turn, with its stderr', async () => {
    const { client } = makeHarness(
      scripted((_request, agy) => {
        agy.stderr.write('boom\n');
        setImmediate(() => agy.emit('exit', 1, null));
      })
    );
    const { result } = await runTurn(client);
    expect(result.error?.message).toBe('agy: agy acp exited (code 1): boom');
  });

  it('reports a session that cannot be resumed without yielding a session id', async () => {
    const { client, children } = makeHarness((request, agy) => {
      if (request.method === 'session/resume') agy.fail(request, -32000, 'Failed to read session');
      else scripted(simpleReply)(request, agy);
    });
    const { chunks, result } = await runTurn(client, { sessionId: 'gone' });
    expect(chunks).toEqual([]);
    expect(result.error?.message).toBe('agy: Failed to read session');
    expect(children[0].killed).toBe(true);
  });

  it('points at the sign-in when agy asks for a login and exits', async () => {
    const { client } = makeHarness((_request, agy) => {
      agy.stdout.write('Open the following link to authenticate the ACP server: https://x\n');
      setImmediate(() => agy.emit('exit', 1, null));
    });
    const { result } = await runTurn(client);
    expect(result.error?.message).toMatch(/not signed in/);
  });

  it('refuses a message agy would cut off, counting bytes across text blocks', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));
    const fits = await runTurn(client, { text: 'x'.repeat(190_000) });
    expect(fits.result.error).toBeUndefined();
    expect(children).toHaveLength(1);

    // 63,334 three-byte characters: under the limit in characters, over in bytes.
    const { result } = await runTurn(client, { text: '狐'.repeat(63_334) });
    expect(result.error?.message).toBe(
      'agy: the message is 190002 bytes of text and agy cuts off everything past about 190000; shorten it or split it across turns'
    );
    expect(children).toHaveLength(1);
  });

  it('fails without spawning when the last user message has nothing to send', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));
    const { result } = await runTurn(client, { text: '   ' });
    expect(result.error?.message).toMatch(/nothing to send/);
    expect(children).toHaveLength(0);
  });

  it('toggles web search dynamically via the loopback hook endpoint without restarting agy', async () => {
    const hookDecisions: unknown[] = [];
    const { client, children, dir } = makeHarness(
      scripted(async (request, agy) => {
        hookDecisions.push(
          await postHookEvent(agy, {
            hookEventName: 'PreToolUse',
            conversationId: SID,
            toolCall: { id: 'c1', name: 'search_web', args: { query: 'test' } },
          })
        );
        simpleReply(request, agy);
      })
    );
    await runTurn(client, { webSearch: true });
    await runTurn(client, { sessionId: SID, webSearch: false });
    await runTurn(client, { sessionId: SID, webSearch: true });

    // Single process reused across all web search toggles.
    expect(children).toHaveLength(1);
    expect(hookDecisions).toEqual([
      { decision: 'allow' },
      { decision: 'deny', reason: 'Web search is turned off for this chat.' },
      { decision: 'allow' },
    ]);

    const agentsDir = path.join(dir, 'workspace/.agents');
    const hookScript = path.join(agentsDir, 'gremlin-hook.cjs');
    const hookCommand = `"${process.execPath}" "${hookScript}"`;
    expect(JSON.parse(fs.readFileSync(path.join(agentsDir, 'hooks.json'), 'utf8'))).toEqual({
      'gremlin-hooks': {
        PreToolUse: [{ matcher: 'search_web', hooks: [{ command: hookCommand }] }],
        PostToolUse: [{ matcher: 'search_web', hooks: [{ command: hookCommand }] }],
        Stop: [{ command: hookCommand }],
      },
    });
  });

  it('gremlin-hook.cjs forwards to the loopback endpoint and fails closed for PreToolUse / open for Stop', async () => {
    const runHookSubprocess = (
      scriptPath: string,
      env: NodeJS.ProcessEnv,
      stdinPayload: unknown
    ): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const child = execFile(process.execPath, [scriptPath], { env }, (err, stdout) => {
          if (err) reject(err);
          else resolve(JSON.parse(stdout));
        });
        child.stdin?.end(JSON.stringify(stdinPayload));
      });

    // Execute the exact on-disk gremlin-hook.cjs source in-process to test the
    // missing-env fallback branches without paying 3 extra Node process boots.
    const runHookInProcess = (
      scriptSource: string,
      scriptPath: string,
      env: NodeJS.ProcessEnv,
      stdinPayload: unknown
    ): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const stdin = new PassThrough();
        let output = '';
        const stdout = {
          write: (chunk: string) => {
            output += chunk;
            return true;
          },
        };
        try {
          vm.runInNewContext(scriptSource, {
            require: createRequire(scriptPath),
            Buffer,
            process: { env, stdin, stdout },
          });
        } catch (err) {
          reject(err);
          return;
        }
        stdin.on('end', () => {
          queueMicrotask(() => {
            try {
              resolve(JSON.parse(output));
            } catch (err) {
              reject(err);
            }
          });
        });
        stdin.end(JSON.stringify(stdinPayload));
      });

    let livePreDecision: unknown;
    const { client, children, dir } = makeHarness(
      scripted(async (request, agy) => {
        const hookScript = path.join(dir, 'workspace/.agents/gremlin-hook.cjs');
        // Real Node subprocess proves CJS loading + loopback HTTP forwarding end-to-end.
        livePreDecision = await runHookSubprocess(hookScript, agy.env, {
          hookEventName: 'PreToolUse',
          conversationId: SID,
          toolCall: { id: 'c1', name: 'search_web', args: { query: 'node' } },
        });
        simpleReply(request, agy);
      })
    );
    await runTurn(client, { webSearch: true });
    expect(livePreDecision).toEqual({ decision: 'allow' });

    const hookScript = path.join(dir, 'workspace/.agents/gremlin-hook.cjs');
    const hookSource = fs.readFileSync(hookScript, 'utf8');
    const emptyEnv: NodeJS.ProcessEnv = {};

    // Unreachable / missing env -> PreToolUse denies, PostToolUse & Stop fail open ({}).
    const [preDecision, postDecision, stopDecision] = await Promise.all([
      runHookInProcess(hookSource, hookScript, emptyEnv, {
        hookEventName: 'PreToolUse',
        conversationId: SID,
      }),
      runHookInProcess(hookSource, hookScript, emptyEnv, {
        hookEventName: 'PostToolUse',
        conversationId: SID,
      }),
      runHookInProcess(hookSource, hookScript, emptyEnv, {
        hookEventName: 'Stop',
        conversationId: SID,
      }),
    ]);
    expect(preDecision).toEqual({
      decision: 'deny',
      reason: 'Web search is turned off for this chat.',
    });
    expect(postDecision).toEqual({});
    expect(stopDecision).toEqual({});
    expect(children).toHaveLength(1);
  });

  it('renders live web search with domain formatting and PostToolUse citations', async () => {
    const search = (status: string, toolCallId: string, args: Record<string, unknown>) => ({
      sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
      toolCallId,
      name: 'search_web',
      args,
      status,
      kind: 'search',
    });
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        agy.update(SID, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Looking. ' },
        });
        agy.update(
          SID,
          search('in_progress', 'call_1', { query: 'release', domain: 'nodejs.org' })
        );
        // PostToolUse delivers citations before ACP completed update.
        await postHookEvent(agy, {
          hookEventName: 'PostToolUse',
          conversationId: SID,
          toolCall: { id: 'call_1', name: 'search_web', args: { query: 'release' } },
          result: [
            'The search for "release" returned:',
            '',
            'Sources:',
            '[1] [nodejs.org](https://nodejs.org/en/about/previous-releases)',
            '[2] [GitHub](https://github.com/nodejs/node)',
          ].join('\n'),
          error: '',
        });
        agy.update(SID, search('completed', 'call_1', { query: 'release', domain: 'nodejs.org' }));
        agy.update(SID, search('completed', 'call_1', { query: 'release', domain: 'nodejs.org' }));
        agy.update(SID, search('completed', 'call_4', { query: 'node lts' }));
        simpleReply(request, agy);
      })
    );
    const { chunks, result } = await runTurn(client, { webSearch: true });
    expect(chunks.filter(chunk => chunk.type !== 'token_usage').slice(1)).toEqual([
      { type: 'content.start' },
      { type: 'content', content: 'Looking. ' },
      { type: 'content.end' },
      { type: 'web_search.start', id: 'call_1' },
      { type: 'web_search', id: 'call_1', query: 'site:nodejs.org release' },
      {
        type: 'web_search.result',
        tool_use_id: 'call_1',
        title: 'nodejs.org',
        url: 'https://nodejs.org/en/about/previous-releases',
      },
      {
        type: 'web_search.result',
        tool_use_id: 'call_1',
        title: 'GitHub',
        url: 'https://github.com/nodejs/node',
      },
      { type: 'web_search.start', id: 'call_4' },
      { type: 'web_search', id: 'call_4', query: 'node lts' },
      { type: 'content.start' },
      { type: 'content', content: 'hi' },
      { type: 'content.end' },
    ]);
    expect(result.webSearchCount).toBe(2);
  });

  it('renders a hook-denied web search as a raw agy_tool_call block and does not count it', async () => {
    const search = (status: string, toolCallId: string, query: string) => ({
      sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
      toolCallId,
      name: 'search_web',
      args: { query },
      status,
      kind: 'search',
    });
    const { client } = makeHarness(
      scripted((request, agy) => {
        agy.update(SID, search('in_progress', 'call_2', 'blocked'));
        agy.update(SID, search('failed', 'call_2', 'blocked'));
        simpleReply(request, agy);
      })
    );
    const { chunks, result } = await runTurn(client, { webSearch: false });
    expect(chunks.filter(chunk => chunk.type !== 'token_usage').slice(1)).toEqual([
      {
        type: 'unknown_block',
        blockType: 'agy_tool_call',
        name: 'search_web',
        id: 'call_2',
        json: JSON.stringify(
          { name: 'search_web', args: { query: 'blocked' }, status: 'failed' },
          null,
          2
        ),
      },
      { type: 'content.start' },
      { type: 'content', content: 'hi' },
      { type: 'content.end' },
    ]);
    expect(result.webSearchCount).toBeUndefined();
  });

  it('surfaces a Stop hook ERROR as a turn failure while preserving partial text and thinking', async () => {
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        agy.update(SID, {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'thinking...' },
        });
        agy.update(SID, {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'step-1',
          content: { type: 'text', text: 'partial reply' },
        });
        await postHookEvent(agy, {
          hookEventName: 'Stop',
          conversationId: SID,
          terminationReason: 'ERROR',
          error: 'QUOTA_EXHAUSTED: try again later',
        });
        agy.reply(request, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } });
      })
    );
    const { result } = await runTurn(client);
    expect(result.error?.message).toBe('agy: QUOTA_EXHAUSTED: try again later');
    expect(result.textContent).toBe('partial reply');
    expect(result.thinkingContent).toBe('thinking...');
    expect(result.providerExtra).toBeUndefined();
  });

  it('ignores Stop hook ERROR when ACP reports stopReason cancelled', async () => {
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        await postHookEvent(agy, {
          hookEventName: 'Stop',
          conversationId: SID,
          terminationReason: 'ERROR',
          error: 'cancelled',
        });
        agy.reply(request, { stopReason: 'cancelled' });
      })
    );
    const { result } = await runTurn(client);
    expect(result.error).toBeUndefined();
    expect(result.stopReason).toBe('cancelled');
  });

  it('fetches account usage via getAccountUsage and propagates CLI errors', async () => {
    let seenBinary = '';
    const usageJson = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          description: 'Plan usage',
          groups: [
            {
              name: 'Gemini Models',
              description: 'Gemini quota',
              buckets: [
                {
                  id: 'gemini-5h',
                  name: '5h',
                  window: '5h',
                  remaining_fraction: 0.9,
                  reset_time: '2026-12-04T01:00:00Z',
                },
              ],
            },
          ],
        },
      },
    });
    const { client } = makeHarness(scripted(simpleReply), {
      getUsage: async binary => {
        seenBinary = binary;
        return usageJson;
      },
    });
    const summary = await client.getAccountUsage(makeApiDef({ binaryPath: '/opt/agy' }));
    expect(seenBinary).toBe('/opt/agy');
    expect(summary.description).toBe('Plan usage');
    expect(summary.groups[0].buckets[0]).toEqual({
      id: 'gemini-5h',
      name: '5h',
      window: '5h',
      remainingFraction: 0.9,
      resetTime: '2026-12-04T01:00:00Z',
    });
    expect(typeof summary.fetchedAt).toBe('number');
  });

  it('hands the session back when the turn is aborted at its agy_session chunk', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));
    const controller = new AbortController();
    const abandoned = startTurn(client, { signal: controller.signal });
    expect((await abandoned.next()).value).toEqual({ type: 'agy_session', sessionId: SID });
    // The loop stops pulling here once the signal fires.
    controller.abort();

    const next = await runTurn(client, { sessionId: SID });
    expect(next.result.textContent).toBe('hi');
    expect(children).toHaveLength(1);
    expect(children[0].methods().filter(method => method === 'session/prompt')).toHaveLength(1);

    const resumed = await abandoned.next();
    expect(resumed.done).toBe(true);
    expect((resumed.value as StreamResult<unknown>).error?.message).toMatch(
      /aborted before its prompt was sent/
    );

    // Already aborted on open: reported, released, never prompted.
    const preAborted = new AbortController();
    preAborted.abort();
    const late = await runTurn(client, { sessionId: SID, signal: preAborted.signal });
    expect(late.chunks).toEqual([{ type: 'agy_session', sessionId: SID }]);
    expect(late.result.error?.message).toMatch(/aborted before its prompt was sent/);
    expect((await runTurn(client, { sessionId: SID })).result.textContent).toBe('hi');
    expect(children).toHaveLength(1);

    // A consumer that closes the generator there (its own write failed)
    // hands the session back too, with no abort.
    const closed = startTurn(client, { sessionId: SID });
    expect((await closed.next()).value).toEqual({ type: 'agy_session', sessionId: SID });
    await closed.return(undefined as never);
    expect((await runTurn(client, { sessionId: SID })).result.textContent).toBe('hi');
    expect(children).toHaveLength(1);
  });

  it('deleteProviderSession spares a busy session unless forced, and cleans up best-effort', async () => {
    const deleted: string[] = [];
    const releases: Array<() => void> = [];
    let prompted = createDeferred();
    let seq = 0;
    const { client, children } = makeHarness(
      scripted(
        (request, agy) => {
          releases.push(() => simpleReply(request, agy));
          prompted.resolve();
        },
        { newSessionId: () => `sess-${++seq}` }
      ),
      {
        deleteSession: async (binary, sessionId) => {
          deleted.push(`${binary} ${sessionId}`);
          if (sessionId === 'fail-me') throw new Error('disk busy');
        },
      }
    );
    const apiDef = makeApiDef({ binaryPath: '/opt/agy' });
    /** Start a turn and wait until agy holds its prompt. */
    const holdTurn = async () => {
      prompted = createDeferred();
      const turn = runTurn(client, { apiDef });
      await prompted.promise;
      return { turn };
    };
    const afterDelete = async (sessionId: string, agy: FakeAgy, force?: boolean) => {
      deleted.length = 0;
      await client.deleteProviderSession(sessionId, force ? { force } : undefined);
      return {
        deleted: [...deleted],
        closed: agy.find('session/close')?.params,
        killed: agy.killed,
      };
    };

    const first = await holdTurn();
    expect.soft(await afterDelete('sess-1', children[0]), 'busy session').toEqual({
      deleted: [],
      closed: undefined,
      killed: false,
    });

    releases.shift()!();
    expect((await first.turn).result.textContent).toBe('hi');
    expect.soft(await afterDelete('sess-1', children[0]), 'idle session').toEqual({
      deleted: ['/opt/agy sess-1'],
      closed: { sessionId: 'sess-1' },
      killed: true,
    });

    // A forced delete comes from deleting the chat that runs the turn.
    const second = await holdTurn();
    expect.soft(await afterDelete('sess-2', children[1], true), 'busy session, forced').toEqual({
      deleted: ['/opt/agy sess-2'],
      closed: undefined,
      killed: true,
    });
    expect((await second.turn).result.error).toBeDefined();

    // No live process: the binary of the last turn, and a failed cleanup is swallowed.
    expect.soft(await afterDelete('fail-me', children[1]), 'unknown session').toMatchObject({
      deleted: ['/opt/agy fail-me'],
    });
  });

  it('default deleteSession runs `conversations clean --yes` and swallows non-zero exit and missing binary', async () => {
    const binDir = path.join(sharedTempDir, 'fake-agy-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeAgy = path.join(binDir, 'agy-stub');
    const logPath = `${fakeAgy}.log`;
    fs.writeFileSync(
      fakeAgy,
      [
        '#!/bin/sh',
        'printf "%s\\n" "$*" >> "$0.log"',
        'if [ "$4" = "fail-stderr" ]; then',
        '  echo "session locked" >&2',
        '  exit 1',
        'fi',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    fs.rmSync(logPath, { force: true });

    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      const clientWithStub = new AgyClient({
        sessionDir: () => sharedTempDir,
        idleTimeoutMs: 60_000,
        listModels: async () => MODEL_LISTING,
      });
      onTestFinished(() => clientWithStub.dispose());
      await clientWithStub.discoverModels(makeApiDef({ binaryPath: fakeAgy }));

      const missingBinary = path.join(binDir, 'missing-agy');
      const clientWithMissing = new AgyClient({
        sessionDir: () => sharedTempDir,
        idleTimeoutMs: 60_000,
        listModels: async () => MODEL_LISTING,
      });
      onTestFinished(() => clientWithMissing.dispose());
      await clientWithMissing.discoverModels(makeApiDef({ binaryPath: missingBinary }));

      await Promise.all([
        clientWithStub.deleteProviderSession('sess-ok'),
        clientWithStub.deleteProviderSession('fail-stderr'),
        clientWithMissing.deleteProviderSession('sess-missing'),
      ]);

      const invocations = fs.readFileSync(logPath, 'utf8').trim().split('\n').sort();
      expect(invocations).toEqual([
        'conversations clean --yes fail-stderr',
        'conversations clean --yes sess-ok',
      ]);

      const loggedErrors = debugSpy.mock.calls.map(call => call.join(' '));
      expect(loggedErrors).toContainEqual(
        expect.stringContaining(
          `\`${fakeAgy} conversations clean --yes fail-stderr\` failed: session locked`
        )
      );
      expect(loggedErrors).toContainEqual(
        expect.stringContaining(
          `\`${missingBinary} conversations clean --yes sess-missing\` failed:`
        )
      );
    } finally {
      debugSpy.mockRestore();
    }
  });

  it('sends image attachments and block-injected files around the text', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));
    const message: Message<unknown> = {
      ...userMessage('look'),
      attachments: [{ id: 'a1', type: 'image', mimeType: 'image/png', data: 'QUJD' }],
    };
    message.content.injectionMode = 'separate-block';
    message.content.injectedFiles = [{ path: '/a.txt', content: 'alpha' }];
    message.content.injectedFilesAfter = [{ path: '/z.txt', content: 'omega' }];
    const { result } = await runTurn(client, { message });
    expect(result.error).toBeUndefined();
    expect(children[0].find('session/prompt')!.params.prompt).toEqual([
      { type: 'image', mimeType: 'image/png', data: 'QUJD' },
      { type: 'text', text: '=== /a.txt ===\nalpha' },
      { type: 'text', text: 'look' },
      { type: 'text', text: '=== /z.txt ===\nomega' },
    ]);
  });

  it('sends an attachment-only message', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));
    const message: Message<unknown> = {
      ...userMessage(''),
      attachments: [{ id: 'a1', type: 'image', mimeType: 'image/jpeg', data: 'QUJD' }],
    };
    await runTurn(client, { message });
    expect(children[0].find('session/prompt')!.params.prompt).toEqual([
      { type: 'image', mimeType: 'image/jpeg', data: 'QUJD' },
    ]);
  });

  it('fails an image turn when agy does not advertise image input', async () => {
    const { client, children } = makeHarness((request, agy) => {
      if (request.method === 'initialize') agy.reply(request, { protocolVersion: 1 });
      else scripted(simpleReply)(request, agy);
    });
    const message: Message<unknown> = {
      ...userMessage('look'),
      attachments: [{ id: 'a1', type: 'image', mimeType: 'image/png', data: 'QUJD' }],
    };
    const failed = await runTurn(client, { message });
    expect(failed.result.error?.message).toMatch(/does not accept image attachments/);
    expect(children[0].find('session/prompt')).toBeUndefined();
    // The new session is reported before the gate, so the chat adopts it.
    expect(failed.chunks).toEqual([{ type: 'agy_session', sessionId: SID }]);

    // The session went back to the pool: a text turn reuses the process.
    const { result } = await runTurn(client, { sessionId: SID });
    expect(result.textContent).toBe('hi');
    expect(children).toHaveLength(1);
  });

  it('parses promptCapabilities (image, audio, embeddedContext) on pooled sessions', async () => {
    const acquireCaps = async (promptCapabilities?: {
      image?: boolean;
      audio?: boolean;
      embeddedContext?: boolean;
    }) => {
      const pool = new AgySessionPool({
        idleTimeoutMs: 60_000,
        spawn: (command, args, spawnOptions) =>
          new FakeAgy(command, args, spawnOptions, (request, agy) => {
            if (request.method === 'initialize') {
              agy.reply(request, {
                protocolVersion: 1,
                agentCapabilities: promptCapabilities ? { promptCapabilities } : {},
              });
            } else if (request.method === 'session/new') {
              agy.reply(request, { sessionId: SID });
            }
          }),
      });
      try {
        const session = await pool.acquire(undefined, {
          binary: 'agy',
          extraArgs: [],
          cwd: '/tmp',
          systemPrompt: '',
          tools: [],
        });
        return {
          acceptsImages: session.acceptsImages,
          acceptsAudio: session.acceptsAudio,
          acceptsEmbeddedContext: session.acceptsEmbeddedContext,
        };
      } finally {
        pool.closeAll();
      }
    };

    expect(await acquireCaps({ image: true, audio: true, embeddedContext: true })).toEqual({
      acceptsImages: true,
      acceptsAudio: true,
      acceptsEmbeddedContext: true,
    });
    expect(await acquireCaps({ image: true, audio: false, embeddedContext: true })).toEqual({
      acceptsImages: true,
      acceptsAudio: false,
      acceptsEmbeddedContext: true,
    });
    expect(await acquireCaps(undefined)).toEqual({
      acceptsImages: false,
      acceptsAudio: false,
      acceptsEmbeddedContext: false,
    });
  });

  it('gates audio attachments on promptCapabilities.audio and releases the session on rejection', async () => {
    const audioMsg: Message<unknown> = {
      ...userMessage('transcribe'),
      attachments: [
        { id: 'aud-1', type: 'audio', mimeType: 'audio/mpeg', data: 'SUQz', filename: 'clip.mp3' },
      ],
    };

    // audio: false -> fails with clear error and keeps the process in the pool.
    const rejected = makeHarness(
      scripted(simpleReply, {
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
      })
    );
    const failed = await runTurn(rejected.client, { message: audioMsg });
    expect(failed.result.error?.message).toBe(
      'agy: this agy version does not accept audio attachments'
    );
    expect(rejected.children[0].find('session/prompt')).toBeUndefined();

    const followUp = await runTurn(rejected.client, { sessionId: SID, text: 'hi' });
    expect(followUp.result.textContent).toBe('hi');
    expect(rejected.children).toHaveLength(1);

    // audio: true -> forwards the ACP audio block.
    const accepted = makeHarness(
      scripted(simpleReply, {
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      })
    );
    const ok = await runTurn(accepted.client, { message: audioMsg });
    expect(ok.result.error).toBeUndefined();
    expect(accepted.children[0].find('session/prompt')!.params.prompt).toEqual([
      { type: 'audio', mimeType: 'audio/mpeg', data: 'SUQz' },
      { type: 'text', text: 'transcribe' },
    ]);
  });

  it('gates binary resource.blob attachments on promptCapabilities.embeddedContext', async () => {
    const pdfMsg: Message<unknown> = {
      ...userMessage('summarize'),
      attachments: [
        {
          id: 'doc-1',
          type: 'document',
          mimeType: 'application/pdf',
          data: 'JVBERi0=',
          filename: 'q4 report.pdf',
        },
      ],
    };
    const videoMsg: Message<unknown> = {
      ...userMessage('watch'),
      attachments: [
        {
          id: 'vid-1',
          type: 'video',
          mimeType: 'video/mp4',
          data: 'AAAA',
          filename: 'demo.mp4',
        },
      ],
    };

    const unsupported = makeHarness(
      scripted(simpleReply, {
        promptCapabilities: { image: true, audio: false, embeddedContext: false },
      })
    );
    const failedPdf = await runTurn(unsupported.client, { message: pdfMsg });
    expect(failedPdf.result.error?.message).toBe(
      'agy: this agy version does not accept embedded file attachments'
    );
    expect(unsupported.children[0].find('session/prompt')).toBeUndefined();

    const failedVideo = await runTurn(unsupported.client, { sessionId: SID, message: videoMsg });
    expect(failedVideo.result.error?.message).toBe(
      'agy: this agy version does not accept embedded file attachments'
    );
    expect(unsupported.children).toHaveLength(1);

    const supported = makeHarness(
      scripted(simpleReply, {
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
      })
    );
    const okPdf = await runTurn(supported.client, { message: pdfMsg });
    expect(okPdf.result.error).toBeUndefined();
    expect(supported.children[0].find('session/prompt')!.params.prompt).toEqual([
      {
        type: 'resource',
        resource: {
          uri: 'attachment://q4%20report.pdf',
          mimeType: 'application/pdf',
          blob: 'JVBERi0=',
        },
      },
      { type: 'text', text: 'summarize' },
    ]);
  });

  it('sends text attachments as embedded resources when supported, and falls back to text blocks when not', async () => {
    const fileBody = 'export const answer = 42;\n';
    const textAttachmentMsg: Message<unknown> = {
      ...userMessage('explain'),
      attachments: [
        {
          id: 'txt-1',
          type: 'text',
          mimeType: 'text/typescript',
          data: Buffer.from(fileBody, 'utf8').toString('base64'),
          filename: 'answer.ts',
        },
      ],
    };

    const withEmbedded = makeHarness(
      scripted(simpleReply, {
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
      })
    );
    const embeddedTurn = await runTurn(withEmbedded.client, { message: textAttachmentMsg });
    expect(embeddedTurn.result.error).toBeUndefined();
    expect(withEmbedded.children[0].find('session/prompt')!.params.prompt).toEqual([
      {
        type: 'resource',
        resource: {
          uri: 'attachment://answer.ts',
          mimeType: 'text/typescript',
          text: fileBody,
        },
      },
      { type: 'text', text: 'explain' },
    ]);

    const withoutEmbedded = makeHarness(
      scripted(simpleReply, {
        promptCapabilities: { image: true, audio: false, embeddedContext: false },
      })
    );
    const fallbackTurn = await runTurn(withoutEmbedded.client, { message: textAttachmentMsg });
    expect(fallbackTurn.result.error).toBeUndefined();
    expect(withoutEmbedded.children[0].find('session/prompt')!.params.prompt).toEqual([
      { type: 'text', text: `=== answer.ts ===\n${fileBody}` },
      { type: 'text', text: 'explain' },
    ]);
  });

  it('counts resource.text UTF-8 bytes against AGY_PROMPT_TEXT_BYTES while ignoring binary blobs', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));

    // Combined text attachment (100,000 bytes) + message text (90,001 bytes) > 190,000 -> fails before spawn.
    const tooLarge: Message<unknown> = {
      ...userMessage('b'.repeat(90_001)),
      attachments: [
        {
          id: 'txt-big',
          type: 'text',
          mimeType: 'text/plain',
          data: Buffer.from('a'.repeat(100_000), 'utf8').toString('base64'),
          filename: 'big.txt',
        },
      ],
    };
    const rejected = await runTurn(client, { message: tooLarge });
    expect(rejected.result.error?.message).toBe(
      `agy: the message is 190001 bytes of text and agy cuts off everything past about ${AGY_PROMPT_TEXT_BYTES}; shorten it or split it across turns`
    );
    expect(children).toHaveLength(0);

    // Multi-byte UTF-8 text attachment: 63,334 3-byte chars = 190,002 bytes > 190,000.
    const multiByteTooLarge: Message<unknown> = {
      ...userMessage(''),
      attachments: [
        {
          id: 'txt-utf8',
          type: 'text',
          mimeType: 'text/plain',
          data: Buffer.from('狐'.repeat(63_334), 'utf8').toString('base64'),
          filename: 'fox.txt',
        },
      ],
    };
    const rejectedUtf8 = await runTurn(client, { message: multiByteTooLarge });
    expect(rejectedUtf8.result.error?.message).toMatch(/190002 bytes of text/);
    expect(children).toHaveLength(0);

    // Large binary PDF blob does not count toward AGY_PROMPT_TEXT_BYTES.
    const bigPdf: Message<unknown> = {
      ...userMessage('short note'),
      attachments: [
        {
          id: 'pdf-big',
          type: 'document',
          mimeType: 'application/pdf',
          data: 'A'.repeat(250_000),
          filename: 'large.pdf',
        },
      ],
    };
    const accepted = await runTurn(client, { message: bigPdf });
    expect(accepted.result.error).toBeUndefined();
    expect(children).toHaveLength(1);
  });

  it('re-checks AGY_PROMPT_TEXT_BYTES after downgrading resource.text when embeddedContext is false', async () => {
    const { client, children } = makeHarness(
      scripted(simpleReply, {
        promptCapabilities: { image: true, audio: false, embeddedContext: false },
      })
    );
    // Raw text fits at exactly 190,000 bytes, but `=== edge.txt ===\n` framing pushes it over.
    const borderMsg: Message<unknown> = {
      ...userMessage(''),
      attachments: [
        {
          id: 'txt-edge',
          type: 'text',
          mimeType: 'text/plain',
          data: Buffer.from('x'.repeat(AGY_PROMPT_TEXT_BYTES), 'utf8').toString('base64'),
          filename: 'edge.txt',
        },
      ],
    };
    const rejected = await runTurn(client, { message: borderMsg });
    expect(rejected.result.error?.message).toBe(
      `agy: the message is ${AGY_PROMPT_TEXT_BYTES + '=== edge.txt ===\n'.length} bytes of text and agy cuts off everything past about ${AGY_PROMPT_TEXT_BYTES}; shorten it or split it across turns`
    );
    expect(children[0].find('session/prompt')).toBeUndefined();

    // Session was released back to the pool.
    const next = await runTurn(client, { sessionId: SID, text: 'ok' });
    expect(next.result.textContent).toBe('hi');
    expect(children).toHaveLength(1);
  });

  it('dispose kills every held process', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));
    await runTurn(client);
    client.dispose();
    expect(children[0].killed).toBe(true);
  });
});

describe('agyVersionAtLeast', () => {
  it('compares the leading x.y.z numerically and treats anything else as too old', () => {
    const MIN = [1, 5, 28] as const;
    // Every part one below and one above the minimum, a lower part outgrowing
    // the minimum's, and multi-digit parts that a string compare would misorder.
    const releases = [
      [1, 5, 28],
      [0, 5, 28],
      [2, 5, 28],
      [1, 4, 28],
      [1, 6, 28],
      [1, 5, 27],
      [1, 5, 29],
      [1, 4, 99],
      [0, 9, 30],
      [1, 5, 100],
      [1, 10, 0],
      [10, 0, 0],
    ];
    const score = ([major, minor, patch]: readonly number[]) =>
      major * 1_000_000 + minor * 1_000 + patch;
    for (const release of releases) {
      const atLeast = score(release) >= score(MIN);
      for (const version of [release.join('.'), `${release.join('.')}-rc.1`]) {
        expect.soft(agyVersionAtLeast(version, MIN), version).toBe(atLeast);
      }
    }
    for (const version of ['1.5', '', 'dev', 'v1.5.29', undefined, 15, null]) {
      expect.soft(agyVersionAtLeast(version, MIN), String(version)).toBe(false);
    }
  });
});

describe('buildAgyPrompt', () => {
  it('leaves inline-injected files to the message text', () => {
    const message = userMessage('=== /a.txt ===\nalpha\n\nlook');
    message.content.injectedFiles = [{ path: '/a.txt', content: 'alpha' }];
    expect(buildAgyPrompt(message)).toEqual([
      { type: 'text', text: '=== /a.txt ===\nalpha\n\nlook' },
    ]);
  });

  it('maps all five attachment kinds to ACP prompt blocks and supports embeddedContext fallback', () => {
    const textContent = 'line 1\n日本語\n';
    const message: Message<unknown> = {
      ...userMessage('check all'),
      attachments: [
        { id: 'img-1', type: 'image', mimeType: 'image/png', data: 'QUJD' },
        { id: 'aud-1', type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==', filename: 'a.wav' },
        {
          id: 'txt-1',
          type: 'text',
          mimeType: 'text/markdown',
          data: Buffer.from(textContent, 'utf8').toString('base64'),
          filename: 'my notes.md',
        },
        {
          id: 'doc-1',
          type: 'document',
          mimeType: 'application/pdf',
          data: 'JVBERi0=',
        },
        {
          id: 'vid-1',
          type: 'video',
          mimeType: 'video/mp4',
          data: 'AAAA',
          filename: 'clip.mp4',
        },
      ],
    };

    expect(buildAgyPrompt(message)).toEqual([
      { type: 'image', mimeType: 'image/png', data: 'QUJD' },
      { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' },
      {
        type: 'resource',
        resource: {
          uri: 'attachment://my%20notes.md',
          mimeType: 'text/markdown',
          text: textContent,
        },
      },
      {
        type: 'resource',
        resource: {
          uri: 'attachment://doc-1.pdf',
          mimeType: 'application/pdf',
          blob: 'JVBERi0=',
        },
      },
      {
        type: 'resource',
        resource: {
          uri: 'attachment://clip.mp4',
          mimeType: 'video/mp4',
          blob: 'AAAA',
        },
      },
      { type: 'text', text: 'check all' },
    ]);

    expect(buildAgyPrompt(message, { embeddedContext: false })).toEqual([
      { type: 'image', mimeType: 'image/png', data: 'QUJD' },
      { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' },
      { type: 'text', text: `=== my notes.md ===\n${textContent}` },
      {
        type: 'resource',
        resource: {
          uri: 'attachment://doc-1.pdf',
          mimeType: 'application/pdf',
          blob: 'JVBERi0=',
        },
      },
      {
        type: 'resource',
        resource: {
          uri: 'attachment://clip.mp4',
          mimeType: 'video/mp4',
          blob: 'AAAA',
        },
      },
      { type: 'text', text: 'check all' },
    ]);
  });
});

describe.concurrent('AgyClient tools', () => {
  const echoTool: ClientSideTool = {
    name: 'echo',
    hostBridgeable: true,
    description: 'Echoes the text',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    execute: async input =>
      input.text === 'fail'
        ? { content: 'echo refused', isError: true }
        : { content: `echo:${String(input.text)}` },
  };
  interface ToolGate {
    started: Deferred;
    release: () => void;
    promise: Promise<void>;
  }

  function createToolGate(): ToolGate {
    const started = createDeferred();
    const done = createDeferred();
    return { started, release: done.resolve, promise: done.promise };
  }

  function makeSlowTool(gate?: ToolGate): ClientSideTool {
    return {
      name: 'slow',
      hostBridgeable: true,
      description: 'Takes a while',
      inputSchema: { type: 'object', properties: {}, required: [] },
      execute: async (_input, _options, context) => {
        gate?.started.resolve();
        await new Promise<void>(resolve => {
          if (context?.signal?.aborted) {
            resolve();
            return;
          }
          const onAbort = () => resolve();
          context?.signal?.addEventListener('abort', onAbort, { once: true });
          const finish = () => {
            context?.signal?.removeEventListener('abort', onAbort);
            resolve();
          };
          if (gate) {
            void gate.promise.then(finish);
          } else {
            const timer = setTimeout(finish, 20);
            context?.signal?.addEventListener('abort', () => clearTimeout(timer), { once: true });
          }
        });
        return { content: context?.signal?.aborted ? 'slow:aborted' : 'slow:done' };
      },
    };
  }
  const PAGE_LINE_BYTES = 50;
  const pageLines = (count: number): string =>
    Array.from(
      { length: count },
      (_, line) => `line ${String(line + 1).padStart(4, '0')} ${'x'.repeat(39)}\n`
    ).join('');
  function makePagesTool(gate?: ToolGate): ClientSideTool {
    return {
      name: 'pages',
      hostBridgeable: true,
      description: 'Returns numbered 50-byte lines',
      inputSchema: {
        type: 'object',
        properties: {
          lines: { type: 'number' },
          fail: { type: 'boolean' },
          slow: { type: 'boolean' },
        },
        required: ['lines'],
      },
      execute: async input => {
        if (input.slow) {
          gate?.started.resolve();
          await (gate ? gate.promise : new Promise(resolve => setTimeout(resolve, 20)));
        }
        return { content: pageLines(Number(input.lines)), isError: input.fail === true };
      },
    };
  }
  const sideEffects: ClientSideTool = {
    name: 'effects',
    hostBridgeable: true,
    description: 'Every loop side effect at once',
    inputSchema: { type: 'object', properties: {}, required: [] },
    execute: async () => ({
      content: 'done',
      chatMetadata: { name: 'Renamed' },
      breakLoop: { returnValue: 'the answer' },
      activeHook: null,
    }),
  };
  const hiddenTool: ClientSideTool = {
    name: 'secret',
    description: 'Not bridgeable',
    inputSchema: { type: 'object', properties: {}, required: [] },
    execute: async () => ({ content: 'nope' }),
  };

  function toolContext(gates?: { slow?: ToolGate; pages?: ToolGate }): ToolContext {
    const registry = new ClientSideToolRegistry();
    registry.registerAll([
      echoTool,
      makeSlowTool(gates?.slow),
      makePagesTool(gates?.pages),
      sideEffects,
      hiddenTool,
    ]);
    return { toolRegistry: registry } as unknown as ToolContext;
  }

  interface McpServerEntry {
    type: string;
    name: string;
    url: string;
    headers: { name: string; value: string }[];
  }

  function mcpEntry(agy: FakeAgy): McpServerEntry {
    const open = agy.find('session/new') ?? agy.find('session/resume');
    return (open!.params.mcpServers as McpServerEntry[])[0];
  }

  interface McpToolCallResult {
    content: { type?: string; text: string }[];
    isError?: boolean;
  }

  interface McpToolListResult {
    tools: { name: string; _meta?: unknown }[];
  }

  interface LoopbackMcpCaller {
    listTools(): Promise<McpToolListResult>;
    callTool(params: {
      name: string;
      arguments: Record<string, unknown>;
    }): Promise<McpToolCallResult>;
    close(): Promise<void>;
  }

  /**
   * Direct JSON-RPC caller against the real loopback `AgyMcpEndpoint`.
   * Full MCP SDK client handshake coverage lives in `agyMcpEndpoint.test.ts`;
   * posting JSON-RPC directly avoids undici fetch cold-start and repeated
   * 3-roundtrip handshakes on every tool-bridge test.
   */
  function createLoopbackMcpCaller(agy: FakeAgy): LoopbackMcpCaller {
    const entry = mcpEntry(agy);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...Object.fromEntries(entry.headers.map(header => [header.name, header.value])),
    };
    let nextId = 1;
    async function rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
      const res = await sendLoopbackRequest(entry.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: nextId++,
          method,
          params,
        }),
      });
      const sseLine = res.body.split('\n').find(line => line.startsWith('data: '));
      const envelope = JSON.parse(sseLine ? sseLine.slice(6) : res.body) as {
        result?: T;
        error?: { message?: string };
      };
      if (envelope.error) {
        throw new Error(envelope.error.message ?? 'MCP error');
      }
      return envelope.result!;
    }
    return {
      listTools: () => rpc<McpToolListResult>('tools/list', {}),
      callTool: params => rpc<McpToolCallResult>('tools/call', params),
      async close() {},
    };
  }

  function resultText(result: McpToolCallResult): string {
    return result.content[0].text;
  }

  it('passes no MCP server when no enabled tool is bridgeable', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));
    await runTurn(client, { enabledTools: ['secret'], toolContext: toolContext() });
    expect(children[0].find('session/new')!.params.mcpServers).toEqual([]);
  });

  it('serves the bridged tools eagerly over MCP with slim guidance in the system prompt', async () => {
    let listedTools: { name: string; _meta?: unknown }[] = [];
    const { client, children } = makeHarness(
      scripted(async (request, agy) => {
        const mcp = createLoopbackMcpCaller(agy);
        listedTools = (await mcp.listTools()).tools.map(tool => ({
          name: tool.name,
          _meta: tool._meta,
        }));
        await mcp.close();
        simpleReply(request, agy);
      })
    );
    await runTurn(client, {
      systemPrompt: 'Be terse.',
      enabledTools: ['echo', 'secret'],
      toolContext: toolContext(),
    });

    const entry = mcpEntry(children[0]);
    expect(entry.type).toBe('http');
    expect(entry.name).toBe('gremlin');
    expect(entry.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f]{64}$/);
    expect(entry.headers).toEqual([
      { name: 'Authorization', value: `Bearer ${entry.url.split('/').pop()}` },
    ]);
    expect(listedTools).toEqual([
      { name: 'echo', _meta: AGY_EAGER_TOOL_META },
      { name: 'await_result', _meta: AGY_EAGER_TOOL_META },
      { name: 'read_more', _meta: AGY_EAGER_TOOL_META },
    ]);

    const append = (
      children[0].find('session/new')!.params._meta as {
        antigravity: { systemPrompt: { append: string } };
      }
    ).antigravity.systemPrompt.append;
    expect(append.startsWith('Be terse.\n\n# Tools\n\n')).toBe(true);
    expect(append).toContain('mcp_gremlin_<name>');
    expect(append).toContain('await_result');
    expect(append).toContain('read_more');
    expect(append).not.toContain('call_mcp_tool');
    expect(append).not.toContain('Parameters (JSON Schema)');
    expect(append).not.toContain('secret');
  });

  it('renders a tool call between the text around it and returns its side effects', async () => {
    let toolAnswer = '';
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        agy.update(SID, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'before ' },
        });
        const mcp = createLoopbackMcpCaller(agy);
        toolAnswer = resultText(await mcp.callTool({ name: 'echo', arguments: { text: 'x' } }));
        await mcp.callTool({ name: 'effects', arguments: {} });
        await mcp.close();
        agy.update(SID, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'after' },
        });
        agy.reply(request, { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } });
      })
    );
    const { chunks, result } = await runTurn(client, {
      enabledTools: ['echo', 'effects'],
      toolContext: toolContext(),
    });

    expect(toolAnswer).toBe('echo:x');
    expect(chunks.filter(chunk => chunk.type !== 'token_usage')).toEqual([
      { type: 'agy_session', sessionId: SID },
      { type: 'content.start' },
      { type: 'content', content: 'before ' },
      { type: 'content.end' },
      { type: 'tool_use', id: 'mcp_gremlin_1', name: 'echo', input: { text: 'x' } },
      {
        type: 'tool_result',
        tool_use_id: 'mcp_gremlin_1',
        name: 'echo',
        content: 'echo:x',
        isError: undefined,
      },
      { type: 'tool_use', id: 'mcp_gremlin_2', name: 'effects', input: {} },
      {
        type: 'tool_result',
        tool_use_id: 'mcp_gremlin_2',
        name: 'effects',
        content: 'done',
        isError: undefined,
      },
      { type: 'content.start' },
      { type: 'content', content: 'after' },
      { type: 'content.end' },
    ]);
    expect(result.textContent).toBe('before after');
    expect(result.chatMetadata).toEqual({ name: 'Renamed' });
    expect(result.providerExtra).toEqual({
      bridgedReturnValue: 'the answer',
      bridgedActiveHook: null,
    });
  });

  it("shows agy's own tool calls as raw blocks, and bridged calls once", async () => {
    const call = (
      toolCallId: string,
      name: string,
      args: unknown,
      status: string,
      out?: string
    ) => ({
      sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
      toolCallId,
      name,
      args,
      status,
      ...(out === undefined ? {} : { rawOutput: out }),
    });
    const ours = { Arguments: { text: 'x' }, ServerName: 'gremlin', ToolName: 'echo' };
    const theirs = { Arguments: {}, ServerName: 'other', ToolName: 'x' };
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        const mcp = createLoopbackMcpCaller(agy);
        // Bridged: agy announces the call before it reaches us.
        agy.update(SID, call('c1', 'call_mcp_tool', ours, 'in_progress'));
        await mcp.callTool({ name: 'echo', arguments: { text: 'x' } });
        agy.update(SID, call('c1', 'call_mcp_tool', ours, 'completed', 'echo:x'));
        // agy's own tool, and a call to a server that isn't ours.
        agy.update(SID, call('c2', 'manage_task', { Action: 'list' }, 'in_progress'));
        agy.update(SID, call('c2', 'manage_task', { Action: 'list' }, 'completed'));
        agy.update(SID, call('c3', 'call_mcp_tool', theirs, 'in_progress'));
        agy.update(SID, call('c3', 'call_mcp_tool', theirs, 'failed', 'tool x is not enabled'));
        // Never finished: a permission we refused.
        agy.update(SID, call('c4', 'run_command', { CommandLine: 'ls' }, 'pending'));
        await mcp.close();
        simpleReply(request, agy);
      })
    );
    const { chunks } = await runTurn(client, {
      enabledTools: ['echo'],
      toolContext: toolContext(),
    });

    const raw = (name: string, id: string, block: unknown) => ({
      type: 'unknown_block',
      blockType: 'agy_tool_call',
      name,
      id,
      json: JSON.stringify(block, null, 2),
    });
    expect(chunks.filter(chunk => chunk.type !== 'token_usage').slice(1)).toEqual([
      { type: 'tool_use', id: 'mcp_gremlin_1', name: 'echo', input: { text: 'x' } },
      {
        type: 'tool_result',
        tool_use_id: 'mcp_gremlin_1',
        name: 'echo',
        content: 'echo:x',
        isError: undefined,
      },
      raw('manage_task', 'c2', {
        name: 'manage_task',
        args: { Action: 'list' },
        status: 'completed',
      }),
      raw('call_mcp_tool', 'c3', {
        name: 'call_mcp_tool',
        args: theirs,
        status: 'failed',
        output: 'tool x is not enabled',
      }),
      { type: 'content.start' },
      { type: 'content', content: 'hi' },
      { type: 'content.end' },
      raw('run_command', 'c4', {
        name: 'run_command',
        args: { CommandLine: 'ls' },
        status: 'pending',
      }),
    ]);
  });

  it('flags a result agy saved to a file in place of handing it to the model', async () => {
    const saved = (name: string, args: Record<string, unknown>) => ({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c',
      name,
      args,
      status: 'completed',
      rawOutput: 'file:///brain/output.txt',
      content: [
        {
          type: 'content',
          content: { type: 'resource_link', uri: 'file:///brain/output.txt' },
        },
      ],
    });
    const slowGate = createToolGate();
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        const mcp = createLoopbackMcpCaller(agy);
        // Delivered whole: a finished update with the text, no link.
        await mcp.callTool({ name: 'echo', arguments: { text: 'a', pad: 1 } });
        agy.update(SID, {
          sessionUpdate: 'tool_call_update',
          name: 'call_mcp_tool',
          args: { Arguments: { pad: 1, text: 'a' }, ServerName: 'gremlin', ToolName: 'echo' },
          status: 'completed',
          rawOutput: 'echo:a',
        });
        // Saved: agy reports the arguments in its own key order.
        await mcp.callTool({ name: 'echo', arguments: { text: 'b', pad: 1 } });
        agy.update(
          SID,
          saved('call_mcp_tool', {
            Arguments: { pad: 1, text: 'b' },
            ServerName: 'gremlin',
            ToolName: 'echo',
          })
        );
        // Saved, on a session that has the tools declared directly.
        await mcp.callTool({ name: 'echo', arguments: { text: 'c' } });
        agy.update(SID, saved('mcp_gremlin_echo', { text: 'c' }));
        // Saved, collected through await_result.
        const answer = resultText(await mcp.callTool({ name: 'slow', arguments: {} }));
        const id = /call id "([^"]+)"/.exec(answer)?.[1];
        slowGate.release();
        await new Promise(resolve => setImmediate(resolve));
        while (
          resultText(await mcp.callTool({ name: 'await_result', arguments: { id } })).includes(
            'still running'
          )
        );
        agy.update(
          SID,
          saved('call_mcp_tool', {
            Arguments: { id },
            ServerName: 'gremlin',
            ToolName: 'await_result',
          })
        );
        // Not ours: another server's saved output, and agy's own tool.
        agy.update(
          SID,
          saved('call_mcp_tool', {
            Arguments: { text: 'b' },
            ServerName: 'other',
            ToolName: 'echo',
          })
        );
        agy.update(SID, saved('view_file', { text: 'b' }));
        await mcp.close();
        simpleReply(request, agy);
      }),
      { toolWaitMs: 1 }
    );
    const { chunks } = await runTurn(client, {
      enabledTools: ['echo', 'slow'],
      toolContext: toolContext({ slow: slowGate }),
    });

    const flagged = chunks.filter(chunk => chunk.type === 'tool_result_annotation');
    expect(flagged.map(chunk => chunk.tool_use_id)).toEqual([
      'mcp_gremlin_2',
      'mcp_gremlin_3',
      'mcp_gremlin_4',
    ]);
    expect(flagged[0].modelDelivery).toEqual({
      status: 'replaced',
      detail: "agy saves an output over 10 KB to a file this agent can't read; this one is 6 chars",
    });
    // Each flag follows the result it marks.
    const order = chunks.map(chunk =>
      chunk.type === 'tool_result' || chunk.type === 'tool_result_annotation'
        ? `${chunk.type}:${chunk.tool_use_id}`
        : ''
    );
    for (const id of ['mcp_gremlin_2', 'mcp_gremlin_3', 'mcp_gremlin_4']) {
      expect(order.indexOf(`tool_result:${id}`)).toBeLessThan(
        order.indexOf(`tool_result_annotation:${id}`)
      );
    }
  });

  it('flags a call agy failed to deliver, not a tool that answered with its own error', async () => {
    const failed = (text: string, rawOutput: string) => ({
      sessionUpdate: 'tool_call_update',
      name: 'call_mcp_tool',
      args: { Arguments: { text }, ServerName: 'gremlin', ToolName: 'echo' },
      status: 'failed',
      rawOutput,
    });
    const slowGate = createToolGate();
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        const mcp = createLoopbackMcpCaller(agy);
        // The tool's own error, passed on as it is.
        await mcp.callTool({ name: 'echo', arguments: { text: 'fail' } });
        agy.update(SID, failed('fail', 'echo refused'));
        // Our result never arrived.
        await mcp.callTool({ name: 'echo', arguments: { text: 'a' } });
        agy.update(SID, failed('a', 'calling "tools/call": EOF'));
        // agy gave up while the tool was still running.
        const slow = mcp.callTool({ name: 'slow', arguments: {} });
        await slowGate.started.promise;
        agy.update(SID, {
          sessionUpdate: 'tool_call_update',
          name: 'call_mcp_tool',
          args: { Arguments: {}, ServerName: 'gremlin', ToolName: 'slow' },
          status: 'failed',
          rawOutput: 'context deadline exceeded',
        });
        slowGate.release();
        await slow;
        // A call that never reached the bridge has no block to flag.
        agy.update(SID, failed('never', 'rejected by transport'));
        await mcp.close();
        simpleReply(request, agy);
      })
    );
    const { chunks } = await runTurn(client, {
      enabledTools: ['echo', 'slow'],
      toolContext: toolContext({ slow: slowGate }),
    });

    const marks = chunks.filter(
      chunk => chunk.type === 'tool_result' || chunk.type === 'tool_result_annotation'
    );
    expect(
      marks.map(chunk =>
        chunk.type === 'tool_result_annotation'
          ? [chunk.tool_use_id, chunk.modelDelivery]
          : chunk.tool_use_id
      )
    ).toEqual([
      'mcp_gremlin_1',
      'mcp_gremlin_2',
      ['mcp_gremlin_2', { status: 'error', detail: 'calling "tools/call": EOF' }],
      'mcp_gremlin_3',
      ['mcp_gremlin_3', { status: 'error', detail: 'context deadline exceeded' }],
    ]);
  });

  it('answers "still running" before agy gives up, then hands the result to await_result', async () => {
    const answers: string[] = [];
    const slowGate = createToolGate();
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        const mcp = createLoopbackMcpCaller(agy);
        answers.push(resultText(await mcp.callTool({ name: 'slow', arguments: {} })));
        const id = /call id "([^"]+)"/.exec(answers[0])?.[1];
        // Exercise one "still running" poll on await_result, then unblock the tool.
        const stillWaiting = resultText(
          await mcp.callTool({ name: 'await_result', arguments: { id } })
        );
        expect(stillWaiting).toContain('still running');
        slowGate.release();
        await new Promise(resolve => setImmediate(resolve));
        answers.push(resultText(await mcp.callTool({ name: 'await_result', arguments: { id } })));
        answers.push(
          resultText(await mcp.callTool({ name: 'await_result', arguments: { id: 'nope' } }))
        );
        await mcp.close();
        simpleReply(request, agy);
      }),
      { toolWaitMs: 1 }
    );
    const { chunks } = await runTurn(client, {
      enabledTools: ['slow'],
      toolContext: toolContext({ slow: slowGate }),
    });

    expect(answers[0]).toBe(
      'slow is still running (call id "call-1"). Call await_result with {"id": "call-1"} to keep waiting for its result. Do not call slow again for this request.'
    );
    expect(answers[1]).toBe('slow:done');
    expect(answers[2]).toBe('No running call has the id "nope".');
    // One tool block for the call, none for the waiting.
    expect(chunks.filter(chunk => chunk.type === 'tool_use')).toHaveLength(1);
    expect(chunks.filter(chunk => chunk.type === 'tool_result')).toEqual([
      expect.objectContaining({ name: 'slow', content: 'slow:done' }),
    ]);
  });

  const readMoreUpdate = (id: string, rawOutput: string) => ({
    sessionUpdate: 'tool_call_update',
    toolCallId: `read-${rawOutput.length}`,
    name: 'call_mcp_tool',
    args: { Arguments: { id }, ServerName: 'gremlin', ToolName: 'read_more' },
    status: 'completed',
    rawOutput,
  });
  const FOOTER = /\n\[Part (\d+) of (\d+)\. [^\n]*\]$/;

  it('sends a result over 10 KB in parts the model pages through with read_more', async () => {
    const answers: string[] = [];
    const extra: string[] = [];
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        const mcp = createLoopbackMcpCaller(agy);
        const read = async (args: Record<string, unknown>) =>
          resultText(await mcp.callTool({ name: 'read_more', arguments: args }));
        answers.push(resultText(await mcp.callTool({ name: 'pages', arguments: { lines: 600 } })));
        while (!answers[answers.length - 1].endsWith('End of output.]')) {
          answers.push(await read({ id: 'out-1' }));
          agy.update(SID, readMoreUpdate('out-1', answers[answers.length - 1]));
        }
        extra.push(await read({ id: 'out-1' }));
        extra.push(await read({ id: 'out-1', part: 2 }));
        extra.push(await read({ id: 'out-1', part: 9 }));
        extra.push(await read({ id: 'out-1', part: 1.5 }));
        extra.push(await read({ id: 'out-7' }));
        // A result that fits goes out whole.
        extra.push(resultText(await mcp.callTool({ name: 'pages', arguments: { lines: 200 } })));
        await mcp.close();
        simpleReply(request, agy);
      })
    );
    const { chunks } = await runTurn(client, {
      enabledTools: ['pages'],
      toolContext: toolContext(),
    });

    expect(answers).toHaveLength(4);
    for (const answer of answers) expect(Buffer.byteLength(answer)).toBeLessThanOrEqual(10_000);
    expect(answers[0].slice(answers[0].lastIndexOf('[Part'))).toBe(
      '[Part 1 of 4. 20,200 bytes not shown yet. Call read_more with {"id": "out-1"} for part 2.]'
    );
    expect(answers[3].slice(answers[3].lastIndexOf('[Part'))).toBe('[Part 4 of 4. End of output.]');
    expect(answers.map(answer => answer.replace(FOOTER, '')).join('\n') + '\n').toBe(
      pageLines(600)
    );

    expect(extra[0]).toBe(
      'All 4 parts of this output were already read. Pass "part" to read one again.'
    );
    expect(extra[1]).toBe(answers[1].replace(FOOTER, '\n[Part 2 of 4. End of output.]'));
    expect(extra[2]).toBe('This output has parts 1 to 4.');
    expect(extra[3]).toBe('This output has parts 1 to 4.');
    expect(extra[4]).toBe('No stored output has the id "out-7". Call the tool again.');
    expect(extra[5]).toBe(pageLines(200));

    // The block shows the whole result; the paging adds no block and no flag.
    expect(chunks.filter(chunk => chunk.type === 'tool_result')).toEqual([
      expect.objectContaining({ name: 'pages', content: pageLines(600) }),
      expect.objectContaining({ name: 'pages', content: pageLines(200) }),
    ]);
    expect(chunks.filter(chunk => chunk.type === 'unknown_block')).toEqual([]);
    expect(chunks.filter(chunk => chunk.type === 'tool_result_annotation')).toEqual([]);
  });

  it('flags a long result the model stopped reading', async () => {
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        const mcp = createLoopbackMcpCaller(agy);
        await mcp.callTool({ name: 'pages', arguments: { lines: 600 } });
        await mcp.callTool({ name: 'read_more', arguments: { id: 'out-1', part: 3 } });
        // Read to the end: no flag.
        await mcp.callTool({ name: 'pages', arguments: { lines: 250 } });
        await mcp.callTool({ name: 'read_more', arguments: { id: 'out-2' } });
        await mcp.close();
        simpleReply(request, agy);
      })
    );
    const { chunks } = await runTurn(client, {
      enabledTools: ['pages'],
      toolContext: toolContext(),
    });

    expect(chunks.filter(chunk => chunk.type === 'tool_result_annotation')).toEqual([
      {
        type: 'tool_result_annotation',
        tool_use_id: 'mcp_gremlin_1',
        modelDelivery: { status: 'partial', detail: '2 of 4 parts, 19,600 of 30,000 bytes' },
      },
    ]);
  });

  it('splits a long result collected through await_result', async () => {
    const answers: string[] = [];
    const pagesGate = createToolGate();
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        const mcp = createLoopbackMcpCaller(agy);
        const first = resultText(
          await mcp.callTool({ name: 'pages', arguments: { lines: 600, slow: true } })
        );
        const id = /call id "([^"]+)"/.exec(first)?.[1];
        pagesGate.release();
        await new Promise(resolve => setImmediate(resolve));
        const answer = resultText(await mcp.callTool({ name: 'await_result', arguments: { id } }));
        answers.push(first, answer);
        await mcp.close();
        simpleReply(request, agy);
      }),
      { toolWaitMs: 1 }
    );
    await runTurn(client, {
      enabledTools: ['pages'],
      toolContext: toolContext({ pages: pagesGate }),
    });

    expect(answers[0]).toContain('still running');
    expect(answers[1].startsWith('line 0001 ')).toBe(true);
    expect(answers[1]).toContain('[Part 1 of 4. ');
    expect(answers[1]).toContain('{"id": "out-1"}');
  });

  it('sends a long error result whole and flags it only past what agy delivers', async () => {
    const savedError = (lines: number) => ({
      sessionUpdate: 'tool_call_update',
      name: 'call_mcp_tool',
      args: { Arguments: { fail: true, lines }, ServerName: 'gremlin', ToolName: 'pages' },
      status: 'failed',
      rawOutput: 'file:///brain/output.txt',
      content: [
        { type: 'content', content: { type: 'resource_link', uri: 'file:///brain/output.txt' } },
      ],
    });
    const sizes: number[] = [];
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        const mcp = createLoopbackMcpCaller(agy);
        for (const lines of [600, 1000]) {
          const answer = await mcp.callTool({ name: 'pages', arguments: { lines, fail: true } });
          expect(answer.isError).toBe(true);
          sizes.push(Buffer.byteLength(resultText(answer)));
          agy.update(SID, savedError(lines));
        }
        await mcp.close();
        simpleReply(request, agy);
      })
    );
    const { chunks } = await runTurn(client, {
      enabledTools: ['pages'],
      toolContext: toolContext(),
    });

    expect(sizes).toEqual([600 * PAGE_LINE_BYTES, 1000 * PAGE_LINE_BYTES]);
    expect(chunks.filter(chunk => chunk.type === 'tool_result_annotation')).toEqual([
      {
        type: 'tool_result_annotation',
        tool_use_id: 'mcp_gremlin_2',
        modelDelivery: {
          status: 'truncated',
          detail: 'agy cuts an error result at about 48 KB; this one is 50000 bytes',
        },
      },
    ]);
  });

  it('aborts a running tool when the turn is aborted', async () => {
    const controller = new AbortController();
    const slowGate = createToolGate();
    let toolAnswer: Promise<string> | undefined;
    const { client } = makeHarness((request, agy) => {
      if (request.method === 'session/cancel') {
        const prompt = agy.find('session/prompt')!;
        void toolAnswer!.then(() => agy.reply(prompt, { stopReason: 'cancelled' }));
        return;
      }
      scripted(async () => {
        const mcp = createLoopbackMcpCaller(agy);
        toolAnswer = mcp.callTool({ name: 'slow', arguments: {} }).then(resultText);
        await slowGate.started.promise;
        controller.abort();
      })(request, agy);
    });
    await runTurn(client, {
      signal: controller.signal,
      enabledTools: ['slow'],
      toolContext: toolContext({ slow: slowGate }),
    });
    expect(await toolAnswer).toBe('slow:aborted');
  });

  it('approves permission for its own MCP server only', async () => {
    const options = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ];
    const ask = (agy: FakeAgy, id: number, name: string, args: Record<string, unknown>) =>
      agy.send({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: { sessionId: SID, toolCall: { name, args }, options },
      });
    const { client, children } = makeHarness(
      scripted((request, agy) => {
        ask(agy, 901, 'call_mcp_tool', { ServerName: 'gremlin', ToolName: 'echo' });
        ask(agy, 902, 'call_mcp_tool', { ServerName: 'other', ToolName: 'echo' });
        ask(agy, 903, 'run_command', { CommandLine: 'ls' });
        setImmediate(() => simpleReply(request, agy));
      })
    );
    await runTurn(client, { enabledTools: ['echo'], toolContext: toolContext() });
    const outcome = (id: number) =>
      (children[0].clientReplies.find(reply => reply.id === id)!.result as { outcome: unknown })
        .outcome;
    expect(outcome(901)).toEqual({ outcome: 'selected', optionId: 'allow' });
    expect(outcome(902)).toEqual({ outcome: 'cancelled' });
    expect(outcome(903)).toEqual({ outcome: 'cancelled' });
  });

  it('restarts the process when the tool set changes and reuses it when it does not', async () => {
    const { client, children } = makeHarness(scripted(simpleReply));
    const context = toolContext();
    await runTurn(client, { enabledTools: ['echo'], toolContext: context });
    await runTurn(client, { sessionId: SID, enabledTools: ['echo'], toolContext: context });
    expect(children).toHaveLength(1);

    await runTurn(client, { sessionId: SID, enabledTools: ['echo', 'slow'], toolContext: context });
    expect(children).toHaveLength(2);
    expect(children[0].killed).toBe(true);
    expect(children[1].methods()).toContain('session/resume');
    expect(mcpEntry(children[1]).url).not.toBe(mcpEntry(children[0]).url);
  });

  it('rejects MCP requests without the token, and tool calls between turns', async () => {
    let entry: McpServerEntry | undefined;
    let mcp: LoopbackMcpCaller | undefined;
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        entry = mcpEntry(agy);
        mcp = createLoopbackMcpCaller(agy);
        simpleReply(request, agy);
      })
    );
    await runTurn(client, { enabledTools: ['echo'], toolContext: toolContext() });

    const between = await mcp!.callTool({ name: 'echo', arguments: { text: 'x' } });
    expect(between.isError).toBe(true);
    expect(resultText(between)).toBe('No turn is running for this session.');
    await mcp!.close();

    const post = (url: string, authorization: string) =>
      sendLoopbackRequest(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization },
        body: '{}',
      }).then(response => response.status);
    const bearer = entry!.headers[0].value;
    expect(await post(entry!.url.replace(/[0-9a-f]{64}$/, 'f'.repeat(64)), bearer)).toBe(404);
    expect(await post(entry!.url, 'Bearer wrong')).toBe(401);
    expect(
      await sendLoopbackRequest(entry!.url, { headers: { authorization: bearer } }).then(
        r => r.status
      )
    ).toBe(405);
  });

  it('correlates eager mcp_gremlin_* updates carrying toolSummary without duplicating blocks', async () => {
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        const mcp = createLoopbackMcpCaller(agy);
        // Eager agy 1.5.23 sends toolSummary on ACP updates while stripping it from MCP tools/call.
        agy.update(SID, {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          name: 'mcp_gremlin_echo',
          args: { text: 'hello', toolSummary: 'Echo hello' },
          status: 'in_progress',
        });
        await mcp.callTool({ name: 'echo', arguments: { text: 'hello' } });
        agy.update(SID, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c1',
          name: 'mcp_gremlin_echo',
          args: { text: 'hello', toolSummary: 'Echo hello' },
          status: 'completed',
          rawOutput:
            "The tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/out.txt",
        });
        await mcp.close();
        simpleReply(request, agy);
      })
    );
    const { chunks } = await runTurn(client, {
      enabledTools: ['echo'],
      toolContext: toolContext(),
    });
    expect(chunks.filter(chunk => chunk.type === 'unknown_block')).toEqual([]);
    expect(chunks.filter(chunk => chunk.type === 'tool_result_annotation')).toEqual([
      {
        type: 'tool_result_annotation',
        tool_use_id: 'mcp_gremlin_1',
        modelDelivery: {
          status: 'replaced',
          detail:
            "agy saves an output over 10 KB to a file this agent can't read; this one is 10 chars",
        },
      },
    ]);
  });

  it('correlates duplicate identical-input calls in FIFO order for savedToFile, failed, and partialOutputs', async () => {
    const saved = (toolCallId: string, text: string) => ({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      name: 'mcp_gremlin_echo',
      args: { text, toolSummary: `Echo ${text}` },
      status: 'completed',
      content: [{ type: 'content', content: { type: 'resource_link', uri: 'file:///out.txt' } }],
    });
    const { client } = makeHarness(
      scripted(async (request, agy) => {
        const mcp = createLoopbackMcpCaller(agy);
        // Duplicate echo('dup'): first succeeds normally, second savedToFile, third savedToFile.
        await mcp.callTool({ name: 'echo', arguments: { text: 'dup' } });
        agy.update(SID, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'e1',
          name: 'mcp_gremlin_echo',
          args: { text: 'dup', toolSummary: 'First' },
          status: 'completed',
          rawOutput: 'echo:dup',
        });
        await mcp.callTool({ name: 'echo', arguments: { text: 'dup' } });
        agy.update(SID, saved('e2', 'dup'));
        await mcp.callTool({ name: 'echo', arguments: { text: 'dup' } });
        agy.update(SID, saved('e3', 'dup'));

        // Duplicate echo('err'): both fail in delivery -> both get flagged in order.
        await mcp.callTool({ name: 'echo', arguments: { text: 'err' } });
        agy.update(SID, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'f1',
          name: 'mcp_gremlin_echo',
          args: { text: 'err' },
          status: 'failed',
          rawOutput: 'EOF 1',
        });
        await mcp.callTool({ name: 'echo', arguments: { text: 'err' } });
        agy.update(SID, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'f2',
          name: 'mcp_gremlin_echo',
          args: { text: 'err' },
          status: 'failed',
          rawOutput: 'EOF 2',
        });

        // Duplicate pages(250): first fully read, second stopped at part 1, third stopped at part 1.
        await mcp.callTool({ name: 'pages', arguments: { lines: 250 } });
        await mcp.callTool({ name: 'read_more', arguments: { id: 'out-1' } });
        await mcp.callTool({ name: 'pages', arguments: { lines: 250 } });
        await mcp.callTool({ name: 'pages', arguments: { lines: 250 } });
        await mcp.close();
        simpleReply(request, agy);
      })
    );
    const { chunks } = await runTurn(client, {
      enabledTools: ['echo', 'pages'],
      toolContext: toolContext(),
    });
    const annotations = chunks
      .filter(chunk => chunk.type === 'tool_result_annotation')
      .map(chunk => [chunk.tool_use_id, chunk.modelDelivery.status, chunk.modelDelivery.detail]);
    expect(annotations).toEqual([
      // mcp_gremlin_1 (normal) skipped; 2 and 3 flagged replaced.
      [
        'mcp_gremlin_2',
        'replaced',
        "agy saves an output over 10 KB to a file this agent can't read; this one is 8 chars",
      ],
      [
        'mcp_gremlin_3',
        'replaced',
        "agy saves an output over 10 KB to a file this agent can't read; this one is 8 chars",
      ],
      // mcp_gremlin_4 and 5 each get their own distinct error detail.
      ['mcp_gremlin_4', 'error', 'EOF 1'],
      ['mcp_gremlin_5', 'error', 'EOF 2'],
      // mcp_gremlin_6 (pages, fully read) skipped; 7 and 8 flagged partial.
      ['mcp_gremlin_7', 'partial', '1 of 2 parts, 9,800 of 12,500 bytes'],
      ['mcp_gremlin_8', 'partial', '1 of 2 parts, 9,800 of 12,500 bytes'],
    ]);
  });
});
