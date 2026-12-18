// @vitest-environment jsdom

import { fireEvent, screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { gremlinClient } from '../../../frontend/client';
import type { Chat, Project } from '../../../shared/protocol/types';
import { createDeferred } from './fakeLlmClient';
import { setupWorkerE2E, waitForFast, type WorkerE2EContext } from './workerE2eHarness';

async function seedExistingChat(projectId: string, id: string, name: string): Promise<Chat> {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const chat: Chat = {
    id,
    projectId,
    name,
    createdAt: now,
    lastModifiedAt: now,
    apiDefinitionId: null,
    modelId: null,
  };
  await gremlinClient.saveChat(chat);
  return chat;
}

/**
 * Wait until ChatView has finished both its `attachChat` snapshot and
 * `loadAuxData()` (`project` + inherited `modelId` loaded) so Send is active.
 */
async function waitForChatReady(modelId: string): Promise<HTMLTextAreaElement> {
  await waitForFast(() => {
    expect(document.body.textContent).toContain(modelId);
    expect(document.querySelector('[aria-label="Message"]')).not.toBeNull();
  });
  expect(screen.getByText(new RegExp(modelId))).toBeInTheDocument();
  return screen.getByLabelText('Message') as HTMLTextAreaElement;
}

describe('End-to-End UI + Worker + Engine + Storage Flows', () => {
  let ctx: WorkerE2EContext;
  let project: Project;

  beforeAll(async () => {
    ctx = await setupWorkerE2E();
  });

  afterAll(async () => {
    await ctx?.teardown();
  });

  beforeEach(async () => {
    ctx.resetBetweenTests();
    project = await ctx.createProject();
  });

  afterEach(async () => {
    if (!ctx) return;
    await waitForFast(() => {
      expect(ctx.server.registry.list()).toHaveLength(0);
    });
    ctx.resetBetweenTests();
  });

  it('sends a message from ProjectView, hands off live loop to ChatView, completes, and persists across navigation', async () => {
    const firstChunkDelivered = createDeferred<void>();
    const finishStream = createDeferred<void>();

    ctx.fakeLlm.enqueueTurn({
      chunks: [
        { type: 'content', content: 'Hello from the ' },
        { type: 'content', content: 'completed agent loop!' },
      ],
      text: 'Hello from the completed agent loop!',
      inputTokens: 150,
      outputTokens: 60,
      afterFirstChunk: {
        onDelivered: () => firstChunkDelivered.resolve(),
        gate: finishStream.promise,
      },
    });

    // Exercise the top-level <App> with real HashRouter on the primary flow.
    ctx.renderApp({ initialRoute: `/project/${project.id}`, useHashRouter: true });

    const composer = await waitForFast(() => {
      const el = document.querySelector<HTMLElement>('[aria-label="New chat message"]');
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.change(composer, { target: { value: 'Plan our weekend trip' } });
    fireEvent.click(screen.getByText('Send'));

    // ProjectView starts the loop, then navigates to ChatView while the loop is still in flight.
    await firstChunkDelivered.promise;
    await waitForFast(() => {
      expect(document.body.textContent).toContain('RUNNING LOOPS');
      expect(document.querySelector('[aria-label="Stop after current step"]')).not.toBeNull();
      expect(document.querySelector('[aria-label="Message"]')).not.toBeNull();
    });
    expect(screen.getByLabelText('Message')).toBeInTheDocument();
    expect(screen.getByLabelText('Stop after current step')).toBeInTheDocument();
    expect(screen.getByText('RUNNING LOOPS')).toBeInTheDocument();

    finishStream.resolve();

    // Assistant reply renders, loop transitions back to idle, and Running Loops clears.
    await waitForFast(() => {
      expect(document.body.textContent).toContain('Hello from the completed agent loop!');
      expect(document.querySelector('[aria-label="Send message"]')).not.toBeNull();
    });
    // Prompt appears in both the chat title header and the user message bubble.
    expect(screen.getAllByText('Plan our weekend trip').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Hello from the completed agent loop!')).toBeInTheDocument();
    expect(screen.getByLabelText('Send message')).toBeInTheDocument();

    await waitForFast(() => {
      expect(document.body.textContent).not.toContain('RUNNING LOOPS');
    });
    expect(screen.queryByText('RUNNING LOOPS')).not.toBeInTheDocument();

    // Navigate back to ProjectView and verify chat list reflects persisted count.
    fireEvent.click(screen.getByText('←'));
    await waitForFast(() => {
      expect(document.body.textContent).toContain('2 msgs');
      const headings = Array.from(document.querySelectorAll('h2'), h => h.textContent);
      expect(headings).toContain('Recent');
    });
    expect(screen.getByRole('heading', { name: 'Recent' })).toBeInTheDocument();
    expect(screen.getByText('Plan our weekend trip')).toBeInTheDocument();
    expect(screen.getByText(/2 msgs/)).toBeInTheDocument();

    // Re-open the chat from ProjectView to confirm encrypted IndexedDB round-trip.
    fireEvent.click(screen.getByText('Plan our weekend trip'));
    await waitForFast(() => {
      expect(document.body.textContent).toContain('Hello from the completed agent loop!');
    });
    expect(screen.getByText('Hello from the completed agent loop!')).toBeInTheDocument();
    expect(screen.getAllByText('Plan our weekend trip').length).toBeGreaterThanOrEqual(2);

    const page = await gremlinClient.getChats(project.id);
    expect(page.chats).toHaveLength(1);
    const persisted = await gremlinClient.getMessages(page.chats[0].id);
    expect(persisted).toHaveLength(2);
    expect(persisted[0].role).toBe('user');
    expect(persisted[1].role).toBe('assistant');
    expect(persisted[1].content.content).toBe('Hello from the completed agent loop!');
  });

  it('runs a multi-step agent loop from ChatView with real VFS + metadata tools and persists all turns', async () => {
    const chat = await seedExistingChat(project.id, 'chat_tools', 'Initial Chat');

    // Turn 1: model invokes both real filesystem (create) and metadata (rename) tools.
    ctx.fakeLlm.enqueueTurn({
      text: 'Creating your notes file and updating the chat title.',
      toolCalls: [
        {
          id: 'toolu_fs_create',
          name: 'filesystem',
          input: {
            command: 'create',
            path: '/notes/todo.txt',
            file_text: '1. Pack tent\n2. Check weather',
          },
        },
        {
          id: 'toolu_meta_rename',
          name: 'metadata',
          input: {
            command: 'update_chat_metadata',
            title: 'Camping Checklist',
          },
        },
      ],
      stopReason: 'tool_use',
      inputTokens: 200,
      outputTokens: 80,
    });

    // Turn 2: model responds after seeing the tool results.
    ctx.fakeLlm.enqueueTurn({
      text: 'All set! Saved /notes/todo.txt and renamed this chat.',
      stopReason: 'end_turn',
      inputTokens: 320,
      outputTokens: 50,
    });

    ctx.renderApp({ initialRoute: `/chat/${chat.id}` });

    const input = await waitForChatReady(ctx.model.id);
    fireEvent.change(input, { target: { value: 'Save a camping todo list and rename the chat' } });
    fireEvent.click(screen.getByLabelText('Send message'));

    await waitForFast(() => {
      expect(document.body.textContent).toContain(
        'All set! Saved /notes/todo.txt and renamed this chat.'
      );
      expect(document.body.textContent).toContain('Camping Checklist');
      expect(document.querySelector('[aria-label="Send message"]')).not.toBeNull();
    });
    expect(
      screen.getByText('All set! Saved /notes/todo.txt and renamed this chat.')
    ).toBeInTheDocument();
    expect(screen.getByText('Camping Checklist')).toBeInTheDocument();
    expect(screen.getByLabelText('Send message')).toBeInTheDocument();

    // Verify turn 2 received the persisted tool results from turn 1's real tool execution.
    expect(ctx.fakeLlm.calls).toHaveLength(2);
    const secondCallMessages = ctx.fakeLlm.calls[1].messages;
    const toolResultMsg = secondCallMessages.find(m => m.content.toolResults?.length);
    expect(toolResultMsg).toBeDefined();
    expect(toolResultMsg?.content.toolResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tool_use_id: 'toolu_fs_create', name: 'filesystem' }),
        expect.objectContaining({ tool_use_id: 'toolu_meta_rename', name: 'metadata' }),
      ])
    );

    // Verify real encrypted VFS persistence + full 4-message transcript in storage.
    const fileContent = await gremlinClient.vfsRead(project.id, '/notes/todo.txt');
    expect(fileContent).toBe('1. Pack tent\n2. Check weather');

    const storedMessages = await gremlinClient.getMessages(chat.id);
    expect(storedMessages).toHaveLength(4);
    expect(storedMessages.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);

    const storedChat = await gremlinClient.getChat(chat.id);
    expect(storedChat?.name).toBe('Camping Checklist');
    expect(storedChat?.totalInputTokens).toBe(520);
    expect(storedChat?.totalOutputTokens).toBe(130);
  });

  it('supports multi-turn follow-up and editing/resending an earlier user message', async () => {
    const chat = await seedExistingChat(project.id, 'chat_edit', 'Multi-Turn Chat');

    ctx.fakeLlm.enqueueText('First reply: Berlin.');
    ctx.fakeLlm.enqueueText('Second reply: Munich.');
    ctx.fakeLlm.enqueueText('Revised second reply: Hamburg.');

    ctx.renderApp({ initialRoute: `/chat/${chat.id}` });

    const input = await waitForChatReady(ctx.model.id);

    // Turn 1
    fireEvent.change(input, { target: { value: 'Capital of Germany?' } });
    fireEvent.click(screen.getByLabelText('Send message'));
    await waitForFast(() => {
      expect(document.body.textContent).toContain('First reply: Berlin.');
      expect(document.querySelector('[aria-label="Send message"]')).not.toBeNull();
    });
    expect(screen.getByText('First reply: Berlin.')).toBeInTheDocument();

    // Turn 2
    fireEvent.change(input, { target: { value: 'Biggest southern city?' } });
    fireEvent.click(screen.getByLabelText('Send message'));
    await waitForFast(() => {
      expect(document.body.textContent).toContain('Second reply: Munich.');
      expect(document.querySelector('[aria-label="Send message"]')).not.toBeNull();
    });
    expect(screen.getByText('Second reply: Munich.')).toBeInTheDocument();

    // Turn 2 received turn 1's user + assistant messages plus the new prompt.
    expect(ctx.fakeLlm.calls[1].messages).toHaveLength(3);

    // Edit turn 2's user message and resend.
    const editButtons = screen.getAllByLabelText('Edit message');
    fireEvent.click(editButtons[1]);

    await waitForFast(() => {
      expect(document.body.textContent).toContain('Editing:');
      expect(input.value).toBe('Biggest southern city?');
    });
    expect(screen.getByText('Editing:')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'Major northern port city?' } });
    fireEvent.click(screen.getByLabelText('Send message'));

    await waitForFast(() => {
      expect(document.body.textContent).toContain('Revised second reply: Hamburg.');
      expect(document.querySelector('[aria-label="Send message"]')).not.toBeNull();
    });
    expect(screen.getByText('Revised second reply: Hamburg.')).toBeInTheDocument();
    expect(screen.getByLabelText('Send message')).toBeInTheDocument();

    expect(screen.queryByText('Second reply: Munich.')).not.toBeInTheDocument();
    expect(screen.queryByText('Biggest southern city?')).not.toBeInTheDocument();

    const stored = await gremlinClient.getMessages(chat.id);
    expect(stored).toHaveLength(4);
    expect(stored[2].content.content).toContain('Major northern port city?');
    expect(stored[3].content.content).toBe('Revised second reply: Hamburg.');
  });

  it('hard-aborts mid-stream via Sidebar STOP, locks incomplete tail, unlocks on Delete, and continues', async () => {
    const chat = await seedExistingChat(project.id, 'chat_abort', 'Abort Chat');
    const chunkDelivered = createDeferred<void>();
    const neverResolves = createDeferred<void>();

    ctx.fakeLlm.enqueueTurn({
      chunks: [
        { type: 'content', content: 'Partial answer before abort' },
        { type: 'content', content: ' — never reached' },
      ],
      afterFirstChunk: {
        onDelivered: () => chunkDelivered.resolve(),
        gate: neverResolves.promise,
      },
    });
    ctx.fakeLlm.enqueueText('Fresh reply after unlock.');

    ctx.renderApp({ initialRoute: `/chat/${chat.id}` });

    const input = await waitForChatReady(ctx.model.id);
    fireEvent.change(input, { target: { value: 'Start a long response' } });
    fireEvent.click(screen.getByLabelText('Send message'));

    await chunkDelivered.promise;
    const stopButton = await waitForFast(() => {
      const el = document.querySelector<HTMLElement>('[title="Hard abort this loop"]');
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(stopButton);

    // Incomplete partial assistant message lands and locks the chat.
    await waitForFast(() => {
      expect(document.body.textContent).toContain('Last message was aborted.');
      expect(document.body.textContent).toContain('Partial answer before abort');
    });
    expect(screen.getByText('Last message was aborted.')).toBeInTheDocument();
    expect(screen.getByText('Partial answer before abort')).toBeInTheDocument();

    const lockedMessages = await gremlinClient.getMessages(chat.id);
    expect(lockedMessages).toHaveLength(2);
    expect(lockedMessages[1].incomplete).toBe(true);
    expect(lockedMessages[1].content.stopReason).toBe('aborted');

    // Sending is blocked while locked.
    fireEvent.change(input, { target: { value: 'Should stay disabled' } });
    expect(screen.getByLabelText('Send message')).toBeDisabled();

    // Resolve the incomplete tail by deleting the aborted message via AlertProvider confirm.
    fireEvent.click(screen.getByText('Delete Message'));
    const dialog = await waitForFast(() => {
      const el = document.querySelector<HTMLElement>('[role="alertdialog"]');
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(within(dialog).getByText('Delete'));

    await waitForFast(() => {
      expect(document.body.textContent).not.toContain('Last message was aborted.');
      const sendBtn = document.querySelector<HTMLButtonElement>('[aria-label="Send message"]');
      expect(sendBtn).not.toBeNull();
      expect(sendBtn!.disabled).toBe(false);
    });
    expect(screen.queryByText('Last message was aborted.')).not.toBeInTheDocument();
    expect(screen.queryByText('Partial answer before abort')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Send message')).not.toBeDisabled();

    // Chat is unlocked and can complete a new turn cleanly.
    fireEvent.change(input, { target: { value: 'Try again cleanly' } });
    fireEvent.click(screen.getByLabelText('Send message'));

    await waitForFast(() => {
      expect(document.body.textContent).toContain('Fresh reply after unlock.');
      expect(document.querySelector('[aria-label="Send message"]')).not.toBeNull();
    });
    expect(screen.getByText('Fresh reply after unlock.')).toBeInTheDocument();
    expect(screen.getByLabelText('Send message')).toBeInTheDocument();
  });

  it('soft-stops before tool execution, shows PendingToolCallsBanner, and finishes on Accept & Continue', async () => {
    const chat = await seedExistingChat(project.id, 'chat_softstop', 'Soft Stop Chat');
    const readyToReturn = createDeferred<void>();
    const releaseTurn1 = createDeferred<void>();

    ctx.fakeLlm.enqueueTurn({
      text: 'I will create /soft.txt now.',
      toolCalls: [
        {
          id: 'toolu_soft_1',
          name: 'filesystem',
          input: { command: 'create', path: '/soft.txt', file_text: 'written after accept' },
        },
      ],
      stopReason: 'tool_use',
      beforeReturn: {
        onReady: () => readyToReturn.resolve(),
        gate: releaseTurn1.promise,
      },
    });
    ctx.fakeLlm.enqueueText('Finished creating /soft.txt after resume.');

    ctx.renderApp({ initialRoute: `/chat/${chat.id}` });

    const input = await waitForChatReady(ctx.model.id);
    fireEvent.change(input, { target: { value: 'Create /soft.txt' } });
    fireEvent.click(screen.getByLabelText('Send message'));

    await readyToReturn.promise;
    const softStopBtn = await waitForFast(() => {
      const el = document.querySelector<HTMLElement>('[aria-label="Stop after current step"]');
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(softStopBtn);
    // Wait until backend LoopRegistry records the soft-stop before letting turn 1 return.
    await waitForFast(() => {
      expect(ctx.server.registry.list().some(l => l.softStopRequested)).toBe(true);
    });
    releaseTurn1.resolve();

    // Loop paused before executing the tool; VFS file does not exist yet.
    await waitForFast(() => {
      expect(document.body.textContent).toContain('Loop paused — 1 pending tool call');
    });
    expect(screen.getByText(/Loop paused — 1 pending tool call/)).toBeInTheDocument();
    expect(await gremlinClient.vfsExists(project.id, '/soft.txt')).toBe(false);

    // Accepting runs the pending tool call and completes turn 2.
    fireEvent.click(screen.getByText('Accept & Continue'));
    await waitForFast(() => {
      expect(document.body.textContent).toContain('Finished creating /soft.txt after resume.');
      expect(document.body.textContent).not.toContain('Loop paused');
      expect(document.querySelector('[aria-label="Send message"]')).not.toBeNull();
    });
    expect(screen.getByText('Finished creating /soft.txt after resume.')).toBeInTheDocument();
    expect(screen.queryByText(/Loop paused/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Send message')).toBeInTheDocument();
    expect(await gremlinClient.vfsRead(project.id, '/soft.txt')).toBe('written after accept');
  });

  it('renders provider errors via ErrorBlockView without locking the chat and recovers on follow-up', async () => {
    const chat = await seedExistingChat(project.id, 'chat_error', 'Error Recovery Chat');

    ctx.fakeLlm.enqueueTurn({
      error: { message: 'Overloaded (529)', status: 529 },
    });
    ctx.fakeLlm.enqueueText('Recovered successfully on retry.');

    ctx.renderApp({ initialRoute: `/chat/${chat.id}` });

    const input = await waitForChatReady(ctx.model.id);
    fireEvent.change(input, { target: { value: 'Trigger transient error' } });
    fireEvent.click(screen.getByLabelText('Send message'));

    await waitForFast(() => {
      expect(document.body.textContent).toContain('Overloaded (529)');
      expect(document.querySelector('[aria-label="Send message"]')).not.toBeNull();
    });
    expect(screen.getByText('❌ Error')).toBeInTheDocument();
    expect(screen.getByText('Overloaded (529)')).toBeInTheDocument();
    expect(screen.getByLabelText('Send message')).toBeInTheDocument();
    expect(screen.queryByText('Last message was aborted.')).not.toBeInTheDocument();

    // Chat stays unlocked — sending a follow-up completes cleanly.
    fireEvent.change(input, { target: { value: 'Please try again' } });
    fireEvent.click(screen.getByLabelText('Send message'));

    await waitForFast(() => {
      expect(document.body.textContent).toContain('Recovered successfully on retry.');
      expect(document.querySelector('[aria-label="Send message"]')).not.toBeNull();
    });
    expect(screen.getByText('Recovered successfully on retry.')).toBeInTheDocument();
    expect(screen.getByLabelText('Send message')).toBeInTheDocument();
  });
});
