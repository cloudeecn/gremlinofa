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
  it('discoverModels throws "requires server mode"', async () => {
    const client = new AgyStubClient();
    await expect(client.discoverModels(apiDef)).rejects.toThrow(/requires server mode/);
  });

  it('sendMessageStream throws "requires server mode" on first iteration', async () => {
    const client = new AgyStubClient();
    const ac = new AbortController();
    const gen = client.sendMessageStream(
      [
        {
          id: 'm',
          role: 'user',
          content: { type: 'text', content: 'x' },
          timestamp: new Date(),
        } as Message<unknown>,
      ],
      'gemini-3.8-flash-low',
      apiDef,
      { signal: ac.signal }
    );
    await expect(gen.next()).rejects.toThrow(/requires server mode/);
  });

  it('extractToolUseBlocks returns empty (text-only provider)', () => {
    const client = new AgyStubClient();
    expect(client.extractToolUseBlocks({ anything: true })).toEqual([]);
  });

  it('getAccountUsage throws "requires server mode"', async () => {
    const client = new AgyStubClient();
    await expect(client.getAccountUsage(apiDef)).rejects.toThrow(/requires server mode/);
  });

  it('deleteProviderSession is a no-op', async () => {
    const client = new AgyStubClient();
    await expect(client.deleteProviderSession('agy-sess')).resolves.toBeUndefined();
  });
});

describe('APIService.getAccountUsage', () => {
  const emptyDeps = {} as unknown as APIServiceDeps;

  it('throws "requires server mode" for the default agy stub and rejects unsupported apiTypes', async () => {
    const service = new APIService(emptyDeps);
    await expect(service.getAccountUsage(apiDef)).rejects.toThrow(/requires server mode/);
    await expect(service.getAccountUsage({ ...apiDef, apiType: 'anthropic' })).rejects.toThrow(
      /not supported/
    );
  });

  it('delegates to a server-installed agy client', async () => {
    const service = new APIService(emptyDeps);
    const summary: AgyUsageSummary = { groups: [], fetchedAt: 123 };
    const getAccountUsage = vi.fn(async () => summary);
    service.setClient('agy', { getAccountUsage } as unknown as APIClient);

    await expect(service.getAccountUsage(apiDef)).resolves.toEqual(summary);
    expect(getAccountUsage).toHaveBeenCalledWith(apiDef);
  });
});
