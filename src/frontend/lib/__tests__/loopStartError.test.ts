import { describe, expect, it } from 'vitest';
import { ProtocolError } from '../../../shared/protocol/protocolError';
import {
  ChatIncompleteTailError,
  ChatUnansweredTailError,
} from '../../../shared/engine/lib/incompleteTail';
import { describeLoopStartError } from '../loopStartError';

describe('describeLoopStartError', () => {
  it('turns the refusals a user can act on into advice, and shows anything else as it is', () => {
    // The errors the engine throws, not look-alikes: the advice is keyed on their codes
    const advised: [string, Error, RegExp][] = [
      [
        'CHAT_BUSY',
        new ProtocolError('CHAT_BUSY', 'chat c1 is busy'),
        /already has a reply running/,
      ],
      [
        'CHAT_INCOMPLETE_TAIL',
        new ChatIncompleteTailError(),
        /was aborted.*delete the message or roll back/,
      ],
      [
        'CHAT_UNANSWERED_TAIL',
        new ChatUnansweredTailError(),
        /Edit your last message, or roll back to before it/,
      ],
    ];
    for (const [label, err, advice] of advised) {
      const text = describeLoopStartError(err);
      expect.soft(text, label).toMatch(advice);
      expect.soft(text, label).not.toBe(err.message);
    }

    const shownAsIs: [string, unknown, string][] = [
      ['an Error', new Error('Model not found: m1'), 'Model not found: m1'],
      [
        'another code',
        new ProtocolError('CHAT_NOT_FOUND', 'chat c9 not found'),
        'chat c9 not found',
      ],
      ['a string', 'socket closed', 'socket closed'],
      ['null', null, 'null'],
    ];
    for (const [label, err, text] of shownAsIs) {
      expect.soft(describeLoopStartError(err), label).toBe(text);
    }
  });
});
