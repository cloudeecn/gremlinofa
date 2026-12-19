import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import SettingsPage from '../SettingsPage';
import type { APIDefinition, AgyUsageSummary } from '../../../shared/protocol/types';

const mockSaveAPIDefinition = vi.fn();
const mockDeleteAPIDefinition = vi.fn();
const mockRefreshModels = vi.fn();
const mockRefreshAPIDefinitions = vi.fn();
const mockShowAlert = vi.fn();
const mockShowDestructiveConfirm = vi.fn();
const mockGetAgyUsage = vi.fn<(apiDefId: string) => Promise<AgyUsageSummary>>();
let mockApiDefinitions: APIDefinition[] = [];

vi.mock('../../client', () => ({
  gremlinClient: {
    getAgyUsage: (apiDefId: string) => mockGetAgyUsage(apiDefId),
  },
}));

vi.mock('../../hooks/useApp', () => ({
  useApiDefinitions: () => mockApiDefinitions,
  useAppActions: () => ({
    saveAPIDefinition: mockSaveAPIDefinition,
    deleteAPIDefinition: mockDeleteAPIDefinition,
    refreshModels: mockRefreshModels,
    refreshAPIDefinitions: mockRefreshAPIDefinitions,
  }),
}));

vi.mock('../../hooks/useAlert', () => ({
  useAlert: () => ({
    showAlert: mockShowAlert,
    showDestructiveConfirm: mockShowDestructiveConfirm,
  }),
}));

vi.mock('../../hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}));

vi.mock('../settings/ChatgptSignInPanel', () => ({
  default: () => <div data-testid="chatgpt-sign-in-panel" />,
}));

const createdAt = new Date('2026-01-01T00:00:00Z');

const openRouterDef: APIDefinition = {
  id: 'api_openrouter',
  apiType: 'chatgpt',
  name: 'OpenRouter',
  baseUrl: 'https://openrouter.ai/api/v1',
  apiKey: 'sk-or',
  isDefault: true,
  advancedSettings: { pruneThinking: true },
  createdAt,
  updatedAt: createdAt,
};

const chatgptSubscriptionDef: APIDefinition = {
  id: 'api_chatgpt_sub',
  apiType: 'chatgpt-subscription',
  name: 'ChatGPT Plus',
  baseUrl: '',
  apiKey: '',
  createdAt,
  updatedAt: createdAt,
};

function renderSettings() {
  return render(
    <MemoryRouter initialEntries={['/settings']}>
      <Routes>
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/" element={<div>Home page</div>} />
      </Routes>
    </MemoryRouter>
  );
}

function buttonsByName(name: string | RegExp): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('button')).filter(btn => {
    const text = btn.textContent?.trim() ?? '';
    return typeof name === 'string' ? text === name : name.test(text);
  });
}

function buttonByName(name: string | RegExp): HTMLButtonElement {
  const matches = buttonsByName(name);
  if (matches.length !== 1) {
    throw new Error(`Expected 1 button matching ${String(name)}, found ${matches.length}`);
  }
  return matches[0];
}

function queryCheckbox(label: string): HTMLInputElement | null {
  for (const el of document.querySelectorAll<HTMLLabelElement>('label')) {
    if (!el.textContent?.includes(label)) continue;
    if (el.htmlFor) {
      const target = document.getElementById(el.htmlFor) as HTMLInputElement | null;
      if (target) return target;
    }
    const nested = el.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (nested) return nested;
  }
  return null;
}

function checkbox(label: string) {
  const found = queryCheckbox(label);
  if (!found) throw new Error(`No checkbox labeled "${label}"`);
  return found;
}

async function clickAsync(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element);
  });
}

describe('SettingsPage header', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('links home from the upper right', () => {
    mockApiDefinitions = [];
    renderSettings();

    fireEvent.click(document.querySelector<HTMLElement>('[aria-label="Home"]')!);
    expect(screen.getByText('Home page')).toBeInTheDocument();
  });
});

describe('SettingsPage add form', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // No rows, so the add form's buttons are the only "Advanced" / "Add" on the page.
    mockApiDefinitions = [];
    mockSaveAPIDefinition.mockResolvedValue(undefined);
    mockRefreshModels.mockResolvedValue(undefined);
  });

  function openAddAdvanced(typeName?: string) {
    fireEvent.click(buttonByName('+ Add API Definition'));
    if (typeName) fireEvent.click(buttonByName(new RegExp(typeName)));
    fireEvent.click(buttonByName('Advanced'));
  }

  it('offers "Subscription service" and "Enforce genuine Anthropic" under Advanced', () => {
    renderSettings();

    openAddAdvanced();

    expect(screen.getByText('Advanced Settings')).toBeInTheDocument();
    expect(checkbox('Subscription service')).not.toBeChecked();
    expect(checkbox('Enforce genuine Anthropic')).not.toBeChecked();
  });

  it('hides the knobs that do not apply to chatgpt-subscription, like the edit form', () => {
    renderSettings();

    openAddAdvanced('ChatGPT \\(subscription\\)');

    expect(checkbox('Subscription service')).toBeInTheDocument();
    expect(queryCheckbox('Enforce genuine Anthropic')).not.toBeInTheDocument();
    expect(queryCheckbox('Supports flex / batch tier')).not.toBeInTheDocument();
    expect(screen.queryByText('Reasoning dialect')).not.toBeInTheDocument();
  });

  it('hides the knobs that do not apply to agy and updates the agy form copy', () => {
    renderSettings();

    fireEvent.click(buttonByName('+ Add API Definition'));
    fireEvent.click(buttonByName(/Antigravity CLI \(agy\)/));

    expect(screen.getByText(/Edits, rollbacks, and cloning/)).toBeInTheDocument();
    expect(screen.getByText(/Supports quoted arguments/)).toBeInTheDocument();

    fireEvent.click(buttonByName('Advanced'));

    expect(checkbox('Subscription service')).toBeInTheDocument();
    expect(checkbox('Mandate chain-of-thought')).toBeInTheDocument();
    expect(queryCheckbox('Prune previous thinking blocks')).not.toBeInTheDocument();
    expect(queryCheckbox('Prune empty text blocks')).not.toBeInTheDocument();
    expect(queryCheckbox('Enforce genuine Anthropic')).not.toBeInTheDocument();
    expect(queryCheckbox('Supports flex / batch tier')).not.toBeInTheDocument();
    expect(screen.queryByText('Reasoning dialect')).not.toBeInTheDocument();
  });

  it('saves the advanced flags set before going back', async () => {
    renderSettings();

    openAddAdvanced('Anthropic');
    fireEvent.click(checkbox('Subscription service'));
    fireEvent.click(checkbox('Enforce genuine Anthropic'));
    fireEvent.click(buttonByName('← Back'));

    fireEvent.change(screen.getByPlaceholderText('e.g., xAI, OpenRouter, My OpenAI'), {
      target: { value: 'Proxy' },
    });
    fireEvent.change(screen.getByPlaceholderText('Enter your API key'), {
      target: { value: 'sk-ant' },
    });
    await clickAsync(buttonByName('Add'));

    expect(mockSaveAPIDefinition).toHaveBeenCalledTimes(1);
    const saved = mockSaveAPIDefinition.mock.calls[0][0] as APIDefinition;
    expect(saved).toMatchObject({
      apiType: 'anthropic',
      name: 'Proxy',
      apiKey: 'sk-ant',
      isDefault: false,
      advancedSettings: { isSubscription: true, enforceGenuineAnthropic: true },
    });
    expect(mockRefreshModels).toHaveBeenCalledWith(saved.id, true);
    // The form closes once the save lands.
    expect(buttonByName('+ Add API Definition')).toBeInTheDocument();
  });

  it('does not save a flag ticked under one type after switching to a type that hides it', async () => {
    renderSettings();

    // Default type is the Responses API, which shows the flex tier.
    openAddAdvanced();
    fireEvent.click(checkbox('Supports flex / batch tier'));
    fireEvent.click(checkbox('Mandate chain-of-thought'));
    fireEvent.click(buttonByName('← Back'));

    fireEvent.click(buttonByName(/ChatGPT \(subscription\)/));
    fireEvent.change(screen.getByPlaceholderText('e.g., xAI, OpenRouter, My OpenAI'), {
      target: { value: 'ChatGPT' },
    });
    await clickAsync(buttonByName('Add'));

    const saved = mockSaveAPIDefinition.mock.calls[0][0] as APIDefinition;
    expect(saved.apiType).toBe('chatgpt-subscription');
    expect(saved.advancedSettings).toEqual({ mandateCoT: true });
  });

  it('requires a name', async () => {
    renderSettings();

    fireEvent.click(buttonByName('+ Add API Definition'));
    await clickAsync(buttonByName('Add'));

    expect(mockShowAlert).toHaveBeenCalledWith('Error', 'Name is required');
    expect(mockSaveAPIDefinition).not.toHaveBeenCalled();
  });

  it('requires an API key unless the provider is local', async () => {
    renderSettings();

    fireEvent.click(buttonByName('+ Add API Definition'));
    fireEvent.change(screen.getByPlaceholderText('e.g., xAI, OpenRouter, My OpenAI'), {
      target: { value: 'Ollama' },
    });
    await clickAsync(buttonByName('Add'));
    expect(mockShowAlert).toHaveBeenCalledWith(
      'Error',
      'API Key is required for this provider (or mark as Local)'
    );

    fireEvent.click(checkbox('🏠 Local provider (API key optional)'));
    await clickAsync(buttonByName('Add'));
    expect(mockSaveAPIDefinition).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Ollama', isLocal: true, apiKey: '' })
    );
  });
});

describe('SettingsPage edit forms', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApiDefinitions = [openRouterDef, chatgptSubscriptionDef];
    mockSaveAPIDefinition.mockResolvedValue(undefined);
    mockRefreshModels.mockResolvedValue(undefined);
  });

  it('loads the definition into the edit form and saves it under the same id', async () => {
    renderSettings();

    fireEvent.click(buttonsByName('Edit')[0]);
    const name = screen.getByPlaceholderText(
      'e.g., xAI, OpenRouter, My OpenAI'
    ) as HTMLInputElement;
    expect(name.value).toBe('OpenRouter');
    expect(buttonsByName('+ Add API Definition')).toHaveLength(0);

    fireEvent.change(name, { target: { value: 'OpenRouter 2' } });
    await clickAsync(buttonByName('Save'));

    const saved = mockSaveAPIDefinition.mock.calls[0][0] as APIDefinition;
    expect(saved).toMatchObject({
      id: 'api_openrouter',
      name: 'OpenRouter 2',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or',
      isDefault: true,
      createdAt,
      advancedSettings: { pruneThinking: true },
    });
    expect(mockRefreshModels).toHaveBeenCalledWith('api_openrouter', true);
  });

  it('Cancel discards edits', () => {
    renderSettings();

    fireEvent.click(buttonsByName('Edit')[0]);
    const name = screen.getByPlaceholderText('e.g., xAI, OpenRouter, My OpenAI');
    fireEvent.change(name, { target: { value: 'OpenRouter typo' } });
    fireEvent.click(buttonByName('Cancel'));
    fireEvent.click(buttonsByName('Edit')[0]);

    expect(
      (screen.getByPlaceholderText('e.g., xAI, OpenRouter, My OpenAI') as HTMLInputElement).value
    ).toBe('OpenRouter');
    expect(mockSaveAPIDefinition).not.toHaveBeenCalled();
  });

  it('Advanced saves only the advanced settings', async () => {
    renderSettings();

    fireEvent.click(buttonsByName('Advanced')[0]);
    expect(checkbox('Prune previous thinking blocks')).toBeChecked();
    fireEvent.click(checkbox('Prune previous thinking blocks'));
    fireEvent.click(checkbox('Mandate chain-of-thought'));
    await clickAsync(buttonByName('Save'));

    expect(mockSaveAPIDefinition).toHaveBeenCalledWith({
      ...openRouterDef,
      advancedSettings: { mandateCoT: true },
      updatedAt: expect.any(Date),
    });
    expect(mockRefreshModels).not.toHaveBeenCalled();
  });

  it('shows the same chatgpt-subscription advanced fields as the add form', () => {
    renderSettings();

    fireEvent.click(buttonsByName('Advanced')[1]);

    expect(checkbox('Subscription service')).toBeInTheDocument();
    expect(queryCheckbox('Enforce genuine Anthropic')).not.toBeInTheDocument();
  });

  it('keeps the edit form open with the edits when the save fails', async () => {
    mockSaveAPIDefinition.mockRejectedValueOnce(new Error('storage offline'));
    renderSettings();

    fireEvent.click(buttonsByName('Edit')[0]);
    const name = screen.getByPlaceholderText('e.g., xAI, OpenRouter, My OpenAI');
    fireEvent.change(name, { target: { value: 'OpenRouter 2' } });
    await clickAsync(buttonByName('Save'));

    expect(mockShowAlert).toHaveBeenCalledWith('Not saved', 'storage offline');
    expect(screen.getByPlaceholderText('e.g., xAI, OpenRouter, My OpenAI')).toHaveValue(
      'OpenRouter 2'
    );
  });

  it('alerts when a delete fails', async () => {
    mockShowDestructiveConfirm.mockResolvedValueOnce(true);
    mockDeleteAPIDefinition.mockRejectedValueOnce(new Error('LOOPS_RUNNING'));
    renderSettings();

    await clickAsync(buttonsByName('Delete')[0]);

    expect(mockDeleteAPIDefinition).toHaveBeenCalledWith('api_openrouter');
    expect(mockShowAlert).toHaveBeenCalledWith('Not deleted', 'LOOPS_RUNNING');
  });

  it('shows the sign-in panel instead of an API key for chatgpt-subscription', () => {
    renderSettings();

    fireEvent.click(buttonsByName('Edit')[1]);

    expect(screen.getByTestId('chatgpt-sign-in-panel')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Enter your API key')).not.toBeInTheDocument();
  });
});

describe('SettingsPage pricing notices and agy quota', () => {
  const agyDef: APIDefinition = {
    id: 'api_agy',
    apiType: 'agy',
    name: 'Antigravity',
    baseUrl: '',
    apiKey: '',
    createdAt,
    updatedAt: createdAt,
  };

  const claudeAgentDef: APIDefinition = {
    id: 'api_claude_agent',
    apiType: 'claude-agent',
    name: 'Claude Agent',
    baseUrl: '',
    apiKey: '',
    advancedSettings: { isSubscription: true },
    createdAt,
    updatedAt: createdAt,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAgyUsage.mockReset();
  });

  it('shows API-list vs $0 notices on agy and claude-agent cards', () => {
    mockApiDefinitions = [openRouterDef, agyDef, claudeAgentDef];
    renderSettings();

    expect(
      screen.getByText(
        /Usage uses your Antigravity account quota, but costs are shown at API-list prices/
      )
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Usage bills your Claude subscription and is tracked as \$0/)
    ).toBeInTheDocument();
    // Only the agy card shows Check Quota, and nothing is fetched on mount.
    expect(buttonsByName('Check Quota')).toHaveLength(1);
    expect(mockGetAgyUsage).not.toHaveBeenCalled();
  });

  it('fetches and displays agy quota groups on click, omitting epoch-zero reset times', async () => {
    mockApiDefinitions = [agyDef];
    mockGetAgyUsage.mockResolvedValueOnce({
      fetchedAt: Date.parse('2026-12-04T15:30:00Z'),
      groups: [
        {
          name: 'Gemini Models',
          description: 'Gemini 3 Pro / Flash',
          buckets: [
            {
              id: 'gem-5h',
              name: '5h',
              window: '5h',
              remainingFraction: 0.85,
              resetTime: '2026-12-04T20:00:00Z',
            },
            {
              id: 'gem-weekly',
              name: 'Weekly',
              window: 'weekly',
              remainingFraction: 1,
              resetTime: '1970-01-01T00:00:00Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Claude / GPT',
          buckets: [
            {
              id: 'cg-5h',
              name: '5h',
              window: '5h',
              remainingFraction: 0.2,
              resetTime: '2026-12-04T19:00:00Z',
            },
          ],
        },
      ],
    });
    renderSettings();

    await clickAsync(buttonByName('Check Quota'));

    expect(mockGetAgyUsage).toHaveBeenCalledWith('api_agy');
    expect(screen.getByText('Gemini Models')).toBeInTheDocument();
    expect(screen.getByText('Claude and GPT models')).toBeInTheDocument();
    expect(screen.getByText('85%')).toBeInTheDocument();
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.getByText('20%')).toBeInTheDocument();
    expect(screen.getAllByText(/^Resets /)).toHaveLength(2);
    expect(screen.queryByText(/1970|1969/)).not.toBeInTheDocument();
    expect(buttonByName('Refresh Quota')).toBeInTheDocument();
  });

  it('shows an inline error when getAgyUsage fails', async () => {
    mockApiDefinitions = [agyDef];
    mockGetAgyUsage.mockRejectedValueOnce(
      new Error('agy requires server mode and cannot run in the browser worker')
    );
    renderSettings();

    await clickAsync(buttonByName('Check Quota'));

    expect(document.querySelector('[role="alert"]')).toHaveTextContent(/requires server mode/);
    expect(buttonByName('Check Quota')).toBeInTheDocument();
  });

  it('renders Mid-Loop User Message dropdown in Advanced settings with provider-specific options', async () => {
    mockApiDefinitions = [claudeAgentDef];
    mockSaveAPIDefinition.mockResolvedValueOnce(undefined);
    renderSettings();

    fireEvent.click(buttonByName('Advanced'));

    const select = screen.getByLabelText('Mid-Loop User Message') as HTMLSelectElement;
    const optionValues = Array.from(select.options).map(o => o.value);
    const optionLabels = Array.from(select.options).map(o => o.textContent);
    expect(optionValues).toEqual(['default', 'stream-input', 'not-supported']);
    expect(optionLabels).toEqual([
      'Default',
      'Native stream input (between tools)',
      'Not supported (send after loop)',
    ]);

    fireEvent.change(select, { target: { value: 'stream-input' } });
    expect(screen.getByText(/priority: next/)).toBeInTheDocument();

    await clickAsync(buttonByName('Save'));
    expect(mockSaveAPIDefinition).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'api_claude_agent',
        advancedSettings: expect.objectContaining({
          midLoopUserMessageMode: 'stream-input',
        }),
      })
    );
  });
});
