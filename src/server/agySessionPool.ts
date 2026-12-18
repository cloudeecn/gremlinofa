/**
 * Keeps one `agy acp` process alive per agy session and closes it lazily.
 *
 * agy injects a "subagents stopped due to server restart" notice into the
 * conversation each time a new process resumes a session, and every start
 * repeats the handshake. Holding the process between turns avoids both, and
 * looks like the editor clients the ACP server was built for.
 *
 * The system prompt rides `_meta.antigravity.systemPrompt.append` on
 * `session/new` / `session/resume` / `session/fork`. agy applies it per process
 * and never stores it, so it is sent on every open, and a changed prompt (or
 * changed launch settings / tool set) restarts that session's process. Web
 * search is toggled dynamically per turn through the loopback hook endpoint,
 * so flipping it never restarts the process.
 *
 * A rewind forks: `session/fork` with `_meta.jetbrains.air.fork.messageId`
 * branches after the turn holding that message id (agy 1.5.28+; older builds
 * ignore the key and fork the whole session, so the pool checks the version
 * agy reports). Without a message id the whole session is forked.
 *
 * A session with tools also gets an entry on the loopback MCP endpoint, passed
 * as `mcpServers` on the session-open requests. agy lists the tools once per
 * process, so a changed tool set restarts the process too.
 */

import { createHash } from 'node:crypto';
import {
  AgyAcpProcess,
  AgyRpcError,
  type AgyPermissionRequest,
  type AgySpawn,
} from './agyAcpProcess';
import {
  AGY_HOOK_TOKEN_ENV,
  AGY_HOOK_URL_ENV,
  type AgyHookEndpointInfo,
  type AgyMcpEndpoint,
  type AgyMcpRegistration,
} from './agyMcpEndpoint';
import { MCP_SERVER_NAME, type ToolBridgeDefinition } from './toolBridge';

export const AGY_AGENT_NAME = 'gremlin';
export const DEFAULT_AGY_MAX_PROCESSES = 8;
const DEFAULT_CLOSE_GRACE_MS = 2_000;
const CLIENT_INFO = { name: 'gremlinofa', version: '1' };
/** First agy that honors the per-turn fork `_meta`; older builds fork the whole session. */
const PER_TURN_FORK_MIN_VERSION: readonly [number, number, number] = [1, 5, 28];

export interface AgyLaunch {
  binary: string;
  extraArgs: string[];
  /** Workspace every session runs in; holds the tool-less agent file. */
  cwd: string;
  systemPrompt: string;
  /** Tool definitions to serve over MCP; empty for a chat without tools. */
  tools: ToolBridgeDefinition[];
}

export interface AgyAcquireOptions {
  /** Source session id to branch via ACP `session/fork` when `sessionId` is unset. */
  forkFromSessionId?: string;
  /**
   * Where the fork of `forkFromSessionId` branches: after the turn holding
   * this message id (agy 1.5.28+); `null` opens a fresh session instead;
   * undefined forks the whole session.
   */
  forkFromMessageId?: string | null;
  /** Aborts waiting when an in-flight cancel is still settling. */
  signal?: AbortSignal;
}

export interface AgyLiveSession {
  sessionId: string;
  binary: string;
  process: AgyAcpProcess;
  /** Launch settings + system prompt this process was opened with. */
  fingerprint: string;
  busy: boolean;
  /** Resolves once an in-flight cancelled turn has released or discarded this session. */
  cancelling: Promise<void> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** This process's token on the MCP endpoint; unset when it has no tools. */
  mcpToken?: string;
  /** Whether agy advertised image input on `initialize`. */
  acceptsImages: boolean;
  /** Whether agy advertised audio input on `initialize`. */
  acceptsAudio: boolean;
  /** Whether agy advertised embedded context (`resource` blocks) on `initialize`. */
  acceptsEmbeddedContext: boolean;
  /** Whether agy advertised ACP `session/close` on `initialize`. */
  supportsClose: boolean;
}

export interface AgySessionPoolOptions {
  spawn: AgySpawn;
  idleTimeoutMs: number;
  /** Maximum live `agy acp` processes before LRU idle eviction kicks in. */
  maxProcesses?: number;
  /** Grace period waiting for ACP `session/close` before sending SIGTERM. */
  closeGraceMs?: number;
  /** Serves tools and hook callbacks to agy. Without it sessions run tool-less. */
  mcpEndpoint?: AgyMcpEndpoint;
  env?: NodeJS.ProcessEnv;
}

interface AgySessionCapabilities {
  fork?: unknown;
  close?: unknown;
}

interface AgyInitializeResult {
  /** agy 1.5.29 reports `{ name: 'Antigravity ACP Server', version: '1.5.29' }`. */
  agentInfo?: { name?: string; title?: string; version?: unknown };
  agentCapabilities?: {
    promptCapabilities?: {
      image?: boolean;
      audio?: boolean;
      embeddedContext?: boolean;
    };
    sessionCapabilities?: AgySessionCapabilities;
    session_capabilities?: AgySessionCapabilities;
    _meta?: { antigravity?: { systemPrompt?: unknown } };
  };
}

interface AgySessionOpenResult {
  sessionId?: string;
}

/**
 * Approve only calls to our own MCP server. agy 1.5.23+ declares eager tools
 * directly as `mcp_<server>_<tool>`; older builds route them through
 * `call_mcp_tool`.
 */
function gremlinToolPermission(request: AgyPermissionRequest): string | null {
  const { name, args } = request.toolCall ?? {};
  const ours =
    (name === 'call_mcp_tool' && args?.ServerName === MCP_SERVER_NAME) ||
    name?.startsWith(`mcp_${MCP_SERVER_NAME}_`);
  if (!ours) return null;
  return request.options?.find(option => option.kind === 'allow_once')?.optionId ?? null;
}

function fingerprintOf(launch: AgyLaunch): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        launch.binary,
        launch.extraArgs,
        launch.cwd,
        launch.systemPrompt,
        launch.tools,
      ])
    )
    .digest('hex');
}

/** True when `version` starts with an `x.y.z` at or above `min`; unparseable is false. */
export function agyVersionAtLeast(
  version: unknown,
  min: readonly [number, number, number]
): boolean {
  if (typeof version !== 'string') return false;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  for (let i = 0; i < 3; i++) {
    const part = Number(match[i + 1]);
    if (part !== min[i]) return part > min[i];
  }
  return true;
}

function waitAbortable(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => resolve();
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.finally(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

export class AgySessionPool {
  // Map insertion order tracks recency: oldest entry first, MRU last.
  private readonly live = new Map<string, AgyLiveSession>();
  private opening = 0;

  private readonly options: AgySessionPoolOptions;
  private readonly maxProcesses: number;
  private readonly closeGraceMs: number;

  constructor(options: AgySessionPoolOptions) {
    this.options = options;
    this.maxProcesses = options.maxProcesses ?? DEFAULT_AGY_MAX_PROCESSES;
    this.closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  }

  /**
   * A ready session marked busy: the live process when nothing about its
   * launch changed, otherwise a new process that creates (`session/new`),
   * forks (`session/fork`), or resumes (`session/resume`) the session.
   */
  async acquire(
    sessionId: string | undefined,
    launch: AgyLaunch,
    options: AgyAcquireOptions = {}
  ): Promise<AgyLiveSession> {
    const fingerprint = fingerprintOf(launch);
    // A rolled-back chat forks its own session, often right after Stop: let
    // the stopped turn settle so the fork reads what agy kept of it.
    const forkSourceId = sessionId ? undefined : options.forkFromSessionId;
    if (forkSourceId) await this.waitForCancel(forkSourceId, options.signal);
    let existing = sessionId ? this.live.get(sessionId) : undefined;
    if (existing?.busy && existing.cancelling) {
      await this.waitForCancel(existing.sessionId, options.signal);
      existing = sessionId ? this.live.get(sessionId) : undefined;
    }
    if (existing) {
      if (existing.busy) {
        throw new Error('agy session is still handling the previous turn');
      }
      if (!existing.process.exited && existing.fingerprint === fingerprint) {
        this.clearIdleTimer(existing);
        existing.busy = true;
        this.touch(existing);
        return existing;
      }
      await this.closeGracefully(existing);
    }

    this.evictIfNeeded();
    this.opening++;
    const { mcpEndpoint } = this.options;
    let mcp: AgyMcpRegistration | null = null;
    let acp: AgyAcpProcess | null = null;
    try {
      const hook: AgyHookEndpointInfo | null = mcpEndpoint
        ? await mcpEndpoint.hookEndpoint()
        : null;
      mcp =
        mcpEndpoint && launch.tools.length > 0 ? await mcpEndpoint.register(launch.tools) : null;
      acp = new AgyAcpProcess(
        this.options.spawn(
          launch.binary,
          [
            'acp',
            '--agent',
            AGY_AGENT_NAME,
            '--include-default-customizations=false',
            ...launch.extraArgs,
          ],
          {
            cwd: launch.cwd,
            env: {
              ...(this.options.env ?? process.env),
              ...(hook ? { [AGY_HOOK_URL_ENV]: hook.url, [AGY_HOOK_TOKEN_ENV]: hook.token } : {}),
            },
          }
        )
      );
      if (mcp) acp.onPermissionRequest = gremlinToolPermission;

      const init = (await acp.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: CLIENT_INFO,
      })) as AgyInitializeResult;

      const sessionCaps =
        init?.agentCapabilities?.sessionCapabilities ??
        init?.agentCapabilities?.session_capabilities;

      const sessionParams: Record<string, unknown> = {
        cwd: launch.cwd,
        mcpServers: mcp
          ? [
              {
                type: 'http',
                name: MCP_SERVER_NAME,
                url: mcp.url,
                headers: [{ name: 'Authorization', value: `Bearer ${mcp.token}` }],
              },
            ]
          : [],
      };
      if (launch.systemPrompt) {
        if (!init?.agentCapabilities?._meta?.antigravity?.systemPrompt) {
          console.warn(
            '[agy] this agy version does not advertise systemPrompt.append; the system prompt may be ignored'
          );
        }
        sessionParams._meta = { antigravity: { systemPrompt: { append: launch.systemPrompt } } };
      }

      let openedId: string;
      const { forkFromMessageId } = options;
      if (sessionId) {
        await acp.request('session/resume', { ...sessionParams, sessionId });
        openedId = sessionId;
      } else if (forkSourceId && forkFromMessageId !== null) {
        if (!sessionCaps?.fork) {
          throw new Error(
            'agy 1.5.23 or newer is required to fork an agy session (ACP session/fork is not supported)'
          );
        }
        const forkParams: Record<string, unknown> = { ...sessionParams, sessionId: forkSourceId };
        if (forkFromMessageId !== undefined) {
          const version = init?.agentInfo?.version;
          if (!agyVersionAtLeast(version, PER_TURN_FORK_MIN_VERSION)) {
            throw new Error(
              `agy 1.5.28 or newer is required to roll back or fork an agy chat at a message (found ${typeof version === 'string' && version ? version : 'unknown'}). Run \`agy update\`.`
            );
          }
          forkParams._meta = {
            ...(sessionParams._meta as Record<string, unknown> | undefined),
            jetbrains: { air: { fork: { messageId: forkFromMessageId } } },
          };
        }
        let forked: AgySessionOpenResult | undefined;
        try {
          forked = (await acp.request('session/fork', forkParams)) as
            AgySessionOpenResult | undefined;
        } catch (err) {
          if (
            forkFromMessageId !== undefined &&
            err instanceof AgyRpcError &&
            err.code === -32602
          ) {
            throw new Error(
              `agy has no message ${forkFromMessageId} in session ${forkSourceId} to fork at: ${err.message}`,
              { cause: err }
            );
          }
          throw err;
        }
        if (!forked?.sessionId) throw new Error('agy session/fork returned no sessionId');
        openedId = forked.sessionId;
      } else {
        const created = (await acp.request('session/new', sessionParams)) as
          AgySessionOpenResult | undefined;
        if (!created?.sessionId) throw new Error('agy session/new returned no sessionId');
        openedId = created.sessionId;
      }

      const promptCaps = init?.agentCapabilities?.promptCapabilities;
      const session: AgyLiveSession = {
        sessionId: openedId,
        binary: launch.binary,
        process: acp,
        fingerprint,
        busy: true,
        cancelling: null,
        idleTimer: null,
        mcpToken: mcp?.token,
        acceptsImages: promptCaps?.image === true,
        acceptsAudio: promptCaps?.audio === true,
        acceptsEmbeddedContext: promptCaps?.embeddedContext === true,
        supportsClose: Boolean(sessionCaps?.close),
      };
      this.live.set(openedId, session);
      const registeredMcp = mcp;
      acp.onExit = () => {
        if (registeredMcp) mcpEndpoint?.unregister(registeredMcp.token);
        if (this.live.get(openedId) === session) {
          this.clearIdleTimer(session);
          this.live.delete(openedId);
        }
      };
      return session;
    } catch (err) {
      if (mcp) mcpEndpoint?.unregister(mcp.token);
      acp?.kill();
      throw err;
    } finally {
      this.opening--;
    }
  }

  /** Record that a busy session is winding down from a cancel so follow-up acquires wait for it. */
  markCancelling(session: AgyLiveSession, done: Promise<void>): void {
    const settled = done
      .catch(() => {})
      .finally(() => {
        if (session.cancelling === settled) session.cancelling = null;
      });
    session.cancelling = settled;
  }

  /** Turn finished cleanly: keep the process and start its idle countdown. */
  release(session: AgyLiveSession): void {
    session.busy = false;
    session.cancelling = null;
    if (session.process.exited || this.live.get(session.sessionId) !== session) return;
    this.touch(session);
    this.clearIdleTimer(session);
    session.idleTimer = setTimeout(() => {
      console.debug('[agy] closing idle session process %s', session.sessionId);
      void this.closeGracefully(session);
    }, this.options.idleTimeoutMs);
    // An idle agy process must not keep the server alive on shutdown.
    session.idleTimer.unref?.();
  }

  /** Kill the process immediately. The session itself stays resumable on agy's side. */
  discard(session: AgyLiveSession): void {
    session.busy = false;
    session.cancelling = null;
    this.clearIdleTimer(session);
    if (this.live.get(session.sessionId) === session) this.live.delete(session.sessionId);
    session.process.kill();
  }

  /** Close any live pooled process for `sessionId` (graceful when idle, immediate when busy). */
  async discardSession(sessionId: string): Promise<void> {
    const existing = this.live.get(sessionId);
    if (!existing) return;
    if (existing.busy) {
      this.discard(existing);
    } else {
      await this.closeGracefully(existing);
    }
  }

  /** Whether a turn (running or still cancelling) holds the live process of `sessionId`. */
  isBusy(sessionId: string): boolean {
    return this.live.get(sessionId)?.busy === true;
  }

  /** Binary path of a live pooled process for `sessionId`, if any. */
  binaryFor(sessionId: string): string | undefined {
    return this.live.get(sessionId)?.binary;
  }

  closeAll(): void {
    for (const session of [...this.live.values()]) this.discard(session);
  }

  get size(): number {
    return this.live.size;
  }

  /** Wait for a cancelled turn on `sessionId` to settle; throws when `signal` aborts first. */
  private async waitForCancel(sessionId: string, signal?: AbortSignal): Promise<void> {
    const entry = this.live.get(sessionId);
    if (!entry?.busy || !entry.cancelling) return;
    await waitAbortable(entry.cancelling, signal);
    if (signal?.aborted) throw new Error('aborted while waiting for previous turn to cancel');
  }

  private touch(session: AgyLiveSession): void {
    if (this.live.get(session.sessionId) !== session) return;
    this.live.delete(session.sessionId);
    this.live.set(session.sessionId, session);
  }

  private evictIfNeeded(): void {
    while (this.live.size + this.opening >= this.maxProcesses) {
      let victim: AgyLiveSession | undefined;
      for (const candidate of this.live.values()) {
        if (!candidate.busy) {
          victim = candidate;
          break;
        }
      }
      if (!victim) break;
      console.debug('[agy] evicting LRU idle session process %s', victim.sessionId);
      void this.closeGracefully(victim);
    }
  }

  private closeGracefully(session: AgyLiveSession): Promise<void> {
    session.busy = false;
    session.cancelling = null;
    this.clearIdleTimer(session);
    if (this.live.get(session.sessionId) === session) this.live.delete(session.sessionId);
    if (session.process.exited || !session.supportsClose) {
      session.process.kill();
      return Promise.resolve();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(resolve, this.closeGraceMs);
      timer.unref?.();
    });
    return Promise.race([
      session.process.request('session/close', { sessionId: session.sessionId }).then(
        () => undefined,
        () => undefined
      ),
      timeout,
    ]).finally(() => {
      if (timer) clearTimeout(timer);
      session.process.kill();
    });
  }

  private clearIdleTimer(session: AgyLiveSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  }
}
