/**
 * One `agy acp` child process and the JSON-RPC 2.0 plumbing over its stdio
 * (line-delimited JSON, the Agent Client Protocol transport).
 *
 * Deliberately small: requests, notifications, `session/update` fan-out, and
 * a refusal of anything the agent asks of us except the permission requests
 * its owner approves. Our tools reach agy over MCP, so there is no terminal
 * or filesystem surface to serve here.
 */

import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

/** The slice of `ChildProcess` this module uses; tests pass a fake. */
export interface AgyChild {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
}

export type AgySpawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv }
) => AgyChild;

/** `update` payload of a `session/update` notification. */
export interface AgySessionUpdate {
  sessionUpdate: string;
  content?: { type?: string; text?: string };
  /**
   * Positional step id (`step-N`) on `agent_message_chunk` /
   * `agent_thought_chunk`; tool calls and user messages carry none.
   */
  messageId?: unknown;
  used?: number;
  size?: number;
  [key: string]: unknown;
}

/** `params` of a `session/request_permission` request. */
export interface AgyPermissionRequest {
  sessionId?: string;
  toolCall?: { name?: string; args?: Record<string, unknown>; [key: string]: unknown };
  options?: { optionId?: string; kind?: string }[];
}

export class AgyRpcError extends Error {
  readonly code: number;

  constructor(message: string, code: number) {
    super(message);
    this.name = 'AgyRpcError';
    this.code = code;
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

const STDERR_TAIL_CHARS = 2000;
// `AGY_DEBUG=1` logs every JSON-RPC line in both directions, for reading
// agy's wire shapes off the server log. The lines carry conversation content.
const AGY_DEBUG = process.env.AGY_DEBUG === '1';
const DEBUG_LINE_CHARS = 4000;
function debugLine(direction: string, line: string): void {
  if (!AGY_DEBUG) return;
  const cut = line.length > DEBUG_LINE_CHARS;
  console.debug(
    '[agy] %s %s%s',
    direction,
    cut ? line.slice(0, DEBUG_LINE_CHARS) : line,
    cut ? ` …(${line.length} chars)` : ''
  );
}
// agy prints this on stdout, outside the JSON-RPC stream, when it wants a login.
const AUTH_LINK_PREFIX = 'Open the following link to authenticate';

export class AgyAcpProcess {
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private stderrTail = '';
  private exitError: Error | null = null;
  private needsLogin = false;
  private readonly child: AgyChild;

  /** Receives every `session/update`; the pool's owner swaps it per turn. */
  onSessionUpdate: ((sessionId: string, update: AgySessionUpdate) => void) | null = null;
  /**
   * Decides a tool permission request: the `optionId` to select, or `null` to
   * cancel the call. Unset, every request is cancelled.
   */
  onPermissionRequest: ((request: AgyPermissionRequest) => string | null) | null = null;
  /** Fires once when the process is gone, however it went. */
  onExit: (() => void) | null = null;

  constructor(child: AgyChild) {
    this.child = child;
    createInterface({ input: child.stdout }).on('line', line => this.handleLine(line));
    child.stderr.on('data', (chunk: Buffer | string) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-STDERR_TAIL_CHARS);
    });
    // Writes to a dead child surface here; the exit handler reports the cause.
    child.stdin.on('error', () => {});
    child.on('error', err => this.handleExit(new Error(`agy failed to start: ${err.message}`)));
    child.on('exit', (code, signal) => {
      const how = signal ? `signal ${signal}` : `code ${code}`;
      const detail = this.needsLogin
        ? 'agy is not signed in; run `agy` on the host and log in'
        : this.stderrTail.trim();
      this.handleExit(new Error(`agy acp exited (${how})${detail ? `: ${detail}` : ''}`));
    });
  }

  get exited(): boolean {
    return this.exitError !== null;
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.exitError) return Promise.reject(this.exitError);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.exitError) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  kill(): void {
    if (!this.exitError) this.child.kill('SIGTERM');
  }

  private write(message: unknown): void {
    const line = JSON.stringify(message);
    debugLine('->', line);
    this.child.stdin.write(line + '\n');
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    debugLine('<-', trimmed);
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      if (trimmed.startsWith(AUTH_LINK_PREFIX)) this.needsLogin = true;
      console.debug('[agy] non-JSON stdout line (%d chars)', trimmed.length);
      return;
    }

    if (typeof message.method === 'string') {
      this.handleIncoming(message.method, message.id, message.params);
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    const error = message.error as { code?: number; message?: string } | undefined;
    if (error) {
      pending.reject(new AgyRpcError(error.message ?? 'agy request failed', error.code ?? 0));
    } else {
      pending.resolve(message.result);
    }
  }

  private handleIncoming(method: string, id: unknown, params: unknown): void {
    if (method === 'session/update') {
      const { sessionId, update } = (params ?? {}) as {
        sessionId?: string;
        update?: AgySessionUpdate;
      };
      if (sessionId && update) this.onSessionUpdate?.(sessionId, update);
      return;
    }
    if (id === undefined) return;
    if (method === 'session/request_permission') {
      const optionId = this.onPermissionRequest?.((params ?? {}) as AgyPermissionRequest) ?? null;
      if (!optionId) console.debug('[agy] cancelling a tool permission request');
      const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
      this.write({ jsonrpc: '2.0', id, result: { outcome } });
    } else {
      // Terminal, filesystem and the rest: our agent file leaves agy no host
      // tools, so a request here means the host config handed it one anyway.
      console.debug('[agy] refusing agent request %s', method);
      this.write({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not supported by this client: ${method}` },
      });
    }
  }

  private handleExit(error: Error): void {
    if (this.exitError) return;
    this.exitError = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.onExit?.();
  }
}
