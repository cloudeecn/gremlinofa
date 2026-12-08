import type {
  APIDefinition,
  AgyUsageSummary,
  Message,
  Model,
  ToolUseBlock,
} from '../../protocol/types';
import type { APIClient, StreamChunk, StreamResult } from './baseClient';

const ERR = 'agy provider requires server mode (worker mode unsupported)';

/**
 * Worker-mode stub for the agy provider. The real client
 * (`src/server/agyClient.ts`) spawns the host `agy` CLI and is Node-only; a
 * browser worker gets a clear error instead.
 */
export class AgyStubClient implements APIClient {
  async discoverModels(_apiDefinition: APIDefinition): Promise<Model[]> {
    throw new Error(ERR);
  }

  shouldPrependPrefill(_apiDefinition: APIDefinition): boolean {
    return false;
  }

  // eslint-disable-next-line require-yield
  async *sendMessageStream(
    _messages: Message<unknown>[],
    _modelId: string,
    _apiDefinition: APIDefinition,
    _options: unknown
  ): AsyncGenerator<StreamChunk, StreamResult<unknown>, unknown> {
    throw new Error(ERR);
  }

  extractToolUseBlocks(_fullContent: unknown): ToolUseBlock[] {
    return [];
  }

  async getAccountUsage(_apiDefinition: APIDefinition): Promise<AgyUsageSummary> {
    throw new Error(ERR);
  }

  async deleteProviderSession(_sessionId: string): Promise<void> {
    // Worker mode holds no host agy sessions; best-effort no-op.
  }
}
