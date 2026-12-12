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

/** A settled promise as a plain value, so a table of cases checks synchronously. */
const settle = <T>(promise: Promise<T>) =>
  promise.then(
    value => ({ value }),
    (error: { code?: string; message?: string }) => ({
      error: { code: error.code, message: error.message },
    })
  );

describe('no chat agent config', () => {
  it('produces the pre-feature options, project prompt and all, without reading the VFS', async () => {
    const { options, readFile } = await build();
    expect(options.systemPrompt).toBe('PROJECT PROMPT\n\nTOOL PROMPT');
    expect(options.enabledTools).toEqual(['memory', 'filesystem']);
    expect(options.namespace).toBeUndefined();
    expect(options.fileLineNumbers).toBeUndefined();
    expect(options.temperature).toBe(0.5);
    expect(options.maxTokens).toBe(2048);
    // A chat that predates the feature must not gain a /minions/_global.md
    // dependency: the resolver is never entered.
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
  it('takes the chat layer into the prompt only as its mode says, tool prompts last', async () => {
    const cases: [label: string, config: ChatAgentConfig, prompt: string][] = [
      [
        "'project' ignores the chat's prompt sources",
        { systemPromptMode: 'project', persona: 'researcher', systemPrompt: 'CHAT PROMPT' },
        'PROJECT PROMPT\n\nTOOL PROMPT',
      ],
      [
        'an absent mode defaults to project',
        { systemPrompt: 'CHAT PROMPT' },
        'PROJECT PROMPT\n\nTOOL PROMPT',
      ],
      [
        "'replace' drops the project prompt",
        {
          systemPromptMode: 'replace',
          systemPrompt: 'CHAT PROMPT',
          prePersonaSystemPromptFile: '',
        },
        'CHAT PROMPT\n\nTOOL PROMPT',
      ],
      [
        "'append' keeps the project prompt first",
        { systemPromptMode: 'append', systemPrompt: 'CHAT PROMPT', prePersonaSystemPromptFile: '' },
        'PROJECT PROMPT\n\nCHAT PROMPT\n\nTOOL PROMPT',
      ],
      [
        'persona and prompt files resolve from the VFS',
        {
          systemPromptMode: 'replace',
          persona: 'researcher',
          systemPromptFile: '/prompts/extra.md',
        },
        'GLOBAL\n\nPERSONA TEXT\n\nEXTRA FILE\n\nTOOL PROMPT',
      ],
    ];
    for (const [label, config, prompt] of cases) {
      const { options, readFile } = await build(config);
      expect.soft(options.systemPrompt, label).toBe(prompt);
      // 'project' mode never enters the resolver, so it gains no VFS dependency.
      if ((config.systemPromptMode ?? 'project') === 'project') {
        expect.soft(readFile, `${label}: VFS reads`).not.toHaveBeenCalled();
      }
    }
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

  it('advertises the chat tools and hands the stored session and fork point to the loop as is', async () => {
    const { deps, getSystemPrompts } = makeDeps();
    // A rewind parks the session as a fork source with a turn id, or null for
    // a fresh session; clones and promotions leave the fork point undefined.
    const rows: Partial<Chat>[] = [
      { agySessionId: 'agy-sess', agyForkFromSessionId: 'agy-parent' },
      { agyForkFromSessionId: 'agy-parent', agyForkFromMessageId: 'step-3' },
      { agyForkFromSessionId: 'agy-parent', agyForkFromMessageId: null },
      {},
    ];
    for (const row of rows) {
      const ctx = makeCtx();
      ctx.apiDef = agyDef;
      Object.assign(ctx.chat, row);
      const options = await buildAgenticLoopOptionsForContext(
        deps,
        ctx,
        new AbortController().signal,
        'loop_1'
      );
      const label = JSON.stringify(row);
      expect.soft(options.enabledTools, label).toEqual(['memory', 'filesystem']);
      expect
        .soft(
          {
            agySessionId: options.agySessionId,
            agyForkFromSessionId: options.agyForkFromSessionId,
            agyForkFromMessageId: options.agyForkFromMessageId,
          },
          label
        )
        .toStrictEqual({
          agySessionId: row.agySessionId,
          agyForkFromSessionId: row.agyForkFromSessionId,
          agyForkFromMessageId: row.agyForkFromMessageId,
        });
    }
    expect(getSystemPrompts).toHaveBeenCalledWith(
      'agy',
      ['memory', 'filesystem'],
      expect.anything(),
      {}
    );
  });

  const storageFor = (chat: Partial<Chat>, def: APIDefinition, messages: Message<unknown>[] = []) =>
    ({
      getChat: async () => ({ ...makeCtx().chat, ...chat }),
      getProject: async () => project,
      getAPIDefinition: async () => def,
      getModel: async () => model,
      getMessages: async () => messages,
    }) as unknown as UnifiedStorage;

  it('runs agy only on chats whose stored replies agy itself holds', async () => {
    const agyHistory = [userMessage, assistantMessage('agy')];
    const mixed = [userMessage, assistantMessage('agy'), userMessage, assistantMessage('chatgpt')];
    const cases: [
      label: string,
      chat: Partial<Chat>,
      def: APIDefinition,
      messages: Message<unknown>[],
      refusal?: RegExp,
    ][] = [
      ['a brand-new chat', {}, agyDef, []],
      ['a new chat whose first message is stored', {}, agyDef, [userMessage]],
      ['its own live session', { agySessionId: 'agy-sess' }, agyDef, agyHistory],
      ['a pending fork', { agyForkFromSessionId: 'agy-parent' }, agyDef, agyHistory],
      [
        'a clone cut behind a pre-stamp reply',
        { agyUnavailable: true },
        agyDef,
        [],
        /predate per-message forking/,
      ],
      ['that clone on another provider', { agyUnavailable: true }, apiDef, []],
      [
        'a chat another provider answered',
        {},
        agyDef,
        [userMessage, assistantMessage('anthropic')],
        /another provider, and agy cannot continue/,
      ],
      [
        'back to agy after another provider (live session)',
        { agySessionId: 'agy-sess' },
        agyDef,
        mixed,
        /switching back to agy/,
      ],
      [
        'back to agy after another provider (pending fork)',
        { agyForkFromSessionId: 'agy-parent' },
        agyDef,
        mixed,
        /switching back to agy/,
      ],
    ];
    for (const [label, chat, def, messages, refusal] of cases) {
      const outcome = await settle(loadChatLoopContext(storageFor(chat, def, messages), 'c1'));
      expect
        .soft(outcome, label)
        .toMatchObject(
          refusal
            ? { error: { code: 'INVALID_PARAMS', message: expect.stringMatching(refusal) } }
            : { value: { apiDef: def } }
        );
    }
  });
});

describe('loading and wiring', () => {
  it('names the missing record when a chat does not resolve to a runnable context', async () => {
    type Records = {
      chat: Partial<Chat> | null;
      project: Project | null;
      def: APIDefinition | null;
      model: Model | null;
    };
    const resolvable: Records = { chat: {}, project, def: apiDef, model };
    const storageWith = (records: Records) =>
      ({
        getChat: async () => records.chat && { ...makeCtx().chat, ...records.chat },
        getProject: async () => records.project,
        getAPIDefinition: async (id: string) => records.def && { ...records.def, id },
        getModel: async (_defId: string, id: string) => records.model && { ...records.model, id },
        getMessages: async () => [],
      }) as unknown as UnifiedStorage;
    const cases: [label: string, records: Partial<Records>, code: string, message: RegExp][] = [
      ['no chat', { chat: null }, 'CHAT_NOT_FOUND', /chat c1 not found/],
      ['no project', { project: null }, 'INTERNAL_ERROR', /project p1 not found for chat c1/],
      [
        'no API definition on chat or project',
        { project: { ...project, apiDefinitionId: null } },
        'INVALID_PARAMS',
        /chat c1 has no apiDefinitionId/,
      ],
      ['API definition gone', { def: null }, 'INVALID_PARAMS', /API definition api_1 not found/],
      [
        'no model on chat or project',
        { project: { ...project, modelId: null } },
        'INVALID_PARAMS',
        /chat c1 has no modelId/,
      ],
      [
        'model gone',
        { model: null },
        'INVALID_PARAMS',
        /model m1 not found in API definition api_1/,
      ],
    ];
    for (const [label, records, code, message] of cases) {
      const outcome = await settle(
        loadChatLoopContext(storageWith({ ...resolvable, ...records }), 'c1')
      );
      expect
        .soft(outcome, label)
        .toMatchObject({ error: { code, message: expect.stringMatching(message) } });
    }
    const chatOverrides = await settle(
      loadChatLoopContext(
        storageWith({ ...resolvable, chat: { apiDefinitionId: 'api_2', modelId: 'm2' } }),
        'c1'
      )
    );
    expect
      .soft(chatOverrides, "the chat's own model wins over the project's")
      .toMatchObject({ value: { apiDef: { id: 'api_2' }, model: { id: 'm2' }, modelId: 'm2' } });
  });

  it('builds the VFS adapter for the user of a remote VFS, and refuses without a factory', async () => {
    const { deps, createVfsAdapter } = makeDeps();
    const ctx = makeCtx({ systemPromptMode: 'replace', persona: 'researcher' });
    ctx.project = { ...project, remoteVfsUrl: 'https://vfs.example' };
    await buildAgenticLoopOptionsForContext(deps, ctx, new AbortController().signal, 'loop_1');
    expect.soft(createVfsAdapter.mock.calls.map(call => call[2])).toContain('uid');

    const withoutFactory = await settle(
      buildAgenticLoopOptionsForContext(
        { ...deps, createVfsAdapter: undefined },
        makeCtx(),
        new AbortController().signal,
        'loop_1'
      )
    );
    expect
      .soft(withoutFactory, 'no VFS factory')
      .toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
  });
});
