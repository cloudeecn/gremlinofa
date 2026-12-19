// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest';
import type { APIDefinition } from '../../../shared/protocol/types';
import { clearModelKnowledgeCache } from '../../../shared/engine/lib/api/modelMetadata';
import {
  formatThinkingKeepTurnsInherited,
  formatThinkingKeepTurnsPlaceholder,
  getKnownDefaultThinkingKeepTurns,
} from '../thinkingKeepTurnsHint';

function apiDef(id: string, apiType: APIDefinition['apiType'], baseUrl = ''): APIDefinition {
  return {
    id,
    name: id,
    apiType,
    baseUrl,
    apiKey: 'test',
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

describe('thinkingKeepTurnsHint', () => {
  beforeEach(() => {
    clearModelKnowledgeCache();
  });

  it('resolves known defaults per provider and model', () => {
    const anthropic = apiDef('api_anth', 'anthropic');
    expect(getKnownDefaultThinkingKeepTurns(anthropic, 'claude-opus-4-6')).toBe(-1);
    expect(getKnownDefaultThinkingKeepTurns(anthropic, 'claude-sonnet-4-5')).toBe(1);
    expect(
      getKnownDefaultThinkingKeepTurns(anthropic, 'claude-3-5-sonnet-20241022')
    ).toBeUndefined();

    const responses = apiDef('api_resp', 'responses_api');
    expect(getKnownDefaultThinkingKeepTurns(responses, 'gpt-6')).toBe(-1);
    expect(getKnownDefaultThinkingKeepTurns(responses, 'gpt-5.4')).toBe(1);

    // Chat Completions does not replay encrypted reasoning even for GPT-6
    const chatgpt = apiDef('api_chat', 'chatgpt');
    expect(getKnownDefaultThinkingKeepTurns(chatgpt, 'gpt-6')).toBe(1);

    const bedrock = apiDef('api_bed', 'bedrock');
    expect(getKnownDefaultThinkingKeepTurns(bedrock, 'us.anthropic.claude-opus-4-6-v1')).toBe(-1);
    expect(getKnownDefaultThinkingKeepTurns(bedrock, 'amazon.nova-2-lite-v1:0')).toBe(-1);
    expect(getKnownDefaultThinkingKeepTurns(bedrock, 'unknown-model')).toBeUndefined();

    expect(getKnownDefaultThinkingKeepTurns(null, 'claude-opus-4-6')).toBeUndefined();
    expect(getKnownDefaultThinkingKeepTurns(anthropic, null)).toBeUndefined();
  });

  it('formats ProjectSettingsView placeholders and ChatSettingsPanel inherited values', () => {
    expect(formatThinkingKeepTurnsPlaceholder(-1)).toBe('Model default (all turns)');
    expect(formatThinkingKeepTurnsPlaceholder(1)).toBe('Model default (1 turn)');
    expect(formatThinkingKeepTurnsPlaceholder(3)).toBe('Model default (3 turns)');
    expect(formatThinkingKeepTurnsPlaceholder(undefined)).toBe('Model default');

    expect(formatThinkingKeepTurnsInherited(-1)).toBe('model default (all)');
    expect(formatThinkingKeepTurnsInherited(1)).toBe('model default (1)');
    expect(formatThinkingKeepTurnsInherited(3)).toBe('model default (3)');
    expect(formatThinkingKeepTurnsInherited(undefined)).toBe('model default');
  });
});
