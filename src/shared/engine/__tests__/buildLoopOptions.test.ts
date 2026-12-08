/**
 * `buildAgenticLoopOptionsForContext` — the chat-level agent-config wiring.
 *
 * The field-by-field precedence table is unit-tested in
 * `lib/__tests__/resolveChatAgentConfig.test.ts`; what these tests cover is
 * what the builder does with the resolved settings: the system-prompt modes,
 * the namespace reaching the loop, and the no-override path staying identical
 * to what it produced before the chat layer existed.
 */

import { describe, it, expect, vi } from 'vitest';
import type {
  APIDefinition,
  APIType,
  Chat,
  ChatAgentConfig,
  Message,
  Model,
  Project,
} from '../../protocol/types';
import type { VfsAdapter } from '../../services/vfs/vfsAdapter';
import type { BackendDeps } from '../backendDeps';
import {
  buildAgenticLoopOptionsForContext,
  loadChatLoopContext,
  type ChatLoopContext,
} from '../buildLoopOptions';
import type { UnifiedStorage } from '../../services/storage/unifiedStorage';

const VFS_FILES: Record<string, string> = {
  '/minions/_global.md': 'GLOBAL',
  '/minions/researcher.md': 'PERSONA TEXT',
  '/prompts/extra.md': 'EXTRA FILE',
};

const project: Project = {
  id: 'p1',
  name: 'P',
  createdAt: new Date(0),
  lastUsedAt: new Date(0),
  systemPrompt: 'PROJECT PROMPT',
  preFillResponse: '',
  apiDefinitionId: 'api_1',
  modelId: 'm1',
  webSearchEnabled: false,
  temperature: 0.5,
  maxOutputTokens: 2048,
  enableReasoning: false,
  reasoningBudgetTokens: 1024,
  enabledTools: ['memory', 'filesystem'],
};

const apiDef = { id: 'api_1', apiType: 'anthropic' } as unknown as APIDefinition;
const model = { id: 'm1', name: 'M1', apiType: 'anthropic' } as unknown as Model;

function makeCtx(agentConfig?: ChatAgentConfig): ChatLoopContext {
  const chat = {
    id: 'c1',
    projectId: 'p1',
    name: 'Chat',
    apiDefinitionId: null,
    modelId: null,
    createdAt: new Date(0),
    lastModifiedAt: new Date(0),
    ...(agentConfig ? { agentConfig } : {}),
  } as Chat;
  return { chat, project, apiDef, model, modelId: 'm1' };
}

function makeDeps() {
  const readFile = vi.fn(async (path: string) => {
    if (!(path in VFS_FILES)) throw new Error(`ENOENT: ${path}`);
    return VFS_FILES[path];
  });
  const createVfsAdapter = vi.fn(
    (_deps, _project, _userId, _ns?: string) => ({ readFile }) as unknown as VfsAdapter
  );
  const getSystemPrompts = vi.fn(async () => ['TOOL PROMPT']);
  return {
    deps: {
      storage: {} as never,
      encryption: { deriveUserId: vi.fn(async () => 'uid') } as never,
      apiService: {} as never,
      toolRegistry: { getSystemPrompts } as never,
      loopRegistry: {} as never,
      createVfsAdapter,
    } as unknown as BackendDeps,
    createVfsAdapter,
    getSystemPrompts,
    readFile,
  };
}

const build = (agentConfig?: ChatAgentConfig) => {
  const { deps, createVfsAdapter, getSystemPrompts, readFile } = makeDeps();
  return buildAgenticLoopOptionsForContext(
    deps,
    makeCtx(agentConfig),
    new AbortController().signal,
    'loop_1'
  ).then(options => ({ options, createVfsAdapter, getSystemPrompts, readFile }));
};

describe('no chat agent config', () => {
  it('produces the pre-feature options, project prompt and all', async () => {
    const { options } = await build();
    expect(options.systemPrompt).toBe('PROJECT PROMPT\n\nTOOL PROMPT');
    expect(options.enabledTools).toEqual(['memory', 'filesystem']);
    expect(options.namespace).toBeUndefined();
    expect(options.fileLineNumbers).toBeUndefined();
    expect(options.temperature).toBe(0.5);
    expect(options.maxTokens).toBe(2048);
  });

  it('reads no VFS files at all', async () => {
    // The `'project'` branch must not touch the VFS: a chat that predates the
    // feature should not gain a /minions/_global.md dependency. The resolver
    // is never entered, so not even the adapter gets constructed.
    const { readFile } = await build();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('threads useGptPromptCacheBreakpoints and gptCacheTtl from the project', async () => {
    const { deps } = makeDeps();
    const ctx = makeCtx();
    const options = await buildAgenticLoopOptionsForContext(
      deps,
      {
        ...ctx,
        project: {
          ...project,
          useGptPromptCacheBreakpoints: true,
          gptCacheTtl: '12h',
        },
      },
      new AbortController().signal,
      'loop_gpt_cache'
    );
    expect(options.useGptPromptCacheBreakpoints).toBe(true);
    expect(options.gptCacheTtl).toBe('12h');
  });
});

describe('systemPromptMode', () => {
  it("'project' ignores the chat's prompt sources entirely", async () => {
    const { options } = await build({
      systemPromptMode: 'project',
      persona: 'researcher',
      systemPrompt: 'CHAT PROMPT',
    });
    expect(options.systemPrompt).toBe('PROJECT PROMPT\n\nTOOL PROMPT');
  });

  it('an absent mode defaults to project', async () => {
    const { options } = await build({ systemPrompt: 'CHAT PROMPT' });
    expect(options.systemPrompt).toBe('PROJECT PROMPT\n\nTOOL PROMPT');
  });

  it("'replace' drops the project prompt", async () => {
    const { options } = await build({
      systemPromptMode: 'replace',
      systemPrompt: 'CHAT PROMPT',
      prePersonaSystemPromptFile: '',
    });
    expect(options.systemPrompt).toBe('CHAT PROMPT\n\nTOOL PROMPT');
  });

  it("'append' keeps the project prompt first", async () => {
    const { options } = await build({
      systemPromptMode: 'append',
      systemPrompt: 'CHAT PROMPT',
      prePersonaSystemPromptFile: '',
    });
    expect(options.systemPrompt).toBe('PROJECT PROMPT\n\nCHAT PROMPT\n\nTOOL PROMPT');
  });

  it('resolves persona and prompt files from the VFS, tool prompts last', async () => {
    const { options } = await build({
      systemPromptMode: 'replace',
      persona: 'researcher',
      systemPromptFile: '/prompts/extra.md',
    });
    expect(options.systemPrompt).toBe('GLOBAL\n\nPERSONA TEXT\n\nEXTRA FILE\n\nTOOL PROMPT');
  });

  it('raises CHAT_AGENT_PROMPT_UNRESOLVED naming the path when a persona is missing', async () => {
    // Stated intent: silently falling back to the project prompt would run the
    // agent under the wrong identity with no visible signal.
    const err = (await build({ systemPromptMode: 'replace', persona: 'ghost' }).then(
      () => undefined,
      (e: unknown) => e
    )) as { code?: string; message?: string } | undefined;
    expect(err?.code).toBe('CHAT_AGENT_PROMPT_UNRESOLVED');
    expect(err?.message).toContain('/minions/ghost.md');
  });
});

describe('namespace', () => {
  it('reaches the loop options and the tool system-prompt context', async () => {
    const { options, getSystemPrompts } = await build({ namespace: '/minions/researcher' });
    expect(options.namespace).toBe('/minions/researcher');
    expect(getSystemPrompts).toHaveBeenCalledWith(
      'anthropic',
      ['memory', 'filesystem'],
      expect.objectContaining({ namespace: '/minions/researcher' }),
      {}
    );
  });

  it('resolves persona files from the ROOT VFS even when namespaced', async () => {
    // A persona cannot be required to live inside its own sandbox.
    const { options, createVfsAdapter } = await build({
      systemPromptMode: 'replace',
      namespace: '/minions/researcher',
      persona: 'researcher',
      prePersonaSystemPromptFile: '',
    });
    expect(options.systemPrompt).toBe('PERSONA TEXT\n\nTOOL PROMPT');
    const namespaces = createVfsAdapter.mock.calls.map(c => c[3]);
    expect(namespaces).toContain(undefined);
  });
});

describe('tools', () => {
  it('narrows the tool list and the prompts generated from it', async () => {
    const { options, getSystemPrompts } = await build({ enabledTools: ['memory'] });
    expect(options.enabledTools).toEqual(['memory']);
    expect(getSystemPrompts).toHaveBeenCalledWith('anthropic', ['memory'], expect.anything(), {});
  });

  it('drops checkpoint replay when the chat narrows the tool away', async () => {
    const { deps } = makeDeps();
    const ctx = makeCtx({ enabledTools: ['memory'] });
    ctx.project = { ...project, enabledTools: ['memory', 'checkpoint'] };
    ctx.chat = { ...ctx.chat, checkpointMessageIds: ['msg_1'] };
    const options = await buildAgenticLoopOptionsForContext(
      deps,
      ctx,
      new AbortController().signal,
      'loop_1'
    );
    // The ids stay on the record, so re-enabling the tool restores them.
    expect(options.checkpointMessageIds).toBeUndefined();
    expect(ctx.chat.checkpointMessageIds).toEqual(['msg_1']);
  });
});

describe('agy', () => {
  const agyDef = { id: 'api_1', apiType: 'agy' } as unknown as APIDefinition;
  const userMessage: Message<unknown> = {
    id: 'u1',
    role: 'user',
    content: { type: 'text', content: 'hi' },
    timestamp: new Date(0),
  };
  const assistantMessage = (modelFamily?: APIType): Message<unknown> => ({
    id: `a_${modelFamily ?? 'none'}`,
    role: 'assistant',
    content: { type: 'text', content: 'reply', modelFamily },
    timestamp: new Date(1),
  });

  it('advertises the chat tools with their prompts, and threads the session and fork ids', async () => {
    const { deps, getSystemPrompts } = makeDeps();
    const ctx = makeCtx();
    ctx.apiDef = agyDef;
    ctx.chat.agySessionId = 'agy-sess';
    ctx.chat.agyForkFromSessionId = 'agy-parent';
    const options = await buildAgenticLoopOptionsForContext(
      deps,
      ctx,
      new AbortController().signal,
      'loop_1'
    );
    expect(options.enabledTools).toEqual(['memory', 'filesystem']);
    expect(getSystemPrompts).toHaveBeenCalledWith(
      'agy',
      ['memory', 'filesystem'],
      expect.anything(),
      {}
    );
    expect(options.agySessionId).toBe('agy-sess');
    expect(options.agyForkFromSessionId).toBe('agy-parent');
  });

  const storageFor = (chat: Partial<Chat>, def: APIDefinition, messages: Message<unknown>[] = []) =>
    ({
      getChat: async () => ({ ...makeCtx().chat, ...chat }),
      getProject: async () => project,
      getAPIDefinition: async () => def,
      getModel: async () => model,
      getMessages: async () => messages,
    }) as unknown as UnifiedStorage;

  it('refuses to run agy on a chat forked mid-history from an agy conversation', async () => {
    await expect(
      loadChatLoopContext(storageFor({ agyUnavailable: true }, agyDef), 'c1')
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: expect.stringMatching(/agy/) });
  });

  it('lets a mid-history fork run on any other provider, and agy run its own chats', async () => {
    await expect(
      loadChatLoopContext(storageFor({ agyUnavailable: true }, apiDef), 'c1')
    ).resolves.toMatchObject({ apiDef });
    await expect(
      loadChatLoopContext(
        storageFor({ agySessionId: 'agy-sess' }, agyDef, [userMessage, assistantMessage('agy')]),
        'c1'
      )
    ).resolves.toMatchObject({ apiDef: agyDef });
  });

  it('allows a brand-new agy chat even when its first user message is already stored', async () => {
    await expect(loadChatLoopContext(storageFor({}, agyDef, []), 'c1')).resolves.toMatchObject({
      apiDef: agyDef,
    });
    await expect(
      loadChatLoopContext(storageFor({}, agyDef, [userMessage]), 'c1')
    ).resolves.toMatchObject({ apiDef: agyDef });
  });

  it('allows a lazy-forked agy chat carrying agyForkFromSessionId', async () => {
    await expect(
      loadChatLoopContext(
        storageFor({ agyForkFromSessionId: 'agy-parent' }, agyDef, [
          userMessage,
          assistantMessage('agy'),
        ]),
        'c1'
      )
    ).resolves.toMatchObject({ apiDef: agyDef });
  });

  it('refuses starting agy on a chat with prior non-agy assistant messages', async () => {
    await expect(
      loadChatLoopContext(
        storageFor({}, agyDef, [userMessage, assistantMessage('anthropic')]),
        'c1'
      )
    ).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
      message: expect.stringMatching(/another provider/),
    });
  });

  it('refuses switching back to agy after another provider replied on an agy chat', async () => {
    const mixed = [userMessage, assistantMessage('agy'), userMessage, assistantMessage('chatgpt')];
    await expect(
      loadChatLoopContext(storageFor({ agySessionId: 'agy-sess' }, agyDef, mixed), 'c1')
    ).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
      message: expect.stringMatching(/switching back to agy/),
    });
    await expect(
      loadChatLoopContext(storageFor({ agyForkFromSessionId: 'agy-parent' }, agyDef, mixed), 'c1')
    ).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
      message: expect.stringMatching(/switching back to agy/),
    });
  });
});
