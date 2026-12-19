import { describe, it, expect, beforeEach } from 'vitest';
import {
  selectableMidLoopModes,
  isOfficialEndpoint,
  resolveEffectiveThinkingKeepTurns,
  modelSupportsCoTHistory,
  modeSupportsAttachments,
  resolveMidLoopUserMessageMode,
} from '../midLoopUserMessage';
import { clearModelKnowledgeCache, getModelMetadataFor } from '../api/modelMetadata';
import type {
  APIDefinition,
  APIType,
  MidLoopUserMessageMode,
  ResolvedMidLoopUserMessageMode,
} from '../../../protocol/types';

function makeApiDef(overrides: Partial<APIDefinition> = {}): APIDefinition {
  return {
    id: `def-${overrides.apiType ?? 'anthropic'}-${overrides.baseUrl ?? 'default'}`,
    apiType: 'anthropic',
    name: 'Test API',
    baseUrl: '',
    apiKey: 'test-key',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('midLoopUserMessage', () => {
  beforeEach(() => {
    clearModelKnowledgeCache();
  });

  describe('selectableMidLoopModes', () => {
    it('returns the expected selectable modes per APIType', () => {
      const fullHttp: MidLoopUserMessageMode[] = [
        'default',
        'beside-tool-result',
        'append-to-tool-result',
        'mid-system-message',
        'synthetic-assistant-bridge',
        'not-supported',
      ];
      expect(selectableMidLoopModes('anthropic')).toEqual(fullHttp);
      expect(selectableMidLoopModes('responses_api')).toEqual(fullHttp);
      expect(selectableMidLoopModes('chatgpt')).toEqual(fullHttp);

      expect(selectableMidLoopModes('chatgpt-subscription')).toEqual([
        'default',
        'beside-tool-result',
        'append-to-tool-result',
        'mid-system-message',
        'not-supported',
      ]);

      const noMidSystem: MidLoopUserMessageMode[] = [
        'default',
        'beside-tool-result',
        'append-to-tool-result',
        'synthetic-assistant-bridge',
        'not-supported',
      ];
      expect(selectableMidLoopModes('google')).toEqual(noMidSystem);
      expect(selectableMidLoopModes('bedrock')).toEqual(noMidSystem);

      // Decision #3: claude-agent has ONLY default, stream-input (priority: next), and not-supported
      expect(selectableMidLoopModes('claude-agent')).toEqual([
        'default',
        'stream-input',
        'not-supported',
      ]);

      expect(selectableMidLoopModes('agy')).toEqual(['default', 'not-supported']);
      expect(selectableMidLoopModes('ds01-dummy-system')).toEqual(['default', 'not-supported']);
    });
  });

  describe('isOfficialEndpoint', () => {
    it('treats fixed-backend providers as official regardless of baseUrl', () => {
      for (const apiType of ['claude-agent', 'chatgpt-subscription', 'agy'] as const) {
        expect(isOfficialEndpoint({ apiType, baseUrl: '' })).toBe(true);
        expect(isOfficialEndpoint({ apiType, baseUrl: 'https://ignored.example.com' })).toBe(true);
      }
      expect(isOfficialEndpoint({ apiType: 'ds01-dummy-system', baseUrl: '' })).toBe(false);
    });

    it('detects official Anthropic and Anthropic-via-Bedrock endpoints', () => {
      expect(isOfficialEndpoint({ apiType: 'anthropic', baseUrl: '' })).toBe(true);
      expect(isOfficialEndpoint({ apiType: 'anthropic', baseUrl: '   ' })).toBe(true);
      expect(
        isOfficialEndpoint({ apiType: 'anthropic', baseUrl: 'https://api.anthropic.com' })
      ).toBe(true);
      expect(
        isOfficialEndpoint({ apiType: 'anthropic', baseUrl: 'HTTPS://API.ANTHROPIC.COM/v1' })
      ).toBe(true);
      expect(isOfficialEndpoint({ apiType: 'anthropic', baseUrl: 'bedrock:us-east-2' })).toBe(true);
      expect(
        isOfficialEndpoint({
          apiType: 'anthropic',
          baseUrl: 'https://bedrock-runtime.us-west-2.amazonaws.com',
        })
      ).toBe(true);

      // Non-official / proxies / spoofs
      expect(
        isOfficialEndpoint({ apiType: 'anthropic', baseUrl: 'https://api.moonshot.ai/anthropic' })
      ).toBe(false);
      expect(
        isOfficialEndpoint({
          apiType: 'anthropic',
          baseUrl: 'https://proxy.example.com/api.anthropic.com',
        })
      ).toBe(false);
      expect(
        isOfficialEndpoint({
          apiType: 'anthropic',
          baseUrl: 'https://proxy.example.com/bedrock-runtime.us-east-1.amazonaws.com',
        })
      ).toBe(false);
      expect(isOfficialEndpoint({ apiType: 'anthropic', baseUrl: 'us-east-1' })).toBe(false);
      expect(isOfficialEndpoint({ apiType: 'anthropic', baseUrl: 'not a valid url' })).toBe(false);
    });

    it('detects official Bedrock endpoints including shorthands and regions', () => {
      expect(isOfficialEndpoint({ apiType: 'bedrock', baseUrl: '' })).toBe(true);
      expect(isOfficialEndpoint({ apiType: 'bedrock', baseUrl: 'us-west-2' })).toBe(true);
      expect(isOfficialEndpoint({ apiType: 'bedrock', baseUrl: 'us-gov-west-1' })).toBe(true);
      expect(isOfficialEndpoint({ apiType: 'bedrock', baseUrl: 'bedrock:eu-central-1' })).toBe(
        true
      );
      expect(
        isOfficialEndpoint({
          apiType: 'bedrock',
          baseUrl: 'https://bedrock-runtime.ap-northeast-1.amazonaws.com',
        })
      ).toBe(true);

      expect(
        isOfficialEndpoint({ apiType: 'bedrock', baseUrl: 'https://bedrock-proxy.internal' })
      ).toBe(false);
      expect(
        isOfficialEndpoint({
          apiType: 'bedrock',
          baseUrl: 'https://evil.example.com/bedrock-runtime.us-east-1.amazonaws.com',
        })
      ).toBe(false);
    });

    it('detects official Google Gemini endpoints', () => {
      expect(isOfficialEndpoint({ apiType: 'google', baseUrl: '' })).toBe(true);
      expect(
        isOfficialEndpoint({
          apiType: 'google',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        })
      ).toBe(true);
      expect(
        isOfficialEndpoint({
          apiType: 'google',
          baseUrl: 'https://gemini-proxy.example.com',
        })
      ).toBe(false);
    });

    it('detects official OpenAI endpoints for responses_api and chatgpt', () => {
      for (const apiType of ['responses_api', 'chatgpt'] as const) {
        expect(isOfficialEndpoint({ apiType, baseUrl: '' })).toBe(true);
        expect(isOfficialEndpoint({ apiType, baseUrl: 'https://api.openai.com/v1' })).toBe(true);
        expect(isOfficialEndpoint({ apiType, baseUrl: 'https://api.x.ai/v1' })).toBe(false);
        expect(isOfficialEndpoint({ apiType, baseUrl: 'https://openrouter.ai/api/v1' })).toBe(
          false
        );
        expect(isOfficialEndpoint({ apiType, baseUrl: 'http://localhost:11434/v1' })).toBe(false);
      }
    });
  });

  describe('resolveEffectiveThinkingKeepTurns', () => {
    it('returns explicit configured value whenever provided', () => {
      const model = { defaultThinkingKeepTurns: -1 };
      expect(resolveEffectiveThinkingKeepTurns(0, model, 'anthropic')).toBe(0);
      expect(resolveEffectiveThinkingKeepTurns(1, model, 'anthropic')).toBe(1);
      expect(resolveEffectiveThinkingKeepTurns(2, model, 'anthropic')).toBe(2);
      expect(
        resolveEffectiveThinkingKeepTurns(-1, { defaultThinkingKeepTurns: 1 }, 'chatgpt')
      ).toBe(-1);
    });

    it('forces OpenAI reasoning_context models to 1 on chatgpt while preserving -1 on responses_api', () => {
      const gpt6 = getModelMetadataFor(makeApiDef({ apiType: 'responses_api' }), 'gpt-6.2-astra');
      expect(resolveEffectiveThinkingKeepTurns(undefined, gpt6, 'responses_api')).toBe(-1);
      expect(resolveEffectiveThinkingKeepTurns(undefined, gpt6, 'chatgpt-subscription')).toBe(-1);
      expect(resolveEffectiveThinkingKeepTurns(undefined, gpt6, 'chatgpt')).toBe(1);
    });

    it('handles Bedrock Nova 2 and Claude models without explicit metadata fields', () => {
      expect(
        resolveEffectiveThinkingKeepTurns(undefined, { id: 'us.amazon.nova-2-pro-v1:0' }, 'bedrock')
      ).toBe(-1);
      expect(
        resolveEffectiveThinkingKeepTurns(
          undefined,
          { id: 'us.anthropic.claude-opus-4-6-v1' },
          'bedrock'
        )
      ).toBe(-1);
      expect(
        resolveEffectiveThinkingKeepTurns(
          undefined,
          { id: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' },
          'bedrock'
        )
      ).toBe(1);
      expect(
        resolveEffectiveThinkingKeepTurns(undefined, { id: 'deepseek.r1-v1:0' }, 'bedrock')
      ).toBe(1);
    });

    it('falls back to 1 for unknown or non-thinking models', () => {
      expect(resolveEffectiveThinkingKeepTurns(undefined, undefined, 'anthropic')).toBe(1);
      expect(resolveEffectiveThinkingKeepTurns(undefined, {}, 'chatgpt')).toBe(1);
    });
  });

  describe('modelSupportsCoTHistory', () => {
    it('returns false when model is undefined', () => {
      expect(modelSupportsCoTHistory({ apiType: 'anthropic' }, undefined)).toBe(false);
    });

    it('returns true for models with native cross-turn CoT or reasoningHistoryParam', () => {
      expect(
        modelSupportsCoTHistory(
          { apiType: 'responses_api' },
          getModelMetadataFor(makeApiDef({ apiType: 'responses_api' }), 'gpt-6.2-astra')
        )
      ).toBe(true);
      expect(
        modelSupportsCoTHistory(
          { apiType: 'responses_api' },
          getModelMetadataFor(makeApiDef({ apiType: 'responses_api' }), 'gpt-5.4')
        )
      ).toBe(true);
      expect(
        modelSupportsCoTHistory(
          { apiType: 'chatgpt' },
          getModelMetadataFor(makeApiDef({ apiType: 'chatgpt' }), 'glm-5.3')
        )
      ).toBe(true);
      expect(
        modelSupportsCoTHistory(
          { apiType: 'chatgpt' },
          getModelMetadataFor(makeApiDef({ apiType: 'chatgpt' }), 'kimi-k2.6')
        )
      ).toBe(true);
      expect(
        modelSupportsCoTHistory(
          { apiType: 'chatgpt' },
          getModelMetadataFor(makeApiDef({ apiType: 'chatgpt' }), 'kimi-k3')
        )
      ).toBe(true);
      expect(
        modelSupportsCoTHistory(
          { apiType: 'chatgpt' },
          getModelMetadataFor(makeApiDef({ apiType: 'chatgpt' }), 'qwen3.7-plus')
        )
      ).toBe(true);
    });

    it('returns false for OpenAI reasoning_context models on Chat Completions (chatgpt)', () => {
      const gpt6 = getModelMetadataFor(makeApiDef({ apiType: 'chatgpt' }), 'gpt-6.2-astra');
      const gpt54 = getModelMetadataFor(makeApiDef({ apiType: 'chatgpt' }), 'gpt-5.4');
      expect(modelSupportsCoTHistory({ apiType: 'chatgpt' }, gpt6)).toBe(false);
      expect(modelSupportsCoTHistory({ apiType: 'chatgpt' }, gpt54)).toBe(false);
    });

    it('recognizes Claude 3.7+ on anthropic and bedrock and rejects Claude 3.5 / 3', () => {
      for (const id of [
        'claude-3-7-sonnet-20250219',
        'claude-sonnet-4-20250514',
        'claude-sonnet-4-5-20250929',
        'claude-haiku-4-5-20251001',
        'claude-opus-4-1-20250805',
        'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
        'anthropic.claude-3-7-sonnet-20250219-v1:0',
        'claude-fable-5-2',
      ]) {
        expect(modelSupportsCoTHistory({ apiType: 'anthropic' }, { id }), id).toBe(true);
        expect(modelSupportsCoTHistory({ apiType: 'bedrock' }, { id }), id).toBe(true);
      }

      for (const id of [
        'claude-3-5-sonnet-20241022',
        'claude-3-5-haiku-20241022',
        'claude-3-haiku-20240307',
        'claude-opus-3',
        'anthropic.claude-3-5-sonnet-20241022-v2:0',
      ]) {
        expect(modelSupportsCoTHistory({ apiType: 'anthropic' }, { id }), id).toBe(false);
        expect(modelSupportsCoTHistory({ apiType: 'bedrock' }, { id }), id).toBe(false);
      }
    });

    it('recognizes Bedrock Nova 2 and excludes Nova 1 and Bedrock DeepSeek', () => {
      expect(
        modelSupportsCoTHistory({ apiType: 'bedrock' }, { id: 'amazon.nova-2-pro-v1:0' })
      ).toBe(true);
      expect(
        modelSupportsCoTHistory({ apiType: 'bedrock' }, { id: 'us.amazon.nova-2-lite-v1:0' })
      ).toBe(true);
      expect(modelSupportsCoTHistory({ apiType: 'bedrock' }, { id: 'amazon.nova-pro-v1:0' })).toBe(
        false
      );
      expect(modelSupportsCoTHistory({ apiType: 'bedrock' }, { id: 'deepseek.r1-v1:0' })).toBe(
        false
      );
    });

    it('returns false for stateless CoT-clearing models without history switches', () => {
      const chatgptDef = makeApiDef({ apiType: 'chatgpt' });
      for (const id of [
        'deepseek-v4-pro',
        'deepseek-flash',
        'mimo-v2.6-pro',
        'doubao-seed-2-1-pro',
        'ernie-5.5-flash',
        'qwen3.8-flash',
        'glm-4.6',
        'kimi-k2.5',
        'grok-4.7',
        'gpt-5.2',
        'o3',
      ]) {
        const model = getModelMetadataFor(chatgptDef, id);
        expect(modelSupportsCoTHistory({ apiType: 'chatgpt' }, model), id).toBe(false);
      }
    });
  });

  describe('modeSupportsAttachments', () => {
    const allApiTypes: APIType[] = [
      'anthropic',
      'chatgpt',
      'responses_api',
      'bedrock',
      'google',
      'claude-agent',
      'chatgpt-subscription',
      'agy',
      'ds01-dummy-system',
    ];

    it('returns false for mid-system-message on all providers', () => {
      for (const apiType of allApiTypes) {
        expect(modeSupportsAttachments('mid-system-message', apiType), apiType).toBe(false);
      }
    });

    it('returns false for append-to-tool-result on chatgpt and google only', () => {
      expect(modeSupportsAttachments('append-to-tool-result', 'chatgpt')).toBe(false);
      expect(modeSupportsAttachments('append-to-tool-result', 'google')).toBe(false);
      expect(modeSupportsAttachments('append-to-tool-result', 'anthropic')).toBe(true);
      expect(modeSupportsAttachments('append-to-tool-result', 'bedrock')).toBe(true);
      expect(modeSupportsAttachments('append-to-tool-result', 'responses_api')).toBe(true);
      expect(modeSupportsAttachments('append-to-tool-result', 'chatgpt-subscription')).toBe(true);
    });

    it('returns true for beside-tool-result, synthetic-assistant-bridge, stream-input, and not-supported', () => {
      const modes: ResolvedMidLoopUserMessageMode[] = [
        'beside-tool-result',
        'synthetic-assistant-bridge',
        'stream-input',
        'not-supported',
      ];
      for (const mode of modes) {
        for (const apiType of allApiTypes) {
          expect(modeSupportsAttachments(mode, apiType), `${mode}/${apiType}`).toBe(true);
        }
      }
    });
  });

  describe('resolveMidLoopUserMessageMode', () => {
    describe('explicit overrides and clamping', () => {
      it('honors explicit supported modes regardless of pruning or model CoT support', () => {
        const deepseekDef = makeApiDef({
          apiType: 'chatgpt',
          baseUrl: 'https://api.deepseek.com',
          advancedSettings: {
            midLoopUserMessageMode: 'append-to-tool-result',
            pruneThinking: true,
          },
        });
        const deepseek = getModelMetadataFor(deepseekDef, 'deepseek-v4-pro');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: deepseekDef,
            model: deepseek,
            enableReasoning: true,
            configuredThinkingKeepTurns: 0,
            pruneThinkingBeforeApiCall: true,
          })
        ).toBe('append-to-tool-result');
      });

      it('honors explicit not-supported even on official newest models and claude-agent', () => {
        const anthropicDef = makeApiDef({
          apiType: 'anthropic',
          advancedSettings: { midLoopUserMessageMode: 'not-supported' },
        });
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: anthropicDef,
            model: getModelMetadataFor(anthropicDef, 'claude-opus-5-5'),
            enableReasoning: true,
          })
        ).toBe('not-supported');

        expect(
          resolveMidLoopUserMessageMode({
            apiDef: makeApiDef({
              apiType: 'claude-agent',
              advancedSettings: { midLoopUserMessageMode: 'not-supported' },
            }),
            enableReasoning: true,
          })
        ).toBe('not-supported');
      });

      it('clamps unsupported explicit modes to not-supported', () => {
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: makeApiDef({
              apiType: 'google',
              advancedSettings: { midLoopUserMessageMode: 'mid-system-message' },
            }),
            enableReasoning: true,
          })
        ).toBe('not-supported');

        expect(
          resolveMidLoopUserMessageMode({
            apiDef: makeApiDef({
              apiType: 'chatgpt-subscription',
              advancedSettings: { midLoopUserMessageMode: 'synthetic-assistant-bridge' },
            }),
            enableReasoning: true,
          })
        ).toBe('not-supported');

        expect(
          resolveMidLoopUserMessageMode({
            apiDef: makeApiDef({
              apiType: 'claude-agent',
              advancedSettings: { midLoopUserMessageMode: 'beside-tool-result' },
            }),
            enableReasoning: true,
          })
        ).toBe('not-supported');

        expect(
          resolveMidLoopUserMessageMode({
            apiDef: makeApiDef({
              apiType: 'agy',
              advancedSettings: { midLoopUserMessageMode: 'stream-input' },
            }),
            enableReasoning: true,
          })
        ).toBe('not-supported');
      });
    });

    describe('managed-loop and synthetic providers', () => {
      it('defaults claude-agent to stream-input and agy/dummy to not-supported', () => {
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: makeApiDef({ apiType: 'claude-agent' }),
            enableReasoning: true,
          })
        ).toBe('stream-input');

        expect(
          resolveMidLoopUserMessageMode({
            apiDef: makeApiDef({
              apiType: 'claude-agent',
              advancedSettings: { midLoopUserMessageMode: 'default' },
            }),
            enableReasoning: true,
            configuredThinkingKeepTurns: 0,
          })
        ).toBe('stream-input');

        expect(
          resolveMidLoopUserMessageMode({
            apiDef: makeApiDef({ apiType: 'agy' }),
            enableReasoning: true,
          })
        ).toBe('not-supported');

        expect(
          resolveMidLoopUserMessageMode({
            apiDef: makeApiDef({ apiType: 'ds01-dummy-system' }),
            enableReasoning: false,
          })
        ).toBe('not-supported');
      });
    });

    describe('non-reasoning turns', () => {
      it('returns beside-tool-result on official endpoints and not-supported on custom endpoints', () => {
        const officialChatgpt = makeApiDef({ apiType: 'chatgpt' });
        const gpt4o = getModelMetadataFor(officialChatgpt, 'gpt-4o');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: officialChatgpt,
            model: gpt4o,
            enableReasoning: true, // reasoningMode: 'none' -> inactive
            configuredThinkingKeepTurns: 0,
          })
        ).toBe('beside-tool-result');

        const officialAnthropic = makeApiDef({ apiType: 'anthropic' });
        const claude35 = getModelMetadataFor(officialAnthropic, 'claude-3-5-sonnet-20241022');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: officialAnthropic,
            model: claude35,
            enableReasoning: true, // reasoningMode: 'none' -> inactive
            configuredThinkingKeepTurns: 1,
          })
        ).toBe('beside-tool-result');

        // Optional reasoning model with enableReasoning: false
        const gpt56 = getModelMetadataFor(officialChatgpt, 'gpt-5.6-sol');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: officialChatgpt,
            model: gpt56,
            enableReasoning: false,
          })
        ).toBe('beside-tool-result');

        // Non-official endpoint with non-reasoning model -> not-supported
        const openRouter = makeApiDef({
          apiType: 'chatgpt',
          baseUrl: 'https://openrouter.ai/api/v1',
        });
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: openRouter,
            model: gpt4o,
            enableReasoning: false,
          })
        ).toBe('not-supported');
      });

      it('keeps reasoning active for reasoningMode: always even when enableReasoning is false', () => {
        const officialChatgpt = makeApiDef({ apiType: 'chatgpt' });
        const gpt6Astra = getModelMetadataFor(officialChatgpt, 'gpt-6.2-astra');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: officialChatgpt,
            model: gpt6Astra,
            enableReasoning: false,
          })
        ).toBe('not-supported');
      });
    });

    describe('Rule 1.1 + Decision #2 (official endpoints, reasoning active)', () => {
      it('returns beside-tool-result for newest models on official endpoints by default', () => {
        const anthropicDef = makeApiDef({ apiType: 'anthropic' });
        for (const id of [
          'claude-fable-5-2',
          'claude-opus-5-5',
          'claude-opus-4-6',
          'claude-opus-4-5-20251101',
          'claude-sonnet-5-5',
          'claude-sonnet-4-6',
          'claude-haiku-5-5',
        ]) {
          expect(
            resolveMidLoopUserMessageMode({
              apiDef: anthropicDef,
              model: getModelMetadataFor(anthropicDef, id),
              enableReasoning: true,
            }),
            id
          ).toBe('beside-tool-result');
        }

        const responsesDef = makeApiDef({ apiType: 'responses_api' });
        for (const id of ['gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-5.6-luna']) {
          expect(
            resolveMidLoopUserMessageMode({
              apiDef: responsesDef,
              model: getModelMetadataFor(responsesDef, id),
              enableReasoning: true,
            }),
            id
          ).toBe('beside-tool-result');
        }

        const subDef = makeApiDef({ apiType: 'chatgpt-subscription' });
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: subDef,
            model: getModelMetadataFor(subDef, 'gpt-5.6-sol'),
            enableReasoning: true,
          })
        ).toBe('beside-tool-result');

        const googleDef = makeApiDef({ apiType: 'google' });
        for (const id of ['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-2.5-pro']) {
          expect(
            resolveMidLoopUserMessageMode({
              apiDef: googleDef,
              model: getModelMetadataFor(googleDef, id),
              enableReasoning: true,
            }),
            id
          ).toBe('beside-tool-result');
        }

        const bedrockDef = makeApiDef({ apiType: 'bedrock', baseUrl: 'us-west-2' });
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: bedrockDef,
            model: { id: 'us.amazon.nova-2-pro-v1:0' },
            enableReasoning: true,
          })
        ).toBe('beside-tool-result');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: bedrockDef,
            model: { id: 'us.anthropic.claude-opus-4-6-v1' },
            enableReasoning: true,
          })
        ).toBe('beside-tool-result');
      });

      it('Decision #2: drops back to not-supported when thinkingKeepTurns is explicitly 0 or 1 on official endpoints', () => {
        const cases = [
          {
            apiDef: makeApiDef({ apiType: 'anthropic' }),
            model: getModelMetadataFor(makeApiDef({ apiType: 'anthropic' }), 'claude-opus-5-5'),
          },
          {
            apiDef: makeApiDef({ apiType: 'responses_api' }),
            model: getModelMetadataFor(makeApiDef({ apiType: 'responses_api' }), 'gpt-6.2-astra'),
          },
          {
            apiDef: makeApiDef({ apiType: 'chatgpt-subscription' }),
            model: getModelMetadataFor(
              makeApiDef({ apiType: 'chatgpt-subscription' }),
              'gpt-5.6-sol'
            ),
          },
          {
            apiDef: makeApiDef({ apiType: 'google' }),
            model: getModelMetadataFor(makeApiDef({ apiType: 'google' }), 'gemini-4-hydrogen'),
          },
          {
            apiDef: makeApiDef({ apiType: 'bedrock', baseUrl: 'bedrock:us-east-1' }),
            model: { id: 'us.amazon.nova-2-pro-v1:0' },
          },
        ];

        for (const { apiDef, model } of cases) {
          expect(
            resolveMidLoopUserMessageMode({
              apiDef,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: 0,
            }),
            `${apiDef.apiType}/keep=0`
          ).toBe('not-supported');

          expect(
            resolveMidLoopUserMessageMode({
              apiDef,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: 1,
            }),
            `${apiDef.apiType}/keep=1`
          ).toBe('not-supported');

          expect(
            resolveMidLoopUserMessageMode({
              apiDef,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: 1,
              pruneThinkingBeforeApiCall: true,
            }),
            `${apiDef.apiType}/keep=1+prune`
          ).toBe('not-supported');

          // -1 and >=2 keep beside-tool-result even with pruneThinkingBeforeApiCall
          expect(
            resolveMidLoopUserMessageMode({
              apiDef,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: -1,
              pruneThinkingBeforeApiCall: true,
            }),
            `${apiDef.apiType}/keep=-1`
          ).toBe('beside-tool-result');

          expect(
            resolveMidLoopUserMessageMode({
              apiDef,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: 2,
              pruneThinkingBeforeApiCall: true,
            }),
            `${apiDef.apiType}/keep=2`
          ).toBe('beside-tool-result');

          // pruneThinkingBeforeApiCall is a no-op when configuredThinkingKeepTurns is undefined
          expect(
            resolveMidLoopUserMessageMode({
              apiDef,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: undefined,
              pruneThinkingBeforeApiCall: true,
            }),
            `${apiDef.apiType}/keep=undefined+pruneBefore`
          ).toBe('beside-tool-result');
        }
      });

      it('Decision #2: drops back to not-supported when advancedSettings.pruneThinking is true on official endpoints', () => {
        const anthropicPruned = makeApiDef({
          apiType: 'anthropic',
          advancedSettings: { pruneThinking: true },
        });
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: anthropicPruned,
            model: getModelMetadataFor(anthropicPruned, 'claude-opus-5-5'),
            enableReasoning: true,
            configuredThinkingKeepTurns: -1,
          })
        ).toBe('not-supported');

        const responsesPruned = makeApiDef({
          apiType: 'responses_api',
          advancedSettings: { pruneThinking: true },
        });
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: responsesPruned,
            model: getModelMetadataFor(responsesPruned, 'gpt-6.2-astra'),
            enableReasoning: true,
          })
        ).toBe('not-supported');
      });

      it('falls through to Rule 1.2 for older official models with supportsOfficialMidLoopUserMessage: false', () => {
        const anthropicDef = makeApiDef({ apiType: 'anthropic' });
        for (const id of [
          'claude-sonnet-4-5-20250929',
          'claude-haiku-4-5-20251001',
          'claude-opus-4-1-20250805',
          'claude-sonnet-4-20250514',
          'claude-3-7-sonnet-20250219',
        ]) {
          const model = getModelMetadataFor(anthropicDef, id);
          expect(
            resolveMidLoopUserMessageMode({ apiDef: anthropicDef, model, enableReasoning: true }),
            `${id}/default`
          ).toBe('not-supported');
          expect(
            resolveMidLoopUserMessageMode({
              apiDef: anthropicDef,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: -1,
            }),
            `${id}/-1`
          ).toBe('beside-tool-result');
          expect(
            resolveMidLoopUserMessageMode({
              apiDef: anthropicDef,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: 2,
            }),
            `${id}/2`
          ).toBe('beside-tool-result');
        }

        const responsesDef = makeApiDef({ apiType: 'responses_api' });
        for (const id of ['gpt-5.4', 'gpt-5.4-mini', 'gpt-5.5']) {
          const model = getModelMetadataFor(responsesDef, id);
          expect(
            resolveMidLoopUserMessageMode({ apiDef: responsesDef, model, enableReasoning: true }),
            `${id}/default`
          ).toBe('not-supported');
          expect(
            resolveMidLoopUserMessageMode({
              apiDef: responsesDef,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: -1,
            }),
            `${id}/-1`
          ).toBe('beside-tool-result');
        }

        // Older OpenAI models without reasoning_context stay not-supported even with -1
        for (const id of ['gpt-5.2', 'gpt-5', 'o3', 'o4-mini']) {
          const model = getModelMetadataFor(responsesDef, id);
          expect(
            resolveMidLoopUserMessageMode({
              apiDef: responsesDef,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: -1,
            }),
            `${id}/-1`
          ).toBe('not-supported');
        }
      });

      it('rejects reasoning models on official OpenAI Chat Completions (chatgpt)', () => {
        const chatgptDef = makeApiDef({ apiType: 'chatgpt' });
        for (const id of ['gpt-6.2-astra', 'gpt-5.6-sol', 'gpt-5.4', 'o3']) {
          const model = getModelMetadataFor(chatgptDef, id);
          expect(
            resolveMidLoopUserMessageMode({
              apiDef: chatgptDef,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: -1,
            }),
            id
          ).toBe('not-supported');
        }
      });

      it('handles Bedrock older Claude and Bedrock third-party DeepSeek models safely', () => {
        const bedrockDef = makeApiDef({ apiType: 'bedrock', baseUrl: 'us-east-1' });
        // Older Bedrock Claude: default -> not-supported, -1 -> beside-tool-result
        const bedrockSonnet45 = { id: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' };
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: bedrockDef,
            model: bedrockSonnet45,
            enableReasoning: true,
          })
        ).toBe('not-supported');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: bedrockDef,
            model: bedrockSonnet45,
            enableReasoning: true,
            configuredThinkingKeepTurns: -1,
          })
        ).toBe('beside-tool-result');

        // Bedrock DeepSeek R1: not-supported even on official Bedrock
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: bedrockDef,
            model: { id: 'deepseek.r1-v1:0' },
            enableReasoning: true,
            configuredThinkingKeepTurns: -1,
          })
        ).toBe('not-supported');
      });

      it('allows unrecognized brand-new models on official Anthropic/Google/Responses under Rule 1.1 unless restricted', () => {
        const anthropicDef = makeApiDef({ apiType: 'anthropic' });
        const unknown = getModelMetadataFor(anthropicDef, 'brand-new-model-2027');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: anthropicDef,
            model: unknown,
            enableReasoning: true,
          })
        ).toBe('beside-tool-result');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: anthropicDef,
            model: unknown,
            enableReasoning: true,
            configuredThinkingKeepTurns: 1,
          })
        ).toBe('not-supported');
      });
    });

    describe('Rule 1.2 & Rule 1.3 (non-official / third-party endpoints, reasoning active)', () => {
      it('Moonshot Kimi: K3/K3.1/K2.7 Code default to beside-tool-result; K2.6 requires keepTurns; K2.5 never', () => {
        const moonshot = makeApiDef({
          apiType: 'chatgpt',
          baseUrl: 'https://api.moonshot.ai/v1',
        });

        for (const id of ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k2.7-code']) {
          const model = getModelMetadataFor(moonshot, id);
          expect(
            resolveMidLoopUserMessageMode({ apiDef: moonshot, model, enableReasoning: true }),
            `${id}/default`
          ).toBe('beside-tool-result');
          expect(
            resolveMidLoopUserMessageMode({
              apiDef: moonshot,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: 1,
            }),
            `${id}/1`
          ).toBe('not-supported');
        }

        const k26 = getModelMetadataFor(moonshot, 'kimi-k2.6');
        expect(
          resolveMidLoopUserMessageMode({ apiDef: moonshot, model: k26, enableReasoning: true })
        ).toBe('not-supported');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: moonshot,
            model: k26,
            enableReasoning: true,
            configuredThinkingKeepTurns: -1,
          })
        ).toBe('beside-tool-result');

        const k25 = getModelMetadataFor(moonshot, 'kimi-k2.5');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: moonshot,
            model: k25,
            enableReasoning: true,
            configuredThinkingKeepTurns: -1,
          })
        ).toBe('not-supported');
      });

      it('Zhipu GLM: 4.7-5.3 require explicit keepTurns; 4.6 never', () => {
        const zai = makeApiDef({
          apiType: 'chatgpt',
          baseUrl: 'https://api.z.ai/api/paas/v4',
        });

        for (const id of ['glm-5.3', 'glm-5.2', 'glm-4.7']) {
          const model = getModelMetadataFor(zai, id);
          expect(
            resolveMidLoopUserMessageMode({ apiDef: zai, model, enableReasoning: true }),
            `${id}/default`
          ).toBe('not-supported');
          expect(
            resolveMidLoopUserMessageMode({
              apiDef: zai,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: 2,
            }),
            `${id}/2`
          ).toBe('beside-tool-result');
        }

        const glm46 = getModelMetadataFor(zai, 'glm-4.6');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: zai,
            model: glm46,
            enableReasoning: true,
            configuredThinkingKeepTurns: -1,
          })
        ).toBe('not-supported');
      });

      it('Alibaba Qwen: 3.6/3.7/4 require explicit keepTurns; qwen3.8-flash never', () => {
        const dashscope = makeApiDef({
          apiType: 'chatgpt',
          baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        });

        for (const id of ['qwen4-max', 'qwen3.7-plus', 'qwen3.6-plus']) {
          const model = getModelMetadataFor(dashscope, id);
          expect(
            resolveMidLoopUserMessageMode({ apiDef: dashscope, model, enableReasoning: true }),
            `${id}/default`
          ).toBe('not-supported');
          expect(
            resolveMidLoopUserMessageMode({
              apiDef: dashscope,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: -1,
            }),
            `${id}/-1`
          ).toBe('beside-tool-result');
        }

        const qwen38Flash = getModelMetadataFor(dashscope, 'qwen3.8-flash');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: dashscope,
            model: qwen38Flash,
            enableReasoning: true,
            configuredThinkingKeepTurns: -1,
          })
        ).toBe('not-supported');
      });

      it('xAI Grok 4.x: beside-tool-result on responses_api, not-supported on chatgpt', () => {
        const xaiResponses = makeApiDef({
          apiType: 'responses_api',
          baseUrl: 'https://api.x.ai/v1',
        });
        const xaiChatgpt = makeApiDef({
          apiType: 'chatgpt',
          baseUrl: 'https://api.x.ai/v1',
        });

        const grokResp = getModelMetadataFor(xaiResponses, 'grok-4.7');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: xaiResponses,
            model: grokResp,
            enableReasoning: true,
          })
        ).toBe('beside-tool-result');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: xaiResponses,
            model: grokResp,
            enableReasoning: true,
            configuredThinkingKeepTurns: 1,
          })
        ).toBe('not-supported');

        const grokChat = getModelMetadataFor(xaiChatgpt, 'grok-4.7');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: xaiChatgpt,
            model: grokChat,
            enableReasoning: true,
            configuredThinkingKeepTurns: -1,
          })
        ).toBe('not-supported');
      });

      it('DeepSeek, MiMo, Doubao, ERNIE fall back to not-supported (Rule 1.3)', () => {
        const custom = makeApiDef({
          apiType: 'chatgpt',
          baseUrl: 'https://api.deepseek.com',
        });
        for (const id of [
          'deepseek-v4-pro',
          'deepseek-flash',
          'mimo-v2.6-pro',
          'doubao-seed-2-1-pro',
          'ernie-5.5-flash',
        ]) {
          const model = getModelMetadataFor(custom, id);
          expect(
            resolveMidLoopUserMessageMode({
              apiDef: custom,
              model,
              enableReasoning: true,
              configuredThinkingKeepTurns: -1,
            }),
            id
          ).toBe('not-supported');
        }
      });

      it('custom Anthropic proxy respects Rule 1.2 for Opus 5.5 vs Sonnet 4.5', () => {
        const proxy = makeApiDef({
          apiType: 'anthropic',
          baseUrl: 'https://my-proxy.example.com',
        });
        const opus55 = getModelMetadataFor(proxy, 'claude-opus-5-5');
        const sonnet45 = getModelMetadataFor(proxy, 'claude-sonnet-4-5-20250929');

        expect(
          resolveMidLoopUserMessageMode({ apiDef: proxy, model: opus55, enableReasoning: true })
        ).toBe('beside-tool-result');
        expect(
          resolveMidLoopUserMessageMode({ apiDef: proxy, model: sonnet45, enableReasoning: true })
        ).toBe('not-supported');
        expect(
          resolveMidLoopUserMessageMode({
            apiDef: proxy,
            model: sonnet45,
            enableReasoning: true,
            configuredThinkingKeepTurns: -1,
          })
        ).toBe('beside-tool-result');
      });
    });
  });

  describe('vendor metadata spot checks', () => {
    it('populates defaultThinkingKeepTurns and supportsOfficialMidLoopUserMessage across vendors', () => {
      const anthropic = makeApiDef({ apiType: 'anthropic' });
      expect(getModelMetadataFor(anthropic, 'claude-fable-5-2')).toMatchObject({
        defaultThinkingKeepTurns: -1,
        supportsOfficialMidLoopUserMessage: true,
      });
      expect(getModelMetadataFor(anthropic, 'claude-opus-4-5-20251101')).toMatchObject({
        defaultThinkingKeepTurns: -1,
        supportsOfficialMidLoopUserMessage: true,
      });
      expect(getModelMetadataFor(anthropic, 'claude-sonnet-4-6')).toMatchObject({
        defaultThinkingKeepTurns: -1,
        supportsOfficialMidLoopUserMessage: true,
      });
      expect(getModelMetadataFor(anthropic, 'claude-sonnet-4-5-20250929')).toMatchObject({
        defaultThinkingKeepTurns: 1,
        supportsOfficialMidLoopUserMessage: false,
      });
      expect(getModelMetadataFor(anthropic, 'claude-3-7-sonnet-20250219')).toMatchObject({
        defaultThinkingKeepTurns: 1,
        supportsOfficialMidLoopUserMessage: false,
      });
      const claude35 = getModelMetadataFor(anthropic, 'claude-3-5-sonnet-20241022');
      expect(claude35.defaultThinkingKeepTurns).toBeUndefined();
      expect(claude35.supportsOfficialMidLoopUserMessage).toBe(true);

      const responses = makeApiDef({ apiType: 'responses_api' });
      expect(getModelMetadataFor(responses, 'gpt-6.2-astra')).toMatchObject({
        defaultThinkingKeepTurns: -1,
        supportsOfficialMidLoopUserMessage: true,
      });
      expect(getModelMetadataFor(responses, 'gpt-5.6-terra')).toMatchObject({
        defaultThinkingKeepTurns: -1,
        supportsOfficialMidLoopUserMessage: true,
      });
      expect(getModelMetadataFor(responses, 'gpt-5.4')).toMatchObject({
        defaultThinkingKeepTurns: 1,
        supportsOfficialMidLoopUserMessage: false,
      });
      expect(getModelMetadataFor(responses, 'o3')).toMatchObject({
        defaultThinkingKeepTurns: 1,
        supportsOfficialMidLoopUserMessage: false,
      });
      const gpt41 = getModelMetadataFor(responses, 'gpt-4.1');
      expect(gpt41.defaultThinkingKeepTurns).toBeUndefined();
      expect(gpt41.supportsOfficialMidLoopUserMessage).toBe(true);

      const google = makeApiDef({ apiType: 'google' });
      expect(getModelMetadataFor(google, 'gemini-4-neon')).toMatchObject({
        defaultThinkingKeepTurns: -1,
        supportsOfficialMidLoopUserMessage: true,
      });
      expect(getModelMetadataFor(google, 'gemini-2.5-flash')).toMatchObject({
        defaultThinkingKeepTurns: -1,
        supportsOfficialMidLoopUserMessage: true,
      });
      const gemini20 = getModelMetadataFor(google, 'gemini-2.0-flash');
      expect(gemini20.defaultThinkingKeepTurns).toBeUndefined();
      expect(gemini20.supportsOfficialMidLoopUserMessage).toBe(true);

      const chatgpt = makeApiDef({ apiType: 'chatgpt' });
      expect(getModelMetadataFor(chatgpt, 'kimi-k3').defaultThinkingKeepTurns).toBe(-1);
      expect(getModelMetadataFor(chatgpt, 'kimi-k2.7-code').defaultThinkingKeepTurns).toBe(-1);
      expect(getModelMetadataFor(chatgpt, 'kimi-k2.6').defaultThinkingKeepTurns).toBe(1);
      expect(getModelMetadataFor(chatgpt, 'kimi-k2.5').defaultThinkingKeepTurns).toBe(1);

      expect(getModelMetadataFor(chatgpt, 'glm-5.3').defaultThinkingKeepTurns).toBe(1);
      expect(getModelMetadataFor(chatgpt, 'glm-4.6').defaultThinkingKeepTurns).toBe(1);
      expect(
        getModelMetadataFor(chatgpt, 'glm-4-32b-0414-128k').defaultThinkingKeepTurns
      ).toBeUndefined();

      expect(getModelMetadataFor(chatgpt, 'qwen3.7-plus')).toMatchObject({
        defaultThinkingKeepTurns: 1,
        reasoningHistoryParam: 'preserve_thinking',
      });
      const qwen38Flash = getModelMetadataFor(chatgpt, 'qwen3.8-flash');
      expect(qwen38Flash.defaultThinkingKeepTurns).toBe(1);
      expect(qwen38Flash.reasoningHistoryParam).toBeUndefined();

      expect(getModelMetadataFor(responses, 'grok-4.7').defaultThinkingKeepTurns).toBe(-1);
      expect(getModelMetadataFor(chatgpt, 'grok-4.7').defaultThinkingKeepTurns).toBe(1);
      expect(
        getModelMetadataFor(responses, 'grok-4.20-non-reasoning').defaultThinkingKeepTurns
      ).toBeUndefined();

      expect(getModelMetadataFor(chatgpt, 'deepseek-v4-pro').defaultThinkingKeepTurns).toBe(1);
      expect(getModelMetadataFor(chatgpt, 'mimo-v2.6-pro').defaultThinkingKeepTurns).toBe(1);
      expect(getModelMetadataFor(chatgpt, 'doubao-seed-2-1-pro').defaultThinkingKeepTurns).toBe(1);
      expect(getModelMetadataFor(chatgpt, 'ernie-5.5-flash').defaultThinkingKeepTurns).toBe(1);
    });
  });
});
