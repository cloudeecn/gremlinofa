import { describe, it, expect, beforeEach } from 'vitest';
import {
  getModelMetadataFor,
  clearModelKnowledgeCache,
  calculateCost,
  isCostUnreliable,
} from '../modelMetadata';
import type { APIDefinition, Model } from '../../../../protocol/types';

// Helper to create test API definitions
function createApiDef(overrides: Partial<APIDefinition> = {}): APIDefinition {
  return {
    id: 'test-api-def',
    apiType: 'anthropic',
    name: 'Test API',
    baseUrl: '',
    apiKey: 'test-key',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('modelMetadata', () => {
  beforeEach(() => {
    clearModelKnowledgeCache();
  });

  describe('getModelMetadataFor', () => {
    describe('exact matching', () => {
      it('returns exact match for known OpenAI model', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const result = getModelMetadataFor(apiDef, 'gpt-4o');

        expect(result.id).toBe('gpt-4o');
        expect(result.name).toBe('gpt-4o');
        expect(result.apiType).toBe('chatgpt');
        expect(result.matchedMode).toBe('exact');
        expect(result.inputPrice).toBe(2.5);
        expect(result.outputPrice).toBe(10.0);
        expect(result.contextWindow).toBe(128000);
      });

      it('returns fuzz match for Anthropic model (no exact matches defined)', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });
        // Anthropic models only have fuzz patterns defined
        const result = getModelMetadataFor(apiDef, 'claude-opus-4-5-20250514');

        expect(result.matchedMode).toBe('fuzz');
        expect(result.inputPrice).toBe(5);
        expect(result.outputPrice).toBe(25);
      });

      it('returns exact match for o-series model with reasoning', () => {
        const apiDef = createApiDef({ apiType: 'responses_api' });
        const result = getModelMetadataFor(apiDef, 'o1');

        expect(result.matchedMode).toBe('exact');
        expect(result.reasoningMode).toBe('always');
        expect(result.supportedReasoningEfforts).toEqual(['low', 'medium', 'high']);
        expect(result.contextWindow).toBe(200000);
      });
    });

    describe('fuzz matching', () => {
      it.each([
        [
          'claude-sonnet-4-5-20250514',
          'anthropic',
          { matchedMode: 'fuzz', inputPrice: 3, outputPrice: 15, contextWindow: 200000 },
        ],
        ['gpt-5-mini', 'chatgpt', { matchedMode: 'exact', inputPrice: 0.25, outputPrice: 2.0 }],
        ['gpt-5-mini-2025-01-15', 'chatgpt', { matchedMode: 'fuzz', reasoningMode: 'always' }],
        [
          'gemini-3.6-flash',
          'google',
          {
            matchedMode: 'fuzz',
            inputPrice: 0.75,
            outputPrice: 3.75,
            cacheReadPrice: 0.075,
            priceSchedule: [
              {
                effectiveFrom: '2027-01-01',
                inputPrice: 1.5,
                outputPrice: 7.5,
                cacheReadPrice: 0.15,
              },
            ],
            contextWindow: 1048576,
            maxOutputTokens: 65536,
          },
        ],
        ['anthropic.claude-sonnet-4-20250514', 'anthropic', { matchedMode: 'fuzz', inputPrice: 3 }],
        ['gpt-5.2-codex', 'chatgpt', { matchedMode: 'exact' }],
        ['grok-4.8', 'chatgpt', { matchedMode: 'fuzz', inputPrice: 2.0, contextWindow: 500000 }],
        [
          'grok-3-mini',
          'responses_api',
          {
            matchedMode: 'exact',
            reasoningMode: 'always',
            supportedReasoningEfforts: ['low', 'high'],
          },
        ],
        [
          'gpt-5.6',
          'responses_api',
          {
            matchedMode: 'exact',
            inputPrice: 4.0,
            cacheReadPrice: 0.4,
            cacheWritePrice: 5.0,
            outputPrice: 20.0,
          },
        ],
        [
          'grok-4.5',
          'chatgpt',
          {
            matchedMode: 'exact',
            inputPrice: 2.0,
            cacheReadPrice: 0.3,
            outputPrice: 6.0,
            contextWindow: 500000,
            supportedReasoningEfforts: ['low', 'medium', 'high'],
          },
        ],
        ['grok-4.5-0715', 'chatgpt', { matchedMode: 'fuzz', inputPrice: 2.0 }],
      ] as Array<[string, APIDefinition['apiType'], Partial<Model>]>)(
        'resolves %s on %s',
        (modelId, apiType, expected) => {
          const result = getModelMetadataFor(createApiDef({ apiType }), modelId);
          expect(result).toMatchObject(expected);
        }
      );

      it('includes max effort on gpt-5.6', () => {
        const result = getModelMetadataFor(createApiDef({ apiType: 'responses_api' }), 'gpt-5.6');
        expect(result.supportedReasoningEfforts).toContain('max');
      });

      it('matches Gemini 4 Neon and Hydrogen at their flat price with xhigh', () => {
        const apiDef = createApiDef({ apiType: 'google' });
        const neon = getModelMetadataFor(apiDef, 'gemini-4-neon');
        expect([neon.inputPrice, neon.outputPrice, neon.cacheReadPrice]).toEqual([3.0, 15.0, 0.15]);
        const hydrogen = getModelMetadataFor(apiDef, 'gemini-4-hydrogen');
        expect([hydrogen.inputPrice, hydrogen.outputPrice, hydrogen.cacheReadPrice]).toEqual([
          1.5, 7.5, 0.075,
        ]);
        for (const model of [neon, hydrogen]) {
          expect(model.priceSchedule).toBeUndefined();
          expect(model.contextWindow).toBe(1048576);
          expect(model.maxOutputTokens).toBe(65536);
          expect(model.reasoningMode).toBe('always');
          expect(model.supportedReasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh']);
        }
      });

      it.each(['gemini-4-carbon', 'gemini-4-argon'])(
        'matches %s at its introductory pricing',
        modelId => {
          const apiDef = createApiDef({ apiType: 'google' });
          const result = getModelMetadataFor(apiDef, modelId);

          expect(result.matchedMode).toBe('fuzz');
          expect(result.inputPrice).toBe(2.0);
          expect(result.outputPrice).toBe(10.0);
          expect(result.cacheReadPrice).toBe(0.1);
          expect(result.contextWindow).toBe(1048576);
          expect(result.maxOutputTokens).toBe(65536);
          expect(result.reasoningMode).toBe('always');
          expect(result.supportedReasoningEfforts).toEqual(['low', 'medium', 'high']);
          expect(result.supportsTemperature).toBe(false);
          expect(result.priceSchedule).toEqual([
            {
              effectiveFrom: '2026-12-01',
              inputPrice: 4.0,
              outputPrice: 20.0,
              cacheReadPrice: 0.2,
            },
          ]);
        }
      );

      it.each(['gemini-3.8-flash', 'gemini-3.7-flash'])(
        'matches %s at its introductory pricing',
        modelId => {
          const apiDef = createApiDef({ apiType: 'google' });
          const result = getModelMetadataFor(apiDef, modelId);

          expect(result).toMatchObject({
            matchedMode: 'fuzz',
            inputPrice: 0.75,
            outputPrice: 3.75,
            cacheReadPrice: 0.075,
            contextWindow: 1048576,
            maxOutputTokens: 65536,
            // MINIMAL is a validation error on these models.
            supportedReasoningEfforts: ['low', 'medium', 'high'],
          });
        }
      );

      it('resolves claude-opus-4-8 to its own entry, not the claude-opus catch-all', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });
        // The opus-4-8 entry carries the `claude-opus` catch-all in a separate
        // low-specificity match, so 4-8's dedicated specific match wins. Its
        // onlyAdaptiveReasoning flag and xhigh support (both absent on opus-4-6)
        // prove which entry hit.
        for (const id of ['claude-opus-4-8', 'claude-opus-4-8-20260301']) {
          const result = getModelMetadataFor(apiDef, id);
          expect(result.matchedMode).toBe('fuzz');
          expect(result.onlyAdaptiveReasoning).toBe(true);
          expect(result.supportedReasoningEfforts).toEqual([
            'low',
            'medium',
            'high',
            'xhigh',
            'max',
          ]);
          expect(result.maxOutputTokens).toBe(128000);
        }

        // Sanity: opus-4-6 lacks those flags, so the assertions above can't pass by accident
        const opus46 = getModelMetadataFor(apiDef, 'claude-opus-4-6-20260101');
        expect(opus46.onlyAdaptiveReasoning).toBeUndefined();
      });

      it('flags supportsVerbosity on the GPT-5 family only', () => {
        const apiDef = createApiDef({ apiType: 'responses_api' });

        for (const id of ['gpt-5', 'gpt-5-mini', 'gpt-5.1-codex', 'gpt-5.2', 'gpt-5.6']) {
          expect(getModelMetadataFor(apiDef, id).supportsVerbosity).toBe(true);
        }

        // Pre-GPT-5 models reject the param, and gpt-5-search-api is left off
        // deliberately (search endpoints are picky about sampling params).
        for (const id of ['gpt-4o', 'gpt-4.1', 'o3', 'o4-mini', 'gpt-5-search-api']) {
          expect(getModelMetadataFor(apiDef, id).supportsVerbosity).toBeUndefined();
        }
      });

      it('routes an unknown future opus to the adaptive-only 5.5 entry via catch-all', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });

        // A next minor and a hypothetical major bump both fall through to the
        // 5.5 catch-all rather than the legacy $15/$75 base entry.
        for (const id of ['claude-opus-5-9-20270101', 'claude-opus-6']) {
          const result = getModelMetadataFor(apiDef, id);
          expect(result.matchedMode).toBe('fuzz');
          expect(result.inputPrice).toBe(4);
          expect(result.outputPrice).toBe(20);
          expect(result.onlyAdaptiveReasoning).toBe(true);
          expect(result.supportedReasoningEfforts).toEqual([
            'low',
            'medium',
            'high',
            'xhigh',
            'max',
          ]);
        }
      });

      it('separates opus 5.5 / 5 / 4.8 instead of collapsing them onto the catch-all', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });

        // 5.5 undercuts 5, so the catch-all moving to 5.5 must not drag Opus 5
        // down with it. 1M is the default context on both — no `[1m]` opt-in.
        const opus55 = getModelMetadataFor(apiDef, 'claude-opus-5-5-20260922');
        expect(opus55.inputPrice).toBe(4);
        expect(opus55.outputPrice).toBe(20);
        expect(opus55.cacheReadPrice).toBe(0.2);
        expect(opus55.cacheWritePrice).toBe(5);
        expect(opus55.contextWindow).toBe(1000000);
        expect(opus55.maxOutputTokens).toBe(128000);
        expect(opus55.onlyAdaptiveReasoning).toBe(true);

        const opus5 = getModelMetadataFor(apiDef, 'claude-opus-5');
        expect(opus5.matchedMode).toBe('exact');
        expect(opus5.inputPrice).toBe(5);
        expect(opus5.outputPrice).toBe(25);
        expect(opus5.cacheReadPrice).toBe(0.5);
        expect(opus5.contextWindow).toBe(1000000);
        // `thinking.type: enabled` 400s on Opus 5, so a budget must not select it
        expect(opus5.supportsAdaptiveReasoning).toBe(true);
        expect(opus5.onlyAdaptiveReasoning).toBe(true);

        const opus48 = getModelMetadataFor(apiDef, 'claude-opus-4-8');
        expect(opus48.inputPrice).toBe(5);
        expect(opus48.contextWindow).toBe(1000000);

        // Dated Opus 5 snapshots stay on the legacy tier via the year-scoped fuzz
        expect(getModelMetadataFor(apiDef, 'claude-opus-5-20260724').inputPrice).toBe(5);

        // Bedrock ids resolve to the same entries
        expect(getModelMetadataFor(apiDef, 'anthropic.claude-opus-5-5').inputPrice).toBe(4);
        expect(getModelMetadataFor(apiDef, 'anthropic.claude-opus-5').inputPrice).toBe(5);
      });

      it('records which Claude models think by default and how they switch off', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });

        // Always on: rejects `disabled`, so toggle off means lowest effort
        for (const id of ['claude-fable-5-1', 'claude-fable-5', 'claude-opus-5-5']) {
          expect(getModelMetadataFor(apiDef, id).reasoningMode, id).toBe('always');
        }
        // Sonnet 5.5: own entry so it doesn't inherit Sonnet 5's `disabled`;
        // its `between_tools` off switch isn't wired yet
        const sonnet55 = getModelMetadataFor(apiDef, 'claude-sonnet-5-5');
        expect([sonnet55.inputPrice, sonnet55.outputPrice]).toEqual([2, 10]);
        expect(sonnet55.reasoningMode).toBe('always');
        expect(sonnet55.thinkingOffType).toBeUndefined();
        // On by default, `disabled` accepted
        for (const id of ['claude-opus-5', 'claude-sonnet-5']) {
          expect(getModelMetadataFor(apiDef, id).thinkingOffType, id).toBe('disabled');
        }
        // Off by default: omitting `thinking` is enough
        expect(getModelMetadataFor(apiDef, 'claude-opus-4-8').thinkingOffType).toBeUndefined();
        expect(getModelMetadataFor(apiDef, 'claude-opus-4-8').reasoningMode).toBeUndefined();
      });

      it('carries the documented effort ladder per Claude model', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });
        const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
        const NO_XHIGH = ['low', 'medium', 'high', 'max'];

        // xhigh is a curated list: Fable 5.x, Opus 5.5/5/4.8/4.7, Sonnet 5.x,
        // Haiku 5.5. max additionally covers Opus 4.6 and Sonnet 4.6.
        const cases: [string, string[] | undefined][] = [
          ['claude-fable-5-2', ALL],
          ['claude-mythos-5-2', ALL],
          ['claude-fable-5-1', ALL],
          ['claude-fable-5', ALL],
          ['claude-opus-5-5', ALL],
          ['claude-opus-4-8', ALL],
          ['claude-opus-5', ALL],
          ['claude-opus-4-7', ALL],
          ['claude-sonnet-5-5', ALL],
          ['claude-sonnet-5', ALL],
          ['claude-haiku-5-5', ALL],
          ['claude-opus-4-6', NO_XHIGH],
          ['claude-sonnet-4-6', NO_XHIGH],
          // Opus 4.5 takes effort beside budget_tokens; the rest below 4.6 don't
          ['claude-opus-4-5', ['low', 'medium', 'high']],
          ['claude-sonnet-4-5', undefined],
          ['claude-haiku-4-5', undefined],
          ['claude-3-5-sonnet', undefined],
        ];

        for (const [id, expected] of cases) {
          expect(getModelMetadataFor(apiDef, id).supportedReasoningEfforts, id).toEqual(expected);
        }
      });

      it('resolves legacy Opus 4.0 / 4.1 to their own $15/$75 tier (no longer shadowed)', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });
        for (const id of [
          'claude-opus-4-0',
          'claude-opus-4-20250514',
          'claude-opus-4-1',
          'claude-opus-4-1-20250805',
          'anthropic.claude-opus-4-20250514-v1:0',
        ]) {
          const result = getModelMetadataFor(apiDef, id);
          expect(result.matchedMode).toBe('fuzz');
          expect(result.inputPrice).toBe(15);
          expect(result.outputPrice).toBe(75);
          expect(result.onlyAdaptiveReasoning).toBeUndefined();
        }
      });

      it.each([
        [
          'Fable 5 / Mythos 5',
          [
            'claude-fable-5',
            'claude-fable-5-20260601',
            'anthropic.claude-fable-5',
            'claude-mythos-5',
          ],
          ['exact', 'fuzz'],
          {
            inputPrice: 10,
            outputPrice: 50,
            // Standard 0.1x cache read — not shadowed by the fable-5-1 entry.
            cacheReadPrice: 1,
            supportsAdaptiveReasoning: true,
            onlyAdaptiveReasoning: true,
            contextWindow: 1000000,
            maxOutputTokens: 128000,
          },
        ],
        [
          'Fable 5.1 / Mythos 5.1',
          [
            'claude-fable-5-1',
            'claude-fable-5-1-20260901',
            'anthropic.claude-fable-5-1',
            'claude-mythos-5-1',
          ],
          ['fuzz'],
          {
            inputPrice: 10,
            outputPrice: 50,
            cacheWritePrice: 12.5,
            // 0.025x input on Fable 5.1 vs the standard 0.1x ($1 on Fable 5).
            cacheReadPrice: 0.25,
            supportsAdaptiveReasoning: true,
            onlyAdaptiveReasoning: true,
            contextWindow: 1000000,
            maxOutputTokens: 128000,
          },
        ],
        [
          'Sonnet 5',
          ['claude-sonnet-5', 'claude-sonnet-5-20260601', 'anthropic.claude-sonnet-5'],
          ['exact', 'fuzz'],
          {
            inputPrice: 2,
            outputPrice: 10,
            cacheReadPrice: 0.2,
            contextWindow: 1000000,
            maxOutputTokens: 128000,
            supportsAdaptiveReasoning: true,
            onlyAdaptiveReasoning: true,
            // Thinks by default; `disabled` is its off switch
            thinkingOffType: 'disabled',
          },
        ],
        [
          'Haiku 5.5 (>100K prompt tier)',
          ['claude-haiku-5-5', 'anthropic.claude-haiku-5-5'],
          ['fuzz'],
          {
            inputPrice: 0.1,
            outputPrice: 0.5,
            cacheReadPrice: 0.01,
            cacheWritePrice: 0.125,
            contextPricingTiers: [
              {
                thresholdTokens: 100000,
                inputPrice: 0.5,
                outputPrice: 2.5,
                cacheWritePrice: 0.625,
                cacheReadPrice: 0.05,
              },
            ],
            contextWindow: 1000000,
            maxOutputTokens: 128000,
            onlyAdaptiveReasoning: true,
            // `disabled` is accepted at effort high or below
            thinkingOffType: 'disabled',
          },
        ],
        [
          'Fable 5.2 / Mythos 5.2',
          ['claude-fable-5-2', 'claude-mythos-5-2', 'anthropic.claude-fable-5-2'],
          ['fuzz'],
          {
            inputPrice: 8,
            outputPrice: 40,
            cacheReadPrice: 0.2,
            cacheWritePrice: 10,
            reasoningMode: 'always',
          },
        ],
      ] as Array<[string, string[], string[], Partial<Model>]>)(
        'resolves %s on both anthropic and claude-agent api types',
        (_label, ids, allowedModes, expected) => {
          for (const apiType of ['anthropic', 'claude-agent'] as const) {
            const apiDef = createApiDef({ apiType });
            for (const id of ids) {
              const result = getModelMetadataFor(apiDef, id);
              expect(allowedModes, id).toContain(result.matchedMode);
              expect(result, id).toMatchObject(expected);
            }
          }
        }
      );

      it('lets a future Claude 5.x id reach its family catch-all instead of an older 5.0 entry', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });
        // Fable 5.2 profile, not Fable 5's $10 / $1-cache-read row
        expect(getModelMetadataFor(apiDef, 'claude-fable-5-3').inputPrice).toBe(8);
        expect(getModelMetadataFor(apiDef, 'claude-mythos-5-3').inputPrice).toBe(8);
        // Sonnet 5.5 profile (0.05x cache read), not Sonnet 5's 0.1x
        expect(getModelMetadataFor(apiDef, 'claude-sonnet-5-6').cacheReadPrice).toBe(0.1);
        expect(getModelMetadataFor(apiDef, 'claude-haiku-5-6').inputPrice).toBe(0.1);
      });

      it('routes an unknown future sonnet/haiku to the newest adaptive-only entry via catch-all', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });

        const sonnet6 = getModelMetadataFor(apiDef, 'claude-sonnet-6-20270101');
        expect(sonnet6.matchedMode).toBe('fuzz');
        expect(sonnet6.contextWindow).toBe(1000000); // the Sonnet 5.5 profile
        expect(sonnet6.onlyAdaptiveReasoning).toBe(true);

        const haiku6 = getModelMetadataFor(apiDef, 'claude-haiku-6-20270101');
        expect(haiku6.matchedMode).toBe('fuzz');
        expect(haiku6.inputPrice).toBe(0.1); // the Haiku 5.5 profile
        expect(haiku6.onlyAdaptiveReasoning).toBe(true);
      });

      it('keeps the catch-all off specific sonnet/haiku entries (no false adaptive-only)', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });

        // The 5-entry catch-all lives in its own low-specificity match, so
        // dedicated older ids still resolve to themselves — not the 5 profile.
        const sonnet46 = getModelMetadataFor(apiDef, 'claude-sonnet-4-6-20260101');
        expect(sonnet46.supportsAdaptiveReasoning).toBe(true);
        expect(sonnet46.onlyAdaptiveReasoning).toBeUndefined();

        const sonnet4 = getModelMetadataFor(apiDef, 'claude-sonnet-4-20250514');
        expect(sonnet4.maxOutputTokens).toBe(64000);
        expect(sonnet4.onlyAdaptiveReasoning).toBeUndefined();

        const haiku45 = getModelMetadataFor(apiDef, 'claude-haiku-4-5-20250101');
        expect(haiku45.onlyAdaptiveReasoning).toBeUndefined();
        expect(haiku45.supportsAdaptiveReasoning).toBeUndefined();
      });

      it('bills retired grok-4 slugs at the grok-4.3 rate they redirect to', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        for (const id of ['grok-4', 'grok-4-0709', 'grok-4-fast-reasoning', 'grok-3']) {
          const result = getModelMetadataFor(apiDef, id);
          expect(result.matchedMode, id).toBe('exact');
          expect(result.inputPrice, id).toBe(1.25);
          expect(result.outputPrice, id).toBe(2.5);
          expect(result.contextWindow, id).toBe(1000000);
        }
      });

      it('prices grok-4.20 aliases and grok-build at their current rates', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        for (const id of [
          'grok-4.20-0309-reasoning',
          'grok-4.20-0309-non-reasoning',
          'grok-4.20',
          'grok-4.20-multi-agent-0309',
        ]) {
          const result = getModelMetadataFor(apiDef, id);
          expect(result.inputPrice, id).toBe(1.25);
          expect(result.contextWindow, id).toBe(1000000);
        }
        // grok-code-fast-1 is an alias of grok-build-0.1 now
        for (const id of ['grok-build-0.1', 'grok-code-fast-1']) {
          const result = getModelMetadataFor(apiDef, id);
          expect([result.inputPrice, result.outputPrice, result.cacheReadPrice], id).toEqual([
            1, 2, 0.2,
          ]);
        }
        // ...but grok-build-latest aliases grok-4.5
        expect(getModelMetadataFor(apiDef, 'grok-build-latest').inputPrice).toBe(2.0);
      });

      it('matches gpt-6-astra with its >272K context tier', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });

        const astra = getModelMetadataFor(apiDef, 'gpt-6-astra');
        expect(astra.matchedMode).toBe('exact');
        expect(astra.inputPrice).toBe(10.0);
        expect(astra.outputPrice).toBe(50.0);
        expect(astra.cacheReadPrice).toBe(1.0);
        expect(astra.cacheWritePrice).toBe(12.5);
        expect(astra.contextWindow).toBe(1050000);
        expect(astra.maxOutputTokens).toBe(128000);
        // No 'none'/'minimal' on gpt-6, unlike the gpt-5.x ladders.
        expect(astra.supportedReasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
        // >272K-prompt requests bill 2x input/cache, 1.5x output.
        expect(astra.contextPricingTiers).toEqual([
          {
            thresholdTokens: 272000,
            inputPrice: 20.0,
            cacheReadPrice: 2.0,
            cacheWritePrice: 25.0,
            outputPrice: 75.0,
          },
        ]);

        const dated = getModelMetadataFor(apiDef, 'gpt-6-astra-2026-09-04');
        expect(dated.matchedMode).toBe('fuzz');
        expect(dated.inputPrice).toBe(10.0);

        expect(getModelMetadataFor(apiDef, 'gpt-6-astra-law').inputPrice).toBe(10.0);
        expect(getModelMetadataFor(apiDef, 'gpt-6-rosalind').inputPrice).toBe(10.0);
      });

      it('matches the GPT-6.2 pair and hands the gpt-6 catch-all to 6.2 Astra', () => {
        const apiDef = createApiDef({ apiType: 'responses_api' });

        const astra = getModelMetadataFor(apiDef, 'gpt-6.2-astra');
        expect(astra.matchedMode).toBe('exact');
        expect([
          astra.inputPrice,
          astra.outputPrice,
          astra.cacheReadPrice,
          astra.cacheWritePrice,
        ]).toEqual([8.0, 40.0, 0.4, 10.0]);
        expect(astra.contextPricingTiers).toEqual([
          {
            thresholdTokens: 272000,
            inputPrice: 16.0,
            cacheReadPrice: 0.8,
            cacheWritePrice: 20.0,
            outputPrice: 60.0,
          },
        ]);
        expect(astra.reasoningMode).toBe('always');
        expect(getModelMetadataFor(apiDef, 'gpt-6.2-astra-law').inputPrice).toBe(8.0);

        const sol = getModelMetadataFor(apiDef, 'gpt-6.2-sol');
        expect(sol.matchedMode).toBe('exact');
        expect([sol.inputPrice, sol.outputPrice, sol.cacheReadPrice]).toEqual([2.0, 10.0, 0.1]);
        expect(sol.contextPricingTiers?.[0].cacheReadPrice).toBe(0.2);
        // Unlike gpt-6-sol, 6.2 Sol rejects `none`.
        expect(sol.reasoningMode).toBe('always');
        expect(sol.supportedReasoningEfforts).not.toContain('none');
        expect(getModelMetadataFor(apiDef, 'gpt-6.2-sol-2026-11-17').cacheReadPrice).toBe(0.1);

        // Unknown future gpt-6* ids inherit the newest Astra profile via the
        // low-specificity catch-all (reported as a plain fuzz match).
        const future = getModelMetadataFor(apiDef, 'gpt-6-mini');
        expect(future.matchedMode).toBe('fuzz');
        expect(future.inputPrice).toBe(8.0);
      });

      it('prices the trusted-access models on their own rows', () => {
        const apiDef = createApiDef({ apiType: 'responses_api' });
        const price = (id: string) => {
          const m = getModelMetadataFor(apiDef, id);
          return [m.inputPrice, m.outputPrice, m.cacheReadPrice];
        };

        expect(price('gpt-6-cyber')).toEqual([20.0, 100.0, 2.0]);
        expect(
          getModelMetadataFor(apiDef, 'gpt-6-cyber').contextPricingTiers?.[0].outputPrice
        ).toBe(150.0);
        expect(price('gpt-5.6-cyber')).toEqual([12.5, 75.0, 1.25]);
        expect(getModelMetadataFor(apiDef, 'gpt-5.6-cyber').contextWindow).toBe(400000);
        expect(price('gpt-5.5-cyber-preview')).toEqual([12.5, 75.0, 1.25]);
        expect(price('gpt-rosalind-research')).toEqual([5.0, 25.0, 0.5]);
        expect(price('gpt-rosalind-discovery')).toEqual([5.0, 25.0, 0.5]);
      });

      it('records the published limits of older OpenAI models', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const limits = (id: string) => {
          const m = getModelMetadataFor(apiDef, id);
          return [m.contextWindow, m.maxOutputTokens];
        };

        expect(limits('gpt-5')).toEqual([400000, 128000]);
        expect(limits('gpt-5-mini')).toEqual([400000, 128000]);
        expect(limits('gpt-5.2')).toEqual([400000, 128000]);
        expect(limits('gpt-5-pro')).toEqual([400000, 272000]);
        expect(limits('gpt-4.1')).toEqual([1047576, 32768]);
        expect(limits('gpt-4.1-mini-2025-04-14')).toEqual([1047576, 32768]);
        expect(limits('o3')).toEqual([200000, 100000]);
        // The gpt-4 catch-all keeps GPT-4.1 prices without its 1M window.
        const turbo = getModelMetadataFor(apiDef, 'gpt-4-turbo');
        expect([turbo.inputPrice, turbo.contextWindow]).toEqual([2.0, 128000]);
        expect(getModelMetadataFor(apiDef, 'gpt-4o-2024-11-20').inputPrice).toBe(2.5);
      });

      it('gives gpt-6 Sol and Luna their own entries instead of Astra pricing', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });

        const sol = getModelMetadataFor(apiDef, 'gpt-6-sol');
        expect(sol.matchedMode).toBe('exact');
        expect(sol.inputPrice).toBe(2.0);
        expect(sol.outputPrice).toBe(10.0);
        expect(sol.cacheReadPrice).toBe(0.2);
        expect(sol.cacheWritePrice).toBe(2.5);
        expect(sol.contextWindow).toBe(1050000);
        // Sol and Luna accept 'none'; Astra does not.
        expect(sol.supportedReasoningEfforts).toContain('none');
        expect(sol.contextPricingTiers).toEqual([
          {
            thresholdTokens: 272000,
            inputPrice: 4.0,
            cacheReadPrice: 0.4,
            cacheWritePrice: 5.0,
            outputPrice: 15.0,
          },
        ]);

        const luna = getModelMetadataFor(apiDef, 'gpt-6-luna-2026-09-22');
        expect(luna.matchedMode).toBe('fuzz');
        expect(luna.inputPrice).toBe(0.1);
        expect(luna.outputPrice).toBe(0.5);
        expect(luna.cacheReadPrice).toBe(0.01);

        // Astra has its own entry, so it is unaffected
        expect(getModelMetadataFor(apiDef, 'gpt-6-astra').inputPrice).toBe(10.0);
      });

      it('gives gpt-6.1-terra its own entry instead of the 10x Astra catch-all', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const terra = getModelMetadataFor(apiDef, 'gpt-6.1-terra');
        expect(terra.matchedMode).toBe('exact');
        expect([terra.inputPrice, terra.outputPrice, terra.cacheReadPrice]).toEqual([1, 5, 0.05]);
        expect(terra.supportedReasoningEfforts).toContain('none');
        expect(getModelMetadataFor(apiDef, 'gpt-6.1-terra-2026-10-26').inputPrice).toBe(1);
      });

      it('schedules gpt-5.6-sol back to its pre-promo rate on 2026-11-30', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const sol = getModelMetadataFor(apiDef, 'gpt-5.6-sol');
        expect(sol.inputPrice).toBe(4.0);
        expect(sol.priceSchedule?.[0]).toMatchObject({
          effectiveFrom: '2026-11-30',
          inputPrice: 5.0,
          outputPrice: 30.0,
        });
        expect(sol.contextPricingTiers?.[0].thresholdTokens).toBe(272000);
      });

      it('sends reasoning.context only to models that accept it (gpt-5.4 and later)', () => {
        const apiDef = createApiDef({ apiType: 'responses_api' });

        for (const id of ['gpt-5.4', 'gpt-5.5', 'gpt-5.6-luna', 'gpt-6-sol']) {
          expect(getModelMetadataFor(apiDef, id).reasoningHistoryParam).toBe('reasoning_context');
        }
        for (const id of ['gpt-5.2', 'gpt-5-mini', 'gpt-4.1-nano']) {
          expect(getModelMetadataFor(apiDef, id).reasoningHistoryParam).toBeUndefined();
        }
      });

      it('matches grok-4.7 with its 200K-or-more prompt tier', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });

        const exact = getModelMetadataFor(apiDef, 'grok-4.7');
        expect(exact.matchedMode).toBe('exact');
        expect(exact.inputPrice).toBe(2.0);
        expect(exact.outputPrice).toBe(6.0);
        expect(exact.cacheReadPrice).toBe(0.5);
        expect(exact.contextWindow).toBe(500000);
        // "200K or more" → strictly above 199999
        expect(exact.contextPricingTiers).toEqual([
          { thresholdTokens: 199999, inputPrice: 4.0, outputPrice: 12.0, cacheReadPrice: 1.0 },
        ]);

        // Dated snapshots resolve through the grok-4.7 prefix
        const dated = getModelMetadataFor(apiDef, 'grok-4.7-1120');
        expect(dated.matchedMode).toBe('fuzz');
        expect(dated.inputPrice).toBe(2.0);
        expect(dated.contextWindow).toBe(500000);
      });

      it('keeps mimo-v2.6-pro-ultraspeed off the 10x-cheaper mimo-v2.6-pro entry', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });

        const pro = getModelMetadataFor(apiDef, 'mimo-v2.6-pro');
        expect(pro.matchedMode).toBe('fuzz');
        expect(pro.inputPrice).toBe(0.435);
        expect(pro.outputPrice).toBe(0.87);
        expect(pro.cacheReadPrice).toBe(0.0036);
        expect(pro.contextWindow).toBe(1048576);
        expect(pro.maxOutputTokens).toBe(131072);
        expect(pro.reasoningDialect).toBe('thinking-object');

        // The plain -pro prefix also matches this id; the longer prefix must win
        const ultra = getModelMetadataFor(apiDef, 'mimo-v2.6-pro-ultraspeed');
        expect(ultra.inputPrice).toBe(4.35);
        expect(ultra.outputPrice).toBe(8.7);

        // 2.5 Pro now bills as 2.6 Pro, and keeps its own entry over plain mimo-v2.5
        expect(getModelMetadataFor(apiDef, 'mimo-v2.5-pro').inputPrice).toBe(0.435);
      });

      it('prices mimo-v2.6-flash and the deprecated mimo-v2.5 alike', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });

        for (const id of ['mimo-v2.6-flash', 'mimo-v2.5']) {
          const flash = getModelMetadataFor(apiDef, id);
          expect([flash.inputPrice, flash.cacheReadPrice, flash.outputPrice]).toEqual([
            0.14, 0.0028, 0.28,
          ]);
          expect(flash.reasoningDialect).toBe('thinking-object');
          expect(flash.supportedReasoningEfforts).toEqual([]);
        }
      });

      it('keeps dated gpt-4o snapshots off the gpt-4 catch-all on the gpt-4.1 entry', () => {
        const apiDef = createApiDef({ apiType: 'responses_api' });

        const dated = getModelMetadataFor(apiDef, 'gpt-4o-2024-11-20');
        expect([dated.inputPrice, dated.outputPrice]).toEqual([2.5, 10]);
        expect(getModelMetadataFor(apiDef, 'gpt-4.1-2025-04-14').inputPrice).toBe(2.0);
        expect(getModelMetadataFor(apiDef, 'gpt-4-turbo').inputPrice).toBe(2.0);
      });

      it('gives every live gpt-5.x / gpt-6.x sub-model its own entry, dated snapshots included', () => {
        const apiDef = createApiDef({ apiType: 'responses_api' });
        const price = (id: string) => {
          const m = getModelMetadataFor(apiDef, id);
          return [m.inputPrice, m.outputPrice];
        };

        expect(price('gpt-6.1-sol')).toEqual([2.0, 10.0]);
        expect(getModelMetadataFor(apiDef, 'gpt-6.1-sol').cacheReadPrice).toBe(0.1);
        expect(price('gpt-5.5-2026-04-23')).toEqual([5.0, 30.0]);
        expect(price('gpt-5.5-pro-2026-04-23')).toEqual([30.0, 180.0]);
        expect(price('gpt-5.4-pro')).toEqual([30.0, 180.0]);
        expect(price('gpt-5.4-mini-2026-03-17')).toEqual([0.75, 4.5]);
        expect(price('gpt-5.4-nano')).toEqual([0.2, 1.25]);
        expect(price('gpt-5.3-codex')).toEqual([1.75, 14.0]);
        // Dated snapshots of postfix-matched models used to fall to the parent
        expect(price('gpt-5-mini-2025-08-07')).toEqual([0.25, 2.0]);
        expect(price('gpt-4o-mini-2024-07-18')).toEqual([0.15, 0.6]);
        expect(price('gpt-4.1-nano-2025-04-14')).toEqual([0.1, 0.4]);
      });

      it('carries the documented OpenAI effort ladders', () => {
        const apiDef = createApiDef({ apiType: 'responses_api' });
        const cases: [string, string, string[]][] = [
          ['gpt-6.1-sol', 'always', ['low', 'medium', 'high', 'xhigh', 'max']],
          ['gpt-6-sol', 'optional', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
          ['gpt-5.5', 'optional', ['none', 'low', 'medium', 'high', 'xhigh']],
          ['gpt-5.4', 'optional', ['none', 'low', 'medium', 'high', 'xhigh']],
          ['gpt-5.4-pro', 'always', ['medium', 'high', 'xhigh']],
          ['gpt-5.3-codex', 'always', ['low', 'medium', 'high', 'xhigh']],
          ['gpt-5.2', 'optional', ['none', 'low', 'medium', 'high', 'xhigh']],
          ['gpt-5.2-pro', 'always', ['medium', 'high', 'xhigh']],
          ['gpt-5.1', 'optional', ['none', 'low', 'medium', 'high']],
          ['gpt-5.1-codex-max', 'always', ['low', 'medium', 'high', 'xhigh']],
          ['gpt-5', 'always', ['minimal', 'low', 'medium', 'high']],
          ['gpt-5-codex', 'always', ['low', 'medium', 'high']],
          ['gpt-5-pro', 'always', ['high']],
          ['gpt-5-search-api', 'always', []],
          ['o1-mini', 'always', []],
          ['codex-mini-latest', 'always', ['low', 'medium', 'high']],
        ];
        for (const [id, mode, levels] of cases) {
          const m = getModelMetadataFor(apiDef, id);
          expect(m.reasoningMode, id).toBe(mode);
          expect(m.supportedReasoningEfforts, id).toEqual(levels);
        }
      });

      it('carries the xAI effort ladders, grok-4.3 and 4.6 included', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });

        const grok43 = getModelMetadataFor(apiDef, 'grok-4.3');
        expect([grok43.inputPrice, grok43.cacheReadPrice, grok43.outputPrice]).toEqual([
          1.25, 0.2, 2.5,
        ]);
        expect(grok43.reasoningMode).toBe('optional');
        expect(grok43.supportedReasoningEfforts).toEqual([
          'none',
          'low',
          'medium',
          'high',
          'xhigh',
        ]);

        const grok46 = getModelMetadataFor(apiDef, 'grok-4.6');
        expect(grok46.inputPrice).toBe(2.0);
        expect(grok46.supportedReasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh']);
        expect(getModelMetadataFor(apiDef, 'grok-4.7').supportedReasoningEfforts).toEqual([
          'low',
          'medium',
          'high',
          'xhigh',
        ]);
      });

      it('carries the Gemini effort ladders and modes', () => {
        const google = createApiDef({ apiType: 'google' });
        const pro = getModelMetadataFor(google, 'gemini-3.1-pro-preview');
        expect(pro.supportedReasoningEfforts).toEqual(['low', 'medium', 'high']);
        expect(pro.reasoningMode).toBe('always');
        expect(getModelMetadataFor(google, 'gemini-2.5-pro').reasoningMode).toBe('always');
        // A zero thinking budget still switches 2.5 Flash off
        expect(getModelMetadataFor(google, 'gemini-2.5-flash').reasoningMode).toBe('optional');
      });

      it('carries the Doubao effort ladder', () => {
        const ark = createApiDef({ apiType: 'chatgpt' });
        for (const id of ['doubao-seed-2-1-pro-260915', 'doubao-seed-1-8-251228']) {
          expect(getModelMetadataFor(ark, id).supportedReasoningEfforts, id).toEqual([
            'low',
            'medium',
            'high',
          ]);
        }
      });

      it('disambiguates gpt-5.6 Terra/Luna from the bare gpt-5.6 prefix', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });

        const terra = getModelMetadataFor(apiDef, 'gpt-5.6-terra');
        expect(terra.inputPrice).toBe(2.0);
        expect(terra.outputPrice).toBe(12.0);

        const luna = getModelMetadataFor(apiDef, 'gpt-5.6-luna-2026-07-01');
        expect(luna.matchedMode).toBe('fuzz');
        expect(luna.inputPrice).toBe(0.2);
        expect(luna.outputPrice).toBe(1.2);

        // Dated bare snapshot still routes to Sol via prefix fuzz
        const datedSol = getModelMetadataFor(apiDef, 'gpt-5.6-2026-06-25');
        expect(datedSol.inputPrice).toBe(4.0);
      });

      it('matches doubao-seed-2-1-pro with cache pricing', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const result = getModelMetadataFor(apiDef, 'doubao-seed-2-1-pro-20260615');

        // ¥6 / ¥1.2 / ¥30 at 7.3 CNY per USD
        expect(result.matchedMode).toBe('fuzz');
        expect(result.inputPrice).toBeCloseTo(6 / 7.3);
        expect(result.cacheReadPrice).toBeCloseTo(1.2 / 7.3);
        expect(result.outputPrice).toBeCloseTo(30 / 7.3);
        expect(result.contextWindow).toBe(1024000);
        expect(result.maxOutputTokens).toBe(256000);
        expect(result.reasoningDialect).toBe('thinking-object');
      });

      it('prices Seed 2.0 by prompt length and the new Seed 2.1 models flat', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const pro20 = getModelMetadataFor(apiDef, 'doubao-seed-2-0-pro-260215');
        expect(pro20.inputPrice).toBeCloseTo(3.2 / 7.3);
        expect(pro20.contextPricingTiers?.map(tier => tier.thresholdTokens)).toEqual([
          32000, 128000,
        ]);
        expect(pro20.contextPricingTiers?.[1].outputPrice).toBeCloseTo(48 / 7.3);

        expect(getModelMetadataFor(apiDef, 'doubao-seed-2-1-lite-260915').inputPrice).toBeCloseTo(
          0.8 / 7.3
        );
        expect(getModelMetadataFor(apiDef, 'doubao-seed-2-1-turbo-260628').inputPrice).toBeCloseTo(
          3 / 7.3
        );
        expect(getModelMetadataFor(apiDef, 'doubao-seed-evolving').inputPrice).toBeCloseTo(6 / 7.3);
        expect(getModelMetadataFor(apiDef, 'ernie-5.1').inputPrice).toBeCloseTo(4 / 7.3);
      });

      it('gives the first Seed 2.1 Pro snapshot its 256K window', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const first = getModelMetadataFor(apiDef, 'doubao-seed-2-1-pro-260628');
        expect(first.contextWindow).toBe(256000);
        expect(first.inputPrice).toBeCloseTo(6 / 7.3);
        expect(getModelMetadataFor(apiDef, 'doubao-seed-2-1-pro-260915').contextWindow).toBe(
          1024000
        );
      });

      it('matches the ERNIE 5.5 Flash preview and ERNIE-Light-DT', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const flash = getModelMetadataFor(apiDef, 'ernie-5.5-flash-preview');
        expect(flash.inputPrice).toBeCloseTo(1 / 7.3);
        expect(flash.cacheReadPrice).toBeCloseTo(0.1 / 7.3);
        expect(flash.outputPrice).toBeCloseTo(4 / 7.3);
        expect(flash.reasoningMode).toBe('always');
        expect(flash.supportedReasoningEfforts).toEqual([]);

        const light = getModelMetadataFor(apiDef, 'ernie-light-dt-1.0');
        expect(light.inputPrice).toBeCloseTo(8 / 7.3);
        expect(light.outputPrice).toBeCloseTo(28 / 7.3);
        expect(light.supportedReasoningEfforts).toEqual(['low', 'high', 'max']);
        expect(getModelMetadataFor(apiDef, 'ernie-5.1').maxOutputTokens).toBe(64000);
      });
    });

    describe('Chinese open models (Qwen / Kimi / GLM)', () => {
      it.each([
        [
          'qwen3.8-max',
          'chatgpt',
          {
            matchedMode: 'fuzz',
            inputPrice: 2.0,
            cacheReadPrice: 0.25,
            outputPrice: 6.0,
            reasoningDialect: 'enable-thinking',
            supportedReasoningEfforts: ['low', 'medium', 'xhigh'],
          },
        ],
        [
          'qwen3.8-flash',
          'chatgpt',
          {
            inputPrice: 0.15,
            cacheReadPrice: 0.016,
            outputPrice: 0.47,
            reasoningDialect: 'enable-thinking',
            supportedReasoningEfforts: ['low', 'medium', 'xhigh'],
          },
        ],
        [
          'qwen3.7-max',
          'chatgpt',
          {
            matchedMode: 'fuzz',
            inputPrice: 2.5,
            cacheReadPrice: 0.5,
            outputPrice: 7.5,
            reasoningDialect: 'enable-thinking',
          },
        ],
        [
          'qwen3.6-plus',
          'chatgpt',
          {
            inputPrice: 0.5,
            outputPrice: 3.0,
            cacheReadPrice: 0.05,
            cacheWritePrice: 0.625,
            maxOutputTokens: 65536,
          },
        ],
        [
          'qwen4-max',
          'responses_api',
          {
            inputPrice: 1.5,
            cacheReadPrice: 0.075,
            cacheWritePrice: 1.875,
            outputPrice: 4.5,
            contextPricingTiers: undefined,
            supportedReasoningEfforts: ['low', 'high', 'xhigh'],
            reasoningDialect: 'enable-thinking',
          },
        ],
        ['qwen3.8-27b', 'responses_api', { cacheReadPrice: 0.1 }],
        ['qwen3.7-plus', 'chatgpt', { supportedReasoningEfforts: [] }],
        ['kimi-k2.7-code', 'chatgpt', { inputPrice: 0.95, outputPrice: 4.0 }],
        [
          'kimi-k2.7-code-highspeed',
          'chatgpt',
          { inputPrice: 1.9, outputPrice: 8.0, contextWindow: 262144 },
        ],
        [
          'kimi-k3',
          'chatgpt',
          {
            inputPrice: 3.0,
            cacheReadPrice: 0.3,
            outputPrice: 15.0,
            contextWindow: 1048576,
            reasoningMode: 'always',
            supportedReasoningEfforts: ['low', 'high', 'max'],
          },
        ],
        ['k3', 'chatgpt', { matchedMode: 'exact', inputPrice: 3.0 }],
        [
          'kimi-k3-256k',
          'chatgpt',
          {
            inputPrice: 3.0,
            cacheReadPrice: 0.3,
            outputPrice: 15.0,
            contextWindow: 262144,
            reasoningMode: 'always',
            supportedReasoningEfforts: ['low', 'high', 'max'],
          },
        ],
        ['k3-256k', 'chatgpt', { matchedMode: 'exact', contextWindow: 262144 }],
        [
          'kimi-k3.1-pro',
          'chatgpt',
          {
            inputPrice: 2.0,
            cacheReadPrice: 0.2,
            outputPrice: 10.0,
            contextWindow: 1048576,
            reasoningMode: 'always',
            supportedReasoningEfforts: ['low', 'high', 'max'],
            reasoningDialect: undefined,
          },
        ],
        [
          'kimi-k3.1-pro-highspeed',
          'chatgpt',
          { inputPrice: 4.0, cacheReadPrice: 0.2, outputPrice: 20.0, contextWindow: 1048576 },
        ],
        [
          'kimi-k2.5-20260101',
          'chatgpt',
          { matchedMode: 'fuzz', inputPrice: 0.6, cacheReadPrice: 0.1, outputPrice: 3.0 },
        ],
        [
          'glm-5.3-flash',
          'chatgpt',
          {
            matchedMode: 'fuzz',
            inputPrice: 0.15,
            cacheReadPrice: 0.03,
            outputPrice: 0.5,
            contextWindow: 1048576,
            maxOutputTokens: 131072,
            // thinking.type only supports `enabled` on this model.
            reasoningMode: 'always',
            reasoningDialect: 'thinking-object',
          },
        ],
        [
          'glm-5.3',
          'chatgpt',
          {
            inputPrice: 1.4,
            cacheReadPrice: 0.26,
            outputPrice: 4.4,
            contextWindow: 1048576,
            reasoningMode: 'always',
            supportedReasoningEfforts: ['low', 'high', 'max'],
            reasoningHistoryParam: 'clear_thinking',
          },
        ],
        [
          'glm-5.3-flashx',
          'chatgpt',
          { inputPrice: 0.37, cacheReadPrice: 0.075, outputPrice: 1.25, reasoningMode: 'always' },
        ],
        [
          'glm-5.2',
          'chatgpt',
          {
            inputPrice: 1.4,
            outputPrice: 4.4,
            contextWindow: 1048576,
            maxOutputTokens: 131072,
            reasoningMode: 'optional',
            supportedReasoningEfforts: ['high', 'max'],
          },
        ],
        [
          'glm-5.1',
          'chatgpt',
          { contextWindow: 200000, maxOutputTokens: 131072, supportedReasoningEfforts: [] },
        ],
        ['glm-5', 'chatgpt', { inputPrice: 1.0, outputPrice: 3.2 }],
        ['glm-4.6', 'chatgpt', { contextWindow: 200000, maxOutputTokens: 131072 }],
        ['glm-4.5', 'chatgpt', { inputPrice: 0.6 }],
        ['glm-4.5-air', 'chatgpt', { inputPrice: 0.2 }],
        ['glm-4.5-airx', 'chatgpt', { inputPrice: 1.1 }],
        ['glm-4.5-x', 'chatgpt', { inputPrice: 2.2 }],
        ['glm-4.5-flash', 'chatgpt', { inputPrice: 0, outputPrice: 0 }],
        ['glm-4.7', 'chatgpt', { inputPrice: 0.6 }],
        [
          'glm-4.7-flash',
          'chatgpt',
          { inputPrice: 0, outputPrice: 0, contextWindow: undefined, maxOutputTokens: undefined },
        ],
        ['glm-4.7-flashx', 'chatgpt', { inputPrice: 0.07, outputPrice: 0.4 }],
        [
          'glm-4-32b-0414-128k',
          'chatgpt',
          {
            inputPrice: 0.1,
            outputPrice: 0.1,
            cacheReadPrice: undefined,
            contextWindow: 131072,
            reasoningMode: 'none',
            reasoningDialect: 'openai',
          },
        ],
      ] as Array<[string, APIDefinition['apiType'], Partial<Model>]>)(
        'matches %s metadata on %s',
        (modelId, apiType, expected) => {
          const apiDef = createApiDef({ apiType });
          const result = getModelMetadataFor(apiDef, modelId);

          for (const [key, value] of Object.entries(expected)) {
            expect(result[key as keyof Model], `${modelId}.${key}`).toEqual(value);
          }
        }
      );

      it('gives Qwen 3.7 Flash three prompt-length tiers', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const result = getModelMetadataFor(apiDef, 'qwen3.7-flash-2026-07-15');

        expect(result.inputPrice).toBe(0.03);
        // 100K prompt lands in the middle tier, 500K in the top one
        expect(calculateCost(result, 100_000, 0)).toBeCloseTo(0.01);
        expect(calculateCost(result, 500_000, 0)).toBeCloseTo(0.1);
      });

      it('bills Qwen 3.7 Plus at the base tier up to 256K and the high tier above it', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const result = getModelMetadataFor(apiDef, 'qwen3.7-plus');

        expect(result.inputPrice).toBe(0.4);
        expect(result.cacheReadPrice).toBe(0.08);
        expect(result.outputPrice).toBe(1.6);
        expect(result.contextPricingTiers).toEqual([
          { thresholdTokens: 256000, inputPrice: 1.2, cacheReadPrice: 0.24, outputPrice: 4.8 },
        ]);
        expect(result.contextWindow).toBe(1000000);
        expect(result.maxOutputTokens).toBe(131072);

        expect(calculateCost(result, 100_000, 0)).toBeCloseTo(0.04);
        // Over 256K every token bills at the high tier
        expect(calculateCost(result, 1_000_000, 0)).toBeCloseTo(1.2);
      });

      it('keeps grok-4.20 non-reasoning aliases off the always-reasoning entry', () => {
        const apiDef = createApiDef({ apiType: 'responses_api' });
        for (const id of [
          'grok-4.20-0309-non-reasoning',
          'grok-4.20-non-reasoning-latest',
          'grok-4.20-non-reasoning-gv2',
          'grok-4.20-experimental-beta-non-reasoning-latest',
        ]) {
          expect(getModelMetadataFor(apiDef, id).reasoningMode).toBe('none');
        }
        expect(getModelMetadataFor(apiDef, 'grok-4.20-0309-reasoning').reasoningMode).toBe(
          'always'
        );
      });

      it('gives Kimi K2.x the thinking object, keep only on K2.6', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });

        const k26 = getModelMetadataFor(apiDef, 'kimi-k2.6');
        expect(k26.reasoningDialect).toBe('thinking-object');
        expect(k26.reasoningMode).toBe('optional');
        expect(k26.reasoningHistoryParam).toBe('thinking_keep');

        // K2.7 Code always keeps reasoning and errors on `type: "disabled"`
        for (const id of ['kimi-k2.7-code', 'kimi-k2.7-code-highspeed']) {
          const code = getModelMetadataFor(apiDef, id);
          expect(code.reasoningDialect).toBe('thinking-object');
          expect(code.reasoningMode).toBe('always');
          expect(code.reasoningHistoryParam).toBeUndefined();
        }

        const k3 = getModelMetadataFor(apiDef, 'kimi-k3');
        expect(k3.reasoningDialect).toBeUndefined();
        expect(k3.reasoningHistoryParam).toBeUndefined();
      });

      it('sets the reasoning-history switch per vendor', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });

        expect(getModelMetadataFor(apiDef, 'qwen3.7-plus').reasoningHistoryParam).toBe(
          'preserve_thinking'
        );
        for (const id of ['glm-4.7', 'glm-5.2', 'glm-5.3-flash']) {
          expect(getModelMetadataFor(apiDef, id).reasoningHistoryParam).toBe('clear_thinking');
        }
        // `clear_thinking` arrived with 4.7
        expect(getModelMetadataFor(apiDef, 'glm-4.6').reasoningHistoryParam).toBeUndefined();
        expect(getModelMetadataFor(apiDef, 'glm-4.5-air').reasoningHistoryParam).toBeUndefined();
      });

      it('marks every DeepSeek model as mandating reasoning replay', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });

        for (const id of [
          'deepseek-flash',
          'deepseek-v4-flash',
          'deepseek-v4-pro',
          'deepseek-chat',
        ]) {
          expect(getModelMetadataFor(apiDef, id).mandatesReasoningReplay).toBe(true);
        }
        expect(getModelMetadataFor(apiDef, 'glm-5.2').mandatesReasoningReplay).toBeUndefined();
      });

      it('serves deepseek-flash, the v4.1 spelling and the retired v4-flash name from one entry', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });

        for (const id of ['deepseek-flash', 'deepseek-v4.1-flash', 'deepseek-v4-flash']) {
          const flash = getModelMetadataFor(apiDef, id);
          expect([flash.inputPrice, flash.cacheReadPrice, flash.outputPrice]).toEqual([
            0.3, 0.006, 1.2,
          ]);
          expect(flash.contextWindow).toBe(1048576);
          expect(flash.supportedReasoningEfforts).toEqual(['low', 'high', 'max']);
        }

        const pro = getModelMetadataFor(apiDef, 'deepseek-v4-pro');
        expect([pro.inputPrice, pro.cacheReadPrice, pro.outputPrice]).toEqual([1.32, 0.044, 3.96]);
        expect(pro.supportedReasoningEfforts).toEqual(['low', 'high', 'max']);
      });

      it('does not match these models for the google api type', () => {
        const apiDef = createApiDef({ apiType: 'google' });
        expect(getModelMetadataFor(apiDef, 'qwen3.7-max').matchedMode).toBe('default');
        expect(getModelMetadataFor(apiDef, 'kimi-k2.5').matchedMode).toBe('default');
        expect(getModelMetadataFor(apiDef, 'glm-5').matchedMode).toBe('default');
      });
    });

    describe('default fallback', () => {
      it('returns default for unknown model', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });
        const result = getModelMetadataFor(apiDef, 'unknown-model-xyz');

        expect(result.id).toBe('unknown-model-xyz');
        expect(result.name).toBe('unknown-model-xyz');
        expect(result.apiType).toBe('anthropic');
        expect(result.matchedMode).toBe('default');
        expect(result.contextWindow).toBeUndefined();
        expect(result.inputPrice).toBeUndefined();
      });
    });

    describe('api type filtering', () => {
      it('does not match anthropic models for chatgpt api type', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        // Claude models are defined only for anthropic apiType
        const result = getModelMetadataFor(apiDef, 'claude-sonnet-4-5-20250514');

        expect(result.matchedMode).toBe('default');
      });

      it('matches openai models for both chatgpt and responses_api', () => {
        const chatgptDef = createApiDef({ apiType: 'chatgpt' });
        const responsesDef = createApiDef({ id: 'responses-def', apiType: 'responses_api' });

        const chatgptResult = getModelMetadataFor(chatgptDef, 'gpt-4o');
        const responsesResult = getModelMetadataFor(responsesDef, 'gpt-4o');

        expect(chatgptResult.matchedMode).toBe('exact');
        expect(responsesResult.matchedMode).toBe('exact');
        expect(chatgptResult.inputPrice).toBe(responsesResult.inputPrice);
      });
    });

    describe('caching', () => {
      it('caches storage per api definition id', () => {
        const apiDef1 = createApiDef({ id: 'def-1', apiType: 'chatgpt' });
        const apiDef2 = createApiDef({ id: 'def-2', apiType: 'chatgpt' });

        // First call builds cache
        const result1a = getModelMetadataFor(apiDef1, 'gpt-4o');
        // Second call uses cache
        const result1b = getModelMetadataFor(apiDef1, 'gpt-4o');

        // Different definition builds separate cache
        const result2 = getModelMetadataFor(apiDef2, 'gpt-4o');

        expect(result1a).toEqual(result1b);
        expect(result1a).toEqual(result2);
      });

      it('clearModelKnowledgeCache clears specific cache', () => {
        const apiDef = createApiDef({ id: 'cached-def', apiType: 'chatgpt' });
        getModelMetadataFor(apiDef, 'gpt-4o');

        clearModelKnowledgeCache('cached-def');

        // Should rebuild cache without error
        const result = getModelMetadataFor(apiDef, 'gpt-4o');
        expect(result.matchedMode).toBe('exact');
      });

      it('clearModelKnowledgeCache clears all caches when no id', () => {
        const apiDef1 = createApiDef({ id: 'def-a', apiType: 'chatgpt' });
        const apiDef2 = createApiDef({ id: 'def-b', apiType: 'chatgpt' });

        getModelMetadataFor(apiDef1, 'gpt-4o');
        getModelMetadataFor(apiDef2, 'gpt-4o');

        clearModelKnowledgeCache();

        // Both should rebuild without error
        const r1 = getModelMetadataFor(apiDef1, 'gpt-4o');
        const r2 = getModelMetadataFor(apiDef2, 'gpt-4o');
        expect(r1.matchedMode).toBe('exact');
        expect(r2.matchedMode).toBe('exact');
      });
    });

    describe('Claude context windows', () => {
      it('serves 1M natively from the 4.6 generation on', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });
        for (const id of [
          'claude-opus-4-6-20260101',
          'claude-opus-4-7',
          'claude-opus-4-8',
          'claude-sonnet-4-6',
          'claude-sonnet-5',
          'anthropic.claude-opus-4-6-20250514-v1:0',
          'anthropic.claude-sonnet-4-6-20250514-v1:0',
        ]) {
          expect(getModelMetadataFor(apiDef, id).contextWindow, id).toBe(1000000);
        }
        expect(getModelMetadataFor(apiDef, 'claude-sonnet-4-6').maxOutputTokens).toBe(128000);
      });

      it('keeps Sonnet 4.6 at 200K on claude-agent, where 1M needs usage credits', () => {
        const apiDef = createApiDef({ apiType: 'claude-agent' });
        const sonnet46 = getModelMetadataFor(apiDef, 'claude-sonnet-4-6');
        expect(sonnet46.contextWindow).toBe(200000);
        expect(sonnet46.inputPrice).toBe(3);
        expect(sonnet46.maxOutputTokens).toBe(128000);
        // Opus 4.6 gets `[1m]` there, so it keeps the 1M window
        expect(getModelMetadataFor(apiDef, 'claude-opus-4-6').contextWindow).toBe(1000000);
      });

      it('keeps Sonnet 4.5 and older at 200K', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });
        for (const id of [
          'claude-sonnet-4-5-20250514',
          'claude-sonnet-4-20250514',
          'claude-3-5-sonnet-20241022',
          'anthropic.claude-sonnet-4-5-20250514-v1:0',
        ]) {
          expect(getModelMetadataFor(apiDef, id).contextWindow, id).toBe(200000);
        }
        const haiku45 = getModelMetadataFor(apiDef, 'claude-haiku-4-5-20250101');
        expect(haiku45.contextWindow).toBe(200000);
        expect(haiku45.maxOutputTokens).toBe(64000);
      });
    });

    describe('deep cloning', () => {
      it('returns independent objects for same model', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const result1 = getModelMetadataFor(apiDef, 'gpt-4o');
        const result2 = getModelMetadataFor(apiDef, 'gpt-4o');

        // Modify one result
        result1.inputPrice = 999;

        // Other result should be unaffected
        expect(result2.inputPrice).toBe(2.5);
      });
    });

    describe('provider prefix stripping', () => {
      it('matches openai/gpt-4o via exact match after stripping prefix', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const result = getModelMetadataFor(apiDef, 'openai/gpt-4o');

        expect(result.id).toBe('openai/gpt-4o');
        expect(result.matchedMode).toBe('exact');
        expect(result.inputPrice).toBe(2.5);
      });

      it('matches openai/gpt-5.4-2025-xx via fuzz after stripping prefix', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const result = getModelMetadataFor(apiDef, 'openai/gpt-5.4-2025-01-01');

        expect(result.id).toBe('openai/gpt-5.4-2025-01-01');
        expect(result.matchedMode).toBe('fuzz');
        expect(result.inputPrice).toBe(2.5);
      });

      it('matches anthropic/claude-sonnet-4-5-20250514 via fuzz after stripping prefix', () => {
        const apiDef = createApiDef({ apiType: 'anthropic' });
        const result = getModelMetadataFor(apiDef, 'anthropic/claude-sonnet-4-5-20250514');

        expect(result.id).toBe('anthropic/claude-sonnet-4-5-20250514');
        expect(result.matchedMode).toBe('fuzz');
        expect(result.inputPrice).toBe(3);
      });

      it('matches xai/grok-4 via exact match after stripping prefix', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const result = getModelMetadataFor(apiDef, 'xai/grok-4');

        expect(result.id).toBe('xai/grok-4');
        expect(result.matchedMode).toBe('exact');
        expect(result.inputPrice).toBe(1.25);
      });

      it('prefers direct match over prefix-stripped match', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const direct = getModelMetadataFor(apiDef, 'gpt-4o');
        const prefixed = getModelMetadataFor(apiDef, 'openai/gpt-4o');

        expect(direct.matchedMode).toBe('exact');
        expect(prefixed.matchedMode).toBe('exact');
        expect(direct.inputPrice).toBe(prefixed.inputPrice);
      });

      it('does not strip when no slash present', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const result = getModelMetadataFor(apiDef, 'unknown-model-xyz');

        expect(result.matchedMode).toBe('default');
      });

      it('does not strip when slash is at position 0', () => {
        const apiDef = createApiDef({ apiType: 'chatgpt' });
        const result = getModelMetadataFor(apiDef, '/gpt-4o');

        expect(result.matchedMode).toBe('default');
      });
    });
  });

  // Helper to create test models
  function createModel(overrides: Partial<Model> = {}): Model {
    return {
      id: 'test-model',
      name: 'Test Model',
      apiType: 'anthropic',
      matchedMode: 'exact',
      inputPrice: 5,
      outputPrice: 25,
      ...overrides,
    };
  }

  describe('calculateCost', () => {
    it('calculates basic input/output cost', () => {
      const model = createModel({ inputPrice: 5, outputPrice: 25 });
      const cost = calculateCost(model, 1_000_000, 100_000);
      expect(cost).toBeCloseTo(5 + 2.5);
    });

    it('uses cacheWritePrice when available', () => {
      const model = createModel({ inputPrice: 5, cacheWritePrice: 6.25 });
      const cost = calculateCost(model, 0, 0, 0, 1_000_000, 0);
      expect(cost).toBeCloseTo(6.25);
    });

    it('uses cacheReadPrice when available', () => {
      const model = createModel({ inputPrice: 5, cacheReadPrice: 0.5 });
      const cost = calculateCost(model, 0, 0, 0, 0, 1_000_000);
      expect(cost).toBeCloseTo(0.5);
    });

    it('falls back to inputPrice for cache write when cacheWritePrice is missing', () => {
      const model = createModel({ inputPrice: 5 });
      const cost = calculateCost(model, 0, 0, 0, 1_000_000, 0);
      expect(cost).toBeCloseTo(5);
    });

    it('falls back to inputPrice for cache read when cacheReadPrice is missing', () => {
      const model = createModel({ inputPrice: 5 });
      const cost = calculateCost(model, 0, 0, 0, 0, 1_000_000);
      expect(cost).toBeCloseTo(5);
    });

    it('prefers cache-specific price over inputPrice fallback', () => {
      const model = createModel({ inputPrice: 5, cacheReadPrice: 0.5, cacheWritePrice: 6.25 });
      const cost = calculateCost(model, 0, 0, 0, 1_000_000, 1_000_000);
      expect(cost).toBeCloseTo(6.25 + 0.5);
    });

    it('handles zero cache tokens without adding cost', () => {
      const model = createModel({ inputPrice: 5 });
      const cost = calculateCost(model, 0, 0, 0, 0, 0);
      expect(cost).toBe(0);
    });

    it("applies 1.6x multiplier to cache writes when cacheTtl is '1h'", () => {
      const model = createModel({ inputPrice: 5, cacheWritePrice: 6.25, cacheReadPrice: 0.5 });
      const cost5m = calculateCost(model, 0, 0, 0, 1_000_000, 0, undefined, '5m');
      const cost1h = calculateCost(model, 0, 0, 0, 1_000_000, 0, undefined, '1h');
      expect(cost5m).toBeCloseTo(6.25);
      expect(cost1h).toBeCloseTo(6.25 * 1.6);
      // Cache reads cost the same regardless of ttl
      const read5m = calculateCost(model, 0, 0, 0, 0, 1_000_000, undefined, '5m');
      const read1h = calculateCost(model, 0, 0, 0, 0, 1_000_000, undefined, '1h');
      expect(read1h).toBeCloseTo(read5m);
    });

    it('applies tierMultiplier to token-priced lines', () => {
      const model = createModel({
        inputPrice: 1.0,
        outputPrice: 2.0,
        cacheReadPrice: 0.5,
        cacheWritePrice: 1.5,
      });
      const full = calculateCost(model, 1_000_000, 1_000_000, 0, 1_000_000, 1_000_000);
      const half = calculateCost(
        model,
        1_000_000,
        1_000_000,
        0,
        1_000_000,
        1_000_000,
        undefined,
        undefined,
        0.5
      );
      expect(half).toBeCloseTo(full * 0.5);
    });

    it('bills every token at the context tier once the prompt is above its threshold', () => {
      const model = createModel({
        inputPrice: 1,
        outputPrice: 2,
        cacheReadPrice: 0.1,
        contextPricingTiers: [{ thresholdTokens: 100_000, inputPrice: 5, outputPrice: 10 }],
      });
      // 60K input + 40K cache read = 100K prompt: not above the threshold
      expect(calculateCost(model, 60_000, 1_000_000, 0, 0, 40_000)).toBeCloseTo(0.06 + 2 + 0.004);
      // One more token tips it over; the tier leaves cacheReadPrice unset
      expect(calculateCost(model, 60_001, 1_000_000, 0, 0, 40_000)).toBeCloseTo(
        (60_001 / 1_000_000) * 5 + 10 + 0.004
      );
    });

    it('prices reasoning tokens at the tier output price when reasoningPrice is unset', () => {
      const model = createModel({
        inputPrice: 1,
        outputPrice: 2,
        contextPricingTiers: [{ thresholdTokens: 1000, outputPrice: 3 }],
      });
      expect(calculateCost(model, 2000, 0, 1_000_000)).toBeCloseTo(0.002 + 3);
    });

    it('picks the tier from promptTokens when given (multi-call results)', () => {
      const model = createModel({
        inputPrice: 1,
        outputPrice: 2,
        contextPricingTiers: [{ thresholdTokens: 100_000, inputPrice: 5 }],
      });
      // 300K summed over several calls, but the largest single prompt was 80K
      const cost = calculateCost(model, 300_000, 0, 0, 0, 0, undefined, undefined, 1.0, 80_000);
      expect(cost).toBeCloseTo(0.3);
    });

    it('does not discount per-request fees with tierMultiplier', () => {
      const model = createModel({ inputPrice: 0, outputPrice: 0, webSearchPrice: 0.01 });
      const full = calculateCost(model, 0, 0, 0, 0, 0, 5);
      const halfTier = calculateCost(model, 0, 0, 0, 0, 0, 5, undefined, 0.5);
      expect(halfTier).toBeCloseTo(full);
    });
  });

  describe('isCostUnreliable', () => {
    it('returns false for model with all prices defined', () => {
      const model = createModel({
        inputPrice: 5,
        outputPrice: 25,
        cacheWritePrice: 6.25,
        cacheReadPrice: 0.5,
      });
      expect(isCostUnreliable(model, 100, 50, 0, 100, 100)).toBe(false);
    });

    it('returns false when cache prices missing but inputPrice exists', () => {
      const model = createModel({ inputPrice: 5, outputPrice: 25 });
      expect(isCostUnreliable(model, 100, 50, 0, 100, 100)).toBe(false);
    });

    it('returns true when cache tokens present and both cache price and inputPrice missing', () => {
      const model = createModel({ inputPrice: undefined, outputPrice: 25 });
      expect(isCostUnreliable(model, 0, 50, 0, 100, 0)).toBe(true);
    });

    it('returns true for default matchedMode regardless of tokens', () => {
      const model = createModel({ matchedMode: 'default' });
      expect(isCostUnreliable(model, 0, 0)).toBe(true);
      expect(isCostUnreliable(model, 100, 0)).toBe(true);
    });
  });
});
