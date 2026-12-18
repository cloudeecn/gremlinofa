import { describe, it, expect, vi } from 'vitest';
import { AgyStubClient } from '../agyStubClient';
import { APIService, type APIServiceDeps } from '../apiService';
import type { APIClient } from '../baseClient';
import type { APIDefinition, AgyUsageSummary, Message } from '../../../protocol/types';

const apiDef: APIDefinition = {
  id: 'def',
  apiType: 'agy',
  name: 'stub',
  baseUrl: '',
  apiKey: '',
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe('AgyStubClient (worker mode)', () => {
  it('refuses every call that needs the host agy CLI', async () => {
    const client = new AgyStubClient();
    const message: Message<unknown> = {
      id: 'm',
      role: 'user',
      content: { type: 'text', content: 'x' },
      timestamp: new Date(),
    };
    const CALLS: Record<string, () => Promise<unknown>> = {
      discoverModels: () => client.discoverModels(apiDef),
      // A generator: the refusal comes with the first chunk.
      sendMessageStream: () =>
        client
          .sendMessageStream([message], 'gemini-3.8-flash-low', apiDef, {
            signal: new AbortController().signal,
          })
          .next(),
      getAccountUsage: () => client.getAccountUsage(apiDef),
    };
    for (const [name, call] of Object.entries(CALLS)) {
      await expect.soft(call(), name).rejects.toThrow(/requires server mode/);
    }
    // A text-only provider: there are never tool calls to extract.
    expect(client.extractToolUseBlocks({ anything: true })).toEqual([]);
  });
});

describe('APIService with the agy client', () => {
  it('uses the worker stub until server mode installs a client, then delegates to it', async () => {
    const service = new APIService({} as unknown as APIServiceDeps);

    await expect(service.getAccountUsage(apiDef)).rejects.toThrow(/requires server mode/);
    // The stub holds no sessions, so deleting one is a no-op.
    expect(service.holdsProviderSessions('agy')).toBe(false);
    await expect(service.deleteProviderSession('agy', 'agy-sess')).resolves.toBeUndefined();
    await expect(service.getAccountUsage({ ...apiDef, apiType: 'anthropic' })).rejects.toThrow(
      /not supported/
    );

    const summary: AgyUsageSummary = { groups: [], fetchedAt: 123 };
    const serverClient = {
      getAccountUsage: vi.fn(async () => summary),
      deleteProviderSession: vi.fn(async () => {}),
    };
    service.setClient('agy', serverClient as unknown as APIClient);

    await expect(service.getAccountUsage(apiDef)).resolves.toEqual(summary);
    expect(serverClient.getAccountUsage).toHaveBeenCalledWith(apiDef);
    expect(service.holdsProviderSessions('agy')).toBe(true);
    await service.deleteProviderSession('agy', 'agy-sess', { force: true });
    expect(serverClient.deleteProviderSession).toHaveBeenCalledWith('agy-sess', { force: true });
  });
});
