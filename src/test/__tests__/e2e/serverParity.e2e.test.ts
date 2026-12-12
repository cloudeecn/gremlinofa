// @vitest-environment node

import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GremlinSession } from '../../../frontend/client';
import type { LoopEvent } from '../../../shared/protocol/protocol';
import type { Chat, Project } from '../../../shared/protocol/types';
import { createDeferred } from './fakeLlmClient';
import { setupServerE2E, type ServerE2EContext } from './serverE2eHarness';

async function createServerChat(
  ctx: ServerE2EContext,
  projectId: string,
  id: string,
  name: string
): Promise<Chat> {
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
  await ctx.client.saveChat(chat);
  return chat;
}

describe('Server-Mode Dual-Mode Parity E2E (WebSocket + SQLite + FilesystemVfs)', () => {
  let ctx: ServerE2EContext;
  let project: Project;

  beforeAll(async () => {
    ctx = await setupServerE2E();
  });

  afterAll(async () => {
    await ctx?.teardown();
  });

  beforeEach(async () => {
    ctx.fakeLlm.reset();
    project = await ctx.createProject();
  });

  afterEach(async () => {
    if (!ctx) return;
    await vi.waitFor(() => expect(ctx.server.registry.list()).toHaveLength(0), { interval: 5 });
  });

  it('completes a multi-step tool loop over WebSocket, writes real on-disk VFS, persists to SQLite, and replays Dates to a second client', async () => {
    const chat = await createServerChat(ctx, project.id, 'srv_chat_1', 'Server Parity Chat');

    ctx.fakeLlm.enqueueTurn({
      text: 'Writing report to disk.',
      toolCalls: [
        {
          id: 'toolu_srv_fs',
          name: 'filesystem',
          input: {
            command: 'create',
            path: '/reports/summary.md',
            file_text: '# Server Mode OK\nPersisted on filesystem VFS.',
          },
        },
      ],
      stopReason: 'tool_use',
      inputTokens: 180,
      outputTokens: 60,
    });
    ctx.fakeLlm.enqueueTurn({
      text: 'Report written to /reports/summary.md.',
      stopReason: 'end_turn',
      inputTokens: 260,
      outputTokens: 40,
    });

    const session = new GremlinSession(ctx.client, chat.id);
    const events: LoopEvent[] = [];
    const loopDone = createDeferred<string>();
    session.onEvent(ev => {
      events.push(ev);
      if (ev.type === 'loop_ended') loopDone.resolve(ev.status);
    });

    void session.attach();
    await vi.waitFor(() => expect(events.some(e => e.type === 'snapshot_complete')).toBe(true), {
      interval: 5,
    });

    await session.send('Create a summary report');
    const terminalStatus = await loopDone.promise;
    session.dispose();

    expect(terminalStatus).toBe('complete');
    expect(ctx.fakeLlm.calls).toHaveLength(2);

    // Verify FilesystemVfsAdapter actually wrote the file on disk under vfsBasePath.
    const onDiskPath = path.join(ctx.vfsBasePath, project.id, 'reports', 'summary.md');
    expect(fs.existsSync(onDiskPath)).toBe(true);
    expect(fs.readFileSync(onDiskPath, 'utf-8')).toBe(
      '# Server Mode OK\nPersisted on filesystem VFS.'
    );
    expect(await ctx.client.vfsRead(project.id, '/reports/summary.md')).toBe(
      '# Server Mode OK\nPersisted on filesystem VFS.'
    );

    // Connect a brand-new WebSocket client (passing per-connection CEK auth gate)
    // and attach to verify SQLite persistence and binaryReviver Date round-tripping.
    const second = await ctx.connectClient();
    const secondSession = new GremlinSession(second.client, chat.id);
    const replayed: LoopEvent[] = [];
    const snapshotDone = createDeferred<void>();
    secondSession.onEvent(ev => {
      replayed.push(ev);
      if (ev.type === 'snapshot_complete') snapshotDone.resolve();
    });

    void secondSession.attach();
    await snapshotDone.promise;
    secondSession.dispose();

    const chatEvt = replayed.find(e => e.type === 'chat_updated');
    expect(chatEvt).toBeDefined();
    if (chatEvt?.type === 'chat_updated') {
      expect(chatEvt.chat.createdAt).toBeInstanceOf(Date);
      expect(chatEvt.chat.lastModifiedAt).toBeInstanceOf(Date);
      expect(chatEvt.chat.totalInputTokens).toBe(440);
      expect(chatEvt.chat.totalOutputTokens).toBe(100);
    }

    const msgEvents = replayed.filter(e => e.type === 'message_created');
    expect(msgEvents).toHaveLength(4);
    for (const ev of msgEvents) {
      if (ev.type === 'message_created') {
        expect(ev.message.timestamp).toBeInstanceOf(Date);
      }
    }
  });

  it('hard-aborts over WebSocket, enforces CHAT_INCOMPLETE_TAIL, and unlocks after deleting the aborted message', async () => {
    const chat = await createServerChat(ctx, project.id, 'srv_chat_abort', 'Server Abort Chat');
    const chunkDelivered = createDeferred<void>();
    const neverResolves = createDeferred<void>();

    ctx.fakeLlm.enqueueTurn({
      chunks: [
        { type: 'content', content: 'Server partial output' },
        { type: 'content', content: ' — unreachable' },
      ],
      afterFirstChunk: {
        onDelivered: () => chunkDelivered.resolve(),
        gate: neverResolves.promise,
      },
    });
    ctx.fakeLlm.enqueueText('Server resumed cleanly.');

    const session = new GremlinSession(ctx.client, chat.id);
    const events: LoopEvent[] = [];
    const firstLoopEnded = createDeferred<string>();
    let loopEndCount = 0;
    const secondLoopEnded = createDeferred<string>();

    session.onEvent(ev => {
      events.push(ev);
      if (ev.type === 'loop_ended') {
        loopEndCount++;
        if (loopEndCount === 1) firstLoopEnded.resolve(ev.status);
        else if (loopEndCount === 2) secondLoopEnded.resolve(ev.status);
      }
    });

    void session.attach();
    await vi.waitFor(() => expect(events.some(e => e.type === 'snapshot_complete')).toBe(true), {
      interval: 5,
    });

    await session.send('Start stream to abort');
    await chunkDelivered.promise;
    await session.abort();

    expect(await firstLoopEnded.promise).toBe('aborted');
    expect(events).toContainEqual({ type: 'lock_state_changed', locked: true });

    const storedAfterAbort = await ctx.client.getMessages(chat.id);
    expect(storedAfterAbort).toHaveLength(2);
    expect(storedAfterAbort[1].incomplete).toBe(true);
    expect(storedAfterAbort[1].content.content).toBe('Server partial output');

    // Locked chat rejects any new startLoop, with its own code on the wire
    const blocked = ctx.client.startLoop({
      chatId: chat.id,
      mode: 'send',
      content: 'Blocked send',
    });
    await expect(blocked).rejects.toThrow(/Resolve the incomplete tail before continuing/i);
    await expect(blocked).rejects.toMatchObject({ code: 'CHAT_INCOMPLETE_TAIL' });

    // Deleting the aborted assistant message unlocks the chat.
    await ctx.client.deleteMessageAndAfter(chat.id, storedAfterAbort[1].id);
    await vi.waitFor(
      () => {
        const lockEvents = events.filter(e => e.type === 'lock_state_changed');
        expect(lockEvents[lockEvents.length - 1]).toEqual({
          type: 'lock_state_changed',
          locked: false,
        });
      },
      { interval: 5 }
    );

    await session.send('Send after unlock');
    expect(await secondLoopEnded.promise).toBe('complete');
    session.dispose();

    const finalMessages = await ctx.client.getMessages(chat.id);
    expect(finalMessages[finalMessages.length - 1].content.content).toBe('Server resumed cleanly.');
  });

  it('tracks ActiveLoopsStore lifecycle and soft-stops before tool execution over WebSocket', async () => {
    const chat = await createServerChat(ctx, project.id, 'srv_chat_soft', 'Server Soft Stop');
    const readyToReturn = createDeferred<void>();
    const releaseTurn1 = createDeferred<void>();

    ctx.fakeLlm.enqueueTurn({
      text: 'Preparing file write.',
      toolCalls: [
        {
          id: 'toolu_srv_soft',
          name: 'filesystem',
          input: { command: 'create', path: '/never-before-accept.txt', file_text: 'blocked' },
        },
      ],
      stopReason: 'tool_use',
      beforeReturn: {
        onReady: () => readyToReturn.resolve(),
        gate: releaseTurn1.promise,
      },
    });

    const store = ctx.createActiveLoopsStore();
    const observedRunning: boolean[] = [];
    const observedSoftStop: boolean[] = [];
    store.subscribe(() => {
      const snap = store.getSnapshot();
      if (snap.some(l => l.chatId === chat.id)) {
        observedRunning.push(true);
      }
      if (snap.some(l => l.chatId === chat.id && l.softStopRequested)) {
        observedSoftStop.push(true);
      }
    });

    const session = new GremlinSession(ctx.client, chat.id);
    const events: LoopEvent[] = [];
    const loopEnded = createDeferred<string>();
    session.onEvent(ev => {
      events.push(ev);
      if (ev.type === 'loop_ended') loopEnded.resolve(ev.status);
    });

    void session.attach();
    await vi.waitFor(() => expect(events.some(e => e.type === 'snapshot_complete')).toBe(true), {
      interval: 5,
    });

    await session.send('Write file');
    await readyToReturn.promise;

    await vi.waitFor(() => expect(observedRunning.length).toBeGreaterThan(0), { interval: 5 });

    await session.softStop();
    await vi.waitFor(() => expect(observedSoftStop.length).toBeGreaterThan(0), { interval: 5 });

    releaseTurn1.resolve();
    expect(await loopEnded.promise).toBe('soft_stopped');

    await vi.waitFor(() => expect(store.getSnapshot()).toHaveLength(0), { interval: 5 });
    expect(await ctx.client.vfsExists(project.id, '/never-before-accept.txt')).toBe(false);

    session.dispose();
    store.dispose();
  });
});
