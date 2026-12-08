/**
 * agy's transport for the tool bridge (`toolBridge.ts`) and hook control
 * plane: a single loopback HTTP server on 127.0.0.1 serving both:
 * - `POST /mcp/<token>`: Streamable HTTP MCP server pointed to by `mcpServers`
 *   on `session/new` / `session/resume` / `session/fork`. Each process gets its
 *   own random token in the URL path and bearer header.
 * - `POST /hook/<hookToken>`: authenticated hook endpoint invoked by the
 *   workspace's `.agents/gremlin-hook.cjs` for `PreToolUse`, `PostToolUse`,
 *   and `Stop`, keyed per active turn by `conversationId` (ACP `sessionId`).
 *
 * The listener is separate from the app's WebSocket port, so a reverse proxy
 * in front of the app never exposes it.
 *
 * Probed on agy 1.5.23:
 * - Returning `_meta: { 'antigravity/alwaysLoad': true }` on every tool in
 *   `tools/list` causes agy to declare the tools directly as
 *   `mcp_gremlin_<name>` with their full JSON Schemas (no `call_mcp_tool` or
 *   raw schema dump in the system prompt).
 * - agy drops an MCP call after 180 s and nothing lifts that, so a call still
 *   running after `waitMs` answers "still running" and the model collects the
 *   result with `await_result`.
 * - agy still truncates a non-error MCP result over 10,240 UTF-8 bytes even
 *   when eagerly loaded, so longer results go out in parts paged with
 *   `read_more`. Error results are exempt up to ~48 KB and go out unsplit.
 */

import { randomBytes } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  MCP_SERVER_NAME,
  serveToolsOverMcp,
  type ToolBridge,
  type ToolBridgeDefinition,
} from './toolBridge';

export const AGY_AWAIT_TOOL = 'await_result';
/** Under agy's 180 s MCP deadline, with room for the reply to travel. */
export const AGY_TOOL_WAIT_MS = 150_000;
export const AGY_READ_MORE_TOOL = 'read_more';
/**
 * One answer's size in UTF-8 bytes, footer included. agy's own cut starts at
 * 10,163 bytes: its `Created At` / `Completed At` header counts toward 10,240.
 */
export const AGY_RESULT_PART_BYTES = 10_000;
/** Env vars passed to spawned `agy acp` processes for the workspace hook script. */
export const AGY_HOOK_URL_ENV = 'GREMLIN_AGY_HOOK_URL';
export const AGY_HOOK_TOKEN_ENV = 'GREMLIN_AGY_HOOK_TOKEN';
/** Tool `_meta` that asks agy 1.5.23+ to load MCP tool schemas eagerly. */
export const AGY_EAGER_TOOL_META: Readonly<Record<string, unknown>> = {
  'antigravity/alwaysLoad': true,
};
/** Room kept in each part for the footer that says how to get the next one. */
const PART_FOOTER_BYTES = 200;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const WEB_SEARCH_DENY_REASON = 'Web search is turned off for this chat.';

const AWAIT_DEFINITION: ToolBridgeDefinition = {
  name: AGY_AWAIT_TOOL,
  description:
    'Keep waiting for a tool call that answered "still running". Returns its result, or "still running" again.',
  input_schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The call id from the "still running" answer.' },
    },
    required: ['id'],
  },
};

const READ_MORE_DEFINITION: ToolBridgeDefinition = {
  name: AGY_READ_MORE_TOOL,
  description:
    'Read the next part of a tool result that was too long for one answer. Such a result ends with a "[Part 1 of N ...]" line carrying its id.',
  input_schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The output id from the "[Part ...]" line.' },
      part: {
        type: 'number',
        description: 'Part number to read, starting at 1. Omit for the next unread part.',
      },
    },
    required: ['id'],
  },
};

/** The bridged definitions plus the `await_result` and `read_more` continuation tools. */
export function agyToolDefinitions(definitions: ToolBridgeDefinition[]): ToolBridgeDefinition[] {
  return definitions.length > 0 ? [...definitions, AWAIT_DEFINITION, READ_MORE_DEFINITION] : [];
}

/**
 * Cut `text` into parts of at most `partBytes` UTF-8 bytes (4 or more), each
 * ending on a line break where one fits. A longer line is cut between
 * characters. The parts join back into `text`.
 */
export function splitToolOutput(text: string, partBytes: number): string[] {
  const bytes = Buffer.from(text, 'utf8');
  const parts: string[] = [];
  let start = 0;
  while (bytes.length - start > partBytes) {
    let end = start + partBytes;
    const lineBreak = bytes.lastIndexOf(0x0a, end - 1);
    if (lineBreak >= start) {
      end = lineBreak + 1;
    } else {
      // Back off a UTF-8 continuation byte: never split inside a character.
      while ((bytes[end] & 0xc0) === 0x80) end--;
    }
    parts.push(bytes.toString('utf8', start, end));
    start = end;
  }
  parts.push(bytes.toString('utf8', start));
  return parts;
}

const formatCount = (count: number): string => count.toLocaleString('en-US');

interface PagedOutput {
  /** 0-based ordinal matching the bridged call's position in the turn. */
  callIndex: number;
  name: string;
  input: Record<string, unknown>;
  parts: string[];
  /** Indexes of the parts the model was handed. */
  read: Set<number>;
}

/** A long result the model stopped reading before the end. */
export interface AgyPartialOutput {
  callIndex: number;
  name: string;
  input: Record<string, unknown>;
  readParts: number;
  totalParts: number;
  readBytes: number;
  totalBytes: number;
}

export interface AgyWebSearchCitation {
  title?: string;
  url: string;
}

export interface AgyStopHookReport {
  terminationReason: string;
  error: string;
}

export interface AgyTurnHooks {
  webSearchAllowed: boolean;
  onSearchResults?: (toolCallId: string, citations: AgyWebSearchCitation[]) => void;
  onStop?: (report: AgyStopHookReport) => void;
}

/**
 * Parse citation links from agy's `PostToolUse` `search_web` result string.
 * agy formats sources under a `Sources:` heading as `[1] [label](https://...)`.
 */
export function parseSearchWebCitations(result: string): AgyWebSearchCitation[] {
  const lines = result.split(/\r?\n/);
  const sourcesIndex = lines.findIndex(line => /^Sources:\s*$/i.test(line.trim()));
  if (sourcesIndex === -1) return [];
  const citations: AgyWebSearchCitation[] = [];
  const seen = new Set<string>();
  for (let i = sourcesIndex + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      if (citations.length > 0) break;
      continue;
    }
    const match = /^\[\d+\]\s+\[(.*)\]\((https?:\/\/\S+)\)$/.exec(line);
    if (!match) {
      if (citations.length > 0) break;
      continue;
    }
    const title = match[1].trim();
    const url = match[2];
    if (seen.has(url)) continue;
    seen.add(url);
    citations.push(title ? { title, url } : { url });
  }
  return citations;
}

/**
 * Concise system-prompt note for the `await_result` / `read_more` helpers.
 * With `antigravity/alwaysLoad`, agy exposes the full MCP tool schemas
 * directly as `mcp_gremlin_<name>`, so the prompt no longer dumps raw JSON
 * Schemas or `call_mcp_tool` boilerplate.
 */
export function agyToolsPrompt(definitions: ToolBridgeDefinition[]): string {
  if (definitions.length === 0) return '';
  return [
    '# Tools',
    `Your Gremlin tools are declared directly as mcp_${MCP_SERVER_NAME}_<name>. If a tool call answers "still running" with a call id, call ${AGY_AWAIT_TOOL} with that id to keep waiting instead of repeating the call. If a tool result ends with a "[Part 1 of N ...]" line, call ${AGY_READ_MORE_TOOL} with its id to read subsequent parts.`,
  ].join('\n\n');
}

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

/** One turn's tool calls, each answered within agy's MCP deadline. */
export class AgyTurnTools {
  private readonly running = new Map<
    string,
    {
      callIndex: number;
      name: string;
      input: Record<string, unknown>;
      result: Promise<CallToolResult>;
    }
  >();
  private readonly deferred = new Map<string, { name: string; input: Record<string, unknown> }>();
  private readonly outputs = new Map<string, PagedOutput>();
  private callSeq = 0;
  private outputSeq = 0;
  private readonly callTool: ToolBridge['callTool'];
  private readonly waitMs: number;
  private readonly partBytes: number;

  constructor(
    callTool: ToolBridge['callTool'],
    waitMs = AGY_TOOL_WAIT_MS,
    partBytes = AGY_RESULT_PART_BYTES
  ) {
    this.callTool = callTool;
    this.waitMs = waitMs;
    this.partBytes = partBytes;
  }

  call(name: string, input: Record<string, unknown>): Promise<CallToolResult> {
    if (name === AGY_AWAIT_TOOL) {
      const id = typeof input.id === 'string' ? input.id : '';
      const call = this.running.get(id);
      if (!call) return Promise.resolve(textResult(`No running call has the id "${id}".`, true));
      return this.answer(id, call.callIndex, call.name, call.input, call.result);
    }
    if (name === AGY_READ_MORE_TOOL) return Promise.resolve(this.readMore(input));
    const callIndex = this.callSeq++;
    const result = this.callTool(name, input).catch((err: unknown) =>
      textResult(err instanceof Error ? err.message : String(err), true)
    );
    return this.answer(`call-${callIndex + 1}`, callIndex, name, input, result);
  }

  /** The tool call an `await_result` or `read_more` call with this id continues. */
  continuedCall(
    toolName: string,
    id: string
  ): { name: string; input: Record<string, unknown> } | undefined {
    if (toolName === AGY_AWAIT_TOOL) return this.deferred.get(id);
    if (toolName !== AGY_READ_MORE_TOOL) return undefined;
    const output = this.outputs.get(id);
    return output && { name: output.name, input: output.input };
  }

  /** Long results with parts the model never asked for. */
  partialOutputs(): AgyPartialOutput[] {
    const partial: AgyPartialOutput[] = [];
    for (const { callIndex, name, input, parts, read } of this.outputs.values()) {
      if (read.size === parts.length) continue;
      const sizes = parts.map(part => Buffer.byteLength(part));
      partial.push({
        callIndex,
        name,
        input,
        readParts: read.size,
        totalParts: parts.length,
        readBytes: sizes.reduce((sum, size, index) => (read.has(index) ? sum + size : sum), 0),
        totalBytes: sizes.reduce((sum, size) => sum + size, 0),
      });
    }
    return partial;
  }

  /** Hand a finished result over whole, or as the first part of several. */
  private deliver(
    callIndex: number,
    name: string,
    input: Record<string, unknown>,
    finished: CallToolResult
  ): CallToolResult {
    if (finished.isError || finished.content.some(block => block.type !== 'text')) return finished;
    const text = finished.content
      .map(block => (block.type === 'text' ? block.text : ''))
      .join('\n');
    if (Buffer.byteLength(text) <= this.partBytes) return finished;
    const id = `out-${++this.outputSeq}`;
    const parts = splitToolOutput(text, this.partBytes - PART_FOOTER_BYTES);
    this.outputs.set(id, { callIndex, name, input, parts, read: new Set() });
    console.debug('[agy] result of %s goes out in %d parts as %s', name, parts.length, id);
    return this.part(id, 0);
  }

  private part(id: string, index: number): CallToolResult {
    const { parts, read } = this.outputs.get(id)!;
    read.add(index);
    const next = parts.findIndex((_, candidate) => !read.has(candidate));
    const position = `Part ${index + 1} of ${parts.length}`;
    let footer = `[${position}. End of output.]`;
    if (next >= 0) {
      const unreadBytes = parts.reduce(
        (sum, part, candidate) => (read.has(candidate) ? sum : sum + Buffer.byteLength(part)),
        0
      );
      footer = `[${position}. ${formatCount(unreadBytes)} bytes not shown yet. Call ${AGY_READ_MORE_TOOL} with {"id": "${id}"} for part ${next + 1}.]`;
    }
    const body = parts[index];
    return textResult(`${body}${body.endsWith('\n') ? '' : '\n'}${footer}`);
  }

  private readMore(input: Record<string, unknown>): CallToolResult {
    const id = typeof input.id === 'string' ? input.id : '';
    const output = this.outputs.get(id);
    if (!output) {
      return textResult(`No stored output has the id "${id}". Call the tool again.`, true);
    }
    const total = output.parts.length;
    if (input.part === undefined || input.part === null) {
      const next = output.parts.findIndex((_, candidate) => !output.read.has(candidate));
      if (next >= 0) return this.part(id, next);
      return textResult(
        `All ${total} parts of this output were already read. Pass "part" to read one again.`
      );
    }
    const requested = Number(input.part);
    if (!Number.isInteger(requested) || requested < 1 || requested > total) {
      return textResult(`This output has parts 1 to ${total}.`, true);
    }
    return this.part(id, requested - 1);
  }

  private async answer(
    id: string,
    callIndex: number,
    name: string,
    input: Record<string, unknown>,
    result: Promise<CallToolResult>
  ): Promise<CallToolResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), this.waitMs);
    });
    const finished = await Promise.race([result, deadline]);
    clearTimeout(timer);
    if (finished) {
      this.running.delete(id);
      return this.deliver(callIndex, name, input, finished);
    }
    this.running.set(id, { callIndex, name, input, result });
    this.deferred.set(id, { name, input });
    return textResult(
      `${name} is still running (call id "${id}"). Call ${AGY_AWAIT_TOOL} with {"id": "${id}"} to keep waiting for its result. Do not call ${name} again for this request.`
    );
  }
}

interface Binding {
  definitions: ToolBridgeDefinition[];
  turn: AgyTurnTools | null;
}

export interface AgyMcpRegistration {
  token: string;
  url: string;
}

export interface AgyHookEndpointInfo {
  token: string;
  url: string;
}

export class AgyMcpEndpoint {
  private readonly bindings = new Map<string, Binding>();
  private readonly turnHooks = new Map<string, AgyTurnHooks>();
  private hookToken: string | null = null;
  private server: http.Server | null = null;
  private listening: Promise<number> | null = null;

  /** Ensure the loopback listener is up and return the authenticated hook endpoint. */
  async hookEndpoint(): Promise<AgyHookEndpointInfo> {
    const port = await this.listen();
    this.hookToken ??= randomBytes(32).toString('hex');
    return { token: this.hookToken, url: `http://127.0.0.1:${port}/hook/${this.hookToken}` };
  }

  /** Reserve a token for one agy process and return where it should connect. */
  async register(definitions: ToolBridgeDefinition[]): Promise<AgyMcpRegistration> {
    const port = await this.listen();
    const token = randomBytes(32).toString('hex');
    this.bindings.set(token, { definitions, turn: null });
    return { token, url: `http://127.0.0.1:${port}/mcp/${token}` };
  }

  unregister(token: string): void {
    this.bindings.delete(token);
  }

  /** Route the process's tool calls to this turn until `unbind`. */
  bind(token: string, turn: AgyTurnTools): void {
    const binding = this.bindings.get(token);
    if (binding) binding.turn = turn;
  }

  unbind(token: string): void {
    const binding = this.bindings.get(token);
    if (binding) binding.turn = null;
  }

  /** Route hook callbacks for `sessionId` to this turn until `unbindHooks`. */
  bindHooks(sessionId: string, hooks: AgyTurnHooks): void {
    this.turnHooks.set(sessionId, hooks);
  }

  unbindHooks(sessionId: string): void {
    this.turnHooks.delete(sessionId);
  }

  close(): void {
    this.bindings.clear();
    this.turnHooks.clear();
    this.hookToken = null;
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = null;
    this.listening = null;
  }

  private listen(): Promise<number> {
    if (!this.listening) {
      const server = http.createServer((req, res) => {
        this.handle(req, res).catch((err: unknown) => {
          console.debug('[agy] MCP request failed: %s', err instanceof Error ? err.message : err);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      // An open agy connection must not keep the server alive on shutdown.
      server.unref();
      this.server = server;
      this.listening = new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
      });
    }
    return this.listening;
  }

  private async readJsonBody(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<{ ok: true; body: unknown } | { ok: false }> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413).end();
        return { ok: false };
      }
      chunks.push(chunk as Buffer);
    }
    try {
      return { ok: true, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    } catch {
      res.writeHead(400).end();
      return { ok: false };
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = req.url ?? '';
    const hookMatch = /^\/hook\/([0-9a-f]+)$/.exec(url);
    if (hookMatch) {
      await this.handleHookRequest(req, res, hookMatch[1]);
      return;
    }

    const token = /^\/mcp\/([0-9a-f]+)$/.exec(url)?.[1];
    const binding = token ? this.bindings.get(token) : undefined;
    if (!binding) {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    // Stateless server: no stream for agy's GET to listen on.
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }

    const parsed = await this.readJsonBody(req, res);
    if (!parsed.ok) return;

    const mcp = new Server(
      { name: MCP_SERVER_NAME, version: '1.0.0' },
      { capabilities: { tools: {} } }
    );
    serveToolsOverMcp(
      mcp,
      () => binding.definitions,
      (name, input) =>
        binding.turn
          ? binding.turn.call(name, input)
          : Promise.resolve(textResult('No turn is running for this session.', true)),
      { toolMeta: AGY_EAGER_TOOL_META }
    );
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, parsed.body);
  }

  private async handleHookRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    token: string
  ): Promise<void> {
    if (!this.hookToken || token !== this.hookToken) {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${this.hookToken}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }

    const parsed = await this.readJsonBody(req, res);
    if (!parsed.ok) return;

    const payload =
      parsed.body && typeof parsed.body === 'object'
        ? (parsed.body as Record<string, unknown>)
        : {};
    const reply = this.dispatchHook(payload);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply));
  }

  private dispatchHook(payload: Record<string, unknown>): Record<string, unknown> {
    const event = typeof payload.hookEventName === 'string' ? payload.hookEventName : '';
    const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId : '';
    const turn = conversationId ? this.turnHooks.get(conversationId) : undefined;

    if (event === 'PreToolUse') {
      return turn?.webSearchAllowed
        ? { decision: 'allow' }
        : { decision: 'deny', reason: WEB_SEARCH_DENY_REASON };
    }

    if (event === 'PostToolUse') {
      const toolCall =
        payload.toolCall && typeof payload.toolCall === 'object'
          ? (payload.toolCall as Record<string, unknown>)
          : undefined;
      const toolCallId = typeof toolCall?.id === 'string' ? toolCall.id : '';
      const toolName = typeof toolCall?.name === 'string' ? toolCall.name : '';
      const resultText = typeof payload.result === 'string' ? payload.result : '';
      if (turn && toolName === 'search_web' && toolCallId && resultText) {
        const citations = parseSearchWebCitations(resultText);
        if (citations.length > 0) turn.onSearchResults?.(toolCallId, citations);
      }
      return {};
    }

    if (event === 'Stop') {
      if (turn) {
        const terminationReason =
          typeof payload.terminationReason === 'string' ? payload.terminationReason : '';
        const error = typeof payload.error === 'string' ? payload.error : '';
        turn.onStop?.({ terminationReason, error });
      }
      return {};
    }

    return {};
  }
}
