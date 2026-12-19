import type { ModelKnowledge } from '../../../../protocol/types';
import { cny } from './currency';

// Baidu Qianfan publishes CNY prices only; see `cny()`.
export const OTHER_MODELS: ModelKnowledge[] = [
  {
    // ERNIE 5.5 Flash Preview (2026-11-11). Baidu bills it by Beijing time of
    // day and has it on a half-price promotion with no stated end. This is the
    // promotional peak rate (08:00-22:00); off-peak is half of it, and the list
    // price is double (peak 2 / 0.2 / 8 CNY). Thinking can't be switched off
    // and `reasoning_effort` is fixed at high. Baidu gives the window and the
    // output cap as "1M"; `max_tokens` covers reasoning plus answer.
    matches: [
      {
        apiType: ['anthropic', 'chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'ernie-5.5-flash' }],
      },
    ],
    inputPrice: cny(1),
    cacheReadPrice: cny(0.1),
    outputPrice: cny(4),
    contextWindow: 1000000,
    reasoningMode: 'always',
    supportedReasoningEfforts: [],
    reasoningDialect: 'thinking-object',
    defaultThinkingKeepTurns: 1,
  },
  {
    // ERNIE-Light-DT 1.0. `reasoning_effort` takes low / high / max,
    // default max.
    matches: [
      {
        apiType: ['anthropic', 'chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'ernie-light-dt' }],
      },
    ],
    inputPrice: cny(8),
    cacheReadPrice: cny(0.8),
    outputPrice: cny(28),
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    reasoningMode: 'optional',
    supportedReasoningEfforts: ['low', 'high', 'max'],
    reasoningDialect: 'thinking-object',
    defaultThinkingKeepTurns: 1,
  },
  {
    // ERNIE 5.1 (2026-05). Prompts over 32K bill at the higher tier.
    matches: [
      {
        apiType: ['anthropic', 'chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'ernie-5.1' }],
      },
    ],
    inputPrice: cny(4),
    outputPrice: cny(18),
    contextPricingTiers: [{ thresholdTokens: 32000, inputPrice: cny(6), outputPrice: cny(22) }],
    contextWindow: 128000,
    maxOutputTokens: 64000,
    defaultThinkingKeepTurns: 1,
  },
  {
    // No longer on Baidu's price list (checked 2026-11-09); last known price.
    matches: [
      {
        apiType: ['anthropic', 'chatgpt', 'responses_api'],
        modelIdFuzz: [{ modelIdPrefix: 'ernie-5.0-thinking' }],
      },
    ],
    inputPrice: cny(10),
    outputPrice: cny(40),
    reasoningMode: 'optional',
    supportedReasoningEfforts: [],
    reasoningDialect: 'thinking-object',
    defaultThinkingKeepTurns: 1,
  },
];
