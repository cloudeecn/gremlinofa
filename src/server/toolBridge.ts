/**
 * Serves GremlinOFA's client-side tools to a provider whose CLI owns the tool
 * loop (claude-agent, agy). Those CLIs run the whole multi-tool turn
 * themselves, so `agenticLoopGenerator` never dispatches a tool: the CLI calls
 * ours over MCP, and each call runs through `executeToolSimple` with the same
 * `ToolContext` the loop would have used.
 *
 * The bridge is the only emitter of `tool_use` / `tool_result` StreamChunks
 * for these providers, and it hands the loop-control side effects a CLI turn
 * can't apply mid-flight (minion cost, chat metadata, return value, DUMMY
 * hook) to the client, which surfaces them on the StreamResult.
 *
 * Transport is the caller's: claude-agent connects an in-process MCP server
 * (`claudeAgentToolBridge.ts`), agy a loopback HTTP one (`agyMcpEndpoint.ts`).
 *
 * Server-mode only: it lives under `src/server/` and is never imported by the
 * worker entry.
 */
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { ToolContext, ToolOptions, TokenTotals } from '../shared/protocol/types';
import type { StreamChunk } from '../shared/services/api/baseClient';
import { executeToolSimple } from '../shared/services/tools/clientSideTools';

/** MCP server name the bridged tools are served under. */
export const MCP_SERVER_NAME = 'gremlin';

/**
 * Per-group launch spacing for tools that set `parallelThrottleMs`. The loop
 * staggers the Nth launch of a batch by N×throttle; the bridge never sees batch
 * boundaries, so this is the rate-limiter equivalent: each reservation claims
 * the next free slot, `throttleMs` after the previous one in the same group. A
 * burst gets the loop's 0/T/2T spacing; calls already spaced wider pay nothing.
 */
export class LaunchStagger {
  private nextSlotAt = new Map<string, number>();

  /** Reserve the next slot for `group`; returns how long to wait before launching. */
  reserve(group: string, throttleMs: number, now = Date.now()): number {
    const launchAt = Math.max(now, this.nextSlotAt.get(group) ?? 0);
    this.nextSlotAt.set(group, launchAt + throttleMs);
    return launchAt - now;
  }
}

/** Resolves after `ms`, or immediately once `signal` aborts. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface ToolBridgeDefinition {
  name: string;
  description: string;
  input_schema: unknown;
}

export interface ToolBridgeParams {
  /** Prebuilt loop context (vfs/storage/apiService/loopRegistry/loopId/…). */
  toolContext: ToolContext;
  /** The run's enabled tool names; intersected with the bridgeable set. */
  enabledTools: string[];
  toolOptions: Record<string, ToolOptions>;
  /** Per-query abort signal so a turn abort cascades into in-flight tools. */
  signal: AbortSignal;
  /** Pushes synthetic StreamChunks (tool_use/tool_result) to the client stream. */
  pushChunk: (chunk: StreamChunk) => void;
  /** Receives sub-agent (minion) costs so the client can surface them. */
  onToolTokens: (totals: TokenTotals) => void;
  /**
   * Receives chat title/summary changes from the `metadata` tool. The SDK owns
   * the turn so these can't apply mid-turn; the client surfaces them on the
   * StreamResult to be folded in after the turn.
   */
  onChatMetadata: (metadata: { name?: string; summary?: string }) => void;
  /**
   * Receives the value from the `return` tool (minion sub-agents). The bridge
   * can't break the SDK's turn, so this is free-run: the value is stored here
   * and the SDK keeps running. The client surfaces it on the StreamResult; the
   * agentic loop reports it as the minion's result. Last-write-wins.
   */
  onReturnValue: (value: string) => void;
  /**
   * Receives the DUMMY-system hook change from the `dummy` tool (string =
   * activate, null = deactivate). The SDK owns the turn so it can't swap the
   * outer-loop hook mid-turn; the bridge hands it to the client, which surfaces
   * it on the StreamResult, and the loop activates it after the turn (it fires
   * on the next iteration, before the next SDK turn). Last-write-wins.
   */
  onActiveHook: (hook: string | null) => void;
}

export interface ToolBridge {
  /** Definitions of the bridged tools, with our exact JSON Schema. */
  definitions: ToolBridgeDefinition[];
  /** Run one call: emits the chunk pair and feeds the side-effect callbacks. */
  callTool(name: string, input: Record<string, unknown>): Promise<CallToolResult>;
}

/** The run's enabled tools a host CLI may call, in `enabledTools` order. */
export function bridgeableTools(toolContext: ToolContext, enabledTools: string[]): string[] {
  return enabledTools.filter(name => toolContext.toolRegistry.get(name)?.hostBridgeable);
}

/** Returns `null` when none of the run's enabled tools is bridgeable. */
export function createToolBridge(params: ToolBridgeParams): ToolBridge | null {
  const {
    toolContext,
    enabledTools,
    toolOptions,
    signal,
    pushChunk,
    onToolTokens,
    onChatMetadata,
    onReturnValue,
    onActiveHook,
  } = params;

  const bridged = bridgeableTools(toolContext, enabledTools);
  if (bridged.length === 0) return null;

  const definitions = toolContext.toolRegistry.getToolDefinitions(bridged, toolOptions);
  const ctx: ToolContext = { ...toolContext, signal };

  // Mints a stable id per call so the tool_use chunk pairs with its tool_result
  // chunk — MCP doesn't surface the model's own tool_use block id to the server.
  let callSeq = 0;
  const launchStagger = new LaunchStagger();

  const callTool = async (
    name: string,
    input: Record<string, unknown>
  ): Promise<CallToolResult> => {
    const toolUseId = `mcp_${MCP_SERVER_NAME}_${++callSeq}`;

    pushChunk({ type: 'tool_use', id: toolUseId, name, input });

    // A CLI may fire every concurrency-safe call at once; re-create the loop's
    // per-group launch stagger (`parallelThrottleMs`) here.
    const tool = toolContext.toolRegistry.get(name);
    if (tool?.parallelThrottleMs) {
      const group = tool.getParallelThrottleGroup
        ? await tool.getParallelThrottleGroup(input, toolOptions[name], ctx)
        : name;
      const delayMs = launchStagger.reserve(group, tool.parallelThrottleMs);
      if (delayMs > 0) {
        console.debug('[toolBridge] staggering %s group=%s by %dms', name, group, delayMs);
        await abortableDelay(delayMs, signal);
      }
    }
    if (signal.aborted) {
      const content = 'Tool call aborted';
      pushChunk({ type: 'tool_result', tool_use_id: toolUseId, name, content, isError: true });
      return { content: [{ type: 'text', text: content }], isError: true };
    }

    const result = await executeToolSimple(name, input, enabledTools, toolOptions, ctx);

    if (result.tokenTotals) onToolTokens(result.tokenTotals);
    if (result.chatMetadata) onChatMetadata(result.chatMetadata);
    // Free-run return: the tool's `breakLoop.returnValue` can't stop the CLI's
    // turn, so hand it to the client to surface on the StreamResult instead.
    if (result.breakLoop?.returnValue !== undefined) onReturnValue(result.breakLoop.returnValue);
    // DUMMY hook (un)register: `null` is the meaningful "deactivate" value, so
    // gate on `!== undefined` (a plain truthiness check would swallow it).
    if (result.activeHook !== undefined) onActiveHook(result.activeHook);

    pushChunk({
      type: 'tool_result',
      tool_use_id: toolUseId,
      name,
      content: result.content,
      isError: result.isError,
      ...(result.renderingGroups ? { renderingGroups: result.renderingGroups } : {}),
      ...(result.tokenTotals ? { tokenTotals: result.tokenTotals } : {}),
    });

    return {
      content: [{ type: 'text', text: result.content }],
      ...(result.isError ? { isError: true } : {}),
    };
  };

  return { definitions, callTool };
}

export interface ServeToolsOverMcpOptions {
  /** Extra `_meta` fields attached to every tool returned by `tools/list`. */
  toolMeta?: Record<string, unknown>;
}

/**
 * Answer `tools/list` and `tools/call` on a low-level MCP `Server`.
 * `McpServer.registerTool` is bypassed on purpose: it forces a Zod schema and
 * would lose our exact JSON Schema (notably minion's dynamic `anyOf`).
 * Register the `tools` capability on the server before calling this.
 */
export function serveToolsOverMcp(
  server: Server,
  listDefinitions: () => ToolBridgeDefinition[],
  callTool: (name: string, input: Record<string, unknown>) => Promise<CallToolResult>,
  options?: ServeToolsOverMcpOptions
): void {
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: listDefinitions().map(definition => ({
      name: definition.name,
      description: definition.description,
      inputSchema: definition.input_schema as { type: 'object'; [k: string]: unknown },
      // The claude CLI decides MCP-tool concurrency solely from `readOnlyHint`:
      // without it every call in a turn runs one at a time. Our agentic loop
      // already runs a phase's tools in parallel (`executeToolsParallel`), so
      // bridged tools tolerate concurrency, and both providers approve calls
      // without asking, so the read-only claim has no other effect. Not
      // forwarded to the model.
      annotations: { readOnlyHint: true },
      ...(options?.toolMeta ? { _meta: options.toolMeta } : {}),
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, request =>
    callTool(request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>)
  );
}

/**
 * Pretty-print a raw provider block for the generic unknown-block renderer, capped
 * so huge payloads (base64 images, full page dumps) don't bloat storage.
 * Pure, for unit testing.
 */
export function trimBlockJson(block: unknown, maxChars = 2000): string {
  let json: string;
  try {
    json = JSON.stringify(block, null, 2) ?? String(block);
  } catch {
    json = String(block);
  }
  if (json.length <= maxChars) return json;
  return `${json.slice(0, maxChars)}… (+${json.length - maxChars} more chars)`;
}
