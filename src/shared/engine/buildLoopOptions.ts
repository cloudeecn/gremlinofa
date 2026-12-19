/**
 * Server-side helpers for building agentic loop options.
 *
 * Extracted from `useChat.ts` so the backend's `ChatRunner` can construct
 * options without depending on React state. PR 9 introduces this module
 * with the option-builder + chat-context loader; PR 10 will switch
 * `useChat.ts` to import from here, deleting the duplicate.
 *
 * The shape of `AgenticLoopOptions` and the construction logic match what
 * the React hook does today. The only differences:
 *
 *   - The signal is a real `AbortSignal` (the React hook used a never-firing
 *     placeholder).
 *   - `loopId` and `parentLoopId` are mandatory inputs — the backend mints
 *     them on every run, and `minionTool` forwards its parent's id.
 */

import type { AgenticLoopOptions } from '../services/agentic/agenticLoopGenerator';
import { AgentPromptError, resolveAgentSystemPrompt } from '../services/agentic/agentSystemPrompt';
import type { UnifiedStorage } from '../services/storage/unifiedStorage';
import type { APIDefinition, Chat, Model, Project, VfsAdapterFactory } from '../protocol/types';
import type { BackendDeps } from './backendDeps';
import { ProtocolError } from './GremlinServer';
import { canUseAgy } from '../protocol/apiDefinition';
import { getModelMetadataFor } from './lib/api/modelMetadata';
import { shouldForkSession } from './lib/claudeAgentSessionSharing';
import { resolveChatAgentSettings } from './lib/resolveChatAgentConfig';

/**
 * Bundle of records loaded from storage that the agentic loop needs to
 * run. The dispatcher loads these in one shot so `ChatRunner` doesn't
 * touch storage during the loop iteration itself.
 */
export interface ChatLoopContext {
  chat: Chat;
  project: Project;
  apiDef: APIDefinition;
  model: Model;
  modelId: string;
}

/**
 * Resolve a chat into the full set of records needed to run an agentic
 * loop. Throws `ProtocolError` with a stable code on any missing reference
 * so the dispatcher can surface a typed error to the client.
 */
export async function loadChatLoopContext(
  storage: UnifiedStorage,
  chatId: string
): Promise<ChatLoopContext> {
  const chat = await storage.getChat(chatId);
  if (!chat) {
    throw new ProtocolError('CHAT_NOT_FOUND', `chat ${chatId} not found`);
  }

  const project = await storage.getProject(chat.projectId);
  if (!project) {
    throw new ProtocolError(
      'INTERNAL_ERROR',
      `project ${chat.projectId} not found for chat ${chatId}`
    );
  }

  const effectiveApiDefId = chat.apiDefinitionId ?? project.apiDefinitionId;
  if (!effectiveApiDefId) {
    throw new ProtocolError('INVALID_PARAMS', `chat ${chatId} has no apiDefinitionId configured`);
  }
  const apiDef = await storage.getAPIDefinition(effectiveApiDefId);
  if (!apiDef) {
    throw new ProtocolError('INVALID_PARAMS', `API definition ${effectiveApiDefId} not found`);
  }
  if (apiDef.apiType === 'agy') {
    if (chat.agyUnavailable) {
      throw new ProtocolError(
        'INVALID_PARAMS',
        'This chat was forked mid-history from an agy conversation whose earlier replies predate per-message forking, so agy cannot branch there. Pick another model.'
      );
    }
    const messages = await storage.getMessages(chatId);
    if (!canUseAgy(chat, messages)) {
      const hasAgyLineage = !!(chat.agySessionId || chat.agyForkFromSessionId);
      throw new ProtocolError(
        'INVALID_PARAMS',
        hasAgyLineage
          ? 'This agy chat has replies from another provider that agy never saw, so switching back to agy would drop them. Pick another model.'
          : 'This chat already has replies from another provider, and agy cannot continue a conversation it did not start. Pick another model.'
      );
    }
  }

  const effectiveModelId = chat.modelId ?? project.modelId;
  if (!effectiveModelId) {
    throw new ProtocolError('INVALID_PARAMS', `chat ${chatId} has no modelId configured`);
  }
  const cachedModel = await storage.getModel(apiDef.id, effectiveModelId);
  if (!cachedModel) {
    throw new ProtocolError(
      'INVALID_PARAMS',
      `model ${effectiveModelId} not found in API definition ${apiDef.id}`
    );
  }
  // Overlay fresh hardcoded metadata so cached model lists pick up newly added
  // fields (`defaultThinkingKeepTurns`, `supportsOfficialMidLoopUserMessage`,
  // `reasoningHistoryParam`, `reasoningMode`) without requiring a model refresh.
  const freshMeta = getModelMetadataFor(apiDef, effectiveModelId);
  const model: Model = {
    ...cachedModel,
    reasoningMode: freshMeta.reasoningMode ?? cachedModel.reasoningMode,
    defaultThinkingKeepTurns:
      freshMeta.defaultThinkingKeepTurns ?? cachedModel.defaultThinkingKeepTurns,
    reasoningHistoryParam: freshMeta.reasoningHistoryParam ?? cachedModel.reasoningHistoryParam,
    supportsOfficialMidLoopUserMessage:
      freshMeta.supportsOfficialMidLoopUserMessage ??
      cachedModel.supportsOfficialMidLoopUserMessage,
  };

  return { chat, project, apiDef, model, modelId: effectiveModelId };
}

/**
 * Build the `AgenticLoopOptions` for a given chat context. Mirrors
 * `buildAgenticLoopOptions` in `useChat.ts` — kept in sync for one PR
 * cycle until PR 10 deletes the React copy.
 *
 * `deps` is the bundle constructed by `GremlinServer.init()`. Phase 1 of
 * the singleton-encapsulation refactor threads it through here so the
 * userId derivation and tool-prompt resolution use the injected encryption
 * service / tool registry instead of module-level singletons. The returned
 * options carry the same bundle so it reaches `ToolContext` inside the
 * agentic loop.
 */
export async function buildAgenticLoopOptionsForContext(
  deps: BackendDeps,
  ctx: ChatLoopContext,
  signal: AbortSignal,
  loopId: string,
  parentLoopId?: string
): Promise<AgenticLoopOptions> {
  const { chat, project, apiDef, model, modelId } = ctx;
  const settings = resolveChatAgentSettings(project, apiDef, chat.agentConfig);
  const enabledTools = settings.enabledTools;
  const toolOptions = project.toolOptions ?? {};

  // Build VFS adapter factory first — needed by system prompt generation.
  // The factory is injected into `deps` by the worker entry; if it's
  // missing, the dispatcher hasn't been bootstrapped correctly.
  if (!deps.createVfsAdapter) {
    throw new ProtocolError(
      'INTERNAL_ERROR',
      'buildAgenticLoopOptionsForContext: createVfsAdapter factory not injected — worker entry must call setBootstrapAdapterFactories'
    );
  }
  const vfsAdapterFactory = deps.createVfsAdapter;
  let userId = '';
  if (project.remoteVfsUrl) {
    userId = await deps.encryption.deriveUserId();
  }
  const createVfsAdapter = (ns?: string) => vfsAdapterFactory(deps, project, userId, ns);

  // Build system prompt context with apiType + factory for tool prompt generation
  const systemPromptContext = {
    projectId: project.id,
    chatId: chat.id,
    apiDefinitionId: apiDef.id,
    modelId,
    apiType: apiDef.apiType,
    namespace: settings.namespace,
    createVfsAdapter,
  };

  const toolSystemPrompts = await deps.toolRegistry.getSystemPrompts(
    apiDef.apiType,
    enabledTools,
    systemPromptContext,
    toolOptions
  );
  const basePrompt = await resolveChatBasePrompt(chat, project, createVfsAdapter);
  const combinedSystemPrompt = [basePrompt, ...toolSystemPrompts].filter(Boolean).join('\n\n');

  return {
    apiDef,
    model,
    projectId: project.id,
    chatId: chat.id,
    temperature: settings.temperature,
    maxTokens: settings.maxTokens,
    systemPrompt: combinedSystemPrompt || undefined,
    preFillResponse: project.preFillResponse,
    webSearchEnabled: settings.webSearchEnabled,
    enabledTools,
    toolOptions,
    disableStream: project.disableStream ?? false,
    useAnthropicOneHourCache: project.useAnthropicOneHourCache ?? false,
    useGptPromptCacheBreakpoints: project.useGptPromptCacheBreakpoints ?? false,
    gptCacheTtl: project.gptCacheTtl,
    noLineNumbers: project.noLineNumbers,
    cacheRoutingScope: project.cacheRoutingScope,
    flexTierEnabled: !!(project.flexTierEnabled && apiDef.advancedSettings?.flexTierSupported),
    createVfsAdapter,
    enableReasoning: settings.enableReasoning,
    reasoningBudgetTokens: settings.reasoningBudgetTokens,
    thinkingKeepTurns: settings.thinkingKeepTurns,
    pruneThinkingKeepTurns: settings.pruneThinkingKeepTurns,
    pruneThinkingBeforeApiCall:
      chat.agentConfig?.pruneThinkingBeforeApiCall ?? project.pruneThinkingBeforeApiCall,
    reasoningEffort: settings.reasoningEffort,
    reasoningSummary: project.reasoningSummary,
    verbosity: settings.verbosity,
    fileLineNumbers: settings.fileLineNumbers,
    namespace: settings.namespace,
    checkpointMessageIds: enabledTools.includes('checkpoint')
      ? (chat.checkpointMessageIds ??
        (chat.checkpointMessageId ? [chat.checkpointMessageId] : undefined))
      : undefined,
    activeHook: chat.activeHook,
    nudgeThinking: settings.nudgeThinking,
    claudeAgentSessionId: chat.claudeAgentSessionId,
    claudeAgentResumeAt: chat.claudeAgentResumeAt,
    claudeAgentForkSession: shouldForkSession(chat),
    agySessionId: chat.agySessionId,
    agyForkFromSessionId: chat.agyForkFromSessionId,
    agyForkFromMessageId: chat.agyForkFromMessageId,
    signal,
    loopId,
    parentLoopId,
    deps,
  };
}

/**
 * Resolve the chat's base system prompt — everything before the tool prompts.
 *
 * `systemPromptMode` decides whether the chat layer contributes at all. In
 * `'project'` mode (the default, and every chat that predates this feature)
 * the chat's prompt sources are skipped entirely and the project's prompt is
 * returned unchanged, so a chat with no `agentConfig` produces byte-identical
 * loop options to before.
 */
async function resolveChatBasePrompt(
  chat: Chat,
  project: Project,
  createVfsAdapter: VfsAdapterFactory
): Promise<string> {
  const agent = chat.agentConfig;
  const mode = agent?.systemPromptMode ?? 'project';
  if (!agent || mode === 'project') return project.systemPrompt;

  let chatPrompt: string;
  try {
    chatPrompt = await resolveAgentSystemPrompt({
      createVfsAdapter,
      persona: agent.persona,
      prePersonaFile: agent.prePersonaSystemPromptFile,
      inlineSegments: [agent.systemPrompt],
      promptFiles: agent.systemPromptFile,
    });
  } catch (err) {
    if (err instanceof AgentPromptError) {
      // Raised before `loop_started`, so `ChatRunner` has nothing to unwind. A
      // chat-level persona is stated intent: falling back to the project
      // prompt would run the agent under the wrong identity with no signal.
      throw new ProtocolError(
        'CHAT_AGENT_PROMPT_UNRESOLVED',
        `chat ${chat.id}: could not resolve system prompt from ${err.path}${
          err.detail ? ` (${err.detail})` : ''
        }`
      );
    }
    throw err;
  }

  return mode === 'append'
    ? [project.systemPrompt, chatPrompt].filter(Boolean).join('\n\n')
    : chatPrompt;
}
