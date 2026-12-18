/**
 * Every rewind rule is checked against an oracle that reads the generator's
 * turn specs (who replied, stamped or not, how the turn ended), never the
 * stored fields the implementation inspects. The corpus is the hand-made
 * histories the rules were written against plus seeded random ones, and each
 * function runs at every cut, target and prefix of each.
 */

import { afterAll, beforeAll, expect, expectTypeOf, it } from 'vitest';
import {
  agyCurrentSessionId,
  agyRewindPatchFromAnchor,
  computeAgyCloneLineage,
  computeAgyRewindBefore,
  computeAgyRewindBlockedByCut,
  computeClaudeAgentRewindKeeping,
  computeManagedLoopRewindBefore,
  computeManagedLoopRewindKeeping,
  findAgyAnchorAtOrBefore,
  findAssistantAnchorAtOrBefore,
  getManagedLoopFollowUpLock,
  getManagedLoopTailLock,
  isAgyRewindBlocked,
  isFailedAssistantTurn,
  isLegacyAgyTurn,
  rewindPatchFromAnchor,
  splitManagedLoopRewindPatch,
  type AgyCloneLineage,
  type ManagedLoopFollowUpRow,
  type ManagedLoopRewindPatch,
  type ManagedLoopRewindRow,
  type ManagedLoopTailLock,
  type ManagedLoopTailMessage,
} from '../managedLoopRewind';
import type { Chat, Message, MessageMetadata, MinionChat } from '../../../protocol/types';

// A spy would record the thousands of rewind traces the checks below print.
const consoleDebug = console.debug;
beforeAll(() => {
  console.debug = () => {};
});
afterAll(() => {
  console.debug = consoleDebug;
});

// ============================================================================
// Histories
// ============================================================================

/**
 * How a reply ended, as stored. `incomplete+aborted` is the partial the abort
 * path saves; `incomplete` alone has a clean stop reason, so only the flag
 * marks it failed.
 */
type Outcome =
  | 'end_turn'
  | 'max_tokens'
  | 'error'
  | 'aborted'
  | 'cancelled'
  | 'incomplete'
  | 'incomplete+aborted'
  | 'incomplete+error';

const FAILED_OUTCOMES: readonly Outcome[] = [
  'error',
  'aborted',
  'cancelled',
  'incomplete',
  'incomplete+aborted',
  'incomplete+error',
];

const STORED_OUTCOME: Record<Outcome, { stopReason: string; incomplete?: true }> = {
  end_turn: { stopReason: 'end_turn' },
  max_tokens: { stopReason: 'max_tokens' },
  error: { stopReason: 'error' },
  aborted: { stopReason: 'aborted' },
  cancelled: { stopReason: 'cancelled' },
  incomplete: { stopReason: 'end_turn', incomplete: true },
  'incomplete+aborted': { stopReason: 'aborted', incomplete: true },
  'incomplete+error': { stopReason: 'error', incomplete: true },
};

type Turn =
  | { kind: 'human' }
  | { kind: 'toolResults' }
  | { kind: 'dummy' }
  | { kind: 'anthropic'; outcome: Outcome }
  | { kind: 'claude-agent'; stamp: 'uuid+session' | 'uuid' | 'none'; outcome: Outcome }
  | { kind: 'agy'; stamped: boolean; outcome: Outcome };

/**
 * One token per message: `H` human, `T` tool results, `D` DUMMY hook reply,
 * `X` anthropic reply, `Cs` claude-agent stamped with uuid and session, `Cu`
 * uuid only (before session stamps), `C` unstamped, `A+` agy stamped, `A`
 * unstamped (before agy stamps). `/outcome` sets how a reply ended.
 */
function parseTurn(token: string): Turn {
  const [base, outcomeToken = 'end_turn'] = token.split('/');
  const outcome = outcomeToken as Outcome;
  if (!(outcome in STORED_OUTCOME)) throw new Error(`unknown outcome in ${token}`);
  switch (base) {
    case 'H':
      return { kind: 'human' };
    case 'T':
      return { kind: 'toolResults' };
    case 'D':
      return { kind: 'dummy' };
    case 'X':
      return { kind: 'anthropic', outcome };
    case 'Cs':
      return { kind: 'claude-agent', stamp: 'uuid+session', outcome };
    case 'Cu':
      return { kind: 'claude-agent', stamp: 'uuid', outcome };
    case 'C':
      return { kind: 'claude-agent', stamp: 'none', outcome };
    case 'A+':
      return { kind: 'agy', stamped: true, outcome };
    case 'A':
      return { kind: 'agy', stamped: false, outcome };
  }
  throw new Error(`unknown turn ${token}`);
}

const at = new Date(0);

function storedMessage(turn: Turn, i: number): Message<unknown> {
  const id = `m${i}`;
  if (turn.kind === 'human') {
    return { id, role: 'user', content: { type: 'text', content: 'hi' }, timestamp: at };
  }
  if (turn.kind === 'toolResults') {
    return {
      id,
      role: 'user',
      content: {
        type: 'text',
        content: '',
        toolResults: [{ type: 'tool_result', tool_use_id: `tu${i}`, content: 'ok' }],
      },
      timestamp: at,
    };
  }
  const { stopReason, incomplete } =
    STORED_OUTCOME[turn.kind === 'dummy' ? 'end_turn' : turn.outcome];
  const metadata: MessageMetadata = {};
  if (turn.kind === 'claude-agent' && turn.stamp !== 'none') {
    metadata.claudeAgentMessageUuid = `uuid-${i}`;
    if (turn.stamp === 'uuid+session') metadata.claudeAgentSessionId = `cs-${i}`;
  }
  if (turn.kind === 'agy' && turn.stamped) metadata.agyMessageId = `step-${i}`;
  return {
    id,
    role: 'assistant',
    content: {
      type: 'text',
      content: 'reply',
      modelFamily: turn.kind === 'dummy' ? 'ds01-dummy-system' : turn.kind,
      stopReason,
    },
    timestamp: at,
    ...(incomplete ? { incomplete } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

/** mulberry32: a fixed seed keeps the random corpus the same on every run. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomNotation(random: () => number): string {
  const pick = <T>(options: readonly T[]): T => options[Math.floor(random() * options.length)];
  const replies = pick([
    ['Cs', 'Cs', 'Cu', 'C'],
    ['A+', 'A+', 'A'],
    ['Cs', 'Cu', 'C', 'A+', 'A', 'X'],
  ]);
  const tokens: string[] = [];
  const length = Math.floor(random() * 10);
  for (let i = 0; i < length; i++) {
    const roll = random();
    if (roll < 0.35) tokens.push('H');
    else if (roll < 0.42) tokens.push('T');
    else if (roll < 0.47) tokens.push('D');
    else {
      const outcome =
        random() < 0.35 ? `/${pick(FAILED_OUTCOMES)}` : random() < 0.1 ? '/max_tokens' : '';
      tokens.push(pick(replies) + outcome);
    }
  }
  return tokens.join(' ');
}

/**
 * The histories the example tests this file replaces were built on: failed
 * stamped turns, legacy agy turns on either side of an anchor, DUMMY rounds,
 * a chat that moved from agy to claude-agent, replies cut at max_tokens
 * (finished, not failed), and a legacy reply between the last human message
 * and a failed tail.
 */
const HAND_MADE = [
  '',
  'Cs C H',
  'Cu',
  'H Cs H Cs/error H Cs/incomplete+aborted',
  'H A+ H A H A+/error',
  'H A+ H A+ H',
  'H A+ H A H',
  'H A H A+ H',
  'H A/error A/incomplete+aborted D X H',
  'H A H A+ H A H A/error H A+',
  'H Cs A+ H',
  'H Cu A H',
  'H A+ H A+ H A/error',
  'H A H A',
  'A+ H',
  'H D T A/incomplete',
  'H A/aborted',
  'H Cs/cancelled',
  'H Cs/error',
  'H A/incomplete+error',
  'A/error',
  'H A+ H A/error',
  'H A H A/error',
  'H A H Cs H C/incomplete',
  'H X/error',
  'H A+/max_tokens H Cs/max_tokens',
  'H A+ H A A/error',
];

const random = seededRandom(0x5eed);
const parseHistory = (notation: string) => notation.split(' ').filter(Boolean).map(parseTurn);
const storedHistory = (notation: string) => parseHistory(notation).map(storedMessage);

// A 200-history corpus passed too; ten keep the file quick.
const HISTORIES = [...HAND_MADE, ...Array.from({ length: 10 }, () => randomNotation(random))].map(
  notation => {
    const turns = parseHistory(notation);
    return { notation: notation || '(empty)', turns, messages: turns.map(storedMessage) };
  }
);

const ROWS: Record<string, ManagedLoopRewindRow> = {
  'no lineage': {},
  'claude-agent': { claudeAgentSessionId: 'C-live' },
  'agy live': { agySessionId: 'S-live' },
  'agy fork pending at a turn': { agyForkFromSessionId: 'S-src', agyForkFromMessageId: 'step-0' },
  'claude-agent + agy': { claudeAgentSessionId: 'C-live', agySessionId: 'S-live' },
};

/** Rows that differ from the ones above only in what a clone copies or ignores. */
const CLONE_ROWS: Record<string, ManagedLoopRewindRow> = {
  ...ROWS,
  'agy live, stale fork source': {
    agySessionId: 'S-live',
    agyForkFromSessionId: 'S-src',
    agyForkFromMessageId: 'step-0',
  },
  'agy fork pending, fresh session': { agyForkFromSessionId: 'S-src', agyForkFromMessageId: null },
  'agy fork pending, whole session': { agyForkFromSessionId: 'S-src' },
};

// ============================================================================
// Oracle: the rules, read off the turn specs
// ============================================================================

const isReply = (turn: Turn) =>
  turn.kind !== 'human' && turn.kind !== 'toolResults' && turn.kind !== 'dummy';
const isFailed = (turn: Turn) =>
  isReply(turn) && FAILED_OUTCOMES.includes((turn as { outcome: Outcome }).outcome);
const isClaudeAnchor = (turn: Turn) =>
  turn.kind === 'claude-agent' && turn.stamp !== 'none' && !isFailed(turn);
const isAgyAnchor = (turn: Turn) => turn.kind === 'agy' && turn.stamped && !isFailed(turn);
const isLegacyAgy = (turn: Turn) => turn.kind === 'agy' && !turn.stamped && !isFailed(turn);
const isFailedStamped = (turn: Turn) =>
  isFailed(turn) &&
  ((turn.kind === 'claude-agent' && turn.stamp !== 'none') ||
    (turn.kind === 'agy' && turn.stamped));

/** The kept turns of a cut: `turns[0..cut-1]`. */
const keptBefore = (turns: Turn[], cut: number) => turns.slice(0, Math.max(cut, 0));

function expectedClaudeAnchor(turns: Turn[], index: number) {
  const anchor = keptBefore(turns, index + 1).findLastIndex(isClaudeAnchor);
  if (anchor < 0) return undefined;
  const turn = turns[anchor] as Extract<Turn, { kind: 'claude-agent' }>;
  return {
    uuid: `uuid-${anchor}`,
    sessionId: turn.stamp === 'uuid+session' ? `cs-${anchor}` : undefined,
  };
}

function expectedClaudePatch(turns: Turn[], cut: number): ManagedLoopRewindPatch {
  const anchor = expectedClaudeAnchor(turns, cut - 1);
  if (!anchor) return { claudeAgentSessionId: undefined, claudeAgentResumeAt: undefined };
  return anchor.sessionId
    ? { claudeAgentResumeAt: anchor.uuid, claudeAgentSessionId: anchor.sessionId }
    : { claudeAgentResumeAt: anchor.uuid };
}

/** The live session, else the pending fork source. */
const expectedCurrentAgySession = (row: ManagedLoopRewindRow) =>
  row.agySessionId ?? row.agyForkFromSessionId;

function expectedAgyAnchor(turns: Turn[], index: number) {
  const anchor = keptBefore(turns, index + 1).findLastIndex(isAgyAnchor);
  return anchor < 0 ? undefined : { messageId: `step-${anchor}`, index: anchor };
}

/** A legacy agy turn kept after the anchor (or anywhere, without one). */
function expectedAgyBlocked(turns: Turn[], lastKept: number): boolean {
  const kept = keptBefore(turns, lastKept + 1);
  const anchor = kept.findLastIndex(isAgyAnchor);
  return kept.slice(anchor + 1).some(isLegacyAgy);
}

/** The history's side of the rules at one cut, shared by every row. */
function factsAtCut(turns: Turn[], cut: number) {
  const kept = keptBefore(turns, cut);
  const claudeAnchor = kept.findLastIndex(isClaudeAnchor);
  const agyAnchor = expectedAgyAnchor(turns, cut - 1);
  const afterAgyAnchor = kept.slice((agyAnchor?.index ?? -1) + 1);
  return {
    claudePatch: expectedClaudePatch(turns, cut),
    agyAnchor,
    agyBlocked: expectedAgyBlocked(turns, cut - 1),
    // For the reach report only.
    claudeSkipsFailedStamp: kept
      .slice(claudeAnchor + 1)
      .some(turn => turn.kind === 'claude-agent' && isFailedStamped(turn)),
    agySkipsFailedStamp: afterAgyAnchor.some(turn => turn.kind === 'agy' && isFailedStamped(turn)),
    agyLegacyBeforeAnchor: !!agyAnchor && kept.slice(0, agyAnchor.index).some(isLegacyAgy),
  };
}

/** Each half gated on its own lineage; a blocked agy half is withheld. */
function expectedRewind(row: ManagedLoopRewindRow, facts: ReturnType<typeof factsAtCut>) {
  const current = expectedCurrentAgySession(row);
  const claudeAgent = row.claudeAgentSessionId ? facts.claudePatch : {};
  const fork: ManagedLoopRewindPatch = current
    ? {
        agySessionId: undefined,
        agyForkFromSessionId: current,
        agyForkFromMessageId: facts.agyAnchor?.messageId ?? null,
      }
    : {};
  const blocked = !!current && facts.agyBlocked;
  const agy = { patch: blocked ? {} : fork, blocked };
  return { claudeAgent, fork, agy, both: { patch: { ...claudeAgent, ...agy.patch }, blocked } };
}

function expectedClone(
  row: ManagedLoopRewindRow,
  turns: Turn[],
  lastKept: number
): AgyCloneLineage {
  const current = expectedCurrentAgySession(row);
  if (!current) return { kind: 'none' };
  if (!expectedAgyBlocked(turns, lastKept)) {
    return {
      kind: 'fork',
      agyForkFromSessionId: current,
      agyForkFromMessageId: expectedAgyAnchor(turns, lastKept)?.messageId ?? null,
    };
  }
  if (lastKept < turns.length - 1) return { kind: 'unavailable' };
  // A legacy tip forks the whole live session, or copies a pending fork as is.
  return {
    kind: 'fork',
    agyForkFromSessionId: current,
    agyForkFromMessageId: row.agySessionId ? undefined : row.agyForkFromMessageId,
  };
}

function expectedTailLock(turns: Turn[], hooked: boolean): ManagedLoopTailLock | null {
  const tailIndex = turns.length - 1;
  const tail = turns[tailIndex];
  if (!tail) return null;
  if (tail.kind === 'human') {
    return hooked
      ? null
      : { kind: 'unanswered', humanMessageId: `m${tailIndex}`, humanMessageIndex: tailIndex };
  }
  if (!isFailed(tail)) return null;
  const human = turns.findLastIndex(turn => turn.kind === 'human');
  if (human < 0) return null;
  const kind = (tail as { outcome: Outcome }).outcome === 'error' ? 'failed' : 'stopped';
  return { kind, humanMessageId: `m${human}`, humanMessageIndex: human };
}

function expectedFollowUpLock(
  apiType: string | undefined,
  row: ManagedLoopFollowUpRow,
  turns: Turn[]
): ManagedLoopTailLock | null {
  if (apiType !== 'claude-agent' && apiType !== 'agy') return null;
  const lock = expectedTailLock(turns, !!row.activeHook);
  if (!lock) return null;
  // Legacy agy chats keep the old behaviour rather than getting stuck.
  const agyBlocked = expectedAgyBlocked(turns, lock.humanMessageIndex - 1);
  if (apiType === 'agy' && expectedCurrentAgySession(row) && agyBlocked) return null;
  return lock;
}

// ============================================================================
// Checking
// ============================================================================

/** toStrictEqual's notion of equal: a key holding `undefined` is not a missing key. */
function strictlyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const keys = Object.keys(aRecord);
  return (
    keys.length === Object.keys(bRecord).length &&
    keys.every(key => Object.hasOwn(bRecord, key) && strictlyEqual(aRecord[key], bRecord[key]))
  );
}

/**
 * `expect.soft(actual, label).toStrictEqual(expected)`, minus the matcher's
 * cost on the thousands of cases that agree.
 */
function checkCase(label: string, actual: unknown, expected: unknown): void {
  if (!strictlyEqual(actual, expected)) expect.soft(actual, label).toStrictEqual(expected);
}

function expectAllReached(rules: readonly string[], reached: ReadonlySet<string>): void {
  expect(
    rules.filter(rule => !reached.has(rule)),
    'rules no case in the corpus reached'
  ).toEqual([]);
}

/** What `patchChat(id, fields, { unset })` leaves on the row. */
function applyRewind<Row extends ManagedLoopRewindRow>(
  row: Row,
  patch: ManagedLoopRewindPatch
): Row {
  const { fields, unset } = splitManagedLoopRewindPatch(patch);
  const next = { ...row, ...fields };
  for (const key of unset) delete next[key];
  return next;
}

// ============================================================================
// Tests
// ============================================================================

it('takes chats, minion chats and stored messages as they are', () => {
  expectTypeOf<Chat>().toExtend<ManagedLoopFollowUpRow>();
  expectTypeOf<MinionChat>().toExtend<ManagedLoopFollowUpRow>();
  expectTypeOf<Message<unknown>>().toExtend<ManagedLoopTailMessage>();
  const { fields, unset } = splitManagedLoopRewindPatch({});
  expectTypeOf(fields).toExtend<Partial<Chat>>();
  expectTypeOf(unset).toExtend<(keyof Chat)[]>();

  // `content` and `metadata` are optional: a projection without them reads as
  // a finished turn of no known provider, and the stamps it does carry count.
  const bare: ManagedLoopTailMessage[] = [
    { id: 'm0', role: 'user' },
    {
      id: 'm1',
      role: 'assistant',
      metadata: { claudeAgentMessageUuid: 'uuid-1', claudeAgentSessionId: 'cs-1' },
    },
    { id: 'm2', role: 'assistant', metadata: { agyMessageId: 'step-2' } },
    { id: 'm3', role: 'assistant' },
  ];
  expect(bare.map(m => [isFailedAssistantTurn(m), isLegacyAgyTurn(m)])).toEqual(
    bare.map(() => [false, false])
  );
  expect(
    computeManagedLoopRewindKeeping({ claudeAgentSessionId: 'C', agySessionId: 'S' }, bare, 3)
  ).toStrictEqual({
    patch: {
      claudeAgentResumeAt: 'uuid-1',
      claudeAgentSessionId: 'cs-1',
      agySessionId: undefined,
      agyForkFromSessionId: 'S',
      agyForkFromMessageId: 'step-2',
    },
    blocked: false,
  });
  expect(computeAgyRewindBlockedByCut({ agySessionId: 'S' }, bare)).toEqual(
    [...bare, null].map(() => false)
  );
  expect(getManagedLoopTailLock(bare)).toBeNull();
  expect(getManagedLoopTailLock(bare.slice(0, 1))).toEqual({
    kind: 'unanswered',
    humanMessageId: 'm0',
    humanMessageIndex: 0,
  });
});

it('reads failed turns, legacy agy turns and anchors at every index', () => {
  for (const { notation, turns, messages } of HISTORIES) {
    turns.forEach((turn, i) => {
      checkCase(`${notation} | m${i} failed`, isFailedAssistantTurn(messages[i]), isFailed(turn));
      checkCase(`${notation} | m${i} legacy agy`, isLegacyAgyTurn(messages[i]), isLegacyAgy(turn));
    });
    // -1 and past the end too: callers pass `cut - 1` and clamp nothing.
    for (let index = -1; index <= turns.length + 1; index++) {
      const label = `${notation} | index ${index}`;
      const claudeAnchor = findAssistantAnchorAtOrBefore(messages, index);
      checkCase(`${label} | claude-agent anchor`, claudeAnchor, expectedClaudeAnchor(turns, index));
      checkCase(
        `${label} | claude-agent patch from it`,
        rewindPatchFromAnchor(claudeAnchor),
        expectedClaudePatch(turns, index + 1)
      );
      const agyAnchor = findAgyAnchorAtOrBefore(messages, index);
      checkCase(`${label} | agy anchor`, agyAnchor, expectedAgyAnchor(turns, index));
      // Unlike the rewinds, the bare patch ignores the legacy block.
      const facts = factsAtCut(turns, index + 1);
      for (const rowName of ['no lineage', 'agy fork pending at a turn']) {
        checkCase(
          `${label} | agy patch from it, ${rowName}`,
          agyRewindPatchFromAnchor(ROWS[rowName], agyAnchor),
          expectedRewind(ROWS[rowName], facts).fork
        );
      }
      checkCase(
        `${label} | blocked`,
        isAgyRewindBlocked(messages, agyAnchor, index),
        expectedAgyBlocked(turns, index)
      );
      checkCase(
        `${label} | blocked without an anchor`,
        isAgyRewindBlocked(messages, undefined, index),
        keptBefore(turns, index + 1).some(isLegacyAgy)
      );
    }
  }
});

it('rewinds every cut to the newest finished stamped turn before it, on both providers', () => {
  const RULES = [
    'claude-agent resumes in the anchor session',
    'claude-agent resumes in the row session (uuid-only stamp)',
    'claude-agent drops its session (no anchor)',
    'claude-agent steps over a failed stamped turn',
    'agy forks after the anchor',
    'agy forks a fresh session (no anchor)',
    'agy steps over a failed stamped turn',
    'agy blocked by a legacy turn after the anchor',
    'agy legacy turn before the anchor does not block',
    'a pending fork keeps its source and moves the fork point',
    'both halves in one patch',
    'blocked agy half, claude-agent half kept',
    'a second rollback on the rolled-back row',
  ] as const;
  const reached = new Set<string>();

  for (const { notation, turns, messages } of HISTORIES) {
    const facts = Array.from({ length: turns.length + 1 }, (_, cut) => factsAtCut(turns, cut));
    for (const [rowName, row] of Object.entries(ROWS)) {
      const current = expectedCurrentAgySession(row);
      checkCase(
        `${notation} | ${rowName} | blocked by cut`,
        computeAgyRewindBlockedByCut(row, messages),
        facts.map(atCut => expectedRewind(row, atCut).agy.blocked)
      );

      for (let cut = 0; cut <= turns.length; cut++) {
        const label = `${notation} | ${rowName} | cut ${cut}`;
        const { claudeAgent, agy, both } = expectedRewind(row, facts[cut]);

        // On the single-lineage rows `combined` is one half alone.
        const rewind = computeManagedLoopRewindBefore(row, messages, cut);
        checkCase(`${label} | combined`, rewind, both);
        // Retry and rollback keep a reply; keeping one is rewinding before the next message.
        if (cut > 0 && isReply(turns[cut - 1])) {
          checkCase(
            `${label} | claude-agent keeping m${cut - 1}`,
            computeClaudeAgentRewindKeeping(row, messages, cut - 1),
            claudeAgent
          );
          checkCase(
            `${label} | combined keeping m${cut - 1}`,
            computeManagedLoopRewindKeeping(row, messages, cut - 1),
            both
          );
        }
        const split = splitManagedLoopRewindPatch(rewind.patch);
        const bothEntries = Object.entries(both.patch);
        checkCase(
          `${label} | split`,
          { fields: split.fields, unset: [...split.unset].sort() },
          {
            fields: Object.fromEntries(bothEntries.filter(([, value]) => value !== undefined)),
            unset: bothEntries
              .filter(([, value]) => value === undefined)
              .map(([key]) => key)
              .sort(),
          }
        );

        // agy stamps pair with the row's current session, so the rolled-back
        // row rewinds again exactly like the original would.
        if (current && !agy.blocked && cut > 0) {
          const again = cut >> 1;
          reached.add('a second rollback on the rolled-back row');
          checkCase(
            `${label} | then before ${again}`,
            computeAgyRewindBefore(applyRewind(row, rewind.patch), messages.slice(0, cut), again),
            expectedRewind(row, facts[again]).agy
          );
        }

        if ('claudeAgentResumeAt' in claudeAgent) {
          if (claudeAgent.claudeAgentResumeAt === undefined) {
            reached.add('claude-agent drops its session (no anchor)');
          } else if (claudeAgent.claudeAgentSessionId) {
            reached.add('claude-agent resumes in the anchor session');
          } else {
            reached.add('claude-agent resumes in the row session (uuid-only stamp)');
          }
          if (facts[cut].claudeSkipsFailedStamp) {
            reached.add('claude-agent steps over a failed stamped turn');
          }
        }
        if (current) {
          if (agy.blocked) {
            reached.add('agy blocked by a legacy turn after the anchor');
          } else if (!facts[cut].agyAnchor) {
            reached.add('agy forks a fresh session (no anchor)');
          } else {
            reached.add('agy forks after the anchor');
            if (facts[cut].agyLegacyBeforeAnchor) {
              reached.add('agy legacy turn before the anchor does not block');
            }
            if (!row.agySessionId) {
              reached.add('a pending fork keeps its source and moves the fork point');
            }
          }
          // A blocked cut has no anchor to step to, so only unblocked ones prove the rule.
          if (facts[cut].agySkipsFailedStamp && !agy.blocked) {
            reached.add('agy steps over a failed stamped turn');
          }
        }
        if (row.claudeAgentSessionId && current) {
          reached.add(
            agy.blocked ? 'blocked agy half, claude-agent half kept' : 'both halves in one patch'
          );
        }
      }
    }
  }
  expectAllReached(RULES, reached);
});

it('gives a clone the agy lineage of the prefix it keeps', () => {
  const RULES = [
    'none',
    'fork after the anchor',
    'fork a fresh session',
    'whole-session fork at a legacy tip',
    'pending fork copied at a legacy tip',
    'unavailable mid-history behind a legacy turn',
  ] as const;
  const reached = new Set<string>();

  for (const { notation, turns, messages } of HISTORIES) {
    for (const [rowName, row] of Object.entries(CLONE_ROWS)) {
      checkCase(
        `${notation} | ${rowName} | current session`,
        agyCurrentSessionId(row),
        expectedCurrentAgySession(row)
      );
      for (let lastKept = -1; lastKept <= turns.length; lastKept++) {
        const expected = expectedClone(row, turns, lastKept);
        checkCase(
          `${notation} | ${rowName} | keeping m0..m${lastKept}`,
          computeAgyCloneLineage(row, messages, lastKept),
          expected
        );
        if (expected.kind !== 'fork') {
          reached.add(
            expected.kind === 'none' ? 'none' : 'unavailable mid-history behind a legacy turn'
          );
        } else if (expected.agyForkFromMessageId === null) {
          reached.add(
            expectedAgyBlocked(turns, lastKept)
              ? 'pending fork copied at a legacy tip'
              : 'fork a fresh session'
          );
        } else if (expectedAgyBlocked(turns, lastKept)) {
          reached.add(
            row.agySessionId
              ? 'whole-session fork at a legacy tip'
              : 'pending fork copied at a legacy tip'
          );
        } else {
          reached.add('fork after the anchor');
        }
      }
    }
  }
  expectAllReached(RULES, reached);
});

it('refuses a plain follow-up exactly where the tail rules lock it', () => {
  const RULES = [
    'unanswered human tail',
    'stopped tail',
    'failed tail',
    'DUMMY hook excuses a human tail',
    'DUMMY hook does not excuse a failed tail',
    'tool-result tail never locks',
    'failed tail with no human message before it',
    'legacy agy history lets the follow-up through',
    'a legacy reply after the human message keeps the agy lock',
    'claude-agent locks despite an agy legacy block',
    'providers that do not own the loop never lock',
  ] as const;
  const reached = new Set<string>();
  const OWNERS = ['claude-agent', 'agy'] as const;
  const API_TYPES = [...OWNERS, 'anthropic', undefined] as const;
  // Only the DUMMY hook and the presence of agy lineage matter to the lock.
  const LOCK_ROWS: Record<string, ManagedLoopFollowUpRow> = {
    'claude-agent': ROWS['claude-agent'],
    'claude-agent, DUMMY hook': { ...ROWS['claude-agent'], activeHook: 'auto-reply' },
    'agy fork pending at a turn': ROWS['agy fork pending at a turn'],
    'agy live, DUMMY hook': { ...ROWS['agy live'], activeHook: 'auto-reply' },
    'claude-agent + agy': ROWS['claude-agent + agy'],
  };

  for (const { notation, turns, messages } of HISTORIES) {
    for (let cut = 0; cut <= turns.length; cut++) {
      const prefix = turns.slice(0, cut);
      const prefixMessages = messages.slice(0, cut);
      const label = `${notation} | prefix m0..m${cut - 1}`;
      const tail = prefix.at(-1);
      const lock = expectedTailLock(prefix, false);
      const hookedLock = expectedTailLock(prefix, true);
      checkCase(`${label} | tail lock`, getManagedLoopTailLock(prefixMessages), lock);
      checkCase(
        `${label} | tail lock, DUMMY hook`,
        getManagedLoopTailLock(prefixMessages, { activeHook: 'auto-reply' }),
        hookedLock
      );
      if (lock) reached.add(`${lock.kind === 'unanswered' ? 'unanswered human' : lock.kind} tail`);
      if (lock?.kind === 'unanswered' && !hookedLock)
        reached.add('DUMMY hook excuses a human tail');
      if (lock?.kind === 'failed' && hookedLock)
        reached.add('DUMMY hook does not excuse a failed tail');
      if (tail?.kind === 'toolResults') reached.add('tool-result tail never locks');
      if (tail && isFailed(tail) && !lock)
        reached.add('failed tail with no human message before it');

      for (const [rowName, row] of Object.entries(LOCK_ROWS)) {
        // Providers that don't own the loop answer null for every row; one is enough.
        const apiTypes = rowName === 'claude-agent + agy' ? API_TYPES : OWNERS;
        for (const apiType of apiTypes) {
          const expected = expectedFollowUpLock(apiType, row, prefix);
          checkCase(
            `${label} | ${rowName} | ${apiType ?? 'no provider'}`,
            getManagedLoopFollowUpLock(apiType, row, prefixMessages),
            expected
          );
          const tailLock = row.activeHook ? hookedLock : lock;
          if (!tailLock) continue;
          if (apiType === 'agy' && !expected)
            reached.add('legacy agy history lets the follow-up through');
          // The fix the lock asks for rewinds to before the human message, so
          // only the turns kept by that rewind can lift it.
          if (
            apiType === 'agy' &&
            expected &&
            expectedCurrentAgySession(row) &&
            expectedAgyBlocked(prefix, prefix.length - 1)
          ) {
            reached.add('a legacy reply after the human message keeps the agy lock');
          }
          if (
            apiType === 'claude-agent' &&
            expectedCurrentAgySession(row) &&
            expectedAgyBlocked(prefix, tailLock.humanMessageIndex - 1)
          ) {
            reached.add('claude-agent locks despite an agy legacy block');
          }
          if (apiType !== 'claude-agent' && apiType !== 'agy') {
            reached.add('providers that do not own the loop never lock');
          }
        }
      }
    }
  }
  expectAllReached(RULES, reached);
});

// ============================================================================
// Parity walk
// ============================================================================

/**
 * Where the next send continues, read back off a row the way each provider's
 * client reads it.
 */
const RESUME_POINT = {
  'claude-agent': (row: Partial<Chat>, messages: Message<unknown>[]) => ({
    after: row.claudeAgentResumeAt
      ? messages.find(m => m.metadata?.claudeAgentMessageUuid === row.claudeAgentResumeAt)?.id
      : row.claudeAgentSessionId
        ? 'session tip'
        : 'fresh session',
    session: row.claudeAgentSessionId,
  }),
  agy: (row: Partial<Chat>, messages: Message<unknown>[]) => ({
    after:
      row.agyForkFromMessageId === null
        ? 'fresh session'
        : row.agyForkFromMessageId
          ? messages.find(m => m.metadata?.agyMessageId === row.agyForkFromMessageId)?.id
          : 'session tip',
    session: agyCurrentSessionId(row),
  }),
};

it('stops, rolls back, retries and edits the same way on claude-agent and agy', () => {
  const walks = [
    { apiType: 'claude-agent', row: { claudeAgentSessionId: 'live' }, reply: 'Cs' },
    { apiType: 'agy', row: { agySessionId: 'live' }, reply: 'A+' },
  ] as const;
  for (const { apiType, row: liveRow, reply } of walks) {
    const resumePoint = RESUME_POINT[apiType];
    const stopped = storedHistory(`H ${reply} H ${reply} H ${reply}/incomplete+aborted`);
    let row: Partial<Chat> = { ...liveRow };

    expect
      .soft(getManagedLoopFollowUpLock(apiType, row, stopped), `${apiType}: after Stop`)
      .toEqual({
        kind: 'stopped',
        humanMessageId: 'm4',
        humanMessageIndex: 4,
      });

    // Retry keeping the stopped turn lands where rolling back past it does.
    const retry = computeManagedLoopRewindKeeping(row, stopped, 5);
    const rollback = computeManagedLoopRewindBefore(row, stopped, 4);
    expect.soft(retry, `${apiType}: retry keeping the stopped turn`).toStrictEqual(rollback);

    row = applyRewind(row, rollback.patch);
    let messages = stopped.slice(0, 4);
    expect.soft(resumePoint(row, messages), `${apiType}: rolled back to before m4`).toEqual({
      after: 'm3',
      session: apiType === 'claude-agent' ? 'cs-3' : 'live',
    });
    expect
      .soft(getManagedLoopFollowUpLock(apiType, row, messages), `${apiType}: lock after rollback`)
      .toBeNull();

    row = applyRewind(row, computeManagedLoopRewindBefore(row, messages, 2).patch);
    messages = messages.slice(0, 2);
    expect.soft(resumePoint(row, messages), `${apiType}: then edit m2`).toEqual({
      after: 'm1',
      session: apiType === 'claude-agent' ? 'cs-1' : 'live',
    });

    // Recorded difference: claude-agent drops the session, agy keeps naming it
    // as the fork source so the session GC can retire it once the fork lands.
    row = applyRewind(row, computeManagedLoopRewindBefore(row, messages, 0).patch);
    expect.soft(resumePoint(row, []), `${apiType}: then roll back to before m0`).toEqual({
      after: 'fresh session',
      session: apiType === 'claude-agent' ? undefined : 'live',
    });
  }
});

it('forks an agy clone mid-history and rolls the clone back without a send in between', () => {
  const messages = storedHistory('H A+ H A+ H A+/incomplete+aborted');
  const lineage = computeAgyCloneLineage({ agySessionId: 'live' }, messages, 3);
  expect(lineage).toEqual({
    kind: 'fork',
    agyForkFromSessionId: 'live',
    agyForkFromMessageId: 'step-3',
  });
  const clone: Partial<Chat> = {
    agyForkFromSessionId: 'live',
    agyForkFromMessageId: 'step-3',
  };
  const cloneMessages = messages.slice(0, 4);
  expect(getManagedLoopFollowUpLock('agy', clone, cloneMessages)).toBeNull();
  const rolledBack = applyRewind(
    clone,
    computeManagedLoopRewindBefore(clone, cloneMessages, 2).patch
  );
  expect(RESUME_POINT.agy(rolledBack, cloneMessages)).toEqual({ after: 'm1', session: 'live' });
});

it('blocks agy behind pre-stamp turns where claude-agent just starts over', () => {
  // Recorded difference: claude-agent skips unstamped turns and opens a fresh
  // session; agy can't drop a turn its session holds, so the rewind is refused
  // and a plain follow-up after the failed turn is let through instead.
  const claude = storedHistory('H C H C/error');
  const agy = storedHistory('H A H A/error');
  expect(computeManagedLoopRewindBefore({ claudeAgentSessionId: 'live' }, claude, 2)).toStrictEqual(
    {
      patch: { claudeAgentSessionId: undefined, claudeAgentResumeAt: undefined },
      blocked: false,
    }
  );
  expect(computeManagedLoopRewindBefore({ agySessionId: 'live' }, agy, 2)).toStrictEqual({
    patch: {},
    blocked: true,
  });
  expect(
    getManagedLoopFollowUpLock('claude-agent', { claudeAgentSessionId: 'live' }, claude)
  ).toEqual({
    kind: 'failed',
    humanMessageId: 'm2',
    humanMessageIndex: 2,
  });
  expect(getManagedLoopFollowUpLock('agy', { agySessionId: 'live' }, agy)).toBeNull();
});
