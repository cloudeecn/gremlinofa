import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { APIDefinition, Model } from '../../../../shared/protocol/types';

const now = new Date('2026-01-01T00:00:00Z');

const apiDefinitions: APIDefinition[] = [
  {
    id: 'api_a',
    name: 'Provider A',
    apiType: 'chatgpt',
    apiKey: 'sk-a',
    baseUrl: '',
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'api_b',
    name: 'Provider B',
    apiType: 'anthropic',
    apiKey: 'sk-b',
    baseUrl: '',
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'api_agy',
    name: 'Antigravity',
    apiType: 'agy',
    apiKey: '',
    baseUrl: '',
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'api_local',
    name: 'Local Ollama',
    apiType: 'chatgpt',
    apiKey: '',
    baseUrl: 'http://localhost:11434/v1',
    isLocal: true,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'api_unset',
    name: 'Unconfigured Key',
    apiType: 'chatgpt',
    apiKey: '',
    baseUrl: '',
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'api_sub_signed',
    name: 'ChatGPT Plus',
    apiType: 'chatgpt-subscription',
    apiKey: '',
    baseUrl: '',
    oauth: {
      accessToken: 'tok',
      refreshToken: 'ref',
      expiresAt: Date.now() + 60_000,
      accountId: 'acc_1',
    },
    advancedSettings: { isSubscription: true },
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'api_sub_out',
    name: 'ChatGPT Signed Out',
    apiType: 'chatgpt-subscription',
    apiKey: '',
    baseUrl: '',
    createdAt: now,
    updatedAt: now,
  },
];

const models = new Map<string, Model[]>([
  [
    'api_a',
    [
      {
        id: 'model_a',
        name: 'Model A',
        apiType: 'chatgpt',
        inputPrice: 3,
        outputPrice: 15,
        cacheReadPrice: 0.3,
        cacheWritePrice: 3.75,
        contextWindow: 128_000,
        region: ['us', 'eu'],
        matchedMode: 'unreliable',
      } as Model,
    ],
  ],
  ['api_b', [{ id: 'model_b', name: 'Model B', apiType: 'anthropic' } as Model]],
  ['api_agy', [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro', apiType: 'agy' } as Model]],
  [
    'api_sub_signed',
    [
      {
        id: 'gpt-sub',
        name: 'GPT Sub',
        apiType: 'chatgpt-subscription',
        matchedMode: 'unreliable',
      } as Model,
    ],
  ],
]);

vi.mock('../../../hooks/useApp', () => ({
  useApiDefinitions: () => apiDefinitions,
  useModels: () => models,
}));

import ModelSelector from '../ModelSelector';

function renderSelector(showResetOption: boolean, overrides: Record<string, unknown> = {}) {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(
    <ModelSelector
      isOpen
      onClose={onClose}
      currentApiDefinitionId="api_a"
      currentModelId="model_a"
      onSelect={onSelect}
      title="Select Model"
      showResetOption={showResetOption}
      {...overrides}
    />
  );
  return { onSelect, onClose };
}

function buttonByName(name: string | RegExp): HTMLButtonElement {
  const matches = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).filter(btn => {
    const text = btn.textContent?.trim() ?? '';
    return typeof name === 'string' ? text === name : name.test(text);
  });
  if (matches.length !== 1) {
    throw new Error(`Expected 1 button matching ${String(name)}, found ${matches.length}`);
  }
  return matches[0];
}

describe('ModelSelector', () => {
  it.each([true, false])(
    'disables Apply after a provider change until a model is picked (reset option: %s)',
    showResetOption => {
      const { onSelect } = renderSelector(showResetOption);
      const apply = buttonByName('Apply');
      expect(apply).toBeEnabled();

      fireEvent.click(buttonByName(/Provider A/));
      fireEvent.click(buttonByName(/Provider B/));
      expect(apply).toBeDisabled();
      fireEvent.click(apply);
      expect(onSelect).not.toHaveBeenCalled();

      fireEvent.click(buttonByName(/Model B/));
      expect(apply).toBeEnabled();
      fireEvent.click(apply);
      expect(onSelect).toHaveBeenCalledWith('api_b', 'model_b');
    }
  );

  it('still lets Remove fall back to the parent model', () => {
    const { onSelect } = renderSelector(true);
    fireEvent.click(buttonByName(/Provider A/));
    fireEvent.click(buttonByName(/Provider B/));

    fireEvent.click(buttonByName('Remove'));

    expect(onSelect).toHaveBeenCalledWith(null, null);
  });

  it('hides excluded providers and does not leak their models when inherited as parent default', () => {
    render(
      <ModelSelector
        isOpen
        onClose={vi.fn()}
        currentApiDefinitionId={null}
        currentModelId={null}
        parentApiDefinitionId="api_agy"
        parentModelId="gemini-3-pro"
        onSelect={vi.fn()}
        title="Configure Chat"
        showResetOption
        excludedApiTypes={['agy']}
      />
    );

    expect(screen.getByText('Select an API provider...')).toBeInTheDocument();
    expect(screen.queryByText('Gemini 3 Pro')).not.toBeInTheDocument();

    fireEvent.click(buttonByName(/Select an API provider/));
    expect(screen.queryByText('Antigravity')).not.toBeInTheDocument();
    expect(screen.getByText('Provider A')).toBeInTheDocument();
  });

  it('displays status badges for every provider kind and closes the dropdown on outside mousedown', () => {
    renderSelector(false);
    fireEvent.click(buttonByName(/Provider A/));

    expect(screen.getAllByText('Configured').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Host CLI')).toBeInTheDocument();
    expect(screen.getByText('Local')).toBeInTheDocument();
    expect(screen.getByText('Not Set')).toBeInTheDocument();
    expect(screen.getByText('Signed in')).toBeInTheDocument();
    expect(screen.getByText('Not signed in')).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByText('Not signed in')).not.toBeInTheDocument();
  });

  it('renders pricing segments, context window, region chips, unreliable warning, and subscription badge', () => {
    renderSelector(false);

    expect(screen.getByText('ctx: 128k')).toBeInTheDocument();
    expect(screen.getByText('US, EU')).toBeInTheDocument();
    expect(screen.getByText('💰 In: $3/Out: $15/CacheR: $0.3/CacheW: $3.75')).toBeInTheDocument();
    expect(
      screen.getByText(/Cost calculation may be inaccurate for this model/)
    ).toBeInTheDocument();

    // Subscription provider hides pricing and suppresses unreliable-pricing warning
    fireEvent.click(buttonByName(/Provider A/));
    fireEvent.click(buttonByName(/ChatGPT Plus/));
    expect(screen.getByText('📋 Subscription')).toBeInTheDocument();
    expect(
      screen.queryByText(/Cost calculation may be inaccurate for this model/)
    ).not.toBeInTheDocument();
  });

  it('distinguishes missing API key warning from keyless empty model list and closes on Cancel', () => {
    const { onSelect, onClose } = renderSelector(false);

    // Unconfigured provider with no key -> API key warning
    fireEvent.click(buttonByName(/Provider A/));
    fireEvent.click(buttonByName(/Unconfigured Key/));
    expect(
      screen.getByText(/Please configure an API key for this API provider/)
    ).toBeInTheDocument();

    // Local provider with no models -> plain empty-list message
    fireEvent.click(buttonByName(/Unconfigured Key/));
    fireEvent.click(buttonByName(/Local Ollama/));
    expect(screen.getByText('No models available for this API provider.')).toBeInTheDocument();

    fireEvent.click(buttonByName('Cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
