import { describe, it, expect } from 'vitest';
import {
  apiKeyOptional,
  canUseAgy,
  hasNonAgyHistory,
  hasUsableApiDefinition,
  isConfiguredApiDefinition,
  usesHostCli,
} from '../apiDefinition';
import type { APIDefinition, APIType, MessageStopReason } from '../types';

describe('apiKeyOptional', () => {
  it('is true for local providers', () => {
    expect(apiKeyOptional({ isLocal: true, apiType: 'chatgpt' })).toBe(true);
  });

  it('is true for claude-agent regardless of isLocal', () => {
    expect(apiKeyOptional({ apiType: 'claude-agent' })).toBe(true);
    expect(apiKeyOptional({ isLocal: false, apiType: 'claude-agent' })).toBe(true);
  });

  it('is true for agy, which has no key at all', () => {
    expect(apiKeyOptional({ apiType: 'agy' })).toBe(true);
  });

  it('is false for remote providers without the local flag', () => {
    expect(apiKeyOptional({ apiType: 'anthropic' })).toBe(false);
    expect(apiKeyOptional({ isLocal: false, apiType: 'responses_api' })).toBe(false);
  });
});

describe('hasUsableApiDefinition', () => {
  it('is false for an empty list and for keyless remote definitions', () => {
    expect(hasUsableApiDefinition([])).toBe(false);
    expect(
      hasUsableApiDefinition([
        { apiType: 'anthropic', apiKey: '' },
        { apiType: 'responses_api', apiKey: '   ' },
      ])
    ).toBe(false);
  });

  it('is true once any definition holds a key or needs none', () => {
    expect(
      hasUsableApiDefinition([
        { apiType: 'anthropic', apiKey: '' },
        { apiType: 'google', apiKey: 'k' },
      ])
    ).toBe(true);
    expect(hasUsableApiDefinition([{ apiType: 'chatgpt', apiKey: '', isLocal: true }])).toBe(true);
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

  it('is false for an untouched factory default', () => {
    expect(isConfiguredApiDefinition(factoryDefault())).toBe(false);
  });

  it('treats the seeded xAI baseUrl as unconfigured', () => {
    expect(isConfiguredApiDefinition(factoryDefault({ baseUrl: 'https://api.x.ai/v1' }))).toBe(
      false
    );
  });

  it('is true with an API key', () => {
    expect(isConfiguredApiDefinition(factoryDefault({ apiKey: 'sk-x' }))).toBe(true);
  });

  it('is true with a custom baseUrl', () => {
    expect(isConfiguredApiDefinition(factoryDefault({ baseUrl: 'http://localhost:11434' }))).toBe(
      true
    );
  });

  it('is true for keyless configurations (isLocal, proxy, models endpoint, CLI overrides)', () => {
    expect(isConfiguredApiDefinition(factoryDefault({ isLocal: true }))).toBe(true);
    expect(isConfiguredApiDefinition(factoryDefault({ proxyUrl: 'https://proxy.example' }))).toBe(
      true
    );
    expect(isConfiguredApiDefinition(factoryDefault({ proxyAuthToken: 'shh' }))).toBe(true);
    expect(
      isConfiguredApiDefinition(factoryDefault({ modelsEndpoint: 'https://models.example' }))
    ).toBe(true);
    expect(isConfiguredApiDefinition(factoryDefault({ modelsEndpointDisabled: true }))).toBe(true);
    expect(isConfiguredApiDefinition(factoryDefault({ binaryPath: '/usr/bin/claude' }))).toBe(true);
    expect(isConfiguredApiDefinition(factoryDefault({ extraArgs: '--strict-mcp-config' }))).toBe(
      true
    );
  });

  it('is true with extra model ids, custom icon, or any advanced setting', () => {
    expect(isConfiguredApiDefinition(factoryDefault({ extraModelIds: ['my-model'] }))).toBe(true);
    expect(isConfiguredApiDefinition(factoryDefault({ extraModelIds: [] }))).toBe(false);
    expect(isConfiguredApiDefinition(factoryDefault({ icon: '🤖' }))).toBe(true);
    expect(
      isConfiguredApiDefinition(factoryDefault({ advancedSettings: { pruneThinking: false } }))
    ).toBe(true);
    expect(isConfiguredApiDefinition(factoryDefault({ advancedSettings: {} }))).toBe(false);
  });
});

describe('usesHostCli', () => {
  it('is true only for the providers that spawn a CLI on the server', () => {
    expect(usesHostCli('claude-agent')).toBe(true);
    expect(usesHostCli('agy')).toBe(true);
    expect(usesHostCli('anthropic')).toBe(false);
    expect(usesHostCli('chatgpt-subscription')).toBe(false);
  });
});

describe('hasNonAgyHistory', () => {
  const userMsg = { role: 'user' as const, content: {} };
  const assistantMsg = (
    modelFamily?: APIType,
    opts?: { stopReason?: MessageStopReason; content?: string }
  ) => ({
    role: 'assistant' as const,
    content: { modelFamily, ...opts },
  });

  it('is false for empty, user-only, and agy-only transcripts', () => {
    expect(hasNonAgyHistory([])).toBe(false);
    expect(hasNonAgyHistory([userMsg])).toBe(false);
    expect(hasNonAgyHistory([userMsg, assistantMsg('agy')])).toBe(false);
  });

  it('ignores synthetic DUMMY hook turns and empty error bubbles', () => {
    expect(hasNonAgyHistory([assistantMsg('ds01-dummy-system')])).toBe(false);
    expect(
      hasNonAgyHistory([assistantMsg('anthropic', { stopReason: 'error', content: '' })])
    ).toBe(false);
  });

  it('is true when any substantive assistant turn came from another provider', () => {
    expect(hasNonAgyHistory([userMsg, assistantMsg('anthropic')])).toBe(true);
    expect(hasNonAgyHistory([userMsg, assistantMsg('agy'), userMsg, assistantMsg('chatgpt')])).toBe(
      true
    );
    expect(hasNonAgyHistory([userMsg, assistantMsg(undefined)])).toBe(true);
  });
});

describe('canUseAgy', () => {
  const userMsg = { role: 'user' as const, content: {} };
  const assistantMsg = (
    modelFamily?: APIType,
    opts?: { stopReason?: MessageStopReason; content?: string }
  ) => ({
    role: 'assistant' as const,
    content: { modelFamily, ...opts },
  });

  it('allows fresh chats and chats agy started (chat-only check)', () => {
    expect(canUseAgy({})).toBe(true);
    expect(canUseAgy({ agyUnavailable: false })).toBe(true);
    expect(canUseAgy({ agyForkFromSessionId: 'agy-parent' })).toBe(true);
  });

  it('refuses a chat marked agyUnavailable', () => {
    expect(canUseAgy({ agyUnavailable: true })).toBe(false);
    expect(canUseAgy({ agyUnavailable: true }, [userMsg, assistantMsg('agy')])).toBe(false);
  });

  it('allows a brand-new chat with zero messages or only user messages', () => {
    expect(canUseAgy({}, [])).toBe(true);
    expect(canUseAgy({}, [userMsg])).toBe(true);
    // An empty error bubble before a session opened does not lock out agy.
    expect(
      canUseAgy({}, [userMsg, assistantMsg('agy', { stopReason: 'error', content: '' })])
    ).toBe(true);
  });

  it('refuses starting agy on a chat that already has prior assistant turns', () => {
    expect(canUseAgy({}, [userMsg, assistantMsg('anthropic')])).toBe(false);
    expect(canUseAgy({}, [userMsg, assistantMsg(undefined)])).toBe(false);
    // Even an agy-tagged reply cannot be continued if no session or fork source exists.
    expect(canUseAgy({}, [userMsg, assistantMsg('agy')])).toBe(false);
  });

  it('allows continuing an agy session or lazy fork when only agy has replied', () => {
    expect(canUseAgy({ agySessionId: 'agy-1' }, [userMsg, assistantMsg('agy')])).toBe(true);
    expect(canUseAgy({ agyForkFromSessionId: 'agy-parent' }, [userMsg, assistantMsg('agy')])).toBe(
      true
    );
  });

  it('refuses switching back to agy after another provider replied', () => {
    const mixed = [userMsg, assistantMsg('agy'), userMsg, assistantMsg('anthropic')];
    expect(canUseAgy({ agySessionId: 'agy-1' }, mixed)).toBe(false);
    expect(canUseAgy({ agyForkFromSessionId: 'agy-parent' }, mixed)).toBe(false);
  });
});
