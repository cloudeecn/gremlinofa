import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import ChatSettingsPanel from '../ChatSettingsPanel';
import type { APIDefinition, Chat, Project } from '../../../../shared/protocol/types';

vi.mock('../../../hooks/useToolInventory', () => ({
  useToolInventory: () => [
    { name: 'memory', description: 'Memory' },
    { name: 'filesystem', description: 'Filesystem' },
    { name: 'javascript', description: 'JS' },
  ],
}));

vi.mock('../../../client', () => ({
  gremlinClient: {
    getVfsAdapter: () => ({ exists: vi.fn(async () => true) }),
    previewChatSystemPrompt: vi.fn(async () => ({ text: '', segments: [] })),
  },
}));

const confirmMock = vi.fn(async () => true);
vi.mock('../../../lib/alerts', () => ({
  showDestructiveConfirm: (...args: unknown[]) => confirmMock(...(args as [])),
}));

const project: Project = {
  id: 'proj_1',
  name: 'P',
  createdAt: new Date(0),
  lastUsedAt: new Date(0),
  systemPrompt: 'PROJECT PROMPT',
  preFillResponse: '',
  apiDefinitionId: 'api_1',
  modelId: 'm1',
  webSearchEnabled: true,
  temperature: 0.7,
  maxOutputTokens: 4096,
  enableReasoning: true,
  reasoningBudgetTokens: 2048,
  reasoningEffort: 'medium',
  enabledTools: ['memory', 'filesystem'],
};

const apiDefinitions = [
  { id: 'api_1', name: 'Anthropic', apiType: 'anthropic' },
] as unknown as APIDefinition[];

function chat(agentConfig?: Chat['agentConfig']): Chat {
  return {
    id: 'chat_1',
    projectId: 'proj_1',
    name: 'Chat',
    apiDefinitionId: null,
    modelId: null,
    createdAt: new Date(0),
    lastModifiedAt: new Date(0),
    ...(agentConfig ? { agentConfig } : {}),
  };
}

function renderPanel(agentConfig?: Chat['agentConfig'], projectOverrides: Partial<Project> = {}) {
  const onSave = vi.fn(async (_config: Chat['agentConfig']) => {});
  const onClose = vi.fn();
  render(
    <ChatSettingsPanel
      chat={chat(agentConfig)}
      project={{ ...project, ...projectOverrides }}
      apiDefinitions={apiDefinitions}
      currentApiDefId="api_1"
      currentModelId="m1"
      onOpenModelSelector={vi.fn()}
      onSave={onSave}
      onClose={onClose}
    />
  );
  return { onSave, onClose };
}

function queryFieldByLabel(label: string | RegExp): HTMLInputElement | null {
  for (const el of document.querySelectorAll<HTMLLabelElement>('label')) {
    const text = el.textContent?.trim() ?? '';
    const matched = typeof label === 'string' ? text === label : label.test(text);
    if (!matched) continue;
    if (el.htmlFor) {
      const target = document.getElementById(el.htmlFor) as HTMLInputElement | null;
      if (target) return target;
    }
    const nested = el.querySelector<HTMLInputElement>('input, textarea, select');
    if (nested) return nested;
  }
  if (typeof label === 'string') {
    const byAria = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
    if (byAria) return byAria;
  }
  return null;
}

function fieldByLabel(label: string | RegExp): HTMLInputElement {
  const found = queryFieldByLabel(label);
  if (!found) throw new Error(`No form control with label ${String(label)}`);
  return found;
}

/** The Inherit/Override control for one row. */
function toggle(label: string, choice: 'Inherit' | 'Override') {
  const group = document.querySelector<HTMLElement>(
    `[role="radiogroup"][aria-label="${label} source"]`
  )!;
  fireEvent.click(
    Array.from(group.querySelectorAll('button')).find(b => b.textContent === choice) as HTMLElement
  );
}

const save = async (onSave: ReturnType<typeof vi.fn>) => {
  await act(async () => {
    fireEvent.click(screen.getByText('Save'));
  });
  expect(onSave).toHaveBeenCalled();
  return onSave.mock.calls[0][0];
};

beforeEach(() => {
  vi.clearAllMocks();
  confirmMock.mockResolvedValue(true);
});

describe('inherit rows', () => {
  it("shows the project's value while inheriting, then seeds the control and hides the project value when overriding", () => {
    renderPanel();
    expect(screen.getByText('Project: 0.7')).toBeTruthy();
    expect(queryFieldByLabel('Temperature')).toBeNull();

    toggle('Temperature', 'Override');
    expect(fieldByLabel('Temperature').value).toBe('0.7');
    expect(screen.queryByText('Project: 0.7')).toBeNull();
  });
});

describe('save payload', () => {
  it('disables Save until changed, then emits only the overridden key', async () => {
    const { onSave } = renderPanel();
    expect((screen.getByText('Save') as HTMLButtonElement).disabled).toBe(true);

    toggle('Temperature', 'Override');
    fireEvent.change(fieldByLabel('Temperature'), { target: { value: '0.2' } });
    expect(await save(onSave)).toEqual({ temperature: 0.2 });
  });

  it('emits undefined when the last override is cleared', async () => {
    const { onSave } = renderPanel({ temperature: 0.2 });
    toggle('Temperature', 'Inherit');
    expect(await save(onSave)).toBeUndefined();
  });

  it('drops a cleared numeric rather than emitting NaN', async () => {
    const { onSave } = renderPanel({ temperature: 0.2 });
    fireEvent.change(fieldByLabel('Temperature'), { target: { value: '' } });
    expect(await save(onSave)).toBeUndefined();
  });

  it("keeps nudgeThinking: '' — an explicit disable, not an inherit", async () => {
    const { onSave } = renderPanel();
    toggle('Thinking nudge', 'Override');
    expect(await save(onSave)).toEqual({ nudgeThinking: '' });
  });
});

describe('system prompt section', () => {
  it('disables prompt sources under project mode, enables them under replace, and auto-fills namespace from persona', () => {
    renderPanel();
    expect(fieldByLabel('Persona').disabled).toBe(true);

    fireEvent.click(fieldByLabel(/Replace it/));
    expect(fieldByLabel('Persona').disabled).toBe(false);

    fireEvent.change(fieldByLabel('Persona'), { target: { value: 'researcher' } });
    expect(fieldByLabel('VFS namespace').value).toBe('/minions/researcher');
  });

  it('stops auto-filling once the namespace is touched', () => {
    renderPanel();
    fireEvent.click(fieldByLabel(/Replace it/));
    toggle('VFS namespace', 'Override');
    fireEvent.change(fieldByLabel('VFS namespace'), { target: { value: '/mine' } });
    fireEvent.change(fieldByLabel('Persona'), { target: { value: 'researcher' } });
    expect(fieldByLabel('VFS namespace').value).toBe('/mine');
  });

  it('never auto-fills over a namespace the chat already had', () => {
    renderPanel({ systemPromptMode: 'replace', namespace: '/existing' });
    fireEvent.change(fieldByLabel('Persona'), { target: { value: 'researcher' } });
    expect(fieldByLabel('VFS namespace').value).toBe('/existing');
  });

  it('offers default / off / custom for the pre-persona file', async () => {
    const { onSave } = renderPanel({ systemPromptMode: 'replace', systemPrompt: 'X' });
    fireEvent.click(fieldByLabel('Off'));
    expect(await save(onSave)).toMatchObject({ prePersonaSystemPromptFile: '' });
  });
});

describe('tools', () => {
  it('lists only tools the project enables and seeds the override with the full project set', async () => {
    const { onSave } = renderPanel();
    toggle('Tools', 'Override');
    expect(fieldByLabel(/memory/)).toBeTruthy();
    expect(screen.queryByText('javascript')).toBeNull();
    expect(await save(onSave)).toEqual({ enabledTools: ['memory', 'filesystem'] });
  });

  it('shows an unregistered tool as checked so a save cannot drop it', () => {
    renderPanel({ enabledTools: ['memory', 'retired-tool'] });
    expect(screen.getByText('retired-tool (not registered)')).toBeTruthy();
  });
});

describe('provider notes', () => {
  it('marks the knobs Claude Agent ignores, including Verbosity and Advanced fields', () => {
    render(
      <ChatSettingsPanel
        chat={chat()}
        project={project}
        apiDefinitions={
          [{ id: 'api_ca', name: 'CA', apiType: 'claude-agent' }] as unknown as APIDefinition[]
        }
        currentApiDefId="api_ca"
        currentModelId="m1"
        onOpenModelSelector={vi.fn()}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />
    );
    // 4 visible while Advanced is collapsed (Temperature, Max output tokens, Budget tokens, Verbosity)
    expect(screen.getAllByText('Ignored by Claude Agent.')).toHaveLength(4);
    const verbosityRow = document.querySelector(
      '[role="radiogroup"][aria-label="Verbosity source"]'
    )?.parentElement?.parentElement;
    expect(verbosityRow).toHaveTextContent('Ignored by Claude Agent.');

    // Expanding Advanced reveals Thinking keep turns and Prune thinking
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(screen.getAllByText('Ignored by Claude Agent.')).toHaveLength(6);
  });

  it('marks the knobs agy ignores, including Verbosity and Advanced fields', () => {
    render(
      <ChatSettingsPanel
        chat={chat()}
        project={project}
        apiDefinitions={
          [{ id: 'api_agy', name: 'agy', apiType: 'agy' }] as unknown as APIDefinition[]
        }
        currentApiDefId="api_agy"
        currentModelId="m1"
        onOpenModelSelector={vi.fn()}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(screen.getAllByText('Ignored by agy.')).toHaveLength(4);
    const verbosityRow = document.querySelector(
      '[role="radiogroup"][aria-label="Verbosity source"]'
    )?.parentElement?.parentElement;
    expect(verbosityRow).toHaveTextContent('Ignored by agy.');

    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(screen.getAllByText('Ignored by agy.')).toHaveLength(6);
  });

  it('omits them for other providers', () => {
    renderPanel();
    expect(screen.queryByText('Ignored by Claude Agent.')).toBeNull();
    expect(screen.queryByText('Ignored by agy.')).toBeNull();
  });
});

describe('closing', () => {
  it('closes straight away when nothing changed', () => {
    const { onClose } = renderPanel();
    fireEvent.click(screen.getByText('Close'));
    expect(onClose).toHaveBeenCalled();
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('confirms before discarding unsaved changes and stays open when declined', async () => {
    confirmMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { onClose } = renderPanel();
    toggle('Temperature', 'Override');

    await act(async () => {
      fireEvent.click(screen.getByText('Close'));
    });
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByText('Close'));
    });
    expect(confirmMock).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('dirty state', () => {
  const saveButton = () => screen.getByText('Save') as HTMLButtonElement;

  it('does not count a temperature typed differently but equal', () => {
    renderPanel({ temperature: 1 });
    fireEvent.change(fieldByLabel('Temperature'), { target: { value: '1.0' } });
    expect(saveButton().disabled).toBe(true);
  });

  it("does not count a persona left behind by switching back to the project's prompt", () => {
    renderPanel();
    fireEvent.click(fieldByLabel(/Replace it/));
    fireEvent.change(fieldByLabel('Persona'), { target: { value: 'researcher' } });
    expect(saveButton().disabled).toBe(false);

    fireEvent.click(fieldByLabel(/Use the project's prompt/));
    toggle('VFS namespace', 'Inherit');
    expect(saveButton().disabled).toBe(true);
  });

  it('does not count a custom pre-persona file with no path yet', () => {
    renderPanel({ systemPromptMode: 'replace', systemPrompt: 'X' });
    fireEvent.click(fieldByLabel('Custom'));
    expect(saveButton().disabled).toBe(true);
  });

  it('does not count an effort override left at the default', () => {
    renderPanel(undefined, { reasoningEffort: undefined });
    toggle('Reasoning effort', 'Override');
    expect(saveButton().disabled).toBe(true);
  });

  it('is clean after a successful save, and closes without asking', async () => {
    const { onSave, onClose } = renderPanel();
    toggle('Temperature', 'Override');
    fireEvent.change(fieldByLabel('Temperature'), { target: { value: '0.20' } });
    await save(onSave);
    expect(screen.getByText('Saved')).toBeTruthy();

    expect(saveButton().disabled).toBe(true);
    expect(fieldByLabel('Temperature').value).toBe('0.2');
    fireEvent.click(screen.getByText('Close'));
    expect(confirmMock).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('stays dirty after a failed save', async () => {
    const { onSave } = renderPanel();
    onSave.mockRejectedValueOnce(new Error('offline'));
    toggle('Temperature', 'Override');
    await save(onSave);
    expect(screen.getByText('Save failed')).toBeTruthy();

    expect(saveButton().disabled).toBe(false);
  });

  it('cannot be closed while a save runs', async () => {
    let finishSave: () => void = () => {};
    const { onSave, onClose } = renderPanel();
    onSave.mockReturnValueOnce(
      new Promise<void>(resolve => {
        finishSave = resolve;
      })
    );
    toggle('Temperature', 'Override');
    fireEvent.click(screen.getByText('Save'));

    fireEvent.click(screen.getByText('Close'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(confirmMock).not.toHaveBeenCalled();

    await act(async () => {
      finishSave();
    });
    expect(screen.getByText('Saved')).toBeTruthy();
  });
});

describe('advanced section', () => {
  it('hides Thinking keep turns and Prune thinking inside collapsible Advanced and shows dynamic model defaults', () => {
    render(
      <ChatSettingsPanel
        chat={chat()}
        project={project}
        apiDefinitions={apiDefinitions}
        currentApiDefId="api_1"
        currentModelId="claude-opus-4-6"
        onOpenModelSelector={vi.fn()}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(screen.queryByText('Thinking keep turns')).toBeNull();
    expect(screen.queryByText('Prune thinking before the API call')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(screen.getByText('Thinking keep turns')).toBeTruthy();
    expect(screen.getByText('Project: model default (all)')).toBeTruthy();
    expect(screen.getByText('Prune thinking before the API call')).toBeTruthy();
  });

  it('shows model default (1) for single-turn CoT models and auto-expands when chat overrides exist', () => {
    const { unmount } = render(
      <ChatSettingsPanel
        chat={chat()}
        project={project}
        apiDefinitions={apiDefinitions}
        currentApiDefId="api_1"
        currentModelId="claude-sonnet-4-5"
        onOpenModelSelector={vi.fn()}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(screen.getByText('Project: model default (1)')).toBeTruthy();
    unmount();

    // Auto-expands when the chat already has a thinkingKeepTurns override
    renderPanel({ thinkingKeepTurns: 3 });
    expect(fieldByLabel('Thinking keep turns').value).toBe('3');
  });
});
