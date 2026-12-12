import { expect, it } from 'vitest';
import {
  CHAT_INCOMPLETE_TAIL_ERROR_CODE,
  CHAT_UNANSWERED_TAIL_ERROR_CODE,
  ChatIncompleteTailError,
  ChatUnansweredTailError,
  assertChatNotLockedByIncompleteTail,
  isChatLockedByIncompleteTail,
} from '../incompleteTail';
import { ProtocolError } from '../../../protocol/protocolError';
import type { Message } from '../../../protocol/types';

const message = (
  id: string,
  role: Message<unknown>['role'],
  options: { incomplete?: boolean; stopReason?: string } = {}
): Message<unknown> => ({
  id,
  role,
  content: { type: 'text', content: id, stopReason: options.stopReason },
  timestamp: new Date(0),
  ...(options.incomplete ? { incomplete: true } : {}),
});

const human = (id: string) => message(id, 'user');
const reply = (id: string) => message(id, 'assistant');
const partial = (id: string) =>
  message(id, 'assistant', { incomplete: true, stopReason: 'aborted' });

it('locks exactly the chats whose last message is an aborted partial reply', () => {
  const chats: [label: string, messages: Message<unknown>[], locked: boolean][] = [
    ['empty chat', [], false],
    ['finished reply', [human('m0'), reply('m1')], false],
    ['partial reply', [human('m0'), partial('m1')], true],
    ['partial reply with nothing before it', [partial('m0')], true],
    // The flag marks the partial, whatever stop reason it was saved with.
    [
      'partial reply with a clean stop reason',
      [human('m0'), message('m1', 'assistant', { incomplete: true, stopReason: 'end_turn' })],
      true,
    ],
    [
      'stopped reply without the partial flag',
      [human('m0'), message('m1', 'assistant', { stopReason: 'aborted' })],
      false,
    ],
    // The lock would have refused this follow-up; the predicate only reads the tail.
    ['human message after a partial', [human('m0'), partial('m1'), human('m2')], false],
    // Errors and stops lock managed-loop chats elsewhere (getManagedLoopFollowUpLock).
    ['errored reply', [human('m0'), message('m1', 'assistant', { stopReason: 'error' })], false],
    ['incomplete flag on a human message', [message('m0', 'user', { incomplete: true })], false],
  ];

  for (const [label, messages, locked] of chats) {
    expect.soft(isChatLockedByIncompleteTail(messages), label).toBe(locked);
    let thrown: unknown;
    try {
      assertChatNotLockedByIncompleteTail(messages);
    } catch (err) {
      thrown = err;
    }
    if (locked) {
      expect.soft(thrown, label).toBeInstanceOf(ChatIncompleteTailError);
      expect.soft(thrown, label).toMatchObject({ code: 'CHAT_INCOMPLETE_TAIL' });
    } else {
      expect.soft(thrown, label).toBeUndefined();
    }
  }
});

it('both tail errors reach clients as ProtocolErrors with their own code and message', () => {
  // Transports keep the code only for ProtocolError instances; anything else
  // arrives as INTERNAL_ERROR.
  const errors = [
    {
      ErrorClass: ChatIncompleteTailError,
      name: 'ChatIncompleteTailError',
      code: 'CHAT_INCOMPLETE_TAIL',
      exportedCode: CHAT_INCOMPLETE_TAIL_ERROR_CODE,
      message:
        'The last assistant message was aborted. Resolve the incomplete tail before continuing.',
    },
    {
      ErrorClass: ChatUnansweredTailError,
      name: 'ChatUnansweredTailError',
      code: 'CHAT_UNANSWERED_TAIL',
      exportedCode: CHAT_UNANSWERED_TAIL_ERROR_CODE,
      message:
        'The last turn was stopped or failed. Edit your last message, or roll back to before it, then send.',
    },
  ];

  for (const { ErrorClass, name, code, exportedCode, message: defaultMessage } of errors) {
    const err = new ErrorClass();
    expect.soft(err, name).toBeInstanceOf(ProtocolError);
    expect.soft(exportedCode, name).toBe(code);
    expect
      .soft({ code: err.code, name: err.name, message: err.message }, name)
      .toEqual({ code, name, message: defaultMessage });
    expect.soft(new ErrorClass('custom'), `${name} with a custom message`).toMatchObject({
      code,
      message: 'custom',
    });
  }
});
