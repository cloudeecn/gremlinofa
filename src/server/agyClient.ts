/**
 * agy provider: wraps the host's Antigravity CLI over `agy acp` (Agent Client
 * Protocol on stdio). Server-mode only; worker mode keeps `AgyStubClient`.
 *
 * agy owns the conversation and the tool loop: each turn sends only the
 * latest user message (text, attachments, injected files) to the chat's
 * agy session, and the reply streams back as text + thinking. The chat's
 * tools reach agy over a loopback MCP server (`agyMcpEndpoint.ts`), and their
 * calls render from the tool bridge, not from agy's own `tool_call` updates.
 * Web search is agy's built-in `search_web`, switched per chat by a pre-tool
 * hook in the workspace.
 * Rewinds fork: agy can't truncate a session, so an edit, rollback or clone
 * at a message branches the session after the last kept turn (ACP
 * `session/fork`, see `agySessionPool.ts`). A successful turn reports the
 * last ACP `messageId` it streamed as `providerExtra.agyMessageId`, the fork
 * point a later rewind names.
 *
 * How agy is signed in is the host's business: this client never touches
 * credentials.
 *
 * See development.md "Agy Provider".
 */

import { execFile, spawn as nodeSpawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  APIDefinition,
  AgyUsageBucket,
  AgyUsageGroup,
  AgyUsageSummary,
  Message,
  MessageAttachment,
  Model,
  ReasoningEffort,
  TokenTotals,
  ToolUseBlock,
} from '../shared/protocol/types';
import { decodeAttachmentText, defaultAttachmentFilename } from '../shared/protocol/attachments';
import type {
  APIClient,
  ProviderSessionDeleteOptions,
  StreamChunk,
  StreamResult,
} from '../shared/services/api/baseClient';
import {
  buildSeparateBlockText,
  type InjectedFile,
} from '../shared/services/api/fileInjectionHelper';
import { getModelMetadataFor } from '../shared/engine/lib/api/modelMetadata';
import { effortWhenOff, mapReasoningEffort } from '../shared/engine/lib/reasoningEffort';
import { addTokens, createTokenTotals } from '../shared/engine/lib/tokenTotals';
import type { AgySessionUpdate, AgySpawn } from './agyAcpProcess';
import {
  AGY_AWAIT_TOOL,
  AGY_HOOK_TOKEN_ENV,
  AGY_HOOK_URL_ENV,
  AGY_READ_MORE_TOOL,
  AGY_TOOL_WAIT_MS,
  AgyMcpEndpoint,
  AgyTurnTools,
  agyToolDefinitions,
  agyToolsPrompt,
  type AgyStopHookReport,
  type AgyWebSearchCitation,
} from './agyMcpEndpoint';
import { AGY_AGENT_NAME, AgySessionPool, type AgyLiveSession } from './agySessionPool';
import { MCP_SERVER_NAME, createToolBridge, trimBlockJson } from './toolBridge';

const DEFAULT_BINARY = 'agy';
const MODELS_TIMEOUT_MS = 30_000;
// agy may never answer a prompt it was told to cancel; past this the process
// is killed (the session stays resumable).
const DEFAULT_CANCEL_GRACE_MS = 15_000;

// agy's built-in web search: network read only, run without a permission
// request, and the one host tool the agent keeps.
const WEB_SEARCH_TOOL = 'search_web';
/**
 * agy 1.5.14 caps a user message at 192,000 UTF-8 bytes, its own wrapper
 * (several hundred bytes) included, and replaces the tail with
 * `<truncated N bytes>` without an error. All text blocks (including embedded
 * text resources) count together; binary attachments were not measured against
 * it. The turn is refused above this, since the tail is usually the request
 * and the model would answer without it.
 */
export const AGY_PROMPT_TEXT_BYTES = 190_000;

// The `tools` list strips agy's other host tools (shell, file writes, browser)
// and its ~7k-token default prompt. agy fixes a conversation's built-in tools
// when the conversation is created and ignores the agent on resume, so
// `search_web` is always listed and the loopback hook gates it dynamically per
// turn. `excludeDefaultComponents: true` (paired with
// `--include-default-customizations=false`) drops default components while
// keeping workspace `.agents/hooks.json` active (`inheritCustomizations: false`
// suppresses workspace hooks on agy 1.5.23, and inline `hooks:` breaks agent
// frontmatter parsing). `mcpServers` names the server a session may pass over
// ACP. No body: agy puts the body at the top of the system prompt and freezes
// it at conversation creation, so the real system prompt rides the per-process
// append instead.
//
// Keep this file valid: agy falls back to its default agent, host tools
// included, when it can't parse the agent it was asked for.
const AGENT_FILE = `---
name: ${AGY_AGENT_NAME}
description: Chat agent with no host tools
tools: [${WEB_SEARCH_TOOL}]
excludeDefaultComponents: true
mcpServers:
  - name: ${MCP_SERVER_NAME}
---
`;

const HOOK_SCRIPT_FILE = 'gremlin-hook.cjs';
// Run by agy for PreToolUse (search_web), PostToolUse (search_web), and Stop.
// Forwards stdin JSON to the loopback control endpoint. Fails closed (deny) for
// PreToolUse if unreachable, and open ({}) for PostToolUse / Stop.
const GREMLIN_HOOK_SCRIPT = `'use strict';
const http = require('node:http');

const url = process.env.${AGY_HOOK_URL_ENV};
const token = process.env.${AGY_HOOK_TOKEN_ENV};
const DENY = JSON.stringify({
  decision: 'deny',
  reason: 'Web search is turned off for this chat.',
});

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  raw += chunk;
});
process.stdin.on('end', () => {
  let isPreToolUse = false;
  try {
    const parsed = JSON.parse(raw || '{}');
    isPreToolUse = parsed.hookEventName === 'PreToolUse';
  } catch {
    isPreToolUse = true;
  }
  const fallback = () => process.stdout.write(isPreToolUse ? DENY : '{}');
  if (!url || !token) return fallback();

  let settled = false;
  const finish = out => {
    if (settled) return;
    settled = true;
    process.stdout.write(out);
  };

  const req = http.request(
    url,
    {
      method: 'POST',
      timeout: 5000,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(raw),
        authorization: \`Bearer \${token}\`,
      },
    },
    res => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        out += chunk;
      });
      res.on('end', () => {
        if (res.statusCode === 200 && out.trim()) finish(out);
        else finish(isPreToolUse ? DENY : '{}');
      });
    }
  );
  req.on('timeout', () => {
    req.destroy();
    finish(isPreToolUse ? DENY : '{}');
  });
  req.on('error', () => finish(isPreToolUse ? DENY : '{}'));
  req.end(raw);
});
`;

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
type AgyEffort = (typeof EFFORT_ORDER)[number];
const EFFORT_SUFFIX = new RegExp(`-(${EFFORT_ORDER.join('|')})$`);
const EFFORT_LABEL = new RegExp(`\\s*\\((?:${EFFORT_ORDER.join('|')})\\)\\s*$`, 'i');

export interface AgyClientOptions {
  /** Parent directory for the shared agy workspace. Resolved lazily. */
  sessionDir: () => string;
  idleTimeoutMs: number;
  /** Maximum live `agy acp` processes before LRU idle eviction kicks in. */
  maxProcesses?: number;
  /** Grace period waiting for ACP `session/close` before SIGTERM. */
  closeGraceMs?: number;
  spawn?: AgySpawn;
  /** Returns the stdout of `<binary> --output-format json models`. */
  listModels?: (binary: string) => Promise<string>;
  /** Returns the stdout of `<binary> usage --json`. */
  getUsage?: (binary: string) => Promise<string>;
  /** Deletes a persisted conversation on agy's side. */
  deleteSession?: (binary: string, sessionId: string) => Promise<void>;
  cancelGraceMs?: number;
  /** How long a tool call may hold its MCP request before it answers "still running". */
  toolWaitMs?: number;
}

/** Content block of an ACP `session/prompt`. */
export type AgyPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'audio'; mimeType: string; data: string }
  | {
      type: 'resource';
      resource:
        | { uri: string; mimeType: string; text: string }
        | { uri: string; mimeType: string; blob: string };
    };

interface AgyPromptResponse {
  stopReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    thoughtTokens?: number;
  };
}

/** Key order differs between agy's copy of the arguments and the bridge's. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${sortedJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function bridgedCallKey(name: string, input: unknown): string {
  return `${name} ${sortedJson(input)}`;
}

/**
 * agy keeps a tool output over 10,240 bytes from the model: it writes the
 * text to a file under its own data directory and the model reads "The
 * output was large and was saved to: file://…". The finished update then
 * carries a `resource_link` to that file in place of the text. `AgyTurnTools`
 * sends long results in parts, so this fires only if agy's limit moves. An
 * error result gets the same update although the model reads its text.
 */
/** Under the 48 KiB at which agy 1.5.20 cuts the tail of an error result. */
const AGY_ERROR_RESULT_BYTES = 48_000;

function savedToFile(update: AgySessionUpdate): boolean {
  const { content, rawOutput } = update as { content?: unknown; rawOutput?: unknown };
  if (
    Array.isArray(content) &&
    content.some(
      entry => (entry as { content?: { type?: unknown } })?.content?.type === 'resource_link'
    )
  ) {
    return true;
  }
  // agy 1.5.23 eager MCP tools report truncation as a text `rawOutput` instead of `resource_link`.
  return (
    typeof rawOutput === 'string' &&
    rawOutput.startsWith("The tool's output was truncated due to being too long.")
  );
}

interface ResolvedBridgedCall {
  name: string;
  /** Candidate keys in preference order (exact first, then without agy's synthetic `toolSummary`). */
  keys: string[];
  /** True when the update was for `await_result` or `read_more` rather than the original call. */
  isContinuation: boolean;
}

/**
 * The bridged tool call an agy `tool_call` update is about, or null for agy's
 * own tools. An `await_result` or `read_more` call stands for the call it
 * continues. Eager `mcp_gremlin_*` calls carry an agy-injected `toolSummary`
 * argument on ACP updates that agy strips before invoking our MCP server, so
 * both the raw args and the args without `toolSummary` are checked.
 */
function bridgedCallOf(
  update: AgySessionUpdate,
  continuedCall: (toolName: string, id: string) => { name: string; input: unknown } | undefined
): ResolvedBridgedCall | null {
  const args = (update.args ?? {}) as Record<string, unknown>;
  const direct = `mcp_${MCP_SERVER_NAME}_`;
  let call: { name: string; input: unknown } | null = null;
  let isDirect = false;
  if (update.name === 'call_mcp_tool' && args.ServerName === MCP_SERVER_NAME) {
    if (typeof args.ToolName === 'string') call = { name: args.ToolName, input: args.Arguments };
  } else if (typeof update.name === 'string' && update.name.startsWith(direct)) {
    call = { name: update.name.slice(direct.length), input: args };
    isDirect = true;
  }
  if (!call) return null;
  if (call.name === AGY_AWAIT_TOOL || call.name === AGY_READ_MORE_TOOL) {
    const id = (call.input as { id?: unknown } | undefined)?.id;
    const original = typeof id === 'string' ? continuedCall(call.name, id) : undefined;
    if (!original) return null;
    return {
      name: original.name,
      keys: [bridgedCallKey(original.name, original.input)],
      isContinuation: true,
    };
  }
  const keys = [bridgedCallKey(call.name, call.input)];
  if (
    isDirect &&
    call.input &&
    typeof call.input === 'object' &&
    !Array.isArray(call.input) &&
    'toolSummary' in call.input
  ) {
    const { toolSummary: _summary, ...rest } = call.input as Record<string, unknown>;
    keys.push(bridgedCallKey(call.name, rest));
  }
  return { name: call.name, keys, isContinuation: false };
}

function formatWebSearchQuery(args: Record<string, unknown> | undefined): string {
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  const domain = typeof args?.domain === 'string' ? args.domain.trim() : '';
  if (domain && query) return `site:${domain} ${query}`;
  if (domain) return `site:${domain}`;
  return query;
}

/**
 * Split an `extraArgs` string into argv tokens, honoring single and double
 * quotes so values with spaces (e.g. `--settings '{"showThinking":true}'`) stay
 * intact. Exported for unit tests.
 */
export function parseAgyExtraArgs(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        const next = raw[i + 1];
        if (next === '"' || next === '\\') {
          current += next;
          i++;
          continue;
        }
      }
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (inToken) tokens.push(current);
  return tokens;
}

function lastUserMessage(messages: Message<unknown>[]): Message<unknown> | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return messages[i];
  }
  return undefined;
}

function attachmentUri(
  attachment: Pick<MessageAttachment, 'id' | 'mimeType' | 'filename'>
): string {
  return `attachment://${encodeURIComponent(defaultAttachmentFilename(attachment))}`;
}

function buildAgyAttachmentBlock(
  attachment: MessageAttachment,
  embeddedContext: boolean
): AgyPromptBlock {
  switch (attachment.type) {
    case 'image':
      return { type: 'image', mimeType: attachment.mimeType, data: attachment.data };
    case 'audio':
      return { type: 'audio', mimeType: attachment.mimeType, data: attachment.data };
    case 'text': {
      const decodedText = decodeAttachmentText(attachment);
      if (!embeddedContext) {
        return {
          type: 'text',
          text: `=== ${defaultAttachmentFilename(attachment)} ===\n${decodedText}`,
        };
      }
      return {
        type: 'resource',
        resource: {
          uri: attachmentUri(attachment),
          mimeType: attachment.mimeType,
          text: decodedText,
        },
      };
    }
    case 'document':
    case 'video':
      return {
        type: 'resource',
        resource: {
          uri: attachmentUri(attachment),
          mimeType: attachment.mimeType,
          blob: attachment.data,
        },
      };
  }
}

function promptTextBytes(blocks: AgyPromptBlock[]): number {
  let totalBytes = 0;
  for (const block of blocks) {
    if (block.type === 'text') {
      totalBytes += Buffer.byteLength(block.text);
    } else if (block.type === 'resource' && 'text' in block.resource) {
      totalBytes += Buffer.byteLength(block.resource.text);
    }
  }
  return totalBytes;
}

/**
 * Prompt blocks for the outgoing user turn, in the order the other clients
 * use: attachments, leading injected files, the message text, trailing
 * injected files. Text attachments become ACP embedded `resource` blocks by
 * default, falling back to framed `text` blocks when `embeddedContext` is
 * false. Injected files stored for block delivery (`separate-block`, or
 * `as-file`) become text blocks; `inline` ones are already part of the text.
 */
export function buildAgyPrompt(
  message: Message<unknown>,
  options?: { embeddedContext?: boolean }
): AgyPromptBlock[] {
  const embeddedContext = options?.embeddedContext !== false;
  const blocks: AgyPromptBlock[] = [];
  for (const attachment of message.attachments ?? []) {
    blocks.push(buildAgyAttachmentBlock(attachment, embeddedContext));
  }
  const pushInjectedFiles = (files?: InjectedFile[]) => {
    if (!message.content.injectionMode) return;
    for (const file of files ?? []) {
      blocks.push({ type: 'text', text: buildSeparateBlockText(file) });
    }
  };
  pushInjectedFiles(message.content.injectedFiles);
  const text = typeof message.content.content === 'string' ? message.content.content : '';
  if (text.trim()) blocks.push({ type: 'text', text });
  pushInjectedFiles(message.content.injectedFilesAfter);
  return blocks;
}

function parseAgyModelsTsv(stdout: string): AgyModelRow[] {
  const models: AgyModelRow[] = [];
  for (const line of stdout.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const id = line.slice(0, tab).trim();
    if (!id || /\s/.test(id)) continue;
    models.push({ id, name: line.slice(tab + 1).trim() || id });
  }
  return models;
}

/**
 * Parses `agy --output-format json models` (`command.data.models`) with a
 * fallback to the legacy TSV output (`id<TAB>display name`) for older builds.
 */
export function parseAgyModels(stdout: string): AgyModelRow[] {
  const trimmed = stdout.trimStart();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        response?: unknown;
        command?: { data?: { models?: unknown } };
      };
      const rawModels = parsed?.command?.data?.models;
      if (Array.isArray(rawModels)) {
        const rows: AgyModelRow[] = [];
        for (const entry of rawModels) {
          if (!entry || typeof entry !== 'object') continue;
          const record = entry as { id?: unknown; label?: unknown; name?: unknown };
          const id = typeof record.id === 'string' ? record.id.trim() : '';
          if (!id) continue;
          const label =
            (typeof record.label === 'string' && record.label.trim()) ||
            (typeof record.name === 'string' && record.name.trim()) ||
            id;
          rows.push({ id, name: label });
        }
        return rows;
      }
      if (typeof parsed?.response === 'string') {
        return parseAgyModelsTsv(parsed.response);
      }
    } catch {
      // Fall back to TSV parsing below.
    }
  }
  return parseAgyModelsTsv(stdout);
}

/** Parse `agy usage --json` stdout into the shared `AgyUsageSummary` shape. */
export function parseAgyUsage(stdout: string, fetchedAt = Date.now()): AgyUsageSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error('`agy usage --json` returned invalid JSON');
  }
  const usageData = (parsed as { command?: { data?: unknown } } | null)?.command?.data as
    { description?: unknown; groups?: unknown } | undefined;
  if (!usageData || typeof usageData !== 'object' || !Array.isArray(usageData.groups)) {
    throw new Error('`agy usage --json` returned an unexpected payload');
  }
  const groups: AgyUsageGroup[] = [];
  for (const rawGroup of usageData.groups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue;
    const group = rawGroup as { name?: unknown; description?: unknown; buckets?: unknown };
    const buckets: AgyUsageBucket[] = [];
    if (Array.isArray(group.buckets)) {
      for (const rawBucket of group.buckets) {
        if (!rawBucket || typeof rawBucket !== 'object') continue;
        const bucket = rawBucket as {
          id?: unknown;
          name?: unknown;
          description?: unknown;
          window?: unknown;
          remaining_fraction?: unknown;
          reset_time?: unknown;
        };
        buckets.push({
          id: typeof bucket.id === 'string' ? bucket.id : '',
          name: typeof bucket.name === 'string' ? bucket.name : '',
          ...(typeof bucket.description === 'string' ? { description: bucket.description } : {}),
          window: typeof bucket.window === 'string' ? bucket.window : '',
          remainingFraction:
            typeof bucket.remaining_fraction === 'number' ? bucket.remaining_fraction : 0,
          resetTime: typeof bucket.reset_time === 'string' ? bucket.reset_time : '',
        });
      }
    }
    groups.push({
      name: typeof group.name === 'string' ? group.name : '',
      description: typeof group.description === 'string' ? group.description : '',
      buckets,
    });
  }
  return {
    ...(typeof usageData.description === 'string' ? { description: usageData.description } : {}),
    groups,
    fetchedAt,
  };
}

export interface AgyModelRow {
  id: string;
  name: string;
}

/** One model as the app sees it: agy's per-effort ids folded into one entry. */
export interface AgyModelFamily {
  id: string;
  name: string;
  /** Effort levels agy sells this model at, weakest first. Empty: the id has no effort suffix. */
  efforts: AgyEffort[];
}

/**
 * agy lists one id per effort level (`gemini-3.8-flash-low`, `-medium`, ...).
 * Folds them into one family per base id, in first-seen order.
 */
export function groupAgyModels(rows: AgyModelRow[]): AgyModelFamily[] {
  const families = new Map<string, AgyModelFamily>();
  for (const row of rows) {
    const effort = EFFORT_SUFFIX.exec(row.id)?.[1] as AgyEffort | undefined;
    const baseId = effort ? row.id.slice(0, -effort.length - 1) : row.id;
    let family = families.get(baseId);
    if (!family) {
      family = {
        id: baseId,
        name: effort ? row.name.replace(EFFORT_LABEL, '') : row.name,
        efforts: [],
      };
      families.set(baseId, family);
    }
    if (effort && !family.efforts.includes(effort)) family.efforts.push(effort);
  }
  for (const family of families.values()) {
    family.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  }
  return [...families.values()];
}

/**
 * Resolve the model id to pass `session/set_model`:
 * - Exact row id (suffix-less models or legacy stored per-effort ids): pass through.
 * - `enableReasoning === false`: lowest offered effort (`effortWhenOff`).
 * - `effort === undefined`: bare family id, letting agy pick its server default.
 * - Explicit `effort`: `mapReasoningEffort` (consistent round-up on gaps).
 */
export function resolveAgyModelId(
  rows: AgyModelRow[],
  modelId: string,
  effort: ReasoningEffort,
  enableReasoning = true
): string {
  if (rows.some(row => row.id === modelId)) return modelId;
  const family = groupAgyModels(rows).find(candidate => candidate.id === modelId);
  if (!family || family.efforts.length === 0) return modelId;
  if (!enableReasoning) {
    const offEffort = effortWhenOff({
      reasoningMode: 'always',
      supportedReasoningEfforts: family.efforts,
    });
    return offEffort ? `${family.id}-${offEffort}` : family.id;
  }
  if (effort === undefined) return family.id;
  const mapped = mapReasoningEffort(effort, family.efforts);
  return mapped ? `${family.id}-${mapped}` : family.id;
}

function runModelsCommand(binary: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      ['--output-format', 'json', 'models'],
      { timeout: MODELS_TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`\`${binary} models\` failed: ${stderr.trim() || err.message}`));
        } else {
          resolve(stdout);
        }
      }
    );
  });
}

function runUsageCommand(binary: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binary, ['usage', '--json'], { timeout: MODELS_TIMEOUT_MS }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`\`${binary} usage --json\` failed: ${stderr.trim() || err.message}`));
      } else {
        resolve(stdout);
      }
    });
  });
}

function runDeleteSessionCommand(binary: string, sessionId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      ['conversations', 'clean', '--yes', sessionId],
      { timeout: MODELS_TIMEOUT_MS },
      (err, _stdout, stderr) => {
        if (err) {
          reject(
            new Error(
              `\`${binary} conversations clean --yes ${sessionId}\` failed: ${stderr.trim() || err.message}`
            )
          );
        } else {
          resolve();
        }
      }
    );
  });
}

export class AgyClient implements APIClient {
  private readonly pool: AgySessionPool;
  private readonly listModels: (binary: string) => Promise<string>;
  private readonly getUsage: (binary: string) => Promise<string>;
  private readonly deleteSession: (binary: string, sessionId: string) => Promise<void>;
  private readonly cancelGraceMs: number;
  private readonly toolWaitMs: number;
  private readonly mcpEndpoint = new AgyMcpEndpoint();
  private readonly options: AgyClientOptions;
  private workspaceDir: string | null = null;
  private lastBinary = DEFAULT_BINARY;
  /** `agy models` rows per binary; a send needs them to pick the effort id. */
  private readonly modelRows = new Map<string, Promise<AgyModelRow[]>>();

  constructor(options: AgyClientOptions) {
    this.options = options;
    this.pool = new AgySessionPool({
      spawn:
        options.spawn ??
        ((command, args, spawnOptions) =>
          nodeSpawn(command, args, { ...spawnOptions, stdio: ['pipe', 'pipe', 'pipe'] })),
      idleTimeoutMs: options.idleTimeoutMs,
      maxProcesses: options.maxProcesses,
      closeGraceMs: options.closeGraceMs,
      mcpEndpoint: this.mcpEndpoint,
    });
    this.listModels = options.listModels ?? runModelsCommand;
    this.getUsage = options.getUsage ?? runUsageCommand;
    this.deleteSession = options.deleteSession ?? runDeleteSessionCommand;
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.toolWaitMs = options.toolWaitMs ?? AGY_TOOL_WAIT_MS;
  }

  /** Kill every held agy process and stop the MCP listener (server shutdown). */
  dispose(): void {
    this.pool.closeAll();
    this.mcpEndpoint.close();
  }

  async discoverModels(apiDefinition: APIDefinition): Promise<Model[]> {
    const binary = apiDefinition.binaryPath?.trim() || DEFAULT_BINARY;
    this.lastBinary = binary;
    const rows = await this.loadModelRows(binary, true);
    return groupAgyModels(rows).map(({ id, name, efforts }) => {
      const known = getModelMetadataFor(apiDefinition, id);
      return {
        ...known,
        id,
        name,
        ...(efforts.length > 0 && {
          supportedReasoningEfforts: efforts,
          ...((!known.reasoningMode || known.reasoningMode === 'none') && {
            reasoningMode: 'optional' as const,
          }),
        }),
      };
    });
  }

  async getAccountUsage(apiDefinition: APIDefinition): Promise<AgyUsageSummary> {
    const binary = apiDefinition.binaryPath?.trim() || DEFAULT_BINARY;
    this.lastBinary = binary;
    const stdout = await this.getUsage(binary);
    return parseAgyUsage(stdout);
  }

  async deleteProviderSession(
    sessionId: string,
    options: ProviderSessionDeleteOptions = {}
  ): Promise<void> {
    // Safety net for the engine's reference scan racing a new user of the
    // session: a stray session on disk beats a live chat losing its history.
    // A forced delete comes from deleting the chat that runs (or just stopped)
    // the turn, so that turn is killed with it.
    if (!options.force && this.pool.isBusy(sessionId)) {
      console.debug('[agy] not deleting session %s: a turn is using it', sessionId);
      return;
    }
    const binary = this.pool.binaryFor(sessionId) ?? this.lastBinary;
    await this.pool.discardSession(sessionId);
    try {
      await this.deleteSession(binary, sessionId);
    } catch (err) {
      console.debug(
        '[agy] deleteProviderSession failed for %s: %s',
        sessionId,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private loadModelRows(binary: string, refresh = false): Promise<AgyModelRow[]> {
    let rows = refresh ? undefined : this.modelRows.get(binary);
    if (!rows) {
      rows = this.listModels(binary).then(parseAgyModels);
      this.modelRows.set(binary, rows);
      // A failed listing must not stick: the next call asks agy again.
      rows.catch(() => {
        if (this.modelRows.get(binary) === rows) this.modelRows.delete(binary);
      });
    }
    return rows;
  }

  shouldPrependPrefill(_apiDefinition: APIDefinition): boolean {
    return false;
  }

  extractToolUseBlocks(_fullContent: unknown): ToolUseBlock[] {
    return [];
  }

  /**
   * One shared workspace for every session. The `.git` marker stops agy's
   * upward walk for `AGENTS.md` / `.agents/` at this directory, the agent
   * file strips agy's host tools, and the hooks call our loopback endpoint.
   */
  private ensureWorkspace(): string {
    if (this.workspaceDir) return this.workspaceDir;
    const dir = path.join(this.options.sessionDir(), 'workspace');
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    const agentsDir = path.join(dir, '.agents', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, `${AGY_AGENT_NAME}.md`), AGENT_FILE);
    const hookScript = path.join(dir, '.agents', HOOK_SCRIPT_FILE);
    fs.writeFileSync(hookScript, GREMLIN_HOOK_SCRIPT);
    // This server's own node binary: the host needs no other runtime.
    const hookCommand = `"${process.execPath}" "${hookScript}"`;
    fs.writeFileSync(
      path.join(dir, '.agents', 'hooks.json'),
      JSON.stringify(
        {
          'gremlin-hooks': {
            PreToolUse: [
              {
                matcher: WEB_SEARCH_TOOL,
                hooks: [{ command: hookCommand }],
              },
            ],
            PostToolUse: [
              {
                matcher: WEB_SEARCH_TOOL,
                hooks: [{ command: hookCommand }],
              },
            ],
            Stop: [{ command: hookCommand }],
          },
        },
        null,
        2
      )
    );
    this.workspaceDir = dir;
    return dir;
  }

  async *sendMessageStream(
    messages: Message<unknown>[],
    modelId: string,
    apiDefinition: APIDefinition,
    options: Parameters<APIClient['sendMessageStream']>[3]
  ): AsyncGenerator<StreamChunk, StreamResult<unknown>, unknown> {
    let text = '';
    let thinking = '';
    const failed = (message: string): StreamResult<unknown> => ({
      textContent: text,
      thinkingContent: thinking || undefined,
      fullContent: [],
      inputTokens: 0,
      outputTokens: 0,
      error: { message },
    });

    const userMessage = lastUserMessage(messages);
    const initialPrompt = userMessage ? buildAgyPrompt(userMessage) : [];
    if (initialPrompt.length === 0) return failed('agy: the last user message has nothing to send');
    const textBytes = promptTextBytes(initialPrompt);
    if (textBytes > AGY_PROMPT_TEXT_BYTES) {
      return failed(
        `agy: the message is ${textBytes} bytes of text and agy cuts off everything past about ${AGY_PROMPT_TEXT_BYTES}; shorten it or split it across turns`
      );
    }

    // ACP updates, bridged tool chunks, and hook search citations, in arrival order.
    const events: (
      | { update: AgySessionUpdate }
      | { chunk: StreamChunk }
      | { searchResults: { toolCallId: string; citations: AgyWebSearchCitation[] } }
    )[] = [];
    // Held in an object so TS doesn't narrow a closure-assigned `let` to null.
    const waiter: { wake: (() => void) | null } = { wake: null };

    // Aborted with the turn, and again when it ends, so a tool call the model
    // never collected stops with it.
    const turnAbort = new AbortController();
    const { signal } = options;
    const abortTools = () => turnAbort.abort();
    signal.addEventListener('abort', abortTools);
    const toolTokenTotals = createTokenTotals();
    let chatMetadata: { name?: string; summary?: string } | undefined;
    const providerExtra: Record<string, unknown> = {};
    const bridge =
      options.toolContext && options.enabledTools?.length
        ? createToolBridge({
            toolContext: options.toolContext,
            enabledTools: options.enabledTools,
            toolOptions: options.toolOptions ?? {},
            signal: turnAbort.signal,
            pushChunk: chunk => {
              events.push({ chunk });
              waiter.wake?.();
            },
            onToolTokens: (totals: TokenTotals) => addTokens(toolTokenTotals, totals),
            onChatMetadata: metadata => {
              chatMetadata = { ...chatMetadata, ...metadata };
            },
            onReturnValue: value => {
              providerExtra.bridgedReturnValue = value;
            },
            onActiveHook: hook => {
              providerExtra.bridgedActiveHook = hook;
            },
          })
        : null;
    const tools = agyToolDefinitions(bridge?.definitions ?? []);

    const binary = apiDefinition.binaryPath?.trim() || DEFAULT_BINARY;
    this.lastBinary = binary;
    const webSearchEnabled = options.webSearchEnabled === true;
    let session: AgyLiveSession;
    let agyModelId: string;
    try {
      agyModelId = resolveAgyModelId(
        await this.loadModelRows(binary),
        modelId,
        options.reasoningEffort,
        options.enableReasoning
      );
      session = await this.pool.acquire(
        options.agySessionId,
        {
          binary,
          extraArgs: parseAgyExtraArgs(apiDefinition.extraArgs),
          cwd: this.ensureWorkspace(),
          systemPrompt: [options.systemPrompt, agyToolsPrompt(tools)].filter(Boolean).join('\n\n'),
          tools,
        },
        {
          forkFromSessionId: options.agySessionId ? undefined : options.agyForkFromSessionId,
          forkFromMessageId: options.agySessionId ? undefined : options.agyForkFromMessageId,
          signal,
        }
      );
    } catch (err) {
      signal.removeEventListener('abort', abortTools);
      return failed(`agy: ${err instanceof Error ? err.message : String(err)}`);
    }
    const { sessionId, process: acp, mcpToken } = session;
    const releaseAndFail = (message: string): StreamResult<unknown> => {
      signal.removeEventListener('abort', abortTools);
      this.pool.release(session);
      return failed(message);
    };

    // Before any gate can fail: the chat row must adopt a session this turn
    // created or forked, aborted or not, or that session is orphaned. The
    // loop drops this generator on abort without resuming it, so the abort
    // listener hands a session parked here back to the pool, and so does a
    // consumer closing the generator here.
    let parked = true;
    const releaseParked = () => {
      if (!parked) return;
      parked = false;
      this.pool.release(session);
    };
    if (signal.aborted) releaseParked();
    else signal.addEventListener('abort', releaseParked, { once: true });
    let resumed = false;
    try {
      yield { type: 'agy_session', sessionId };
      resumed = true;
    } finally {
      signal.removeEventListener('abort', releaseParked);
      if (!resumed) {
        signal.removeEventListener('abort', abortTools);
        releaseParked();
      }
    }
    if (!parked) {
      signal.removeEventListener('abort', abortTools);
      return failed('agy: the turn was aborted before its prompt was sent');
    }

    if (initialPrompt.some(block => block.type === 'image') && !session.acceptsImages) {
      return releaseAndFail('agy: this agy version does not accept image attachments');
    }
    if (initialPrompt.some(block => block.type === 'audio') && !session.acceptsAudio) {
      return releaseAndFail('agy: this agy version does not accept audio attachments');
    }
    if (
      initialPrompt.some(block => block.type === 'resource' && 'blob' in block.resource) &&
      !session.acceptsEmbeddedContext
    ) {
      return releaseAndFail('agy: this agy version does not accept embedded file attachments');
    }
    const prompt =
      userMessage &&
      !session.acceptsEmbeddedContext &&
      initialPrompt.some(block => block.type === 'resource' && 'text' in block.resource)
        ? buildAgyPrompt(userMessage, { embeddedContext: false })
        : initialPrompt;
    if (prompt !== initialPrompt) {
      const downgradedBytes = promptTextBytes(prompt);
      if (downgradedBytes > AGY_PROMPT_TEXT_BYTES) {
        return releaseAndFail(
          `agy: the message is ${downgradedBytes} bytes of text and agy cuts off everything past about ${AGY_PROMPT_TEXT_BYTES}; shorten it or split it across turns`
        );
      }
    }
    const turnTools =
      bridge && mcpToken ? new AgyTurnTools(bridge.callTool, this.toolWaitMs) : null;
    if (turnTools && mcpToken) this.mcpEndpoint.bind(mcpToken, turnTools);

    const stopState: { report: AgyStopHookReport | null } = { report: null };
    this.mcpEndpoint.bindHooks(sessionId, {
      webSearchAllowed: webSearchEnabled,
      onSearchResults: (toolCallId, citations) => {
        events.push({ searchResults: { toolCallId, citations } });
        waiter.wake?.();
      },
      onStop: report => {
        stopState.report = report;
      },
    });

    let settled = false;
    acp.onSessionUpdate = (updateSessionId, update) => {
      if (updateSessionId !== sessionId) return;
      events.push({ update });
      waiter.wake?.();
    };

    // The turn runs detached from this generator: the loop abandons the
    // generator on abort without resuming it, and the session still has to be
    // cancelled and handed back to the pool.
    let promptSent = false;
    let cancelTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveTurnSettled!: () => void;
    const turnSettled = new Promise<void>(resolve => {
      resolveTurnSettled = resolve;
    });
    const cancelPrompt = () => {
      this.pool.markCancelling(session, turnSettled);
      // agy drops a cancel that arrives before its prompt.
      if (!promptSent || cancelTimer) return;
      acp.notify('session/cancel', { sessionId });
      cancelTimer = setTimeout(() => {
        console.debug('[agy] no answer to cancel, killing session process %s', sessionId);
        this.pool.discard(session);
      }, this.cancelGraceMs);
      cancelTimer.unref?.();
    };
    signal.addEventListener('abort', cancelPrompt);
    const turn = (async (): Promise<AgyPromptResponse | undefined> => {
      try {
        if (signal.aborted) return undefined;
        // The model resets to agy's default on every resume or fork.
        await acp.request('session/set_model', { sessionId, modelId: agyModelId });
        if (signal.aborted) return undefined;
        promptSent = true;
        return (await acp.request('session/prompt', { sessionId, prompt })) as AgyPromptResponse;
      } finally {
        signal.removeEventListener('abort', cancelPrompt);
        signal.removeEventListener('abort', abortTools);
        if (cancelTimer) clearTimeout(cancelTimer);
        if (mcpToken) this.mcpEndpoint.unbind(mcpToken);
        this.mcpEndpoint.unbindHooks(sessionId);
        turnAbort.abort();
        acp.onSessionUpdate = null;
        this.pool.release(session);
        settled = true;
        resolveTurnSettled();
        waiter.wake?.();
      }
    })();
    turn.catch(() => {});

    // Bridged calls in invocation order, for FIFO correlation against agy's
    // `tool_call_update` events and `partialOutputs` annotations.
    interface BridgedCallRecord {
      id: string;
      key: string;
      result: { content: string; isError: boolean } | null;
      // agy gave up on the call before the tool finished.
      failure?: string;
      deliveryMatched: boolean;
      partialMatched: boolean;
    }
    const bridgedCalls: BridgedCallRecord[] = [];
    // agy's latest word on each tool call that has no block of its own yet.
    const unrendered = new Map<string, AgySessionUpdate>();
    const continuedCall = (toolName: string, id: string) => turnTools?.continuedCall(toolName, id);
    // Result blocks that already carry a delivery flag: one flag per block.
    const flagged = new Set<string>();
    const matchesTarget = (candidate: BridgedCallRecord, keys: string[]): boolean =>
      keys.includes(candidate.key);
    const findFirstBridged = (
      keys: string[],
      predicate: (candidate: BridgedCallRecord) => boolean
    ): BridgedCallRecord | undefined =>
      bridgedCalls.find(candidate => matchesTarget(candidate, keys) && predicate(candidate));
    const isBridged = (update: AgySessionUpdate): boolean => {
      const target = bridgedCallOf(update, continuedCall);
      return Boolean(
        target && bridgedCalls.some(candidate => matchesTarget(candidate, target.keys))
      );
    };
    const agyToolBlock = (toolCallId: string, update: AgySessionUpdate): StreamChunk => ({
      type: 'unknown_block',
      blockType: 'agy_tool_call',
      name: typeof update.name === 'string' ? update.name : undefined,
      id: toolCallId,
      json: trimBlockJson({
        name: update.name,
        args: update.args,
        status: update.status,
        output: update.rawOutput,
      }),
    });
    let modelRequests = 0;
    // Last ACP `messageId` of the turn: the step a later rewind forks after.
    let lastMessageId: string | undefined;
    let open: 'thinking' | 'content' | null = null;
    let contextWindowUsage: number | undefined;
    let contextWindow: number | undefined;
    let reportedModel: string | undefined;
    const webSearchIds = new Set<string>();
    const pendingSearchResults = new Map<string, AgyWebSearchCitation[]>();
    const switchTo = function* (next: 'thinking' | 'content' | null): Generator<StreamChunk> {
      if (open === next) return;
      if (open) yield { type: `${open}.end` as const };
      if (next) yield { type: `${next}.start` as const };
      open = next;
    };

    while (true) {
      while (events.length > 0) {
        const event = events.shift()!;
        if ('chunk' in event) {
          // A tool block ends whatever text or thinking was streaming.
          yield* switchTo(null);
          yield event.chunk;
          if (event.chunk.type === 'tool_use') {
            bridgedCalls.push({
              id: event.chunk.id,
              key: bridgedCallKey(event.chunk.name, event.chunk.input),
              result: null,
              deliveryMatched: false,
              partialMatched: false,
            });
          } else if (event.chunk.type === 'tool_result') {
            const resultId = event.chunk.tool_use_id;
            const call = bridgedCalls.find(candidate => candidate.id === resultId);
            if (call) {
              call.result = { content: event.chunk.content, isError: !!event.chunk.isError };
              if (call.failure !== undefined) {
                flagged.add(call.id);
                yield {
                  type: 'tool_result_annotation',
                  tool_use_id: call.id,
                  modelDelivery: { status: 'error', detail: call.failure },
                };
              }
            }
          }
          continue;
        }
        if ('searchResults' in event) {
          const { toolCallId, citations } = event.searchResults;
          if (webSearchIds.has(toolCallId)) {
            yield* switchTo(null);
            for (const citation of citations) {
              yield {
                type: 'web_search.result',
                tool_use_id: toolCallId,
                ...(citation.title ? { title: citation.title } : {}),
                url: citation.url,
              };
            }
          } else {
            const existing = pendingSearchResults.get(toolCallId) ?? [];
            pendingSearchResults.set(toolCallId, [...existing, ...citations]);
          }
          continue;
        }
        const { update } = event;
        if (
          (update.sessionUpdate === 'agent_message_chunk' ||
            update.sessionUpdate === 'agent_thought_chunk') &&
          typeof update.messageId === 'string' &&
          update.messageId
        ) {
          lastMessageId = update.messageId;
        }
        const chunkText = update.content?.text;
        if (update.sessionUpdate === 'agent_message_chunk' && chunkText) {
          yield* switchTo('content');
          text += chunkText;
          yield { type: 'content', content: chunkText };
        } else if (update.sessionUpdate === 'agent_thought_chunk' && chunkText) {
          yield* switchTo('thinking');
          thinking += chunkText;
          yield { type: 'thinking', content: chunkText };
        } else if (update.sessionUpdate === 'usage_update') {
          if (typeof update.used === 'number') {
            contextWindowUsage = update.used;
            // One per model request, plus a zero when the process opens the session.
            if (update.used > 0) modelRequests++;
          }
          if (typeof update.size === 'number' && update.size > 0) {
            contextWindow = update.size;
          }
        } else if (
          update.sessionUpdate === 'config_option_update' &&
          Array.isArray(update.configOptions)
        ) {
          const modelOpt = (
            update.configOptions as { id?: unknown; currentValue?: unknown }[]
          ).find(opt => opt?.id === 'model');
          if (typeof modelOpt?.currentValue === 'string' && modelOpt.currentValue) {
            reportedModel = modelOpt.currentValue;
          }
        }
        // A tool call the bridge and the web-search block don't cover (agy's own
        // tools, a denied search, a call that never reached us) renders as a raw
        // block once agy reports how it ended.
        if (update.sessionUpdate.startsWith('tool_call') && typeof update.toolCallId === 'string') {
          const ended = update.status === 'completed' || update.status === 'failed';
          const isWebSearchCovered =
            update.name === WEB_SEARCH_TOOL &&
            (update.status === 'completed' ||
              (webSearchEnabled && update.status === 'in_progress') ||
              webSearchIds.has(update.toolCallId));
          const covered = isBridged(update) || isWebSearchCovered;
          if (covered) {
            unrendered.delete(update.toolCallId);
          } else if (ended) {
            unrendered.delete(update.toolCallId);
            yield* switchTo(null);
            yield agyToolBlock(update.toolCallId, update);
          } else {
            unrendered.set(update.toolCallId, update);
          }
        }
        if (
          update.sessionUpdate.startsWith('tool_call') &&
          update.name === WEB_SEARCH_TOOL &&
          typeof update.toolCallId === 'string' &&
          !webSearchIds.has(update.toolCallId) &&
          // Emit immediately on in_progress when search is allowed; when off,
          // wait for completed so hook-denied searches stay raw `agy_tool_call` blocks.
          (update.status === 'completed' || (webSearchEnabled && update.status === 'in_progress'))
        ) {
          webSearchIds.add(update.toolCallId);
          const query = formatWebSearchQuery(update.args as Record<string, unknown> | undefined);
          yield* switchTo(null);
          yield { type: 'web_search.start', id: update.toolCallId };
          yield { type: 'web_search', id: update.toolCallId, query };
          const buffered = pendingSearchResults.get(update.toolCallId);
          if (buffered) {
            pendingSearchResults.delete(update.toolCallId);
            for (const citation of buffered) {
              yield {
                type: 'web_search.result',
                tool_use_id: update.toolCallId,
                ...(citation.title ? { title: citation.title } : {}),
                url: citation.url,
              };
            }
          }
        } else if (update.status === 'completed' && savedToFile(update)) {
          // agy kept the output from the model. Consume in FIFO order so
          // duplicate calls with identical arguments each get their own flag.
          const target = bridgedCallOf(update, continuedCall);
          const call =
            target &&
            (findFirstBridged(
              target.keys,
              candidate => !candidate.deliveryMatched && candidate.result !== null
            ) ??
              (target.isContinuation
                ? findFirstBridged(
                    target.keys,
                    candidate => !flagged.has(candidate.id) && candidate.result !== null
                  )
                : undefined));
          if (call) {
            call.deliveryMatched = true;
            console.debug('[agy] output of %s saved to a file, not delivered', target.name);
            flagged.add(call.id);
            yield {
              type: 'tool_result_annotation',
              tool_use_id: call.id,
              modelDelivery: {
                status: 'replaced',
                detail: `agy saves an output over 10 KB to a file this agent can't read; this one is ${call.result?.content.length} chars`,
              },
            };
          }
        } else if (update.status === 'completed') {
          // Advance FIFO delivery tracking on normal completions so a later
          // duplicate call with the same arguments correlates to its own block.
          const target = bridgedCallOf(update, continuedCall);
          if (target && !target.isContinuation) {
            const call = findFirstBridged(
              target.keys,
              candidate => !candidate.deliveryMatched && candidate.result !== null
            );
            if (call) call.deliveryMatched = true;
          }
        } else if (update.status === 'failed') {
          // agy ends a call `failed` for a delivery failure (deadline, broken
          // request) and for a tool's own error result; only the first means
          // the model read something other than what the block shows.
          const target = bridgedCallOf(update, continuedCall);
          const call =
            target && findFirstBridged(target.keys, candidate => !candidate.deliveryMatched);
          const reported = typeof update.rawOutput === 'string' ? update.rawOutput : '';
          if (call) call.deliveryMatched = true;
          if (call?.result?.isError && savedToFile(update)) {
            // A large error result: agy reports the file it saved, yet the
            // model reads the error text itself, cut only past about 48 KB.
            const errorBytes = Buffer.byteLength(call.result.content);
            if (errorBytes > AGY_ERROR_RESULT_BYTES) {
              flagged.add(call.id);
              yield {
                type: 'tool_result_annotation',
                tool_use_id: call.id,
                modelDelivery: {
                  status: 'truncated',
                  detail: `agy cuts an error result at about 48 KB; this one is ${errorBytes} bytes`,
                },
              };
            }
          } else if (
            call &&
            !(call.result?.isError && call.result.content.trim() === reported.trim())
          ) {
            console.debug('[agy] call to %s failed in delivery', target?.name);
            if (call.result) {
              flagged.add(call.id);
              yield {
                type: 'tool_result_annotation',
                tool_use_id: call.id,
                modelDelivery: { status: 'error', detail: reported },
              };
            } else {
              call.failure = reported;
            }
          }
        }
        // Other `tool_call` / `tool_call_update` updates are skipped: the bridge
        // renders our tools, and agy's own `manage_task` is bookkeeping.
      }
      if (settled) break;
      await new Promise<void>(resolve => {
        waiter.wake = resolve;
      });
      waiter.wake = null;
    }
    yield* switchTo(null);
    // Calls agy never finished: a refused permission, or a stopped turn.
    for (const [toolCallId, update] of unrendered) {
      if (!isBridged(update)) yield agyToolBlock(toolCallId, update);
    }
    // Long results the model stopped paging through.
    for (const partial of turnTools?.partialOutputs() ?? []) {
      const key = bridgedCallKey(partial.name, partial.input);
      const indexed = bridgedCalls[partial.callIndex];
      const call =
        indexed && indexed.key === key && indexed.result !== null && !indexed.partialMatched
          ? indexed
          : bridgedCalls.find(
              candidate =>
                candidate.key === key && candidate.result !== null && !candidate.partialMatched
            );
      if (!call) continue;
      call.partialMatched = true;
      if (flagged.has(call.id)) continue;
      flagged.add(call.id);
      yield {
        type: 'tool_result_annotation',
        tool_use_id: call.id,
        modelDelivery: {
          status: 'partial',
          detail: `${partial.readParts} of ${partial.totalParts} parts, ${partial.readBytes.toLocaleString('en-US')} of ${partial.totalBytes.toLocaleString('en-US')} bytes`,
        },
      };
    }
    console.debug(
      '[agy] turn done session=%s modelRequests=%d bridgedCalls=%d',
      sessionId,
      modelRequests,
      bridgedCalls.length
    );

    let response: AgyPromptResponse | undefined;
    try {
      response = await turn;
    } catch (err) {
      return failed(`agy: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (response?.stopReason === 'refusal') {
      // ACP's typed refusal signal (in practice an exhausted quota); other
      // backend errors are caught via the Stop hook below.
      return failed('agy refused the turn (usually an exhausted quota)');
    }
    if (stopState.report?.terminationReason === 'ERROR' && response?.stopReason !== 'cancelled') {
      const detail = stopState.report.error.trim();
      return failed(detail ? `agy: ${detail}` : 'agy: agent execution terminated due to an error');
    }

    // agy keeps the prompt of a cancelled turn but drops its reply, so only a
    // finished turn's id is a fork point.
    if (lastMessageId && response && response.stopReason !== 'cancelled') {
      providerExtra.agyMessageId = lastMessageId;
    }
    const usage = response?.usage ?? {};
    const thoughtTokens = usage.thoughtTokens ?? 0;
    const agyBaseId = agyModelId.replace(EFFORT_SUFFIX, '');
    const servedModel =
      reportedModel ?? (agyModelId === modelId || agyBaseId === modelId ? modelId : agyModelId);
    yield {
      type: 'token_usage',
      inputTokens: usage.inputTokens,
      outputTokens: Math.max(0, (usage.outputTokens ?? 0) - thoughtTokens),
      reasoningTokens: thoughtTokens,
      cacheReadTokens: usage.cachedReadTokens,
    };
    return {
      textContent: text,
      thinkingContent: thinking || undefined,
      hasCoT: thinking.length > 0 || thoughtTokens > 0 || undefined,
      fullContent: [{ type: 'text', text }],
      stopReason: response?.stopReason ?? 'end_turn',
      servedModel,
      inputTokens: usage.inputTokens ?? 0,
      // agy counts thinking inside outputTokens; the app keeps them disjoint.
      outputTokens: Math.max(0, (usage.outputTokens ?? 0) - thoughtTokens),
      reasoningTokens: thoughtTokens || undefined,
      cacheReadTokens: usage.cachedReadTokens || undefined,
      ...(contextWindow ? { contextWindow } : {}),
      contextWindowUsage,
      webSearchCount: webSearchIds.size || undefined,
      toolTokenTotals,
      ...(chatMetadata ? { chatMetadata } : {}),
      ...(Object.keys(providerExtra).length > 0 ? { providerExtra } : {}),
    };
  }
}
