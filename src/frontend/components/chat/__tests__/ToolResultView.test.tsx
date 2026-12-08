import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import ToolResultView from '../ToolResultView';
import { MinionChatOverlayContext } from '../MinionChatOverlayContext';
import type {
  ToolResultRenderBlock,
  RenderingBlockGroup,
} from '../../../../shared/protocol/types/content';

// Mock BackstageView
vi.mock('../BackstageView', () => ({
  default: ({ blocks, disableMath }: { blocks: unknown[]; disableMath?: boolean }) => (
    <div data-testid="backstage-view" data-disable-math={String(!!disableMath)}>
      Backstage: {blocks.length} blocks
    </div>
  ),
}));

// Mock TextGroupView
vi.mock('../TextGroupView', () => ({
  default: ({
    blocks,
    disableMath,
  }: {
    blocks: { type: string; text: string }[];
    disableMath?: boolean;
  }) => (
    <div data-testid="text-group-view" data-disable-math={String(!!disableMath)}>
      {blocks.map(b => b.text).join('')}
    </div>
  ),
}));

// Mock the app context to provide apiDefinitions
vi.mock('../../../hooks/useApp', () => ({
  useApiDefinitions: () => [
    {
      id: 'api_1',
      apiType: 'anthropic',
      name: 'Anthropic',
      icon: '✨',
      baseUrl: '',
      apiKey: '',
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: 'api_2',
      apiType: 'chatgpt',
      name: 'OpenAI',
      baseUrl: '',
      apiKey: '',
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ],
}));

const mockViewMinionChat = vi.fn();

/** Wrap component with overlay context for View Chat button support */
function renderWithOverlay(ui: React.ReactElement) {
  return render(
    <MinionChatOverlayContext.Provider value={{ viewMinionChat: mockViewMinionChat }}>
      {ui}
    </MinionChatOverlayContext.Provider>
  );
}

describe('ToolResultView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('simple tool result (no renderingGroups)', () => {
    const simpleBlock: ToolResultRenderBlock = {
      type: 'tool_result',
      name: 'memory',
      tool_use_id: 'tu_1',
      content: 'File created at /memories/notes.md',
      icon: '🧠',
    };

    it('renders tool icon without name text', () => {
      render(<ToolResultView block={simpleBlock} />);
      expect(screen.getByText('🧠')).toBeInTheDocument();
      expect(screen.queryByText('memory')).not.toBeInTheDocument();
    });

    it('starts collapsed', () => {
      render(<ToolResultView block={simpleBlock} />);
      expect(screen.getByText('▶')).toBeInTheDocument();
      expect(screen.queryByText('File created at /memories/notes.md')).not.toBeInTheDocument();
    });

    it('expands on click to show content', () => {
      render(<ToolResultView block={simpleBlock} />);
      fireEvent.click(screen.getByRole('button'));
      expect(screen.getByText('▼')).toBeInTheDocument();
      expect(screen.getByText('File created at /memories/notes.md')).toBeInTheDocument();
    });

    it('uses renderedContent when available', () => {
      const block: ToolResultRenderBlock = {
        ...simpleBlock,
        renderedContent: 'Rendered: File created',
      };
      render(<ToolResultView block={block} />);
      fireEvent.click(screen.getByRole('button'));
      expect(screen.getByText('Rendered: File created')).toBeInTheDocument();
    });

    it('shows error styling when is_error', () => {
      const errorBlock: ToolResultRenderBlock = {
        type: 'tool_result',
        name: 'javascript',
        tool_use_id: 'tu_2',
        content: 'SyntaxError: unexpected token',
        is_error: true,
      };
      render(<ToolResultView block={errorBlock} />);
      const button = screen.getByRole('button');
      expect(button).toHaveClass('text-red-600');
    });

    it('shows default error icon when is_error and no icon', () => {
      const errorBlock: ToolResultRenderBlock = {
        type: 'tool_result',
        name: 'javascript',
        tool_use_id: 'tu_2',
        content: 'Error',
        is_error: true,
      };
      render(<ToolResultView block={errorBlock} />);
      expect(screen.getByText('❌')).toBeInTheDocument();
    });

    it('shows default success icon when no icon', () => {
      const block: ToolResultRenderBlock = {
        type: 'tool_result',
        name: 'memory',
        tool_use_id: 'tu_1',
        content: 'ok',
      };
      render(<ToolResultView block={block} />);
      expect(screen.getByText('✅')).toBeInTheDocument();
    });
  });

  describe('complex tool result (with renderingGroups)', () => {
    const infoGroup: RenderingBlockGroup = {
      category: 'backstage',
      blocks: [{ type: 'tool_info', input: 'Analyze this code', chatId: 'minion_abc' }],
    };

    const backstageGroup: RenderingBlockGroup = {
      category: 'backstage',
      blocks: [{ type: 'thinking', thinking: 'Let me analyze...' }],
      isToolGenerated: true,
    };

    const textGroup: RenderingBlockGroup = {
      category: 'text',
      blocks: [{ type: 'text', text: 'Some intermediate output' }],
      isToolGenerated: true,
    };

    const complexBlock: ToolResultRenderBlock = {
      type: 'tool_result',
      name: 'minion',
      tool_use_id: 'tu_3',
      content: 'Task completed successfully',
      icon: '🤖',
      status: 'complete',
      renderingGroups: [infoGroup, backstageGroup, textGroup],
    };

    it('renders collapsible header with icon only', () => {
      renderWithOverlay(<ToolResultView block={complexBlock} />);
      expect(screen.getByText('🤖')).toBeInTheDocument();
      expect(screen.queryByText('minion')).not.toBeInTheDocument();
    });

    it('starts collapsed when status is complete', () => {
      renderWithOverlay(<ToolResultView block={complexBlock} />);
      expect(screen.getByText('▶')).toBeInTheDocument();
      expect(screen.queryByTestId('backstage-view')).not.toBeInTheDocument();
    });

    it('always shows collapsed indicator', () => {
      const runningBlock: ToolResultRenderBlock = { ...complexBlock, status: 'running' };
      renderWithOverlay(<ToolResultView block={runningBlock} />);
      // Header always shows ▶ (modal opens separately)
      expect(screen.getByText('▶')).toBeInTheDocument();
    });

    it('shows last activity preview when collapsed', () => {
      renderWithOverlay(<ToolResultView block={complexBlock} />);
      // Preview shows last text from activity groups
      expect(screen.getByText('Some intermediate output')).toBeInTheDocument();
    });

    it('shows chatId in header when no preview text', () => {
      // Only tool_info group, no activity groups → chatId shown as fallback
      const infoOnlyBlock: ToolResultRenderBlock = {
        ...complexBlock,
        renderingGroups: [infoGroup],
      };
      renderWithOverlay(<ToolResultView block={infoOnlyBlock} />);
      expect(screen.getByText('minion_abc')).toBeInTheDocument();
    });

    it('opens modal on header click and closes via close button', () => {
      renderWithOverlay(<ToolResultView block={complexBlock} />);

      // Initially no modal content
      expect(screen.queryByTestId('backstage-view')).not.toBeInTheDocument();

      // Click to open modal
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));
      expect(screen.getByTestId('backstage-view')).toBeInTheDocument();

      // Close via the ✕ button
      fireEvent.click(screen.getByText('✕'));
      expect(screen.queryByTestId('backstage-view')).not.toBeInTheDocument();
    });

    it('shows tool_info input in blue box when expanded', () => {
      renderWithOverlay(<ToolResultView block={complexBlock} />);
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

      const blueBox = document.querySelector('.border-blue-300');
      expect(blueBox).toBeInTheDocument();
      expect(screen.getByText('Analyze this code')).toBeInTheDocument();
    });

    it('shows green result box when complete and not error', () => {
      renderWithOverlay(<ToolResultView block={complexBlock} />);
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

      const greenBox = document.querySelector('.border-green-300');
      expect(greenBox).toBeInTheDocument();
      expect(screen.getByText('Task completed successfully')).toBeInTheDocument();
    });

    it('shows red result box when is_error', () => {
      const errorBlock: ToolResultRenderBlock = {
        ...complexBlock,
        is_error: true,
        content: 'Minion failed',
      };
      renderWithOverlay(<ToolResultView block={errorBlock} />);
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

      const redBox = document.querySelector('.border-red-300');
      expect(redBox).toBeInTheDocument();
      expect(screen.getByText('Minion failed')).toBeInTheDocument();
    });

    it('does not show result box when running', () => {
      const runningBlock: ToolResultRenderBlock = {
        ...complexBlock,
        status: 'running',
        content: '',
      };
      renderWithOverlay(<ToolResultView block={runningBlock} />);

      // Modal not open — no green/red box in document
      const greenBox = document.querySelector('.border-green-300');
      const redBox = document.querySelector('.border-red-300');
      expect(greenBox).not.toBeInTheDocument();
      expect(redBox).not.toBeInTheDocument();
    });

    it('renders activity groups (backstage and text)', () => {
      renderWithOverlay(<ToolResultView block={complexBlock} />);
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

      expect(screen.getByTestId('backstage-view')).toBeInTheDocument();
      expect(screen.getByTestId('text-group-view')).toBeInTheDocument();
    });

    it('passes Disable Math to the activity groups', () => {
      renderWithOverlay(<ToolResultView block={complexBlock} disableMath />);
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

      expect(screen.getByTestId('backstage-view').dataset.disableMath).toBe('true');
      expect(screen.getByTestId('text-group-view').dataset.disableMath).toBe('true');
    });

    it('shows View Chat button when chatId and overlay context are present', () => {
      renderWithOverlay(<ToolResultView block={complexBlock} />);
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

      const viewButton = screen.getByText('💬 View Chat');
      expect(viewButton).toBeInTheDocument();
      expect(viewButton.tagName).toBe('BUTTON');
    });

    it('calls overlay context when View Chat is clicked', () => {
      renderWithOverlay(<ToolResultView block={complexBlock} />);
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));
      fireEvent.click(screen.getByText('💬 View Chat'));

      expect(mockViewMinionChat).toHaveBeenCalledWith('minion_abc');
    });

    it('hides View Chat when overlay context is not provided', () => {
      // Render without overlay context (e.g., inside MinionChatView itself)
      render(<ToolResultView block={complexBlock} />);
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

      expect(screen.queryByText('💬 View Chat')).not.toBeInTheDocument();
    });

    it('shows Copy JSON button', () => {
      renderWithOverlay(<ToolResultView block={complexBlock} />);
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

      expect(screen.getByText('📋 Copy JSON')).toBeInTheDocument();
    });

    it('copies JSON to clipboard on button click', async () => {
      const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const mockClipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
      Object.defineProperty(navigator, 'clipboard', {
        value: mockClipboard,
        writable: true,
        configurable: true,
      });

      try {
        renderWithOverlay(<ToolResultView block={complexBlock} />);
        fireEvent.click(screen.getByRole('button', { name: /🤖/ }));
        fireEvent.click(screen.getByText('📋 Copy JSON'));

        expect(mockClipboard.writeText).toHaveBeenCalledWith(JSON.stringify(complexBlock, null, 2));
      } finally {
        if (originalClipboard) {
          Object.defineProperty(navigator, 'clipboard', originalClipboard);
        } else {
          delete (navigator as { clipboard?: unknown }).clipboard;
        }
      }
    });

    it('handles clipboard error gracefully', () => {
      const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const mockClipboard = {
        writeText: vi.fn().mockRejectedValue(new Error('denied')),
      };
      Object.defineProperty(navigator, 'clipboard', {
        value: mockClipboard,
        writable: true,
        configurable: true,
      });

      try {
        renderWithOverlay(<ToolResultView block={complexBlock} />);
        fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

        expect(() => fireEvent.click(screen.getByText('📋 Copy JSON'))).not.toThrow();
      } finally {
        if (originalClipboard) {
          Object.defineProperty(navigator, 'clipboard', originalClipboard);
        } else {
          delete (navigator as { clipboard?: unknown }).clipboard;
        }
      }
    });

    it('hides View Chat when no chatId', () => {
      const noChatIdBlock: ToolResultRenderBlock = {
        ...complexBlock,
        renderingGroups: [
          {
            category: 'backstage',
            blocks: [{ type: 'tool_info', input: 'task text' }],
          },
        ],
      };
      renderWithOverlay(<ToolResultView block={noChatIdBlock} />);
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

      expect(screen.queryByText('💬 View Chat')).not.toBeInTheDocument();
      expect(screen.getByText('📋 Copy JSON')).toBeInTheDocument();
    });

    it('works without tool_info block', () => {
      const noInfoBlock: ToolResultRenderBlock = {
        ...complexBlock,
        renderingGroups: [backstageGroup, textGroup],
      };
      renderWithOverlay(<ToolResultView block={noInfoBlock} />);
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

      // No blue box
      const blueBox = document.querySelector('.border-blue-300');
      expect(blueBox).not.toBeInTheDocument();

      // Activity groups still render
      expect(screen.getByTestId('backstage-view')).toBeInTheDocument();
    });

    it('uses default icon when block has no icon', () => {
      const noIconBlock: ToolResultRenderBlock = {
        ...complexBlock,
        icon: undefined,
      };
      renderWithOverlay(<ToolResultView block={noIconBlock} />);
      // Default icon for complex results is 🤖
      expect(screen.getByText('🤖')).toBeInTheDocument();
    });

    it('shows cost in header when tokenTotals has non-zero cost', () => {
      const costBlock: ToolResultRenderBlock = {
        ...complexBlock,
        tokenTotals: {
          inputTokens: 5000,
          outputTokens: 2000,
          reasoningTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          webSearchCount: 0,
          cost: 0.042,
          costUnreliable: false,
        },
      };
      renderWithOverlay(<ToolResultView block={costBlock} />);
      expect(screen.getByText('$0.042')).toBeInTheDocument();
    });

    it('shows $0.000 when tokenTotals has zero cost', () => {
      const zeroCostBlock: ToolResultRenderBlock = {
        ...complexBlock,
        tokenTotals: {
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          webSearchCount: 0,
          cost: 0,
          costUnreliable: false,
        },
      };
      renderWithOverlay(<ToolResultView block={zeroCostBlock} />);
      expect(screen.getByText('$0.000')).toBeInTheDocument();
    });

    it('hides cost when no tokenTotals', () => {
      renderWithOverlay(<ToolResultView block={complexBlock} />);
      expect(screen.queryByText(/\$\d/)).not.toBeInTheDocument();
    });

    it('shows displayName instead of persona in header', () => {
      const blockWithDisplayName: ToolResultRenderBlock = {
        ...complexBlock,
        renderingGroups: [
          {
            category: 'backstage',
            blocks: [
              {
                type: 'tool_info',
                input: 'task',
                chatId: 'minion_abc',
                persona: 'coder',
                displayName: 'Code Reviewer',
              },
            ],
          },
          backstageGroup,
        ],
      };
      renderWithOverlay(<ToolResultView block={blockWithDisplayName} />);
      expect(screen.getByText('Code Reviewer')).toBeInTheDocument();
      expect(screen.queryByText('coder')).not.toBeInTheDocument();
    });

    it('shows persona when no displayName', () => {
      const blockWithPersona: ToolResultRenderBlock = {
        ...complexBlock,
        renderingGroups: [
          {
            category: 'backstage',
            blocks: [
              {
                type: 'tool_info',
                input: 'task',
                chatId: 'minion_abc',
                persona: 'coder',
              },
            ],
          },
          backstageGroup,
        ],
      };
      renderWithOverlay(<ToolResultView block={blockWithPersona} />);
      expect(screen.getByText('coder')).toBeInTheDocument();
    });

    it('shows settings info line with model and API icon when expanded', () => {
      const blockWithSettings: ToolResultRenderBlock = {
        ...complexBlock,
        renderingGroups: [
          {
            category: 'backstage',
            blocks: [
              {
                type: 'tool_info',
                input: 'task',
                chatId: 'minion_abc',
                persona: 'coder',
                apiDefinitionId: 'api_1',
                modelId: 'claude-3-5-sonnet',
              },
            ],
          },
          backstageGroup,
        ],
      };
      renderWithOverlay(<ToolResultView block={blockWithSettings} />);
      fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

      // API icon from mocked apiDefinitions (api_1 has icon '✨')
      expect(screen.getByText('✨')).toBeInTheDocument();
      // Model ID displayed
      expect(screen.getByText('claude-3-5-sonnet')).toBeInTheDocument();
    });

    describe('injected files', () => {
      const injectedFiles = [
        { path: '/src/main.ts', content: '     1\tconst x = 1;' },
        { path: '/README.md', content: '     1\t# Hello' },
      ];

      const blockWithFiles: ToolResultRenderBlock = {
        type: 'tool_result',
        name: 'minion',
        tool_use_id: 'tu_inject',
        content: 'Done',
        icon: '🤖',
        status: 'complete',
        renderingGroups: [
          {
            category: 'backstage',
            blocks: [
              {
                type: 'tool_info',
                input: 'Analyze code',
                chatId: 'minion_files',
                injectedFiles,
              },
            ],
          },
        ],
      };

      it('renders injected file bars when expanded', () => {
        renderWithOverlay(<ToolResultView block={blockWithFiles} />);
        fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

        expect(screen.getByText('/src/main.ts')).toBeInTheDocument();
        expect(screen.getByText('/README.md')).toBeInTheDocument();
      });

      it('file bars start collapsed (content hidden)', () => {
        renderWithOverlay(<ToolResultView block={blockWithFiles} />);
        fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

        // File paths visible but content hidden
        expect(screen.getByText('/src/main.ts')).toBeInTheDocument();
        expect(screen.queryByText('const x = 1;', { exact: false })).not.toBeInTheDocument();
      });

      it('clicking a file bar expands to show content', () => {
        renderWithOverlay(<ToolResultView block={blockWithFiles} />);
        fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

        // Click the first file bar to expand it
        fireEvent.click(screen.getByText('/src/main.ts'));
        // Content rendered in a <pre> inside the portal
        const pres = document.querySelectorAll('pre');
        const fileContentPre = Array.from(pres).find(p => p.textContent?.includes('const x = 1'));
        expect(fileContentPre).toBeTruthy();
      });

      it('brackets the task input with leading and trailing file bars', () => {
        const bracketedBlock: ToolResultRenderBlock = {
          ...blockWithFiles,
          renderingGroups: [
            {
              category: 'backstage',
              blocks: [
                {
                  type: 'tool_info',
                  input: 'Analyze code',
                  chatId: 'minion_bracket',
                  injectedFiles: [{ path: '/lead.ts', content: 'const a = 1;' }],
                  injectedFilesAfter: [{ path: '/trail.ts', content: 'const b = 2;' }],
                },
              ],
            },
          ],
        };
        renderWithOverlay(<ToolResultView block={bracketedBlock} />);
        fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

        const rendered = document.body.textContent ?? '';
        expect(rendered.indexOf('/lead.ts')).toBeLessThan(rendered.indexOf('Analyze code'));
        expect(rendered.indexOf('/trail.ts')).toBeGreaterThan(rendered.indexOf('Analyze code'));
      });

      it('shows error styling for failed file reads', () => {
        const errorFiles = [{ path: '/missing.ts', content: 'File not found', error: true }];
        const errorBlock: ToolResultRenderBlock = {
          ...blockWithFiles,
          renderingGroups: [
            {
              category: 'backstage',
              blocks: [
                {
                  type: 'tool_info',
                  input: 'task',
                  chatId: 'minion_err',
                  injectedFiles: errorFiles,
                },
              ],
            },
          ],
        };
        renderWithOverlay(<ToolResultView block={errorBlock} />);
        fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

        expect(screen.getByText('/missing.ts')).toBeInTheDocument();
        // Error file bar has red border (inside portal)
        const errorBar = document.querySelector('.border-red-200');
        expect(errorBar).toBeInTheDocument();
      });

      it('does not render file bars when no injectedFiles', () => {
        const noFilesBlock: ToolResultRenderBlock = {
          ...blockWithFiles,
          renderingGroups: [
            {
              category: 'backstage',
              blocks: [
                {
                  type: 'tool_info',
                  input: 'task',
                  chatId: 'minion_nofiles',
                },
              ],
            },
          ],
        };
        renderWithOverlay(<ToolResultView block={noFilesBlock} />);
        fireEvent.click(screen.getByRole('button', { name: /🤖/ }));

        // No file bars rendered
        expect(screen.queryByText('📄')).not.toBeInTheDocument();
      });
    });
  });

  describe('model delivery badge', () => {
    const delivered = (modelDelivery: ToolResultRenderBlock['modelDelivery']) =>
      render(
        <ToolResultView
          block={{
            type: 'tool_result',
            tool_use_id: 'tool_1',
            name: 'echo',
            content: 'full',
            modelDelivery,
          }}
        />
      );

    it('says the model read only part of a paged result', () => {
      delivered({ status: 'partial', detail: '2 of 4 parts, 19,600 of 30,000 bytes' });
      expect(
        screen.getByText(
          'The model read only part of this result. (2 of 4 parts, 19,600 of 30,000 bytes)'
        )
      ).toBeInTheDocument();
    });

    it('warns when the model got something else in place of the result', () => {
      delivered({ status: 'replaced' });
      expect(
        screen.getByText(
          'The model received a notice instead of this result — it may have acted on incomplete data.'
        )
      ).toBeInTheDocument();
    });
  });
});
