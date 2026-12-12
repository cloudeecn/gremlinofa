import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ProjectSettingsView from '../ProjectSettingsView';
import type { Project, APIDefinition } from '../../../../shared/protocol/types';

// Mock modules
const mockNavigate = vi.fn();
const mockShowDestructiveConfirm = vi.fn();
const mockShowAlert = vi.fn();
const mockUpdateProject = vi.fn(async (_updates: unknown) => true);
const mockDeleteProject = vi.fn();
const mockUseProjectArgs = vi.fn();

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

vi.mock('../../../hooks/useApp', () => ({
  useApiDefinitions: () =>
    [
      {
        id: 'api-1',
        name: 'Anthropic',
        apiType: 'anthropic',
        apiKey: 'test-key',
      },
    ] as APIDefinition[],
  useModels: () => new Map(),
}));

vi.mock('../../../hooks/useAlert', () => ({
  useAlert: () => ({
    showAlert: mockShowAlert,
    showDestructiveConfirm: mockShowDestructiveConfirm,
  }),
}));

// vi.mock factories are hoisted above imports, so the group lives in vi.hoisted.
const { FILESYSTEM_GROUP } = vi.hoisted(() => ({
  FILESYSTEM_GROUP: {
    id: 'filesystem',
    displayName: 'Filesystem',
    displaySubtitle: "Read, write and search the project's files",
    primaryTool: 'filesystem',
  },
}));

// Mock gremlinClient.listTools — ProjectSettingsView now reads the tool
// inventory through the protocol instead of importing the in-process
// registry directly.
vi.mock('../../../client', () => ({
  gremlinClient: {
    listTools: vi.fn().mockResolvedValue([
      {
        name: 'memory',
        displayName: 'Memory',
        displaySubtitle:
          'Use a virtual FS to remember across conversations (Optimized for Anthropic)',
        optionDefinitions: [
          {
            id: 'useSystemPrompt',
            label: '(Anthropic) Use System Prompt Mode',
            subtitle:
              'Inject memory listing into system prompt instead of native tool. (Cannot disable for other providers.)',
            default: false,
          },
        ],
      },
      {
        name: 'javascript',
        displayName: 'JavaScript Execution',
        displaySubtitle: 'Run JavaScript: QuickJS anywhere, V8 engines in server mode',
        optionDefinitions: [
          {
            id: 'loadLib',
            label: 'Load /lib Scripts',
            subtitle: 'Auto-load .js files from /lib when JS session starts',
            default: true,
          },
        ],
      },
      {
        name: 'filesystem',
        displayName: 'Read & write',
        displaySubtitle: 'Read/write VFS files (/memories readonly)',
        group: FILESYSTEM_GROUP,
        optionDefinitions: [
          { type: 'boolean', id: 'memoriesWritable', label: 'Writable /memories', default: false },
        ],
      },
      {
        name: 'grep',
        displayName: 'Search (grep)',
        group: FILESYSTEM_GROUP,
        optionDefinitions: [
          { type: 'boolean', id: 'respectGitignore', label: 'Respect .gitignore', default: true },
        ],
      },
      {
        name: 'minion',
        displayName: 'Minion',
        displaySubtitle: 'Delegate tasks',
        optionDefinitions: [
          {
            type: 'text',
            id: 'remoteEndpoint',
            label: 'Remote Minion Endpoint',
            default: '',
          },
          {
            type: 'text',
            id: 'remotePassword',
            label: 'Remote Minion Password',
            default: '',
            secret: true,
          },
        ],
      },
      {
        name: 'dummy',
        displayName: 'DUMMY Hooks',
        displaySubtitle: 'Mock-message hooks',
        optionDefinitions: [
          {
            type: 'number',
            id: 'hookContextDepth',
            label: 'Hook Context Depth',
            default: 0,
            min: 0,
            max: 50,
          },
        ],
      },
    ]),
  },
}));

const mockProject: Project = {
  id: 'project-1',
  name: 'Test Project',
  icon: '🧪',
  apiDefinitionId: 'api-1',
  modelId: 'claude-3-opus',
  systemPrompt: '',
  preFillResponse: '',
  enableReasoning: false,
  reasoningBudgetTokens: 2048,
  webSearchEnabled: false,
  sendMessageMetadata: false,
  metadataTimestampMode: 'disabled',
  metadataIncludeContextWindow: false,
  metadataIncludeCost: false,
  // New tool format
  enabledTools: [],
  temperature: null,
  maxOutputTokens: 2048,
  createdAt: new Date(),
  lastUsedAt: new Date(),
};

// Set to hand the view a different project instance on the next render.
let mockLoadedProject: Project | null = null;

vi.mock('../../../hooks/useProject', () => ({
  useProject: (args: unknown) => {
    mockUseProjectArgs(args);
    return {
      project: mockLoadedProject ?? mockProject,
      updateProject: mockUpdateProject,
      deleteProject: mockDeleteProject,
    };
  },
}));

vi.mock('../../../hooks/useDraftPersistence', () => ({
  useDraftPersistence: vi.fn(),
  clearDraft: vi.fn(),
}));

vi.mock('../../../../shared/services/api/apiService', () => ({
  apiService: {
    isReasoningModel: () => false,
  },
}));

vi.mock('../ModelSelector', () => ({
  default: () => <div data-testid="model-selector">Model Selector</div>,
}));

function fieldByLabel(label: string): HTMLInputElement {
  for (const el of document.querySelectorAll<HTMLLabelElement>('label')) {
    if (el.textContent?.trim() !== label) continue;
    if (el.htmlFor) {
      const target = document.getElementById(el.htmlFor) as HTMLInputElement | null;
      if (target) return target;
    }
    const nested = el.querySelector<HTMLInputElement>('input, textarea, select');
    if (nested) return nested;
  }
  const byAria = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
  if (byAria) return byAria;
  throw new Error(`No control labeled "${label}"`);
}

async function renderWithRouter(memoryEnabled = false) {
  // Use new enabledTools format
  mockProject.enabledTools = memoryEnabled ? ['memory'] : [];

  const view = render(
    <MemoryRouter>
      <ProjectSettingsView projectId="project-1" />
    </MemoryRouter>
  );
  await act(async () => {});
  return view;
}

describe('ProjectSettingsView Memory Section', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Use new enabledTools format
    mockProject.enabledTools = [];
  });

  describe('Memory Toggle', () => {
    it('renders memory toggle unchecked with description and toggles when clicked', async () => {
      await renderWithRouter();

      // Tools render after the async listTools() promise resolves.
      const checkbox = fieldByLabel('Memory');
      expect(checkbox).toBeInTheDocument();
      expect(checkbox).not.toBeChecked();
      expect(
        screen.getByText(
          'Use a virtual FS to remember across conversations (Optimized for Anthropic)'
        )
      ).toBeInTheDocument();

      fireEvent.click(checkbox);
      expect(checkbox).toBeChecked();
    });

    it('shows memory toggle as checked when memoryEnabled is true', async () => {
      await renderWithRouter(true);

      const checkbox = fieldByLabel('Memory');
      expect(checkbox).toBeChecked();
    });
  });
});

describe('ProjectSettingsView project loading', () => {
  it('loads the project without its chat list', async () => {
    await renderWithRouter();
    expect(mockUseProjectArgs).toHaveBeenCalledWith({ projectId: 'project-1', withChats: false });
  });
});

describe('ProjectSettingsView delete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockShowDestructiveConfirm.mockResolvedValue(true);
  });

  async function clickDelete() {
    fireEvent.click(screen.getByText('Danger Zone'));
    await act(async () => {
      fireEvent.click(screen.getByText(/Delete Project/).closest('button')!);
    });
  }

  it('navigates home only after the delete finishes', async () => {
    let finishDelete: () => void = () => {};
    mockDeleteProject.mockReturnValue(
      new Promise<void>(resolve => {
        finishDelete = resolve;
      })
    );
    await renderWithRouter();

    await clickDelete();
    expect(mockDeleteProject).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();

    await act(async () => {
      finishDelete();
    });
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('stays on the page and reports a failed delete', async () => {
    mockDeleteProject.mockRejectedValue(new Error('backend gone'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await renderWithRouter();

    await clickDelete();

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockShowAlert).toHaveBeenCalledWith('Error', 'Failed to delete project');
    consoleError.mockRestore();
  });

  it('does nothing when the confirm is declined', async () => {
    mockShowDestructiveConfirm.mockResolvedValue(false);
    await renderWithRouter();

    await clickDelete();

    expect(mockDeleteProject).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});

describe('ProjectSettingsView tool number options', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProject.enabledTools = ['dummy'];
    mockProject.toolOptions = { dummy: { hookContextDepth: 5 } };
  });

  afterEach(() => {
    mockProject.enabledTools = [];
    mockProject.toolOptions = undefined;
  });

  async function renderSettings() {
    const view = render(
      <MemoryRouter>
        <ProjectSettingsView projectId="project-1" />
      </MemoryRouter>
    );
    await act(async () => {});
    return view;
  }

  it('clamps a value above max on blur and saves the clamped value', async () => {
    await renderSettings();
    const input = fieldByLabel('Hook Context Depth');

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.change(input, { target: { value: '99' } });
    fireEvent.blur(input);
    expect(input.value).toBe('50');

    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });
    expect(mockUpdateProject).toHaveBeenCalledWith(
      expect.objectContaining({ toolOptions: { dummy: { hookContextDepth: 50 } } })
    );
  });

  it('backspace then type replaces the value', async () => {
    await renderSettings();
    const input = fieldByLabel('Hook Context Depth');

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.change(input, { target: { value: '8' } });
    expect(input.value).toBe('8');
  });
});

describe('ProjectSettingsView Filesystem umbrella', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    mockProject.enabledTools = [];
    mockProject.toolOptions = undefined;
  });

  async function renderWithTools(enabledTools: string[]) {
    mockProject.enabledTools = enabledTools;
    render(
      <MemoryRouter>
        <ProjectSettingsView projectId="project-1" />
      </MemoryRouter>
    );
    await act(async () => {});
  }

  const umbrella = () => fieldByLabel('Filesystem');
  const grepToggle = () => document.getElementById('tool-grep') as HTMLInputElement | null;

  async function savedPatch() {
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });
    return mockUpdateProject.mock.calls[0][0] as {
      enabledTools?: string[];
      toolOptions?: Record<string, Record<string, unknown>>;
    };
  }

  it('turns on both tools with their option defaults when ticked', async () => {
    await renderWithTools([]);
    expect(umbrella()).not.toBeChecked();
    expect(grepToggle()).toBeNull();

    fireEvent.click(umbrella());

    expect(umbrella()).toBeChecked();
    expect(grepToggle()).toBeChecked();
    const patch = await savedPatch();
    expect(patch.enabledTools).toEqual(['filesystem', 'grep']);
    expect(patch.toolOptions).toEqual({
      filesystem: { memoriesWritable: false },
      grep: { respectGitignore: true },
    });
  });

  it('turns off every member when unticked', async () => {
    await renderWithTools(['memory', 'filesystem', 'grep']);
    expect(umbrella()).toBeChecked();

    fireEvent.click(umbrella());

    expect(umbrella()).not.toBeChecked();
    expect(grepToggle()).toBeNull();
    expect((await savedPatch()).enabledTools).toEqual(['memory']);
  });

  it('shows an existing filesystem-only project ticked, with grep off', async () => {
    await renderWithTools(['filesystem']);

    expect(umbrella()).toBeChecked();
    expect(grepToggle()).not.toBeChecked();
    // The primary member has no checkbox of its own but keeps its options.
    expect(screen.getByText('Read & write')).toBeInTheDocument();
    expect(document.getElementById('tool-filesystem')).toBeNull();
    expect(fieldByLabel('Writable /memories')).not.toBeChecked();

    fireEvent.click(grepToggle()!);
    expect((await savedPatch()).enabledTools).toEqual(['filesystem', 'grep']);
  });

  it('keeps an imported grep-only state visible, and ticking adds filesystem', async () => {
    await renderWithTools(['grep']);

    expect(umbrella()).not.toBeChecked();
    expect(grepToggle()).toBeChecked();

    fireEvent.click(umbrella());
    expect((await savedPatch()).enabledTools).toEqual(['grep', 'filesystem']);
  });
});

describe('ProjectSettingsView tool text options', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProject.enabledTools = ['minion'];
    mockProject.toolOptions = {
      minion: { remoteEndpoint: 'https://grass.example.test', remotePassword: 'hunter2' },
    };
  });

  afterEach(() => {
    mockProject.enabledTools = [];
    mockProject.toolOptions = undefined;
  });

  async function renderSettings() {
    const view = render(
      <MemoryRouter>
        <ProjectSettingsView projectId="project-1" />
      </MemoryRouter>
    );
    await act(async () => {});
    return view;
  }

  it('masks a secret option behind a reveal toggle and leaves plain text options visible', async () => {
    await renderSettings();

    const password = fieldByLabel('Remote Minion Password');
    const endpoint = fieldByLabel('Remote Minion Endpoint');
    expect(password.type).toBe('password');
    expect(password.value).toBe('hunter2');
    expect(endpoint.type).toBe('text');

    fireEvent.click(
      document.querySelector<HTMLElement>('[aria-label="Show Remote Minion Password"]')!
    );
    expect(password.type).toBe('text');
  });

  it('saves an edited secret option', async () => {
    await renderSettings();

    const password = fieldByLabel('Remote Minion Password');
    fireEvent.change(password, { target: { value: 'swordfish' } });
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });

    expect(mockUpdateProject).toHaveBeenCalledWith(
      expect.objectContaining({
        toolOptions: {
          minion: { remoteEndpoint: 'https://grass.example.test', remotePassword: 'swordfish' },
        },
      })
    );
  });
});

describe('ProjectSettingsView form', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    mockLoadedProject = null;
  });

  it('saves only the fields it edits, then returns to the project', async () => {
    await renderWithRouter();

    fireEvent.click(fieldByLabel('Web Search'));
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });

    const patch = mockUpdateProject.mock.calls[0][0];
    expect(patch).toMatchObject({
      webSearchEnabled: true,
      apiDefinitionId: 'api-1',
      modelId: 'claude-3-opus',
      maxOutputTokens: 2048,
      reasoningBudgetTokens: 2048,
      temperature: null,
    });
    // Identity fields aren't the form's to write, so a rename elsewhere survives the save.
    expect(patch).not.toHaveProperty('id');
    expect(patch).not.toHaveProperty('name');
    expect(patch).not.toHaveProperty('createdAt');
    expect(patch).toHaveProperty('remoteVfsEncrypt', undefined);
    expect(mockNavigate).toHaveBeenCalledWith('/project/project-1');
  });

  it('stays on the page with the edits when the save fails', async () => {
    mockUpdateProject.mockResolvedValueOnce(false);
    await renderWithRouter();

    fireEvent.click(fieldByLabel('Web Search'));
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });

    expect(mockUpdateProject).toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(fieldByLabel('Web Search')).toBeChecked();
  });

  it('reloads the form when a new project instance arrives', async () => {
    const { rerender } = await renderWithRouter();
    expect(fieldByLabel('Web Search')).not.toBeChecked();

    mockLoadedProject = { ...mockProject, webSearchEnabled: true };
    rerender(
      <MemoryRouter>
        <ProjectSettingsView projectId="project-1" />
      </MemoryRouter>
    );

    expect(fieldByLabel('Web Search')).toBeChecked();
  });

  it('places Temperature, GPT Explicit Cache Breakpoints, and GPT Cache TTL inside Advanced', async () => {
    await renderWithRouter();

    // Collapsed by default: Temperature and GPT cache controls are hidden until Advanced opens.
    expect(screen.queryByText('Temperature (0-1)')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('GPT Explicit Cache Breakpoints')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('GPT Cache TTL')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Advanced'));

    expect(screen.getByText('Temperature (0-1)')).toBeInTheDocument();
    const gptBreakpoints = screen.getByLabelText('GPT Explicit Cache Breakpoints');
    const gptTtl = screen.getByLabelText('GPT Cache TTL');
    expect(gptBreakpoints).not.toBeChecked();
    expect((gptTtl as HTMLSelectElement).value).toBe('');

    fireEvent.click(gptBreakpoints);
    fireEvent.change(gptTtl, { target: { value: '12h' } });

    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });

    expect(mockUpdateProject).toHaveBeenCalledWith(
      expect.objectContaining({
        useGptPromptCacheBreakpoints: true,
        gptCacheTtl: '12h',
      })
    );
  });

  it('offers Omit in the Reasoning Summary select and saves it', async () => {
    await renderWithRouter();

    fireEvent.click(fieldByLabel('Reasoning'));
    const select = screen.getByLabelText('Reasoning Summary') as HTMLSelectElement;
    expect(Array.from(select.options).map(o => o.value)).toContain('omit');

    fireEvent.change(select, { target: { value: 'omit' } });
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });

    expect(mockUpdateProject).toHaveBeenCalledWith(
      expect.objectContaining({ reasoningSummary: 'omit' })
    );
  });

  it('places Keep Thinking Turns and Prune thinking blocks inside Advanced with dynamic model-default placeholder', async () => {
    mockLoadedProject = { ...mockProject, modelId: 'claude-opus-4-6', enableReasoning: true };
    const { rerender } = await renderWithRouter();

    // Not inside Reasoning even when Reasoning is enabled
    expect(screen.queryByLabelText('Keep Thinking Turns')).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText('Prune thinking blocks before API call')
    ).not.toBeInTheDocument();
    expect(screen.getByText('Budget Tokens')).toBeInTheDocument();

    // Open Advanced
    fireEvent.click(screen.getByText('Advanced'));

    const keepTurnsInput = screen.getByLabelText('Keep Thinking Turns') as HTMLInputElement;
    const pruneCheckbox = screen.getByLabelText(
      'Prune thinking blocks before API call'
    ) as HTMLInputElement;

    expect(keepTurnsInput.placeholder).toBe('Model default (all turns)');
    expect(pruneCheckbox).toBeDisabled();

    // Setting 0+ enables pruning
    fireEvent.change(keepTurnsInput, { target: { value: '2' } });
    expect(pruneCheckbox).toBeEnabled();
    fireEvent.click(pruneCheckbox);
    expect(pruneCheckbox).toBeChecked();

    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
    });
    expect(mockUpdateProject).toHaveBeenCalledWith(
      expect.objectContaining({ thinkingKeepTurns: 2, pruneThinkingBeforeApiCall: true })
    );

    // Switching to an older thinking model updates the dynamic placeholder to 1 turn
    mockLoadedProject = { ...mockProject, modelId: 'claude-sonnet-4-5', enableReasoning: false };
    rerender(
      <MemoryRouter>
        <ProjectSettingsView projectId="project-1" />
      </MemoryRouter>
    );
    expect((screen.getByLabelText('Keep Thinking Turns') as HTMLInputElement).placeholder).toBe(
      'Model default (1 turn)'
    );
  });
});
