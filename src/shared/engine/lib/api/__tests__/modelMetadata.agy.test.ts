import { describe, it, expect } from 'vitest';
import { getModelMetadataFor, isCostUnreliable } from '../modelMetadata';
import type { APIDefinition, APIType } from '../../../../protocol/types';

// The knowledge cache is keyed by definition id, so each API type gets its own.
function definition(apiType: APIType): APIDefinition {
  return {
    id: `def_${apiType}`,
    apiType,
    name: apiType,
    baseUrl: '',
    apiKey: '',
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

describe('model metadata for agy', () => {
  it.each([
    ['gemini-4-neon', 'google'],
    ['gemini-3.8-flash', 'google'],
    ['claude-opus-5-5', 'anthropic'],
    // A full per-effort id stored before the folding still prices.
    ['claude-sonnet-5-5-high', 'anthropic'],
    ['gpt-5.4', 'responses_api'],
    ['gpt-5.2-high', 'responses_api'],
  ] as const)('prices %s like the %s API', (modelId, vendorApiType) => {
    const viaVendor = getModelMetadataFor(definition(vendorApiType), modelId);
    const viaAgy = getModelMetadataFor(definition('agy'), modelId);
    expect(viaVendor.inputPrice).toBeGreaterThan(0);
    expect(viaAgy.matchedMode).toBe(viaVendor.matchedMode);
    expect(viaAgy.inputPrice).toBe(viaVendor.inputPrice);
    expect(viaAgy.outputPrice).toBe(viaVendor.outputPrice);
    expect(viaAgy.cacheReadPrice).toBe(viaVendor.cacheReadPrice);
    expect(viaAgy.contextWindow).toBe(viaVendor.contextWindow);
    expect(viaAgy.apiType).toBe('agy');
  });

  it('gives gemini-pro-orchestrator its 1M window while keeping pricing unpriced/unreliable', () => {
    const orchestrator = getModelMetadataFor(definition('agy'), 'gemini-pro-orchestrator-neon');
    expect(orchestrator.inputPrice).toBeUndefined();
    expect(orchestrator.outputPrice).toBeUndefined();
    expect(orchestrator.contextWindow).toBe(1048576);
    expect(orchestrator.reasoningMode).toBe('always');
    expect(isCostUnreliable(orchestrator, 100, 50)).toBe(true);
  });

  it('leaves models with no vendor entry unpriced', () => {
    const unknown = getModelMetadataFor(definition('agy'), 'unknown-agy-model');
    expect(unknown.matchedMode).toBe('default');
    expect(unknown.inputPrice).toBeUndefined();
    expect(isCostUnreliable(unknown, 100, 50)).toBe(true);
  });
});
