import type { ModelKnowledge } from '../../../../protocol/types';

// From GPT-5.4 on, a request with more than 272K prompt tokens bills every
// token at the `contextPricingTiers` rate (2x input/cache, 1.5x output).
// Fast mode (2x rates) and the 12-hour cache write (2.5x input) are not modeled.
export const OPENAI_MODELS: ModelKnowledge[] = [
  // === GPT-6 series (Astra / Sol / Terra / Luna) ===
  {
    // GPT-6.2 Astra (2026-11-17) is the flagship; the low-specificity `gpt-6`
    // fuzz match makes it the profile future gpt-6* ids inherit until they get
    // their own entries. Rejects `none`; `xhigh` / `max` are assumed from the
    // rest of GPT-6 (the 6.2 pages don't list effort values). The prefix also
    // covers `gpt-6.2-astra-law`, same price. No Flex tier on 6.2.
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-6.2-astra'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-6.2-astra' }] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-6', unreliable: true }], // fuzz match all future gpt-6*
      },
    ],
    inputPrice: 8.0,
    outputPrice: 40.0,
    cacheReadPrice: 0.4,
    cacheWritePrice: 10.0,
    contextPricingTiers: [
      {
        thresholdTokens: 272000,
        inputPrice: 16.0,
        cacheReadPrice: 0.8,
        cacheWritePrice: 20.0,
        outputPrice: 60.0,
      },
    ],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: -1,
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    // GPT-6 Astra; `gpt-6-astra-law` and `gpt-6-rosalind` bill at the same price.
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-6-astra'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-6-astra' }] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-6-rosalind' }] },
    ],
    inputPrice: 10.0,
    outputPrice: 50.0,
    cacheReadPrice: 1.0,
    cacheWritePrice: 12.5,
    contextPricingTiers: [
      {
        thresholdTokens: 272000,
        inputPrice: 20.0,
        cacheReadPrice: 2.0,
        cacheWritePrice: 25.0,
        outputPrice: 75.0,
      },
    ],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], // no 'none'/'minimal' on gpt-6
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: -1,
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    // GPT-6.1 Sol and GPT-6.2 Sol (2026-11-17), same price and limits: Sol
    // pricing with a 5% cache rate, but `none` / `minimal` are gone and Chat
    // Completions has no tool calling. The `gpt-6.x` + `-sol` fuzzes outrank
    // the `gpt-6` + `-sol` one below. 6.2 Sol has no Flex tier, and its
    // `xhigh` / `max` are assumed from 6.1 (its pages don't list effort values).
    matches: [
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdExact: ['gpt-6.1-sol', 'gpt-6.2-sol'],
      },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-6.1-sol' }] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-6.2-sol' }] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-6.1', modelIdPostfix: '-sol' }],
      },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-6.2', modelIdPostfix: '-sol' }],
      },
    ],
    inputPrice: 2.0,
    outputPrice: 10.0,
    cacheReadPrice: 0.1,
    cacheWritePrice: 2.5,
    contextPricingTiers: [
      {
        thresholdTokens: 272000,
        inputPrice: 4.0,
        cacheReadPrice: 0.2,
        cacheWritePrice: 5.0,
        outputPrice: 15.0,
      },
    ],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: -1,
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    // GPT-6.1 Terra (2026-10-26): takes `none` (no `minimal`), default
    // `medium`. Tool calling needs the Responses API.
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-6.1-terra'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-6.1-terra' }] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-6', modelIdPostfix: '-terra' }],
      },
    ],
    inputPrice: 1.0,
    outputPrice: 5.0,
    cacheReadPrice: 0.05,
    cacheWritePrice: 1.25,
    contextPricingTiers: [
      {
        thresholdTokens: 272000,
        inputPrice: 2.0,
        cacheReadPrice: 0.1,
        cacheWritePrice: 2.5,
        outputPrice: 7.5,
      },
    ],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: -1,
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-6-sol'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-6-sol' }] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-6', modelIdPostfix: '-sol' }],
      },
    ],
    inputPrice: 2.0,
    outputPrice: 10.0,
    cacheReadPrice: 0.2,
    cacheWritePrice: 2.5,
    contextPricingTiers: [
      {
        thresholdTokens: 272000,
        inputPrice: 4.0,
        cacheReadPrice: 0.4,
        cacheWritePrice: 5.0,
        outputPrice: 15.0,
      },
    ],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    // Unlike Astra, Sol and Luna take `none` — Chat Completions function
    // calling requires it.
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: -1,
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-6-luna'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-6-luna' }] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-6', modelIdPostfix: '-luna' }],
      },
    ],
    inputPrice: 0.1,
    outputPrice: 0.5,
    cacheReadPrice: 0.01,
    cacheWritePrice: 0.125,
    contextPricingTiers: [
      {
        thresholdTokens: 272000,
        inputPrice: 0.2,
        cacheReadPrice: 0.02,
        cacheWritePrice: 0.25,
        outputPrice: 0.75,
      },
    ],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: -1,
    supportsOfficialMidLoopUserMessage: true,
  },

  // === Trusted-access models (Daybreak cyber, Rosalind life sciences) ===
  // Reasoning mode and effort values are unpublished, so neither is set.
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-6-cyber'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-6-cyber' }] },
    ],
    inputPrice: 20.0,
    outputPrice: 100.0,
    cacheReadPrice: 2.0,
    cacheWritePrice: 25.0,
    // OpenAI lists no long-context cache write; 2x like the rest of GPT-6.
    contextPricingTiers: [
      {
        thresholdTokens: 272000,
        inputPrice: 40.0,
        cacheReadPrice: 4.0,
        cacheWritePrice: 50.0,
        outputPrice: 150.0,
      },
    ],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    webSearchPrice: 0.01,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: -1,
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    // Responses API only. Input tops out at 272K, so there is no long tier.
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.6-cyber'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5.6-cyber' }] },
    ],
    inputPrice: 12.5,
    outputPrice: 75.0,
    cacheReadPrice: 1.25,
    cacheWritePrice: 15.625,
    contextWindow: 400000,
    maxOutputTokens: 128000,
    webSearchPrice: 0.01,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: -1,
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    // Shuts down 2027-02-01. No model page; price only.
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5.5-cyber' }] },
    ],
    inputPrice: 12.5,
    outputPrice: 75.0,
    cacheReadPrice: 1.25,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    // `gpt-rosalind-research` / `gpt-rosalind-discovery`. No model page; price
    // only. (`gpt-6-rosalind` bills as GPT-6 Astra and has its own entry.)
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-rosalind' }] },
    ],
    inputPrice: 5.0,
    outputPrice: 25.0,
    cacheReadPrice: 0.5,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },

  // ChatGPT Instant as a moving alias. No Batch; effort values unpublished.
  {
    matches: [{ apiType: ['chatgpt', 'responses_api'], modelIdExact: ['chat-latest'] }],
    inputPrice: 5.0,
    outputPrice: 30.0,
    cacheReadPrice: 0.5,
    contextWindow: 400000,
    maxOutputTokens: 128000,
    webSearchPrice: 0.01,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },

  // === GPT-5.6 series (Sol / Terra / Luna) ===
  {
    // Sol's promo rate runs through 2026-11-30. The rate it returns to comes
    // from OpenAI's 2026-11-03 customer email ("starting November 30"), not
    // the pricing page; re-check that page once the promo is over.
    matches: [
      // 'gpt-5.6' is an official alias routing to Sol
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.6', 'gpt-5.6-sol'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5.6' }] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.6', modelIdPostfix: '-sol' }],
      },
    ],
    inputPrice: 4.0,
    outputPrice: 20.0,
    cacheReadPrice: 0.4,
    cacheWritePrice: 5.0,
    contextPricingTiers: [
      {
        thresholdTokens: 272000,
        inputPrice: 8.0,
        cacheReadPrice: 0.8,
        cacheWritePrice: 10.0,
        outputPrice: 30.0,
      },
    ],
    priceSchedule: [
      {
        effectiveFrom: '2026-11-30',
        inputPrice: 5.0,
        outputPrice: 30.0,
        cacheReadPrice: 0.5,
        cacheWritePrice: 6.25,
        contextPricingTiers: [
          {
            thresholdTokens: 272000,
            inputPrice: 10.0,
            cacheReadPrice: 1.0,
            cacheWritePrice: 12.5,
            outputPrice: 45.0,
          },
        ],
      },
    ],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: -1,
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.6-terra'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.6-terra' }],
      },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.6', modelIdPostfix: '-terra' }],
      },
    ],
    inputPrice: 2.0,
    outputPrice: 12.0,
    cacheReadPrice: 0.2,
    cacheWritePrice: 2.5,
    contextPricingTiers: [
      {
        thresholdTokens: 272000,
        inputPrice: 4.0,
        cacheReadPrice: 0.4,
        cacheWritePrice: 5.0,
        outputPrice: 18.0,
      },
    ],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: -1,
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.6-luna'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.6-luna' }],
      },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.6', modelIdPostfix: '-luna' }],
      },
    ],
    inputPrice: 0.2,
    outputPrice: 1.2,
    cacheReadPrice: 0.02,
    cacheWritePrice: 0.25,
    contextPricingTiers: [
      {
        thresholdTokens: 272000,
        inputPrice: 0.4,
        cacheReadPrice: 0.04,
        cacheWritePrice: 0.5,
        outputPrice: 1.8,
      },
    ],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: -1,
    supportsOfficialMidLoopUserMessage: true,
  },

  // === GPT-5.5 / 5.4 / 5.3 series ===
  // Each sub-model needs an exact id, a `5.x` + postfix fuzz that outranks the
  // `gpt-5` + postfix ones further down, and a prefix for dated snapshots
  // (which don't end in the postfix).
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.5'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5.5' }] },
    ],
    inputPrice: 5.0,
    outputPrice: 30.0,
    cacheReadPrice: 0.5,
    contextPricingTiers: [
      {
        thresholdTokens: 272000,
        inputPrice: 10.0,
        cacheReadPrice: 1.0,
        outputPrice: 45.0,
      },
    ],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.5-pro'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5.5-pro' }] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.5', modelIdPostfix: '-pro' }],
      },
    ],
    // No cached-input discount.
    inputPrice: 30.0,
    outputPrice: 180.0,
    contextPricingTiers: [{ thresholdTokens: 272000, inputPrice: 60.0, outputPrice: 270.0 }],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['medium', 'high', 'xhigh'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.4'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.', unreliable: true }],
      }, // fuzz match all future gpt-5.*
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5.4' }] },
    ],
    inputPrice: 2.5,
    outputPrice: 15.0,
    cacheReadPrice: 0.25,
    contextPricingTiers: [
      {
        thresholdTokens: 272000,
        inputPrice: 5.0,
        cacheReadPrice: 0.5,
        outputPrice: 22.5,
      },
    ],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.4-pro'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5.4-pro' }] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.4', modelIdPostfix: '-pro' }],
      },
    ],
    inputPrice: 30.0,
    outputPrice: 180.0,
    contextPricingTiers: [{ thresholdTokens: 272000, inputPrice: 60.0, outputPrice: 270.0 }],
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['medium', 'high', 'xhigh'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.4-mini'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5.4-mini' }] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.4', modelIdPostfix: '-mini' }],
      },
    ],
    inputPrice: 0.75,
    outputPrice: 4.5,
    cacheReadPrice: 0.075,
    contextWindow: 400000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.4-nano'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5.4-nano' }] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.4', modelIdPostfix: '-nano' }],
      },
    ],
    inputPrice: 0.2,
    outputPrice: 1.25,
    cacheReadPrice: 0.02,
    contextWindow: 400000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    reasoningHistoryParam: 'reasoning_context',
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.3-codex'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5.3-codex' }] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.3', modelIdPostfix: '-codex' }],
      },
    ],
    inputPrice: 1.75,
    outputPrice: 14.0,
    cacheReadPrice: 0.175,
    contextWindow: 400000,
    maxOutputTokens: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    // Deprecated.
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.3-chat-latest'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.3', modelIdPostfix: '-chat-latest' }],
      },
    ],
    inputPrice: 1.75,
    outputPrice: 14.0,
    cacheReadPrice: 0.175,
    contextWindow: 128000,
    maxOutputTokens: 16384,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['medium'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },

  // === GPT-5.2 series ===
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.2'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5.2' }] },
    ],
    inputPrice: 1.75,
    outputPrice: 14.0,
    cacheReadPrice: 0.175,
    contextWindow: 400000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.2-chat-latest'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.2', modelIdPostfix: '-chat-latest' }],
      },
    ],
    inputPrice: 1.75,
    outputPrice: 14.0,
    cacheReadPrice: 0.175,
    contextWindow: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['medium'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.2-codex'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.2', modelIdPostfix: '-codex' }],
      },
    ],
    inputPrice: 1.75,
    outputPrice: 14.0,
    cacheReadPrice: 0.175,
    contextWindow: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.2-pro'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.2-pro' }],
      },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.2', modelIdPostfix: '-pro' }],
      },
    ],
    inputPrice: 21.0,
    outputPrice: 168.0,
    contextWindow: 400000,
    maxOutputTokens: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['medium', 'high', 'xhigh'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },

  // === GPT-5.1 series ===
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.1'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5.1' }] },
    ],
    inputPrice: 1.25,
    outputPrice: 10.0,
    cacheReadPrice: 0.125,
    contextWindow: 400000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    supportedReasoningEfforts: ['none', 'low', 'medium', 'high'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.1-chat-latest'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.1', modelIdPostfix: '-chat-latest' }],
      },
    ],
    inputPrice: 1.25,
    outputPrice: 10.0,
    cacheReadPrice: 0.125,
    contextWindow: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['medium'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.1-codex-max'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.1', modelIdPostfix: '-codex-max' }],
      },
    ],
    inputPrice: 1.25,
    outputPrice: 10.0,
    cacheReadPrice: 0.125,
    contextWindow: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.1-codex'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.1', modelIdPostfix: '-codex' }],
      },
    ],
    inputPrice: 1.25,
    outputPrice: 10.0,
    cacheReadPrice: 0.125,
    contextWindow: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5.1-codex-mini'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5.1', modelIdPostfix: '-codex-mini' }],
      },
    ],
    inputPrice: 0.25,
    outputPrice: 2.0,
    cacheReadPrice: 0.025,
    contextWindow: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },

  // === GPT-5 series ===
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5' }] },
    ],
    inputPrice: 1.25,
    outputPrice: 10.0,
    cacheReadPrice: 0.125,
    contextWindow: 400000,
    maxOutputTokens: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5-mini'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5', modelIdPostfix: '-mini' }],
      },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5-mini' }] }, // dated snapshots
    ],
    inputPrice: 0.25,
    outputPrice: 2.0,
    cacheReadPrice: 0.025,
    contextWindow: 400000,
    maxOutputTokens: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5-nano'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5', modelIdPostfix: '-nano' }],
      },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-5-nano' }] }, // dated snapshots
    ],
    inputPrice: 0.05,
    outputPrice: 0.4,
    cacheReadPrice: 0.005,
    contextWindow: 400000,
    maxOutputTokens: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5-chat-latest'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5', modelIdPostfix: '-chat-latest' }],
      },
    ],
    inputPrice: 1.25,
    outputPrice: 10.0,
    cacheReadPrice: 0.125,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
    webSearchPrice: 0.01,
    supportsVerbosity: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5-codex'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5', modelIdPostfix: '-codex' }],
      },
    ],
    inputPrice: 1.25,
    outputPrice: 10.0,
    cacheReadPrice: 0.125,
    contextWindow: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5-pro'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5-pro' }],
      },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5', modelIdPostfix: '-pro' }],
      },
    ],
    inputPrice: 15.0,
    outputPrice: 120.0,
    contextWindow: 400000,
    maxOutputTokens: 272000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['high'],
    webSearchPrice: 0.01,
    supportsVerbosity: true,
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-5-search-api'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5', modelIdPostfix: '-search-api' }],
      },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-5-search-api' }],
      }, // dated snapshots
    ],
    inputPrice: 1.25,
    outputPrice: 10.0,
    cacheReadPrice: 0.125,
    contextWindow: 128000,
    reasoningMode: 'always',
    // Rejects `reasoning_effort` ("Unrecognized request argument supplied").
    supportedReasoningEfforts: [],
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
    webSearchPrice: 0.01,
  },

  // === GPT-4.1 series ===
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-4.1'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-4.1' }] },
    ],
    inputPrice: 2.0,
    outputPrice: 8.0,
    cacheReadPrice: 0.5,
    contextWindow: 1047576,
    maxOutputTokens: 32768,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
    webSearchPrice: 0.01,
  },
  {
    // `gpt-4` catch-all for older ids, at GPT-4.1 prices but without its 1M
    // window. Its own entry and match, so it ranks on its own prefix length
    // and stays below `gpt-4o`.
    matches: [{ apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-4' }] }],
    inputPrice: 2.0,
    outputPrice: 8.0,
    cacheReadPrice: 0.5,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-4.1-mini'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-4.1', modelIdPostfix: '-mini' }],
      },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-4.1-mini' }] }, // dated snapshots
      // Own match, so it ranks below the gpt-4o + -mini fuzz
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-4', modelIdPostfix: '-mini' }],
      },
    ],
    inputPrice: 0.4,
    outputPrice: 1.6,
    cacheReadPrice: 0.1,
    contextWindow: 1047576,
    maxOutputTokens: 32768,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-4.1-nano'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-4.1', modelIdPostfix: '-nano' }],
      },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-4.1-nano' }] }, // dated snapshots
      // Own match, so it ranks below the gpt-4o + -nano fuzz
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-4', modelIdPostfix: '-nano' }],
      },
    ],
    inputPrice: 0.1,
    outputPrice: 0.4,
    cacheReadPrice: 0.025,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
    webSearchPrice: 0.01,
  },

  // === GPT-4o series ===
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-4o'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-4o' }] },
    ],
    inputPrice: 2.5,
    outputPrice: 10.0,
    cacheReadPrice: 1.25,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-4o-2024-05-13'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-4o', modelIdPostfix: '-2024-05-13' }],
      },
    ],
    inputPrice: 5.0,
    outputPrice: 15.0,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-4o-mini'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-4o', modelIdPostfix: '-mini' }],
      },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-4o-mini' }] }, // dated snapshots
    ],
    inputPrice: 0.15,
    outputPrice: 0.6,
    cacheReadPrice: 0.075,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
    webSearchPrice: 0.01,
  },

  // === Realtime models ===
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-realtime'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-realtime' }] },
    ],
    inputPrice: 4.0,
    outputPrice: 16.0,
    cacheReadPrice: 0.4,
    contextWindow: 32000,
    maxOutputTokens: 4096,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-realtime-mini'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-realtime', modelIdPostfix: '-mini' }],
      },
    ],
    inputPrice: 0.6,
    outputPrice: 2.4,
    cacheReadPrice: 0.06,
    contextWindow: 32000,
    maxOutputTokens: 4096,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-4o-realtime-preview'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-4o', modelIdPostfix: '-realtime-preview' }],
      },
    ],
    inputPrice: 5.0,
    outputPrice: 20.0,
    cacheReadPrice: 2.5,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-4o-mini-realtime-preview'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-4o-mini', modelIdPostfix: '-realtime-preview' }],
      },
    ],
    inputPrice: 0.6,
    outputPrice: 2.4,
    cacheReadPrice: 0.3,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
  },

  // === Audio models ===
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-audio'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'gpt-audio' }] },
    ],
    inputPrice: 2.5,
    outputPrice: 10.0,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-audio-mini'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-audio', modelIdPostfix: '-mini' }],
      },
    ],
    inputPrice: 0.6,
    outputPrice: 2.4,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-4o-audio-preview'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-4o', modelIdPostfix: '-audio-preview' }],
      },
    ],
    inputPrice: 2.5,
    outputPrice: 10.0,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-4o-mini-audio-preview'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-4o-mini', modelIdPostfix: '-audio-preview' }],
      },
    ],
    inputPrice: 0.15,
    outputPrice: 0.6,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
  },

  // === o-series reasoning models ===
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['o1'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'o1' }] },
    ],
    inputPrice: 15.0,
    outputPrice: 60.0,
    cacheReadPrice: 7.5,
    contextWindow: 200000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['o1-pro'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'o1', modelIdPostfix: '-pro' }],
      },
    ],
    inputPrice: 150.0,
    outputPrice: 600.0,
    contextWindow: 200000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['o1-mini'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'o1', modelIdPostfix: '-mini' }],
      },
    ],
    inputPrice: 1.1,
    outputPrice: 4.4,
    cacheReadPrice: 0.55,
    contextWindow: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: [], // o1-mini takes no `reasoning_effort`
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['o3'] },
      { apiType: ['chatgpt', 'responses_api'], modelIdFuzz: [{ modelIdPrefix: 'o3' }] },
    ],
    inputPrice: 2.0,
    outputPrice: 8.0,
    cacheReadPrice: 0.5,
    contextWindow: 200000,
    maxOutputTokens: 100000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['o3-pro'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'o3', modelIdPostfix: '-pro' }],
      },
    ],
    inputPrice: 20.0,
    outputPrice: 80.0,
    contextWindow: 200000,
    maxOutputTokens: 100000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['o3-deep-research'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'o3', modelIdPostfix: '-deep-research' }],
      },
    ],
    inputPrice: 10.0,
    outputPrice: 40.0,
    cacheReadPrice: 2.5,
    contextWindow: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['o3-mini'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'o3', modelIdPostfix: '-mini' }],
      },
    ],
    inputPrice: 1.1,
    outputPrice: 4.4,
    cacheReadPrice: 0.55,
    contextWindow: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['o4-mini'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'o4', modelIdPostfix: '-mini' }],
      },
    ],
    inputPrice: 1.1,
    outputPrice: 4.4,
    cacheReadPrice: 0.275,
    contextWindow: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['o4-mini-deep-research'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'o4-mini', modelIdPostfix: '-deep-research' }],
      },
    ],
    inputPrice: 2.0,
    outputPrice: 8.0,
    cacheReadPrice: 0.5,
    contextWindow: 128000,
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
    webSearchPrice: 0.01,
  },

  // === Search models ===
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-4o-search-preview'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-4o', modelIdPostfix: '-search-preview' }],
      },
    ],
    inputPrice: 2.5,
    outputPrice: 10.0,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-4o-mini-search-preview'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-4o-mini', modelIdPostfix: '-search-preview' }],
      },
    ],
    inputPrice: 0.15,
    outputPrice: 0.6,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
    webSearchPrice: 0.01,
  },

  // === Specialized models ===
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['codex-mini-latest'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'codex', modelIdPostfix: '-mini-latest' }],
      },
    ],
    inputPrice: 1.5,
    outputPrice: 6.0,
    cacheReadPrice: 0.375,
    contextWindow: 128000,
    // o4-mini based; Azure lists it with reasoning effort.
    reasoningMode: 'always',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    defaultThinkingKeepTurns: 1,
    supportsOfficialMidLoopUserMessage: false,
    webSearchPrice: 0.01,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['computer-use-preview'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'computer-use' }],
      },
    ],
    inputPrice: 3.0,
    outputPrice: 12.0,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
    webSearchPrice: 0.01,
  },

  // === Image generation models ===
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-image-1.5'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-image-1.5' }],
      },
    ],
    inputPrice: 5.0,
    outputPrice: 10.0,
    cacheReadPrice: 1.25,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['chatgpt-image-latest'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'chatgpt-image' }],
      },
    ],
    inputPrice: 5.0,
    outputPrice: 10.0,
    cacheReadPrice: 1.25,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-image-1'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-image-1' }],
      },
    ],
    inputPrice: 5.0,
    cacheReadPrice: 1.25,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
  },
  {
    matches: [
      { apiType: ['chatgpt', 'responses_api'], modelIdExact: ['gpt-image-1-mini'] },
      {
        apiType: ['chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'gpt-image-1', modelIdPostfix: '-mini' }],
      },
    ],
    inputPrice: 2.0,
    cacheReadPrice: 0.2,
    contextWindow: 128000,
    reasoningMode: 'none',
    supportsOfficialMidLoopUserMessage: true,
  },
];
