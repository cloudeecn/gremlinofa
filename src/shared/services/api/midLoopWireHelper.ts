/**
 * Pure wire-serialization helpers shared by stateless HTTP API clients for
 * mid-loop user messages (user messages that appear immediately after a
 * tool-result user message).
 */

import type { APIType, Message, ResolvedMidLoopUserMessageMode } from '../../protocol/types';
import {
  buildInlinePrefix,
  buildInlineSuffix,
  buildSeparateBlockText,
  effectiveInjectionMode,
} from './fileInjectionHelper';

/** Minimal bridge text inserted in `synthetic-assistant-bridge` mode. */
export const MID_LOOP_BRIDGE_TEXT = 'Understood.';

/**
 * True when `mode` delivers mid-loop user content without creating a new
 * `role: 'user'` turn on the wire, so local thinking pruning should not treat
 * mid-loop user messages as turn boundaries.
 */
export function shouldSkipMidLoopInThinkingBoundary(mode: ResolvedMidLoopUserMessageMode): boolean {
  return mode === 'append-to-tool-result' || mode === 'mid-system-message';
}

/**
 * Wrap mid-loop user text for `append-to-tool-result` mode so the model can
 * distinguish the appended user steering from the preceding tool output.
 */
export function frameMidLoopUserText(text: string): string {
  return `\n\n<user-message>\n${text}\n</user-message>`;
}

/**
 * Flatten a user message's text plus any non-inline `injectedFiles` /
 * `injectedFilesAfter` into a single plain-text payload for wire slots that
 * only accept text (such as `mid-system-message` or string tool outputs).
 *
 * When no injected files are present, returns `msg.content.content` verbatim.
 */
export function extractMidLoopPlainText(msg: Message<unknown>, apiType: APIType): string {
  const before = msg.content.injectedFiles;
  const after = msg.content.injectedFilesAfter;
  const injectionMode = msg.content.injectionMode;

  if ((!before?.length && !after?.length) || !injectionMode) {
    return msg.content.content;
  }

  const effMode = effectiveInjectionMode(injectionMode, apiType);
  if (effMode === 'inline' || effMode === 'mock-tool-call') {
    // `inline` already baked files into `msg.content.content`; `mock-tool-call`
    // delivers them via synthetic tool pairs.
    return msg.content.content;
  }

  const sections: string[] = [];
  if (before?.length) {
    for (const file of before) {
      sections.push(buildSeparateBlockText(file));
    }
  }
  if (msg.content.content.trim()) {
    sections.push(msg.content.content);
  }
  if (after?.length) {
    for (const file of after) {
      sections.push(buildSeparateBlockText(file));
    }
  }
  return sections.join('\n\n');
}

/**
 * Same as `extractMidLoopPlainText` for Google where `inline` injected files
 * (rare) are emitted as inline prefix/suffix text parts when `injectionMode`
 * is `'inline'`.
 */
export function extractGoogleMidLoopPlainText(msg: Message<unknown>): string {
  const before = msg.content.injectedFiles;
  const after = msg.content.injectedFilesAfter;
  const injectionMode = msg.content.injectionMode;

  if ((!before?.length && !after?.length) || !injectionMode) {
    return msg.content.content;
  }

  const effMode = effectiveInjectionMode(injectionMode, 'google');
  const sections: string[] = [];
  if (before?.length) {
    if (effMode === 'separate-block') {
      for (const file of before) sections.push(buildSeparateBlockText(file));
    } else if (effMode === 'inline') {
      sections.push(buildInlinePrefix(before));
    }
  }
  if (msg.content.content.trim()) {
    sections.push(msg.content.content);
  }
  if (after?.length) {
    if (effMode === 'separate-block') {
      for (const file of after) sections.push(buildSeparateBlockText(file));
    } else if (effMode === 'inline') {
      sections.push(buildInlineSuffix(after));
    }
  }
  return sections.join('\n\n');
}
