import type { APIDefinition } from '../../shared/protocol/types';
import { getModelMetadataFor } from '../../shared/engine/lib/api/modelMetadata';
import { resolveEffectiveThinkingKeepTurns } from '../../shared/engine/lib/midLoopUserMessage';

/**
 * Resolve the selected model's known native server-side thinking retention
 * default (`-1` = all turns, `1` = current turn only), or `undefined` when
 * the model is non-thinking or unrecognized.
 */
export function getKnownDefaultThinkingKeepTurns(
  apiDef: APIDefinition | null | undefined,
  modelId: string | null | undefined
): number | undefined {
  if (!apiDef || !modelId) return undefined;
  const normalizedApiDef: APIDefinition =
    apiDef.baseUrl === undefined ? { ...apiDef, baseUrl: '' } : apiDef;
  const model = getModelMetadataFor(normalizedApiDef, modelId);
  if (apiDef.apiType === 'chatgpt' && model.reasoningHistoryParam === 'reasoning_context') {
    return 1;
  }
  if (model.defaultThinkingKeepTurns !== undefined) {
    return model.defaultThinkingKeepTurns;
  }
  if (apiDef.apiType === 'bedrock') {
    const effective = resolveEffectiveThinkingKeepTurns(undefined, model, 'bedrock');
    if (effective === -1) return -1;
  }
  return undefined;
}

/** Placeholder for ProjectSettingsView's Keep Thinking Turns input. */
export function formatThinkingKeepTurnsPlaceholder(defaultTurns: number | undefined): string {
  if (defaultTurns === -1) return 'Model default (all turns)';
  if (defaultTurns === 1) return 'Model default (1 turn)';
  if (defaultTurns !== undefined) return `Model default (${defaultTurns} turns)`;
  return 'Model default';
}

/** Inherited value label for ChatSettingsPanel when project.thinkingKeepTurns is unset. */
export function formatThinkingKeepTurnsInherited(defaultTurns: number | undefined): string {
  if (defaultTurns === -1) return 'model default (all)';
  if (defaultTurns === 1) return 'model default (1)';
  if (defaultTurns !== undefined) return `model default (${defaultTurns})`;
  return 'model default';
}
