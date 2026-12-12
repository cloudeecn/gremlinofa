import { describe, it, expect } from 'vitest';
import {
  apiKeyOptional,
  canUseAgy,
  hasNonAgyHistory,
  hasUsableApiDefinition,
  isChatgptSignedIn,
  isConfiguredApiDefinition,
  isSubscriptionApiDefinition,
  ownsToolLoop,
  usesHostCli,
  type AgyAvailabilityChat,
  type AgyHistoryMessage,
} from '../apiDefinition';
import type { APIDefinition, APIType, Chat, MessageStopReason, MinionChat } from '../types';

/**
 * Every provider, classified by hand. A Record over `APIType`, so a new
 * provider doesn't compile here until someone decides where it belongs.
 */
const PROVIDERS: Record<
  APIType,
  { keyOptional: boolean; hostCli: boolean; ownsToolLoop: boolean }
> = {
  anthropic: { keyOptional: false, hostCli: false, ownsToolLoop: false },
  chatgpt: { keyOptional: false, hostCli: false, ownsToolLoop: false },
  responses_api: { keyOptional: false, hostCli: false, ownsToolLoop: false },
  bedrock: { keyOptional: false, hostCli: false, ownsToolLoop: false },
  google: { keyOptional: false, hostCli: false, ownsToolLoop: false },
  // Falls back to the host `claude` CLI's own sign-in.
  'claude-agent': { keyOptional: true, hostCli: true, ownsToolLoop: true },
  // OAuth sign-in instead of a key.
  'chatgpt-subscription': { keyOptional: true, hostCli: false, ownsToolLoop: false },
  // Never takes a key: the host `agy` CLI holds the sign-in.
  agy: { keyOptional: true, hostCli: true, ownsToolLoop: true },
  'ds01-dummy-system': { keyOptional: false, hostCli: false, ownsToolLoop: false },
};

describe('provider classification', () => {
  it('needs a key, spawns a host CLI and owns the tool loop exactly as classified', () => {
    for (const [apiType, expected] of Object.entries(PROVIDERS) as [
      APIType,
      (typeof PROVIDERS)[APIType],
    ][]) {
      expect
        .soft(
          {
            keyOptional: apiKeyOptional({ apiType }),
            hostCli: usesHostCli(apiType),
            ownsToolLoop: ownsToolLoop(apiType),
          },
          apiType
        )
        .toEqual(expected);
      // A local endpoint never needs a key, whatever the provider.
      expect.soft(apiKeyOptional({ apiType, isLocal: true }), `${apiType}, local`).toBe(true);
      expect
        .soft(apiKeyOptional({ apiType, isLocal: false }), `${apiType}, not local`)
        .toBe(expected.keyOptional);
    }
  });

  it('counts a definition usable once any one holds a key or needs none', () => {
    const cases: [
      label: string,
      defs: Parameters<typeof hasUsableApiDefinition>[0],
      usable: boolean,
    ][] = [
      ['no definitions', [], false],
      [
        'keyless remote definitions, blank keys included',
        [
          { apiType: 'anthropic', apiKey: '' },
          { apiType: 'responses_api', apiKey: '   ' },
        ],
        false,
      ],
      [
        'one with a key',
        [
          { apiType: 'anthropic', apiKey: '' },
          { apiType: 'google', apiKey: 'k' },
        ],
        true,
      ],
      ['a local one', [{ apiType: 'chatgpt', apiKey: '', isLocal: true }], true],
      ['agy', [{ apiType: 'agy', apiKey: '' }], true],
    ];
    for (const [label, defs, usable] of cases) {
      expect.soft(hasUsableApiDefinition(defs), label).toBe(usable);
    }
  });

  it('reads the subscription flag and the ChatGPT sign-in off the definition', () => {
    expect.soft(isSubscriptionApiDefinition(null)).toBe(false);
    expect.soft(isSubscriptionApiDefinition({ apiType: 'chatgpt-subscription' })).toBe(false);
    expect
      .soft(
        isSubscriptionApiDefinition({
          apiType: 'anthropic',
          advancedSettings: { isSubscription: true },
        })
      )
      .toBe(true);
    expect.soft(isChatgptSignedIn({})).toBe(false);
    expect
      .soft(isChatgptSignedIn({ oauth: { accessToken: 'a' } as APIDefinition['oauth'] }))
      .toBe(false);
    expect
      .soft(
        isChatgptSignedIn({
          oauth: { accessToken: 'a', refreshToken: 'r' } as APIDefinition['oauth'],
        })
      )
      .toBe(true);
  });
});

describe('isConfiguredApiDefinition', () => {
  const factoryDefault = (overrides: Partial<APIDefinition> = {}): APIDefinition =>
    ({
      id: 'api_default_chatgpt_test',
      apiType: 'chatgpt',
      name: 'Test',
      baseUrl: '',
      apiKey: '',
      isDefault: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    }) as APIDefinition;

  it('counts any one field beyond the factory template, credentials or not', () => {
    const cases: [label: string, overrides: Partial<APIDefinition>, configured: boolean][] = [
      ['an untouched factory default', {}, false],
      ['the seeded xAI baseUrl', { baseUrl: 'https://api.x.ai/v1' }, false],
      ['an empty extra model list', { extraModelIds: [] }, false],
      ['empty advanced settings', { advancedSettings: {} }, false],
      ['an API key', { apiKey: 'sk-x' }, true],
      ['a custom baseUrl', { baseUrl: 'http://localhost:11434' }, true],
      ['isLocal', { isLocal: true }, true],
      ['a proxy URL', { proxyUrl: 'https://proxy.example' }, true],
      ['a proxy token', { proxyAuthToken: 'shh' }, true],
      ['a models endpoint', { modelsEndpoint: 'https://models.example' }, true],
      ['a disabled models endpoint', { modelsEndpointDisabled: true }, true],
      ['a CLI binary path', { binaryPath: '/usr/bin/claude' }, true],
      ['extra CLI args', { extraArgs: '--strict-mcp-config' }, true],
      ['extra model ids', { extraModelIds: ['my-model'] }, true],
      ['a custom icon', { icon: '🤖' }, true],
      ['an advanced setting', { advancedSettings: { pruneThinking: false } }, true],
    ];
    for (const [label, overrides, configured] of cases) {
      expect.soft(isConfiguredApiDefinition(factoryDefault(overrides)), label).toBe(configured);
    }
  });
});

describe('agy availability', () => {
  const user: AgyHistoryMessage = { role: 'user', content: {} };
  const reply = (
    modelFamily?: APIType,
    opts?: { stopReason?: MessageStopReason; content?: string }
  ): AgyHistoryMessage => ({ role: 'assistant', content: { modelFamily, ...opts } });

  /**
   * Hand-labelled: does the transcript hold a reply agy would have to know
   * about (`reply`), and did a provider other than agy write one (`other`)?
   * DUMMY hook turns and empty error bubbles are not replies.
   */
  const HISTORIES: [
    label: string,
    messages: AgyHistoryMessage[],
    facts: { reply: boolean; other: boolean },
  ][] = [
    ['empty', [], { reply: false, other: false }],
    ['user only', [user], { reply: false, other: false }],
    [
      'an empty agy error bubble before a session opened',
      [user, reply('agy', { stopReason: 'error', content: '' })],
      { reply: false, other: false },
    ],
    [
      'an empty anthropic error bubble',
      [user, reply('anthropic', { stopReason: 'error', content: '' })],
      { reply: false, other: false },
    ],
    ['a DUMMY hook turn', [reply('ds01-dummy-system')], { reply: false, other: false }],
    ['agy replied', [user, reply('agy')], { reply: true, other: false }],
    [
      'an agy error that said something',
      [user, reply('agy', { stopReason: 'error', content: 'partial' })],
      { reply: true, other: false },
    ],
    ['anthropic replied', [user, reply('anthropic')], { reply: true, other: true }],
    ['a reply with no provider recorded', [user, reply(undefined)], { reply: true, other: true }],
    [
      'agy, then chatgpt',
      [user, reply('agy'), user, reply('chatgpt')],
      { reply: true, other: true },
    ],
  ];

  const rolledBackMinion: MinionChat = {
    id: 'mc1',
    parentChatId: 'c1',
    projectId: 'p1',
    createdAt: new Date(0),
    lastModifiedAt: new Date(0),
    agyForkFromSessionId: 'agy-old',
    agyForkFromMessageId: 'step-1',
  };

  // A rewind to before the first turn still forks from (and retires) the old session.
  const freshRewind: Pick<Chat, 'agyForkFromSessionId' | 'agyForkFromMessageId'> = {
    agyForkFromSessionId: 'agy-old',
    agyForkFromMessageId: null,
  };

  /** Hand-labelled: is the row marked unavailable, and does it carry agy lineage? */
  const ROWS: [
    label: string,
    row: AgyAvailabilityChat,
    facts: { unavailable: boolean; lineage: boolean },
  ][] = [
    ['a fresh chat', {}, { unavailable: false, lineage: false }],
    ['agyUnavailable: false', { agyUnavailable: false }, { unavailable: false, lineage: false }],
    [
      'a clone marked agyUnavailable',
      { agyUnavailable: true },
      { unavailable: true, lineage: false },
    ],
    ['a live agy session', { agySessionId: 'agy-1' }, { unavailable: false, lineage: true }],
    [
      'a pending fork',
      { agyForkFromSessionId: 'agy-parent' },
      { unavailable: false, lineage: true },
    ],
    ['a rewind to a fresh session', freshRewind, { unavailable: false, lineage: true }],
    ['a rolled-back minion chat', rolledBackMinion, { unavailable: false, lineage: true }],
    [
      'a minion chat whose fork source was cleared',
      { ...rolledBackMinion, agyForkFromSessionId: undefined },
      { unavailable: false, lineage: false },
    ],
  ];

  it('flags exactly the transcripts holding another provider’s reply', () => {
    for (const [label, messages, facts] of HISTORIES) {
      expect.soft(hasNonAgyHistory(messages), label).toBe(facts.other);
    }
  });

  it('lets agy run a row only when it can continue everything stored', () => {
    // agy holds the conversation itself and only ever sees the newest message.
    for (const [rowLabel, row, rowFacts] of ROWS) {
      const allowed = (history: { reply: boolean; other: boolean } | undefined) =>
        rowFacts.unavailable
          ? false
          : !history
            ? true
            : rowFacts.lineage
              ? !history.other
              : !history.reply;
      const transcripts = [['no transcript', undefined, undefined] as const, ...HISTORIES];
      expect
        .soft(
          transcripts.map(([history, messages]) => ({
            history,
            allowed: canUseAgy(row, messages),
          })),
          rowLabel
        )
        .toEqual(transcripts.map(([history, , facts]) => ({ history, allowed: allowed(facts) })));
    }
  });
});
