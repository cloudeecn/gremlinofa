// @vitest-environment node
import { describe, it, expect } from 'vitest';
import type { Project, ToolOptionDefinition } from '../../../../shared/protocol/types';
import {
  formToProjectPatch,
  initProjectSettingsState,
  projectSettingsReducer,
  projectToForm,
  type ProjectSettingsForm,
  type ProjectSettingsState,
} from '../projectSettingsForm';

const created = new Date('2026-01-01T00:00:00Z');

/** Every field the settings page edits set to a non-default value. */
const fullProject: Project = {
  id: 'project-1',
  name: 'Everything On',
  icon: '🧪',
  createdAt: created,
  lastUsedAt: created,
  apiDefinitionId: 'api-1',
  modelId: 'claude-opus',
  systemPrompt: 'Be terse.',
  preFillResponse: 'Sure:',
  temperature: 0.7,
  maxOutputTokens: 8192,
  enableReasoning: true,
  reasoningBudgetTokens: 4096,
  thinkingKeepTurns: -1,
  pruneThinkingBeforeApiCall: true,
  reasoningEffort: 'high',
  reasoningSummary: 'detailed',
  verbosity: 'low',
  webSearchEnabled: true,
  sendMessageMetadata: 'template',
  metadataTimestampMode: 'relative',
  metadataIncludeModelName: true,
  metadataIncludeContextWindow: true,
  metadataIncludeCost: true,
  metadataTemplate: '{{timestamp}} {{userMessage}}',
  metadataNewContext: true,
  enabledTools: ['memory', 'javascript'],
  toolOptions: { memory: { useSystemPrompt: true }, javascript: { loadLib: false } },
  disableStream: true,
  useAnthropicOneHourCache: true,
  useGptPromptCacheBreakpoints: true,
  gptCacheTtl: '12h',
  noLineNumbers: true,
  showSendAsFileButton: true,
  cacheRoutingScope: 'chat',
  flexTierEnabled: true,
  remoteVfsUrl: 'https://vfs.example.com',
  remoteVfsPassword: 'hunter2',
};

/** Only the fields `Project` requires. */
const sparseProject: Project = {
  id: 'project-2',
  name: 'Bare',
  createdAt: created,
  lastUsedAt: created,
  apiDefinitionId: null,
  modelId: null,
  systemPrompt: '',
  preFillResponse: '',
  webSearchEnabled: false,
  temperature: null,
  maxOutputTokens: 1536,
  enableReasoning: false,
  reasoningBudgetTokens: 1024,
};

describe('projectToForm -> formToProjectPatch', () => {
  const formKeys = Object.keys(projectToForm(fullProject)) as Array<keyof ProjectSettingsForm>;
  const sparsePatch = formToProjectPatch(projectToForm(sparseProject));

  it('an untouched form writes every form field back unchanged', () => {
    const patch = formToProjectPatch(projectToForm(fullProject));
    expect(Object.keys(patch).sort()).toEqual([...formKeys].sort());
    expect({ ...fullProject, ...patch }).toEqual(fullProject);
  });

  it('round-trips each field on its own, so no field reads or writes another', () => {
    const variants: Array<[key: keyof ProjectSettingsForm, value: unknown]> = [
      ...formKeys.map(key => [key, fullProject[key]] as [keyof ProjectSettingsForm, unknown]),
      // Zero is a value, not an empty field
      ['temperature', 0],
      ['thinkingKeepTurns', 0],
      ['maxOutputTokens', 0],
      ['reasoningBudgetTokens', 0],
      ['reasoningSummary', 'omit'],
      ['sendMessageMetadata', true],
      [
        'toolOptions',
        {
          javascript: {
            engine: 'v8-jail',
            engineAccepted: 'v8-jail|isolate,seccomp',
            loadLib: false,
          },
        },
      ],
    ];
    for (const [key, value] of variants) {
      const label = `${key}: ${JSON.stringify(value)}`;
      const patch = formToProjectPatch(projectToForm({ ...sparseProject, [key]: value }));
      expect.soft(patch[key], label).toEqual(value);
      const othersChanged = formKeys.filter(
        other =>
          other !== key && JSON.stringify(patch[other]) !== JSON.stringify(sparsePatch[other])
      );
      expect.soft(othersChanged, `${label}: other fields changed`).toEqual([]);
    }
  });

  it('leaves absent opt-in fields unset and writes the documented defaults', () => {
    expect({ ...sparseProject, ...sparsePatch }).toStrictEqual({
      ...sparseProject,
      sendMessageMetadata: false,
      metadataTimestampMode: 'disabled',
      metadataIncludeModelName: false,
      metadataIncludeContextWindow: false,
      metadataIncludeCost: false,
      metadataTemplate: '{{userMessage}}',
      metadataNewContext: false,
      // Unset rather than written as false / [] / {} / a default
      thinkingKeepTurns: undefined,
      pruneThinkingBeforeApiCall: undefined,
      reasoningEffort: undefined,
      reasoningSummary: undefined,
      verbosity: undefined,
      enabledTools: undefined,
      toolOptions: undefined,
      disableStream: undefined,
      useAnthropicOneHourCache: undefined,
      useGptPromptCacheBreakpoints: undefined,
      gptCacheTtl: undefined,
      noLineNumbers: undefined,
      showSendAsFileButton: undefined,
      cacheRoutingScope: undefined,
      flexTierEnabled: undefined,
      remoteVfsUrl: undefined,
      remoteVfsPassword: undefined,
    });
  });

  it('clears the remote VFS in server mode', () => {
    const patch = formToProjectPatch(projectToForm(fullProject), { serverMode: true });
    expect(patch.remoteVfsUrl).toBeUndefined();
    expect(patch.remoteVfsPassword).toBeUndefined();
  });
});

describe('formToProjectPatch text fields', () => {
  const form = projectToForm(fullProject);

  it('parses numbers by the field: decimals for temperature, whole numbers elsewhere, else the empty meaning', () => {
    const fields = {
      temperature: { decimals: true, empty: null },
      thinkingKeepTurns: { decimals: false, empty: undefined },
      maxOutputTokens: { decimals: false, empty: 1536 },
      reasoningBudgetTokens: { decimals: false, empty: 1024 },
    } as const;
    for (const [field, { decimals, empty }] of Object.entries(fields)) {
      for (const text of ['', '   ', 'abc', '0', '12', '1.5', '-1']) {
        const asNumber = text.trim() === '' ? NaN : Number(text);
        const expected = Number.isNaN(asNumber)
          ? empty
          : decimals
            ? asNumber
            : Math.trunc(asNumber);
        const patch = formToProjectPatch({ ...form, [field]: text });
        expect.soft(patch[field as keyof typeof fields], `${field} "${text}"`).toBe(expected);
      }
    }
  });

  it('reads a stored project without token limits as the defaults', () => {
    const legacy = { ...sparseProject } as Partial<Project>;
    delete legacy.maxOutputTokens;
    delete legacy.reasoningBudgetTokens;
    const form = projectToForm(legacy as Project);
    expect(form.maxOutputTokens).toBe('1536');
    expect(form.reasoningBudgetTokens).toBe('1024');
  });

  it('trims the remote VFS URL', () => {
    expect(formToProjectPatch({ ...form, remoteVfsUrl: '  ' }).remoteVfsUrl).toBeUndefined();
    expect(formToProjectPatch({ ...form, remoteVfsUrl: ' https://x ' }).remoteVfsUrl).toBe(
      'https://x'
    );
  });
});

describe('projectSettingsReducer', () => {
  const optionDefinitions: ToolOptionDefinition[] = [
    { type: 'boolean', id: 'loadLib', label: 'Load /lib', default: true },
    { type: 'model', id: 'model', label: 'Model' },
  ];

  function loaded(project: Project = sparseProject): ProjectSettingsState {
    return initProjectSettingsState(project);
  }

  it('has no form until a project arrives, and ignores edits before that', () => {
    const empty = initProjectSettingsState(null);
    expect(empty.form).toBeNull();
    expect(projectSettingsReducer(empty, { type: 'patch', fields: { systemPrompt: 'x' } })).toBe(
      empty
    );
  });

  it('seed replaces the form with the new project', () => {
    const edited = projectSettingsReducer(loaded(), {
      type: 'patch',
      fields: { systemPrompt: 'draft' },
    });
    const reseeded = projectSettingsReducer(edited, { type: 'seed', project: fullProject });
    expect(reseeded.seededFrom).toBe(fullProject);
    expect(reseeded.form?.systemPrompt).toBe('Be terse.');
  });

  it('enabling a tool fills in option defaults, with the model currently picked in the form', () => {
    const picked = projectSettingsReducer(loaded(), {
      type: 'patch',
      fields: { apiDefinitionId: 'api-9', modelId: 'gpt-9' },
    });
    const next = projectSettingsReducer(picked, {
      type: 'toggleTool',
      toolName: 'javascript',
      enabled: true,
      optionDefinitions,
    });
    expect(next.form?.enabledTools).toEqual(['javascript']);
    expect(next.form?.toolOptions.javascript).toEqual({
      loadLib: true,
      model: { apiDefinitionId: 'api-9', modelId: 'gpt-9' },
    });
  });

  it('enabling keeps options the tool already stored', () => {
    const next = projectSettingsReducer(loaded(fullProject), {
      type: 'toggleTool',
      toolName: 'javascript',
      enabled: true,
      optionDefinitions,
    });
    expect(next.form?.toolOptions.javascript.loadLib).toBe(false);
    // Re-enabling moves it to the end rather than listing it twice.
    expect(next.form?.enabledTools).toEqual(['memory', 'javascript']);
  });

  it('disabling a tool keeps its options for next time', () => {
    const next = projectSettingsReducer(loaded(fullProject), {
      type: 'toggleTool',
      toolName: 'memory',
      enabled: false,
    });
    expect(next.form?.enabledTools).toEqual(['javascript']);
    expect(next.form?.toolOptions.memory).toEqual({ useSystemPrompt: true });
  });

  it('setToolOption changes one option and leaves its siblings', () => {
    const next = projectSettingsReducer(loaded(fullProject), {
      type: 'setToolOption',
      toolName: 'memory',
      optionId: 'depth',
      value: 3,
    });
    expect(next.form?.toolOptions.memory).toEqual({ useSystemPrompt: true, depth: 3 });
    expect(next.form?.toolOptions.javascript).toEqual({ loadLib: false });
  });

  it('records an engine pick and its accepted layers, and a save carries both', () => {
    const picked = [
      { optionId: 'engine', value: 'v8-isolate' },
      { optionId: 'engineAccepted', value: 'v8-isolate|isolate' },
    ].reduce(
      (state, { optionId, value }) =>
        projectSettingsReducer(state, {
          type: 'setToolOption',
          toolName: 'javascript',
          optionId,
          value,
        }),
      loaded(fullProject)
    );
    expect(formToProjectPatch(picked.form!).toolOptions).toEqual({
      memory: { useSystemPrompt: true },
      javascript: { loadLib: false, engine: 'v8-isolate', engineAccepted: 'v8-isolate|isolate' },
    });
  });

  it('removeToolOption drops one key, so a save no longer carries it', () => {
    const project: Project = {
      ...fullProject,
      toolOptions: { javascript: { engine: 'quickjs', engineAccepted: 'v8-jail|isolate' } },
    };
    const next = projectSettingsReducer(loaded(project), {
      type: 'removeToolOption',
      toolName: 'javascript',
      optionId: 'engineAccepted',
    });
    expect(formToProjectPatch(next.form!).toolOptions).toEqual({
      javascript: { engine: 'quickjs' },
    });
  });

  it('removeToolOption leaves the form alone when there is nothing to remove', () => {
    const state = loaded(fullProject);
    for (const [toolName, optionId] of [
      ['javascript', 'engineAccepted'],
      ['grep', 'engineAccepted'],
    ]) {
      const next = projectSettingsReducer(state, { type: 'removeToolOption', toolName, optionId });
      expect(next.form).toBe(state.form);
    }
  });
});
