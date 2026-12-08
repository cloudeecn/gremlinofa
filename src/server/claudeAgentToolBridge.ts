/**
 * claude-agent's transport for the tool bridge (`toolBridge.ts`): an
 * in-process MCP server passed through the SDK's `mcpServers` option. The
 * model sees the tools as `mcp__gremlin__<name>`.
 *
 * The `McpServer` wrapper satisfies the SDK's `instance` type; its `connect()`
 * delegates to the low-level server the bridge drives.
 *
 * Server-mode only: this module imports the SDK + MCP packages, which must stay
 * out of the worker bundle.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import {
  MCP_SERVER_NAME,
  createToolBridge,
  serveToolsOverMcp,
  type ToolBridgeParams,
} from './toolBridge';

export { LaunchStagger, MCP_SERVER_NAME } from './toolBridge';

export interface GremlinMcpBridge {
  /** Ready to drop into the SDK's `mcpServers` map. */
  server: McpSdkServerConfigWithInstance;
  /** Exact `mcp__gremlin__*` names to put on the SDK's `allowedTools`. */
  allowedTools: string[];
}

export type BuildGremlinMcpServerParams = ToolBridgeParams;

/**
 * Build an in-process MCP server exposing the bridgeable subset of the run's
 * enabled tools. Returns `null` when nothing is bridgeable (caller then keeps
 * the SDK's default no-tools behavior).
 */
export function buildGremlinMcpServer(
  params: BuildGremlinMcpServerParams
): GremlinMcpBridge | null {
  const bridge = createToolBridge(params);
  if (!bridge) return null;

  const mcp = new McpServer({ name: MCP_SERVER_NAME, version: '1.0.0' });
  // Capabilities must be registered before any setRequestHandler.
  mcp.server.registerCapabilities({ tools: {} });
  serveToolsOverMcp(mcp.server, () => bridge.definitions, bridge.callTool);

  return {
    server: { type: 'sdk', name: MCP_SERVER_NAME, instance: mcp },
    allowedTools: bridge.definitions.map(d => `mcp__${MCP_SERVER_NAME}__${d.name}`),
  };
}
