import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import CloneMinionChatModal from '../CloneMinionChatModal';
import type { MinionChat } from '../../../../shared/protocol/types';

function minionChat(overrides: Partial<MinionChat> = {}): MinionChat {
  return {
    id: 'mc_test',
    parentChatId: 'chat_parent',
    projectId: 'proj_1',
    createdAt: new Date('2025-01-01'),
    lastModifiedAt: new Date('2025-01-01'),
    ...overrides,
  };
}

function renderModal(chat: MinionChat | null) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const element = (isCloning: boolean, shown: MinionChat | null = chat) => (
    <CloneMinionChatModal
      minionChat={shown}
      messageCount={7}
      isCloning={isCloning}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
  const view = render(element(false));
  return {
    onConfirm,
    onCancel,
    unmount: view.unmount,
    setCloning: (isCloning: boolean) => view.rerender(element(isCloning)),
    showMinion: (shown: MinionChat) => view.rerender(element(false, shown)),
  };
}

const nameInput = () => screen.getByLabelText('Chat name') as HTMLInputElement;

/** The carried-over rows, as `Label: value`. */
const carriedRows = () =>
  Array.from(
    document.querySelectorAll('dt'),
    dt => `${dt.textContent}: ${dt.nextSibling?.textContent}`
  );

const NOTICES = {
  return: /is not copied/,
  claudeAgent: /runs on Claude Agent/,
  agy: /runs on agy\. .*1\.5\.28\+/,
};
const shownNotices = () =>
  Object.entries(NOTICES)
    .filter(([, pattern]) => document.body.textContent!.match(pattern))
    .map(([notice]) => notice);

describe('CloneMinionChatModal', () => {
  it('seeds the name from the display name, then the persona, capped at the chat-name limit', () => {
    const cases: [string, Partial<MinionChat> | null, string][] = [
      [
        'display name first',
        { displayName: 'Deep Research', persona: 'researcher' },
        'Deep Research (clone)',
      ],
      ['persona next', { persona: 'researcher' }, 'researcher (clone)'],
      ['generic label', {}, 'Minion (clone)'],
      ['no minion loaded', null, 'Minion (clone)'],
      ['capped at 50', { displayName: 'x'.repeat(80) }, 'x'.repeat(50)],
    ];
    for (const [label, overrides, expected] of cases) {
      // The name seeds once per open, so each case is a fresh mount
      const modal = renderModal(overrides ? minionChat(overrides) : null);
      expect.soft(nameInput().value, label).toBe(expected);
      expect.soft(nameInput().maxLength, label).toBe(50);
      modal.unmount();
    }
  });

  it('lists what carries over and warns per provider about the session', () => {
    const cases: [string, Partial<MinionChat>, string[], string[]][] = [
      [
        'plain minion with persona, model and tools',
        { persona: 'researcher', modelId: 'claude-opus-5', enabledTools: ['memory'] },
        ['Persona: researcher', 'Model: claude-opus-5', 'Tools: memory', 'Messages: 7'],
        ['return'],
      ],
      // The clone gets neither `return` nor `minion`
      [
        'tools the clone will not get',
        { enabledTools: ['memory', 'return', 'minion', 'fs'] },
        ['Tools: memory, fs', 'Messages: 7'],
        ['return'],
      ],
      ['an empty tool set', { enabledTools: [] }, ['Tools: none', 'Messages: 7'], ['return']],
      [
        'claude-agent',
        { claudeAgentSessionId: 'sess-a' },
        ['Tools: none', 'Messages: 7'],
        ['return', 'claudeAgent'],
      ],
      [
        'agy, live session',
        { agySessionId: 'agy-sess-1' },
        ['Tools: none', 'Messages: 7'],
        ['return', 'agy'],
      ],
      [
        'agy, fork pending',
        { agyForkFromSessionId: 'agy-sess-1', agyForkFromMessageId: 'step-1' },
        ['Tools: none', 'Messages: 7'],
        ['return', 'agy'],
      ],
    ];
    const modal = renderModal(minionChat());
    for (const [label, overrides, rows, notices] of cases) {
      modal.showMinion(minionChat(overrides));
      expect.soft(carriedRows(), label).toEqual(rows);
      expect.soft(shownNotices(), label).toEqual(notices);
    }
  });

  it('confirms a non-blank name, cancels from every close path, and holds them all while cloning', () => {
    const { onConfirm, onCancel, setCloning } = renderModal(minionChat());
    const cloneButton = () => screen.getByText(/^(Clone|Cloning…)$/);
    const backdrop = () => document.querySelector<HTMLElement>('.bg-black\\/50')!;
    const closePaths: [string, () => void][] = [
      ['Cancel', () => fireEvent.click(screen.getByText('Cancel'))],
      ['✕', () => fireEvent.click(screen.getByLabelText('Close'))],
      ['backdrop', () => fireEvent.click(backdrop())],
      ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
    ];

    fireEvent.change(nameInput(), { target: { value: '   ' } });
    expect(cloneButton()).toBeDisabled();
    fireEvent.click(cloneButton());
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.change(nameInput(), { target: { value: 'My Clone' } });
    fireEvent.click(cloneButton());
    expect(onConfirm).toHaveBeenCalledWith('My Clone');

    for (const [label, close] of closePaths) {
      onCancel.mockClear();
      close();
      expect.soft(onCancel, `idle: ${label}`).toHaveBeenCalledTimes(1);
    }

    // A clone in flight can't be called back
    setCloning(true);
    expect(cloneButton()).toHaveTextContent('Cloning…');
    fireEvent.click(cloneButton());
    expect(onConfirm).toHaveBeenCalledTimes(1);
    for (const [label, close] of closePaths) {
      onCancel.mockClear();
      close();
      expect.soft(onCancel, `cloning: ${label}`).not.toHaveBeenCalled();
    }
  });
});
