/**
 * Per-message actions for chats and minions with agy lineage. agy keeps the
 * conversation in its own session, so Edit and Rollback are offered only
 * where the next send can fork that session at the cut
 * (`computeAgyRewindBlockedByCut`): a finished agy turn from before turns were
 * stamped would otherwise vanish from agy's context while still on screen.
 *
 * The sets are module constants and the map is rebuilt only when the messages
 * or the lineage change, so memoized bubbles keep their props.
 */

import type { Message } from '../../../shared/protocol/types';
import {
  agyCurrentSessionId,
  computeAgyRewindBlockedByCut,
  type ManagedLoopRewindRow,
} from '../../../shared/engine/lib/managedLoopRewind';
import { isToolResultMessage } from '../../lib/messageFormatters';
import type { MessageAction, MessageActionsById } from './types';

const EDIT_AND_FORK: ReadonlySet<MessageAction> = new Set(['edit', 'fork']);
const FORK_ONLY: ReadonlySet<MessageAction> = new Set(['fork']);
const ROLLBACK_ONLY: ReadonlySet<MessageAction> = new Set(['rollback']);
const NO_ACTIONS: ReadonlySet<MessageAction> = new Set();

/**
 * `undefined` for rows with no agy lineage (the list-wide actions apply).
 * Otherwise, per message:
 * - a typed user message: Edit unless the cut before it is blocked, and Fork
 *   in `chat` scope. Never Rollback: it would leave the message unanswered,
 *   which agy refuses to follow up on (as claude-agent chats hide it).
 * - an assistant or tool-result message: Rollback unless the cut after it is
 *   blocked.
 *
 * `minion` scope has no Edit or Fork flow, so its user messages get nothing.
 */
export function agyMessageActions(
  row: Pick<ManagedLoopRewindRow, 'agySessionId' | 'agyForkFromSessionId'>,
  messages: readonly Message<unknown>[],
  scope: 'chat' | 'minion'
): MessageActionsById | undefined {
  if (!agyCurrentSessionId(row)) return undefined;
  const blockedByCut = computeAgyRewindBlockedByCut(row, messages);
  const actionsById = new Map<string, ReadonlySet<MessageAction>>();
  messages.forEach((message, index) => {
    if (message.role === 'user' && !isToolResultMessage(message)) {
      if (scope === 'minion') actionsById.set(message.id, NO_ACTIONS);
      else actionsById.set(message.id, blockedByCut[index] ? FORK_ONLY : EDIT_AND_FORK);
    } else {
      actionsById.set(message.id, blockedByCut[index + 1] ? NO_ACTIONS : ROLLBACK_ONLY);
    }
  });
  return actionsById;
}
