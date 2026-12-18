import { describe, expect, it } from 'vitest';
import type { Message } from '../../../../shared/protocol/types';
import { agyMessageActions } from '../messageActions';
import type { MessageAction } from '../types';

/**
 * One letter per message kind: `u` typed user message, `t` tool-result turn,
 * `s` stamped agy reply, `l` unstamped (pre-stamp) agy reply, `x` stamped agy
 * reply that was stopped, `i` hard-aborted partial, `e` errored agy reply,
 * `a` anthropic reply.
 *
 * The rewind rules care about two of them: `s` is an anchor (a fork can land
 * right after it) and `l` is a legacy turn (no fork can land after it until a
 * later anchor). Failed turns are neither, stamped or not, and other
 * providers' replies never block.
 */
const KIND_LETTERS = 'utslxiea';

function messageOfKind(kind: string, id: string): Message<unknown> {
  const agyReply = (extra: object) =>
    ({
      id,
      role: 'assistant',
      content: { type: 'text', content: 'reply', modelFamily: 'agy' },
      timestamp: new Date(),
      ...extra,
    }) as never;
  const stamp = { metadata: { agyMessageId: `step-${id}` } };
  switch (kind) {
    case 'u':
      return { id, role: 'user', content: { type: 'text', content: 'hi' }, timestamp: new Date() };
    case 't':
      return {
        id,
        role: 'user',
        content: {
          type: 'text',
          content: '',
          renderingContent: [
            {
              category: 'backstage',
              blocks: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
            },
          ],
        },
        timestamp: new Date(),
      } as never;
    case 's':
      return agyReply(stamp);
    case 'l':
      return agyReply({});
    case 'x': {
      const stopped = agyReply(stamp) as Message<unknown>;
      return { ...stopped, content: { ...stopped.content, stopReason: 'aborted' } };
    }
    case 'i':
      return agyReply({ incomplete: true });
    case 'e': {
      const failed = agyReply({}) as Message<unknown>;
      return { ...failed, content: { ...failed.content, stopReason: 'error' } };
    }
    case 'a':
      return {
        id,
        role: 'assistant',
        content: { type: 'text', content: 'reply', modelFamily: 'anthropic' },
        timestamp: new Date(),
      };
    default:
      throw new Error(`unknown kind ${kind}`);
  }
}

/** Every string over the kind letters up to `maxLength`, the empty history included. */
function allHistories(maxLength: number): string[] {
  let level = [''];
  const histories = [''];
  for (let length = 1; length <= maxLength; length++) {
    level = level.flatMap(prefix => [...KIND_LETTERS].map(kind => prefix + kind));
    histories.push(...level);
  }
  return histories;
}

/** A cut keeping `kept` is blocked when a legacy turn has no anchor after it. */
const cutIsBlocked = (kept: string) => /l[^s]*$/.test(kept);

function expectedActions(kinds: string, scope: 'chat' | 'minion'): string[] {
  return [...kinds].map((kind, index) => {
    if (kind === 'u') {
      if (scope === 'minion') return '';
      return cutIsBlocked(kinds.slice(0, index)) ? 'fork' : 'edit,fork';
    }
    return cutIsBlocked(kinds.slice(0, index + 1)) ? '' : 'rollback';
  });
}

const describeSet = (actions: ReadonlySet<MessageAction> | undefined) =>
  actions ? [...actions].sort().join(',') : 'missing';
const showRow = (sets: string[]) => `[${sets.map(set => set || '∅').join(' | ')}]`;

const LINEAGES = {
  'live session': { agySessionId: 'agy-1' },
  'fork pending': { agyForkFromSessionId: 'agy-1' },
};

/** Longer runs, for state that has to carry across many messages. */
const LONG_HISTORIES = ['ulustus', 'uslslsluu', 'ulxuieusu', 'uatulsaltu', 'ullllsu'];

describe('agyMessageActions', () => {
  const histories = [...allHistories(3), ...LONG_HISTORIES];
  const messagesByHistory = new Map(
    histories.map(kinds => [kinds, [...kinds].map((kind, i) => messageOfKind(kind, `${i}${kind}`))])
  );

  it('leaves rows without agy lineage to the list-wide actions', () => {
    const mapped = histories.filter(kinds =>
      agyMessageActions({}, messagesByHistory.get(kinds)!, 'chat')
    );
    expect(mapped, 'histories that got a per-message map').toEqual([]);
  });

  it('matches the cut rule on every short history and some long ones, in both scopes and lineages', () => {
    const mismatches: string[] = [];
    // Each distinct set must be one shared instance, so memoized bubbles keep their props
    const instancesBySignature = new Map<string, Set<ReadonlySet<MessageAction>>>();

    for (const [lineageName, lineage] of Object.entries(LINEAGES)) {
      for (const scope of ['chat', 'minion'] as const) {
        for (const kinds of histories) {
          const messages = messagesByHistory.get(kinds)!;
          const actions = agyMessageActions(lineage, messages, scope);
          if (!actions) {
            mismatches.push(`${scope}/${lineageName}/"${kinds}": no map`);
            continue;
          }
          const actual = messages.map(m => describeSet(actions.get(m.id)));
          const expected = expectedActions(kinds, scope);
          if (actions.size !== messages.length || actual.join('|') !== expected.join('|')) {
            mismatches.push(
              `${scope}/${lineageName}/"${kinds}": got ${showRow(actual)} (${actions.size} entries), want ${showRow(expected)}`
            );
          }
          for (const set of actions.values()) {
            const signature = describeSet(set);
            const instances = instancesBySignature.get(signature) ?? new Set();
            instancesBySignature.set(signature, instances.add(set));
          }
        }
      }
    }

    expect(mismatches.slice(0, 20), `${mismatches.length} mismatching histories`).toEqual([]);
    expect(
      Object.fromEntries(
        [...instancesBySignature].map(([signature, sets]) => [signature, sets.size])
      )
    ).toEqual({ '': 1, fork: 1, 'edit,fork': 1, rollback: 1 });
  });
});
