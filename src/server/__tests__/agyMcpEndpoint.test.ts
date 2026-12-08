// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  AGY_EAGER_TOOL_META,
  AgyMcpEndpoint,
  agyToolsPrompt,
  parseSearchWebCitations,
  splitToolOutput,
} from '../agyMcpEndpoint';

const bytes = (text: string) => Buffer.byteLength(text);

describe('splitToolOutput', () => {
  it('leaves a text that fits in one part', () => {
    expect(splitToolOutput('one\ntwo\n', 8)).toEqual(['one\ntwo\n']);
    expect(splitToolOutput('', 8)).toEqual(['']);
  });

  it('ends each part on the last line break that fits', () => {
    const text = 'aaaa\nbbbb\ncccc\ndddd\n';
    expect(splitToolOutput(text, 12)).toEqual(['aaaa\nbbbb\n', 'cccc\ndddd\n']);
    expect(splitToolOutput(text, 9)).toEqual(['aaaa\n', 'bbbb\n', 'cccc\n', 'dddd\n']);
  });

  it('counts UTF-8 bytes, not characters', () => {
    const text = Array.from({ length: 40 }, (_, line) => `${line} 数据数据数据数据\n`).join('');
    const parts = splitToolOutput(text, 100);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(bytes(part)).toBeLessThanOrEqual(100);
    expect(parts.join('')).toBe(text);
    for (const part of parts.slice(0, -1)) expect(part.endsWith('\n')).toBe(true);
  });

  it('cuts a line longer than a part between characters', () => {
    for (const text of ['数'.repeat(50), '😀'.repeat(30), `ab${'é'.repeat(41)}`]) {
      const parts = splitToolOutput(text, 10);
      for (const part of parts) {
        expect(bytes(part)).toBeLessThanOrEqual(10);
        expect(part).not.toContain('�');
      }
      expect(parts.join('')).toBe(text);
    }
  });

  it('breaks at a line break that is the first byte of the window', () => {
    const text = `\n${'a'.repeat(20)}`;
    const parts = splitToolOutput(text, 8);
    expect(parts[0]).toBe('\n');
    expect(parts.join('')).toBe(text);
  });
});

describe('parseSearchWebCitations', () => {
  it('extracts numbered citation links from agy PostToolUse search_web output', () => {
    const sample = [
      'Created At: 2026-12-03T12:00:00Z',
      'Completed At: 2026-12-03T12:00:02Z',
      'The search for "node.js" returned the following summary:',
      'Node.js [see body link](https://ignored.example/body) is a runtime [1][2].',
      '',
      'Sources:',
      '[1] [nodejs.org](https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc)',
      '[2] [Node [LTS] Guide](https://en.wikipedia.org/wiki/Node.js_(runtime))',
      '[3] [](https://example.com/untitled)',
      '[4] [duplicate](https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc)',
      '',
      'Note: Source URLs are HTTP redirects; check where they resolve if you need the direct link.',
    ].join('\n');

    expect(parseSearchWebCitations(sample)).toEqual([
      {
        title: 'nodejs.org',
        url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc',
      },
      {
        title: 'Node [LTS] Guide',
        url: 'https://en.wikipedia.org/wiki/Node.js_(runtime)',
      },
      {
        url: 'https://example.com/untitled',
      },
    ]);
  });

  it('returns empty array when no Sources section is present', () => {
    expect(parseSearchWebCitations('Just a summary without sources.')).toEqual([]);
    expect(parseSearchWebCitations('')).toEqual([]);
  });
});

describe('agyToolsPrompt', () => {
  it('returns empty string when there are no tools and concise guidance otherwise', () => {
    expect(agyToolsPrompt([])).toBe('');
    const prompt = agyToolsPrompt([
      {
        name: 'echo',
        description: 'Echoes text',
        input_schema: { type: 'object', properties: { text: { type: 'string' } } },
      },
    ]);
    expect(prompt).toContain('mcp_gremlin_<name>');
    expect(prompt).toContain('await_result');
    expect(prompt).toContain('read_more');
    expect(prompt).not.toContain('call_mcp_tool');
    expect(prompt).not.toContain('Parameters (JSON Schema)');
  });
});

describe('AgyMcpEndpoint', () => {
  const endpoints: AgyMcpEndpoint[] = [];
  afterEach(() => {
    for (const ep of endpoints.splice(0)) ep.close();
  });

  function makeEndpoint(): AgyMcpEndpoint {
    const ep = new AgyMcpEndpoint();
    endpoints.push(ep);
    return ep;
  }

  it('attaches antigravity/alwaysLoad _meta to every listed MCP tool', async () => {
    const endpoint = makeEndpoint();
    const reg = await endpoint.register([
      {
        name: 'echo',
        description: 'Echoes text',
        input_schema: { type: 'object', properties: { text: { type: 'string' } } },
      },
    ]);

    const mcp = new Client({ name: 'test', version: '1' });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(reg.url), {
        requestInit: { headers: { Authorization: `Bearer ${reg.token}` } },
      })
    );
    const list = await mcp.listTools();
    await mcp.close();

    expect(list.tools).toHaveLength(1);
    expect(list.tools[0].name).toBe('echo');
    expect(list.tools[0]._meta).toEqual(AGY_EAGER_TOOL_META);
  });

  it('serves authenticated PreToolUse, PostToolUse, and Stop hooks on the same listener', async () => {
    const endpoint = makeEndpoint();
    const hook = await endpoint.hookEndpoint();
    const reg = await endpoint.register([]);
    expect(new URL(hook.url).port).toBe(new URL(reg.url).port);

    const postHook = (body: unknown, url = hook.url, auth = `Bearer ${hook.token}`) =>
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: auth },
        body: JSON.stringify(body),
      });

    // Auth & method checks
    expect((await postHook({}, hook.url.replace(/[0-9a-f]{64}$/, '0'.repeat(64)))).status).toBe(
      404
    );
    expect((await postHook({}, hook.url, 'Bearer wrong')).status).toBe(401);
    expect(
      (await fetch(hook.url, { headers: { authorization: `Bearer ${hook.token}` } })).status
    ).toBe(405);

    // Unknown conversation defaults to deny for PreToolUse
    const unknownPre = await postHook({
      hookEventName: 'PreToolUse',
      conversationId: 'missing',
      toolCall: { id: 'c1', name: 'search_web', args: { query: 'test' } },
    });
    expect(unknownPre.status).toBe(200);
    expect(await unknownPre.json()).toEqual({
      decision: 'deny',
      reason: 'Web search is turned off for this chat.',
    });

    // Bound turn with webSearchAllowed: true -> allow, PostToolUse citations, Stop report
    const onSearchResults = vi.fn();
    const onStop = vi.fn();
    endpoint.bindHooks('sess-a', { webSearchAllowed: true, onSearchResults, onStop });

    const allowedPre = await postHook({
      hookEventName: 'PreToolUse',
      conversationId: 'sess-a',
      toolCall: { id: 'c1', name: 'search_web', args: { query: 'node' } },
    });
    expect(await allowedPre.json()).toEqual({ decision: 'allow' });

    const postRes = await postHook({
      hookEventName: 'PostToolUse',
      conversationId: 'sess-a',
      toolCall: { id: 'c1', name: 'search_web', args: { query: 'node' } },
      result: 'Summary\n\nSources:\n[1] [nodejs.org](https://nodejs.org)\n',
      error: '',
    });
    expect(await postRes.json()).toEqual({});
    expect(onSearchResults).toHaveBeenCalledWith('c1', [
      { title: 'nodejs.org', url: 'https://nodejs.org' },
    ]);

    const stopRes = await postHook({
      hookEventName: 'Stop',
      conversationId: 'sess-a',
      terminationReason: 'ERROR',
      error: 'quota exceeded',
    });
    expect(await stopRes.json()).toEqual({});
    expect(onStop).toHaveBeenCalledWith({ terminationReason: 'ERROR', error: 'quota exceeded' });

    // Unbound turn falls back to deny again
    endpoint.unbindHooks('sess-a');
    const afterUnbind = await postHook({
      hookEventName: 'PreToolUse',
      conversationId: 'sess-a',
      toolCall: { id: 'c2', name: 'search_web', args: { query: 'node' } },
    });
    expect(await afterUnbind.json()).toEqual({
      decision: 'deny',
      reason: 'Web search is turned off for this chat.',
    });
  });
});
