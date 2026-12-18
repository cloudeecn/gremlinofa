/**
 * Rewind arithmetic for the providers that own the tool loop (claude-agent,
 * agy). Chats (useChat, ChatRunner, cloneChat), minions (minionTool,
 * GremlinServer's minion rollback, cloneMinionChat) and the follow-up guard
 * all answer "what does the provider's own session keep?" through this module,
 * so the dual-mode boundary can't hold two dialects of one rule. Pure: the
 * frontend imports it too.
 *
 * Neither provider reads our stored transcript. Each keeps its own session,
 * and a rewind repoints the chat or minion row at a stamped turn in it:
 * - claude-agent stamps every assistant with the SDK uuid and the session that
 *   owns it. A rewind sets `claudeAgentResumeAt` (plus the stamped session)
 *   and the next send resumes there.
 * - agy stamps the turn's last ACP `messageId`, which only means something
 *   against the row's current session. A rewind parks that session in
 *   `agyForkFromSessionId` and the next send forks it after the anchor
 *   (`agyForkFromMessageId`), or opens a fresh session when nothing before the
 *   cut is anchored (`null`). Every kept message therefore stays addressable
 *   in the current session, so the next rollback or clone works too.
 *
 * Failed turns (stopped, aborted, errored) are never anchors, so rolling back
 * past one drops it from the provider's context on both providers.
 *
 * Patches carry clears as present keys with `undefined` values: callers route
 * those through an `unset` list, because the JSON wire drops undefined and a
 * `{ x: undefined }` overlay would be a no-op.
 */

import { ownsToolLoop } from '../../protocol/apiDefinition';

/** The message fields a rewind reads. `Message<T>` satisfies it. */
export interface ManagedLoopMessage {
  role: string;
  incomplete?: boolean;
  content?: {
    modelFamily?: string;
    stopReason?: string;
    toolResults?: readonly unknown[];
  };
  metadata?: {
    claudeAgentMessageUuid?: string;
    claudeAgentSessionId?: string;
    agyMessageId?: string;
  };
}

export interface ManagedLoopTailMessage extends ManagedLoopMessage {
  id: string;
}

/** The row fields a rewind reads. `Chat` and `MinionChat` satisfy it. */
export interface ManagedLoopRewindRow {
  claudeAgentSessionId?: string;
  agySessionId?: string;
  agyForkFromSessionId?: string;
  agyForkFromMessageId?: string | null;
}

/**
 * A turn the provider didn't finish: the hard-abort partial (`incomplete`),
 * a stopped or cancelled reply, or an error. Such a turn is never a rewind
 * anchor, even when the provider stamped it.
 */
export function isFailedAssistantTurn(message: ManagedLoopMessage): boolean {
  if (message.role !== 'assistant') return false;
  if (message.incomplete === true) return true;
  const stopReason = message.content?.stopReason;
  return stopReason === 'error' || stopReason === 'aborted' || stopReason === 'cancelled';
}

// ============================================================================
// claude-agent
// ============================================================================

/** An assistant turn the SDK can be resumed to. */
export interface ClaudeAgentRewindAnchor {
  uuid: string;
  /** Owning session, absent on messages written before the stamp existed. */
  sessionId?: string;
}

/** The session/resume fields a claude-agent rewind writes. `undefined` = clear. */
export interface ClaudeAgentRewindPatch {
  claudeAgentResumeAt?: string;
  claudeAgentSessionId?: string;
}

/**
 * Walk backwards from `index` (inclusive) for the most recent finished
 * assistant carrying an SDK uuid, skipping user turns, unstamped legacy
 * assistants and failed turns. Returns undefined when the history holds none.
 */
export function findAssistantAnchorAtOrBefore(
  messages: readonly ManagedLoopMessage[],
  index: number
): ClaudeAgentRewindAnchor | undefined {
  for (let i = Math.min(index, messages.length - 1); i >= 0; i--) {
    const m = messages[i];
    const uuid = m.metadata?.claudeAgentMessageUuid;
    if (m.role === 'assistant' && uuid && !isFailedAssistantTurn(m)) {
      return { uuid, sessionId: m.metadata?.claudeAgentSessionId };
    }
  }
  return undefined;
}

/**
 * Turn an anchor into the row patch.
 *
 * The anchor's stamped session wins when it has one: the anchor may predate a
 * session drop or fork, in which case the row's current session file doesn't
 * contain the uuid at all. Unstamped legacy anchors keep whatever session the
 * row already names and lean on the client's send-time fallback.
 *
 * No anchor means no resumable state, so both fields clear and the next send
 * opens a fresh session with the stored transcript as its only context.
 */
export function rewindPatchFromAnchor(
  anchor: ClaudeAgentRewindAnchor | undefined
): ClaudeAgentRewindPatch {
  if (!anchor) {
    return { claudeAgentSessionId: undefined, claudeAgentResumeAt: undefined };
  }
  return {
    claudeAgentResumeAt: anchor.uuid,
    ...(anchor.sessionId ? { claudeAgentSessionId: anchor.sessionId } : {}),
  };
}

/**
 * claude-agent rewind for deleting messages from `cutoffIndex` onward: the
 * next send resumes at the last finished assistant strictly before it.
 * Returns `{}` for rows with no SDK session.
 */
export function computeClaudeAgentRewindBefore(
  row: Pick<ManagedLoopRewindRow, 'claudeAgentSessionId'>,
  messages: readonly ManagedLoopMessage[],
  cutoffIndex: number
): ClaudeAgentRewindPatch {
  if (!row.claudeAgentSessionId) return {};
  const anchor = findAssistantAnchorAtOrBefore(messages, cutoffIndex - 1);
  console.debug(
    '[managedLoopRewind] claude-agent rewind before %d: resumeAt=%s sessionId=%s',
    cutoffIndex,
    anchor?.uuid ?? '(none)',
    anchor ? (anchor.sessionId ?? '(unstamped)') : '(cleared)'
  );
  return rewindPatchFromAnchor(anchor);
}

/** claude-agent rewind keeping `targetIndex` and dropping everything after it. */
export function computeClaudeAgentRewindKeeping(
  row: Pick<ManagedLoopRewindRow, 'claudeAgentSessionId'>,
  messages: readonly ManagedLoopMessage[],
  targetIndex: number
): ClaudeAgentRewindPatch {
  return computeClaudeAgentRewindBefore(row, messages, targetIndex + 1);
}

// ============================================================================
// agy
// ============================================================================

/** A stamped agy turn the next send can fork after. */
export interface AgyRewindAnchor {
  messageId: string;
  /** Position of the anchor in the scanned messages. */
  index: number;
}

/** The fork fields an agy rewind writes. `undefined` = clear, `null` = fresh session. */
export interface AgyRewindPatch {
  agySessionId?: string;
  agyForkFromSessionId?: string;
  agyForkFromMessageId?: string | null;
}

/**
 * The session a stamp on this row is valid against: the live session, or the
 * pending fork source while a fork waits for the next send.
 */
export function agyCurrentSessionId(row: ManagedLoopRewindRow): string | undefined {
  return row.agySessionId || row.agyForkFromSessionId || undefined;
}

function isAgyAnchor(message: ManagedLoopMessage): boolean {
  return (
    message.role === 'assistant' &&
    !!message.metadata?.agyMessageId &&
    !isFailedAssistantTurn(message)
  );
}

/**
 * A finished agy turn without a stamp: written before agy turns were stamped.
 * agy holds it in the session, but no rewind can land after it.
 */
export function isLegacyAgyTurn(message: ManagedLoopMessage): boolean {
  return (
    message.role === 'assistant' &&
    message.content?.modelFamily === 'agy' &&
    !message.metadata?.agyMessageId &&
    !isFailedAssistantTurn(message)
  );
}

/**
 * Walk backwards from `index` (inclusive) for the most recent finished agy
 * turn carrying an `agyMessageId`, skipping failed turns.
 */
export function findAgyAnchorAtOrBefore(
  messages: readonly ManagedLoopMessage[],
  index: number
): AgyRewindAnchor | undefined {
  for (let i = Math.min(index, messages.length - 1); i >= 0; i--) {
    const messageId = messages[i].metadata?.agyMessageId;
    if (messageId && isAgyAnchor(messages[i])) return { messageId, index: i };
  }
  return undefined;
}

/**
 * Legacy block: a kept legacy agy turn after the anchor (or anywhere, with no
 * anchor) would vanish from agy's context while the transcript still shows
 * it. Non-agy assistants, DUMMY hook turns and failed turns never block.
 */
export function isAgyRewindBlocked(
  messages: readonly ManagedLoopMessage[],
  anchor: AgyRewindAnchor | undefined,
  lastKeptIndex: number
): boolean {
  const last = Math.min(lastKeptIndex, messages.length - 1);
  for (let i = (anchor?.index ?? -1) + 1; i <= last; i++) {
    if (isLegacyAgyTurn(messages[i])) return true;
  }
  return false;
}

/**
 * The agy fork fields for an anchor: unset the live session, fork the current
 * one after the anchor, or open a fresh session (`null`) when there is none.
 * A pending fork keeps its source and only moves the fork point. `{}` for rows
 * with no agy lineage.
 */
export function agyRewindPatchFromAnchor(
  row: ManagedLoopRewindRow,
  anchor: AgyRewindAnchor | undefined
): AgyRewindPatch {
  const current = agyCurrentSessionId(row);
  if (!current) return {};
  return {
    agySessionId: undefined,
    agyForkFromSessionId: current,
    agyForkFromMessageId: anchor?.messageId ?? null,
  };
}

/**
 * agy rewind for deleting messages from `cutoffIndex` onward. A blocked
 * rewind returns an empty patch, so applying `patch` regardless of `blocked`
 * keeps today's fork-only behaviour.
 */
export function computeAgyRewindBefore(
  row: ManagedLoopRewindRow,
  messages: readonly ManagedLoopMessage[],
  cutoffIndex: number
): { patch: AgyRewindPatch; blocked: boolean } {
  if (!agyCurrentSessionId(row)) return { patch: {}, blocked: false };
  const anchor = findAgyAnchorAtOrBefore(messages, cutoffIndex - 1);
  if (isAgyRewindBlocked(messages, anchor, cutoffIndex - 1)) {
    return { patch: {}, blocked: true };
  }
  return { patch: agyRewindPatchFromAnchor(row, anchor), blocked: false };
}

/**
 * `computeAgyRewindBefore(row, messages, cut).blocked` for every cut from 0 to
 * `messages.length`, in one pass. Index `i + 1` answers "rewind keeping
 * message `i`". For per-message UI gating without an O(n²) scan.
 */
export function computeAgyRewindBlockedByCut(
  row: ManagedLoopRewindRow,
  messages: readonly ManagedLoopMessage[]
): boolean[] {
  const blocked = new Array<boolean>(messages.length + 1).fill(false);
  if (!agyCurrentSessionId(row)) return blocked;
  let anchorIndex = -1;
  let legacyIndex = -1;
  for (let i = 0; i < messages.length; i++) {
    if (isAgyAnchor(messages[i])) anchorIndex = i;
    else if (isLegacyAgyTurn(messages[i])) legacyIndex = i;
    blocked[i + 1] = legacyIndex > anchorIndex;
  }
  return blocked;
}

// ============================================================================
// Combined
// ============================================================================

export type ManagedLoopRewindPatch = ClaudeAgentRewindPatch & AgyRewindPatch;

export interface ManagedLoopRewind {
  /**
   * claude-agent and agy fields to write, each half gated on its own lineage.
   * Undefined-valued keys are clears. Omits the agy half when `blocked`.
   */
  patch: ManagedLoopRewindPatch;
  /** The agy legacy block: the rewind must not be offered or performed. */
  blocked: boolean;
}

/**
 * Rewind for deleting messages from `cutoffIndex` onward (edit a message, roll
 * back to before it, re-send it).
 */
export function computeManagedLoopRewindBefore(
  row: ManagedLoopRewindRow,
  messages: readonly ManagedLoopMessage[],
  cutoffIndex: number
): ManagedLoopRewind {
  const agy = computeAgyRewindBefore(row, messages, cutoffIndex);
  if (agy.blocked) {
    console.debug(
      '[managedLoopRewind] agy rewind before %d blocked by an unstamped agy turn',
      cutoffIndex
    );
  } else if (agy.patch.agyForkFromSessionId) {
    console.debug(
      '[managedLoopRewind] agy rewind before %d: fork %s at %s',
      cutoffIndex,
      agy.patch.agyForkFromSessionId,
      agy.patch.agyForkFromMessageId ?? '(fresh session)'
    );
  }
  return {
    patch: { ...computeClaudeAgentRewindBefore(row, messages, cutoffIndex), ...agy.patch },
    blocked: agy.blocked,
  };
}

/**
 * Split a patch for `patchChat(id, fields, { unset })`: undefined-valued keys
 * become `unset` entries, everything else (`null` included) stays a field.
 */
export function splitManagedLoopRewindPatch(patch: ManagedLoopRewindPatch): {
  fields: ManagedLoopRewindPatch;
  unset: (keyof ManagedLoopRewindPatch)[];
} {
  const fields: ManagedLoopRewindPatch = {};
  const unset: (keyof ManagedLoopRewindPatch)[] = [];
  for (const key of Object.keys(patch) as (keyof ManagedLoopRewindPatch)[]) {
    if (patch[key] === undefined) unset.push(key);
    else (fields as Record<string, unknown>)[key] = patch[key];
  }
  return { fields, unset };
}

/** Rewind keeping `targetIndex` and dropping everything after it (rollback). */
export function computeManagedLoopRewindKeeping(
  row: ManagedLoopRewindRow,
  messages: readonly ManagedLoopMessage[],
  targetIndex: number
): ManagedLoopRewind {
  return computeManagedLoopRewindBefore(row, messages, targetIndex + 1);
}

// ============================================================================
// Clones
// ============================================================================

/**
 * agy lineage of a clone that keeps messages 0..`lastKeptIndex` of `source`:
 * - `none`: the source has no agy lineage; write no agy fields.
 * - `fork`: the clone gets `agyForkFromSessionId` / `agyForkFromMessageId`
 *   (and no `agySessionId`) and keeps the model. `agyForkFromMessageId` is
 *   undefined for a whole-session fork.
 * - `unavailable`: a mid-history cut behind a legacy agy turn; the clone gets
 *   `agyUnavailable` and drops the agy model.
 */
export type AgyCloneLineage =
  | { kind: 'none' }
  | {
      kind: 'fork';
      agyForkFromSessionId: string;
      agyForkFromMessageId: string | null | undefined;
    }
  | { kind: 'unavailable' };

export function computeAgyCloneLineage(
  source: ManagedLoopRewindRow,
  messages: readonly ManagedLoopMessage[],
  lastKeptIndex: number
): AgyCloneLineage {
  const current = agyCurrentSessionId(source);
  if (!current) return { kind: 'none' };
  const anchor = findAgyAnchorAtOrBefore(messages, lastKeptIndex);
  if (!isAgyRewindBlocked(messages, anchor, lastKeptIndex)) {
    return {
      kind: 'fork',
      agyForkFromSessionId: current,
      agyForkFromMessageId: anchor?.messageId ?? null,
    };
  }
  if (lastKeptIndex >= messages.length - 1) {
    // Legacy tip: fork the whole session, or copy a pending fork as it stands.
    return {
      kind: 'fork',
      agyForkFromSessionId: current,
      agyForkFromMessageId: source.agySessionId ? undefined : source.agyForkFromMessageId,
    };
  }
  return { kind: 'unavailable' };
}

// ============================================================================
// Follow-up lock
// ============================================================================

/**
 * Why a managed-loop chat can't take a plain follow-up: the last human
 * message got no reply (`unanswered`), or its turn was stopped or failed.
 * The fix is to edit that message, or roll back to before it.
 */
export interface ManagedLoopTailLock {
  kind: 'unanswered' | 'stopped' | 'failed';
  humanMessageId: string;
  humanMessageIndex: number;
}

/** A message the user typed, as opposed to a stored tool-result turn. */
function isHumanMessage(message: ManagedLoopMessage): boolean {
  return message.role === 'user' && !message.content?.toolResults?.length;
}

/**
 * The tail lock, ignoring provider and legacy rules (see
 * `getManagedLoopFollowUpLock` for the full guard).
 *
 * A DUMMY hook that answers `'user'` stops the loop before any API call and
 * stores nothing, so the tail it leaves is just the message the hook saw: a
 * tool-result turn after the hook's own tool calls (never a lock), or the
 * human message itself. The latter only tells apart by the chat's
 * `activeHook`, so a human tail in a hooked chat doesn't lock either.
 */
export function getManagedLoopTailLock(
  messages: readonly ManagedLoopTailMessage[],
  options?: { activeHook?: string | null }
): ManagedLoopTailLock | null {
  const tailIndex = messages.length - 1;
  if (tailIndex < 0) return null;
  const tail = messages[tailIndex];

  if (tail.role === 'user') {
    if (!isHumanMessage(tail) || options?.activeHook) return null;
    return { kind: 'unanswered', humanMessageId: tail.id, humanMessageIndex: tailIndex };
  }

  if (!isFailedAssistantTurn(tail)) return null;
  const kind =
    tail.incomplete !== true && tail.content?.stopReason === 'error' ? 'failed' : 'stopped';
  for (let i = tailIndex - 1; i >= 0; i--) {
    if (isHumanMessage(messages[i])) {
      return { kind, humanMessageId: messages[i].id, humanMessageIndex: i };
    }
  }
  return null;
}

export interface ManagedLoopFollowUpRow extends ManagedLoopRewindRow {
  /** The chat's DUMMY hook; see `getManagedLoopTailLock`. */
  activeHook?: string;
}

/**
 * The lock that refuses a plain follow-up (`CHAT_UNANSWERED_TAIL`), or null.
 * Only providers that own the tool loop lock. On agy, a lock whose
 * rewind-before is blocked (legacy agy history) is dropped so those chats keep
 * today's behaviour instead of getting stuck. Other providers ignore the agy
 * block: the rewind they apply leaves the agy half out and still works. The
 * engine guard and the frontend banner both call this.
 */
export function getManagedLoopFollowUpLock(
  apiType: string | undefined,
  row: ManagedLoopFollowUpRow,
  messages: readonly ManagedLoopTailMessage[]
): ManagedLoopTailLock | null {
  if (!apiType || !ownsToolLoop(apiType)) return null;
  const lock = getManagedLoopTailLock(messages, { activeHook: row.activeHook });
  if (!lock) return null;
  if (apiType === 'agy' && computeAgyRewindBefore(row, messages, lock.humanMessageIndex).blocked) {
    return null;
  }
  return lock;
}
