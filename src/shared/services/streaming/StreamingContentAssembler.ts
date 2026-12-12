/**
 * StreamingContentAssembler - Assembles StreamChunk events into RenderingBlockGroup[]
 *
 * Groups and blocks are mutated in place: `getGroups()` hands out a fresh
 * outer array over live group/block objects, and text/thinking keep growing
 * on them. While the stream runs, only `takeOps()` payloads may cross a
 * boundary (the wire, a cache): they never alias live state. `finalize()` /
 * `finalizeWithError()` copy the groups and the text-like blocks but share
 * the rest (tool_use, tool_result, notify, ...), which is fine only because
 * they run once the stream has stopped feeding the assembler.
 *
 * Every mutation is also journaled, so `takeOps()` can describe what changed
 * since the previous call as a short list of `StreamingGroupsOp`s. Structure
 * only grows at the tail (nothing but `reset()` removes a block), so a
 * block's `(g, b)` position is fixed once assigned — but a block that isn't
 * the last one can still grow: Google grounding opens a web_search mid-text
 * and more text lands on the earlier block afterwards.
 */

import type { StreamChunk } from '../api/baseClient';
import type { StreamingGroupsOp } from '../../protocol/types';
import type {
  ErrorRenderBlock,
  FallbackRenderBlock,
  NotifyRenderBlock,
  RenderingBlockGroup,
  RenderingContentBlock,
  TextRenderBlock,
  ThinkingRenderBlock,
  ToolResultRenderBlock,
  ToolUseRenderBlock,
  UnknownBlockRenderBlock,
  WebFetchRenderBlock,
  WebSearchRenderBlock,
  WebSearchResult,
} from '../../protocol/types/content';
import { categorizeBlock } from '../../protocol/types/content';

export interface StreamingAssemblerOptions {
  /** Optional callback to get tool icon by name (for streaming display) */
  getToolIcon?: (toolName: string) => string | undefined;
  /**
   * Optional callback for tool-result presentation — icon + pre-rendered
   * content derived from the tool definition. Lets the claude-agent MCP
   * bridge render its `tool_result` chunks identically to the tool_result
   * blocks the agentic loop produces for other providers.
   */
  getToolResultMeta?: (
    name: string,
    content: string,
    isError: boolean
  ) => { icon?: string; renderedContent?: string };
}

export class StreamingContentAssembler {
  private groups: RenderingBlockGroup[] = [];
  private options: StreamingAssemblerOptions;
  private currentBlock: RenderingContentBlock | null = null;
  private webSearchMap: Map<string, WebSearchRenderBlock> = new Map();
  private webFetchMap: Map<string, WebFetchRenderBlock> = new Map();
  // Keyed by tool_use_id so a later `tool_result_annotation` can patch the
  // already-emitted block in place (claude-agent model-delivery divergence).
  private toolResultMap: Map<string, ToolResultRenderBlock> = new Map();
  private lastEndedBlockType: string | null = null;
  // Track pending citations for current text block (received before text)
  private pendingCitations: Array<{ url: string; title?: string; citedText?: string }> = [];

  // Change journal drained by `takeOps()`.
  private positions: Map<RenderingContentBlock, { g: number; b: number }> = new Map();
  private journalReset = false;
  // Blocks added since the last take, in positional order. Their later edits
  // in the same batch fold into the `add` op, which carries the whole block.
  private journalAdds: Set<RenderingContentBlock> = new Set();
  // Edits to blocks that already existed at the last take. `append` keeps the
  // text length before the first append of the batch.
  private journalEdits: Map<
    RenderingContentBlock,
    { kind: 'append'; from: number } | { kind: 'put' }
  > = new Map();

  constructor(options: StreamingAssemblerOptions = {}) {
    this.options = options;
  }

  /**
   * Process a streaming chunk and update internal state
   */
  pushChunk(chunk: StreamChunk): void {
    switch (chunk.type) {
      case 'thinking.start':
        this.handleThinkingStart();
        break;

      case 'thinking':
        this.handleThinkingDelta(chunk.content);
        break;

      case 'thinking.end':
        this.handleThinkingEnd();
        break;

      case 'content.start':
        this.handleContentStart();
        break;

      case 'content':
        this.handleContentDelta(chunk.content);
        break;

      case 'content.end':
        this.handleContentEnd();
        break;

      case 'web_search.start':
        this.handleWebSearchStart(chunk.id);
        break;

      case 'web_search':
        this.handleWebSearch(chunk.id, chunk.query);
        break;

      case 'web_search.result':
        this.handleWebSearchResult(chunk.tool_use_id, chunk.title, chunk.url);
        break;

      case 'web_fetch.start':
        this.handleWebFetchStart(chunk.id);
        break;

      case 'web_fetch':
        this.handleWebFetch(chunk.id, chunk.url);
        break;

      case 'web_fetch.result':
        this.handleWebFetchResult(chunk.tool_use_id, chunk.url, chunk.title);
        break;

      case 'fallback':
        this.handleFallback(chunk.fromModel, chunk.toModel);
        break;

      case 'notify':
        this.handleNotify(chunk);
        break;

      case 'unknown_block':
        this.handleUnknownBlock(chunk);
        break;

      case 'citation':
        this.handleCitation(chunk.url, chunk.title, chunk.citedText);
        break;

      case 'token_usage':
      case 'agy_session':
      case 'mid_loop_user_consumed':
        // Bookkeeping chunks - not for rendering
        break;

      case 'tool_use':
        this.handleToolUse(chunk.id, chunk.name, chunk.input);
        break;

      case 'tool_result':
        this.handleToolResult(chunk);
        break;

      case 'tool_result_annotation':
        this.handleToolResultAnnotation(chunk.tool_use_id, chunk.modelDelivery);
        break;
    }
  }

  /**
   * Live view of the current groups: a fresh outer array over the group and
   * block objects the assembler keeps mutating. For tests and round-trip
   * checks against `takeOps()`; never hand it to React, a cache or the wire.
   */
  getGroups(): RenderingBlockGroup[] {
    return [...this.groups];
  }

  /**
   * Drain the change journal: the ops that turn the groups as of the previous
   * call into the current `getGroups()`. `add` / `put` payloads are
   * `structuredClone`d and `append` carries a string slice, so an op never
   * changes after it is taken, however long it sits in a queue. Appends and
   * puts on existing blocks come first, then adds in positional order, which
   * is the order `applyStreamingGroupsOps` needs.
   */
  takeOps(): StreamingGroupsOp[] {
    const ops: StreamingGroupsOp[] = this.journalReset ? [{ op: 'reset' }] : [];
    for (const [block, edit] of this.journalEdits) {
      const { g, b } = this.positions.get(block)!;
      if (edit.kind === 'put') {
        ops.push({ op: 'put', g, b, block: structuredClone(block) });
        continue;
      }
      const text = streamedText(block).slice(edit.from);
      if (text) ops.push({ op: 'append', g, b, text });
    }
    for (const block of this.journalAdds) {
      const { g } = this.positions.get(block)!;
      ops.push({ op: 'add', g, category: this.groups[g].category, block: structuredClone(block) });
    }
    this.journalReset = false;
    this.journalAdds.clear();
    this.journalEdits.clear();
    return ops;
  }

  /**
   * Reset the assembler to initial state. The next `takeOps()` starts with a
   * `reset` op so a receiver drops its copy too.
   */
  reset(): void {
    this.groups = [];
    this.currentBlock = null;
    this.webSearchMap.clear();
    this.webFetchMap.clear();
    this.toolResultMap.clear();
    this.lastEndedBlockType = null;
    this.pendingCitations = [];
    this.positions.clear();
    this.journalAdds.clear();
    this.journalEdits.clear();
    this.journalReset = true;
  }

  /**
   * Finalize the assembled content with an error block appended.
   * Returns new group objects with the error block added; the blocks
   * themselves are shared with the assembler (see the file header).
   * This method does not modify the assembler's internal state.
   *
   * @param error - Error information to include in the error block
   * @returns A copy of groups with an error block appended
   */
  finalizeWithError(error: {
    message: string;
    status?: number;
    stack?: string;
  }): RenderingBlockGroup[] {
    // Deep copy groups to avoid mutation
    const resultGroups: RenderingBlockGroup[] = this.groups.map(group => ({
      category: group.category,
      blocks: [...group.blocks],
    }));

    // Create error block
    const errorBlock: ErrorRenderBlock = {
      type: 'error',
      message: error.message,
      ...(error.status !== undefined && { status: error.status }),
      ...(error.stack && { stack: error.stack }),
    };

    // Append to error group or create new one
    const lastGroup = resultGroups[resultGroups.length - 1];
    if (lastGroup && lastGroup.category === 'error') {
      lastGroup.blocks.push(errorBlock);
    } else {
      resultGroups.push({ category: 'error', blocks: [errorBlock] });
    }

    return resultGroups;
  }

  /**
   * Add a block to groups with on-the-fly grouping
   */
  private addBlockToGroups(block: RenderingContentBlock): void {
    const category = categorizeBlock(block);
    const lastGroup = this.groups[this.groups.length - 1];

    if (lastGroup && lastGroup.category === category) {
      // Same category - add to existing group
      this.positions.set(block, { g: this.groups.length - 1, b: lastGroup.blocks.length });
      lastGroup.blocks.push(block);
    } else {
      // Different category - create new group
      this.positions.set(block, { g: this.groups.length, b: 0 });
      this.groups.push({ category, blocks: [block] });
    }
    this.journalAdds.add(block);
  }

  /** Journal an append to a text/thinking block. Call before mutating it. */
  private noteAppend(block: TextRenderBlock | ThinkingRenderBlock): void {
    if (this.journalAdds.has(block) || this.journalEdits.has(block)) return;
    this.journalEdits.set(block, { kind: 'append', from: streamedText(block).length });
  }

  /** Journal a change to a block's non-text fields. A put ships the whole block. */
  private notePut(block: RenderingContentBlock): void {
    if (this.journalAdds.has(block)) return;
    this.journalEdits.set(block, { kind: 'put' });
  }

  /**
   * Get the last text block from the last text group, if any
   */
  private getLastTextBlock(): TextRenderBlock | null {
    const lastGroup = this.groups[this.groups.length - 1];
    if (lastGroup && lastGroup.category === 'text') {
      const lastBlock = lastGroup.blocks[lastGroup.blocks.length - 1];
      if (lastBlock && lastBlock.type === 'text') {
        return lastBlock;
      }
    }
    return null;
  }

  // --- Handler methods ---

  private handleThinkingStart(): void {
    // Create new thinking block and add to groups immediately
    const thinkingBlock: ThinkingRenderBlock = { type: 'thinking', thinking: '' };
    this.currentBlock = thinkingBlock;
    this.addBlockToGroups(thinkingBlock);
    this.lastEndedBlockType = null;
  }

  private handleThinkingDelta(content: string): void {
    const block = this.currentBlock;
    if (block?.type === 'thinking') {
      this.noteAppend(block);
      block.thinking += content;
    }
  }

  private handleThinkingEnd(): void {
    this.lastEndedBlockType = 'thinking';
    this.currentBlock = null;
  }

  private handleContentStart(): void {
    // Text block reuse strategy: if previous block was text, reuse it
    if (this.lastEndedBlockType === 'text') {
      const lastTextBlock = this.getLastTextBlock();
      if (lastTextBlock) {
        this.currentBlock = lastTextBlock;
        this.lastEndedBlockType = null;
        return;
      }
    }

    // Create new text block and add to groups
    const textBlock: TextRenderBlock = { type: 'text', text: '' };
    this.currentBlock = textBlock;
    this.addBlockToGroups(textBlock);
    this.lastEndedBlockType = null;
  }

  private handleContentDelta(content: string): void {
    const block = this.currentBlock;
    if (block?.type === 'text') {
      this.noteAppend(block);
      block.text += content;
    }
  }

  private handleContentEnd(): void {
    // Apply any pending citations to the current text block before ending
    const block = this.currentBlock;
    if (this.pendingCitations.length > 0 && block?.type === 'text') {
      this.noteAppend(block);
      block.text += this.renderCitationLinks(this.pendingCitations);
      this.pendingCitations = [];
    }
    this.lastEndedBlockType = 'text';
    this.currentBlock = null;
  }

  private handleWebSearchStart(id: string): void {
    // Create placeholder block with empty query - UI shows "Searching..." immediately
    const searchBlock: WebSearchRenderBlock = {
      type: 'web_search',
      id,
      query: '',
      results: [],
    };
    this.addBlockToGroups(searchBlock);
    this.webSearchMap.set(id, searchBlock);
    this.lastEndedBlockType = null;
  }

  private handleWebSearch(id: string, query: string): void {
    // Check if block already exists (from .start event)
    const existingBlock = this.webSearchMap.get(id);
    if (existingBlock) {
      // Update query on existing block
      this.notePut(existingBlock);
      existingBlock.query = query;
    } else {
      // Create new block (fallback for providers that send query immediately)
      const searchBlock: WebSearchRenderBlock = {
        type: 'web_search',
        id,
        query,
        results: [],
      };
      this.addBlockToGroups(searchBlock);
      this.webSearchMap.set(id, searchBlock);
    }
    this.lastEndedBlockType = null;
  }

  private handleWebSearchResult(toolUseId: string, title?: string, url?: string): void {
    const searchBlock = this.webSearchMap.get(toolUseId);
    if (searchBlock && title && url) {
      const result: WebSearchResult = { title, url };
      this.notePut(searchBlock);
      searchBlock.results.push(result);
    }
  }

  private handleWebFetchStart(id: string): void {
    // Create placeholder block with empty url - UI shows "Fetching..." immediately
    const fetchBlock: WebFetchRenderBlock = {
      type: 'web_fetch',
      url: '',
    };
    this.addBlockToGroups(fetchBlock);
    this.webFetchMap.set(id, fetchBlock);
    this.lastEndedBlockType = null;
  }

  private handleWebFetch(id: string, url: string): void {
    // Check if block already exists (from .start event)
    const existingBlock = this.webFetchMap.get(id);
    if (existingBlock) {
      // Update url on existing block
      this.notePut(existingBlock);
      existingBlock.url = url;
    } else {
      // Create new block (fallback for providers that send url immediately)
      const fetchBlock: WebFetchRenderBlock = {
        type: 'web_fetch',
        url,
      };
      this.addBlockToGroups(fetchBlock);
      this.webFetchMap.set(id, fetchBlock);
    }
    this.lastEndedBlockType = null;
  }

  private handleWebFetchResult(toolUseId: string, url: string, title?: string): void {
    const fetchBlock = this.webFetchMap.get(toolUseId);
    if (fetchBlock) {
      // Update the existing block with final result data
      this.notePut(fetchBlock);
      fetchBlock.url = url;
      if (title) {
        fetchBlock.title = title;
      }
    }
  }

  private handleFallback(fromModel?: string, toModel?: string): void {
    // Discrete inline notice — the request was handed to a different model.
    // Categorized as 'text', so it lands in the main message flow next to the
    // response that model produced.
    const fallbackBlock: FallbackRenderBlock = {
      type: 'fallback',
      ...(fromModel ? { fromModel } : {}),
      ...(toModel ? { toModel } : {}),
    };
    this.addBlockToGroups(fallbackBlock);
    this.lastEndedBlockType = null;
  }

  private handleNotify(chunk: Extract<StreamChunk, { type: 'notify' }>): void {
    // Loop-side SDK notification (claude-agent). Categorized as 'text', so it
    // renders inline and splits any surrounding backstage (thinking) group
    // instead of disappearing into the accordion.
    const notifyBlock: NotifyRenderBlock = {
      type: 'notify',
      text: chunk.text,
      ...(chunk.key ? { key: chunk.key } : {}),
      ...(chunk.priority ? { priority: chunk.priority } : {}),
      ...(chunk.color ? { color: chunk.color } : {}),
    };
    this.addBlockToGroups(notifyBlock);
    this.lastEndedBlockType = null;
  }

  private handleUnknownBlock(chunk: Extract<StreamChunk, { type: 'unknown_block' }>): void {
    // Generic raw dump of a claude-agent block we have no dedicated renderer
    // for — lands in the backstage group as a collapsible JSON view.
    const unknownBlock: UnknownBlockRenderBlock = {
      type: 'unknown_block',
      blockType: chunk.blockType,
      ...(chunk.name ? { name: chunk.name } : {}),
      ...(chunk.id ? { id: chunk.id } : {}),
      json: chunk.json,
    };
    this.addBlockToGroups(unknownBlock);
    this.lastEndedBlockType = null;
  }

  private handleToolUse(id: string, name: string, input: Record<string, unknown>): void {
    const toolUseBlock: ToolUseRenderBlock = {
      type: 'tool_use',
      id,
      name,
      input,
      // Populate icon during streaming if callback provided
      icon: this.options.getToolIcon?.(name),
    };
    this.addBlockToGroups(toolUseBlock);
    this.lastEndedBlockType = null;
  }

  private handleToolResult(chunk: Extract<StreamChunk, { type: 'tool_result' }>): void {
    const isError = chunk.isError ?? false;
    const meta = this.options.getToolResultMeta?.(chunk.name, chunk.content, isError);
    const toolResultBlock: ToolResultRenderBlock = {
      type: 'tool_result',
      name: chunk.name,
      tool_use_id: chunk.tool_use_id,
      content: chunk.content,
      is_error: isError,
      status: isError ? 'error' : 'complete',
      icon: meta?.icon ?? (isError ? '❌' : '✅'),
      renderedContent: meta?.renderedContent ?? chunk.content,
      ...(chunk.renderingGroups ? { renderingGroups: chunk.renderingGroups } : {}),
      ...(chunk.tokenTotals ? { tokenTotals: chunk.tokenTotals } : {}),
    };
    this.addBlockToGroups(toolResultBlock);
    this.toolResultMap.set(chunk.tool_use_id, toolResultBlock);
    this.lastEndedBlockType = null;
  }

  /**
   * Patch an already-emitted tool_result block when the claude-agent SDK
   * delivered a truncated/error payload to the model. No-op if the block isn't
   * found (the annotation can outlive a non-rendered result).
   */
  private handleToolResultAnnotation(
    toolUseId: string,
    modelDelivery: { status: 'truncated' | 'error' | 'replaced' | 'partial'; detail?: string }
  ): void {
    const block = this.toolResultMap.get(toolUseId);
    if (block) {
      this.notePut(block);
      block.modelDelivery = modelDelivery;
    }
  }

  private handleCitation(url: string, title?: string, citedText?: string): void {
    // Store citation - will be rendered when text block ends
    this.pendingCitations.push({ url, title, citedText });
  }

  /**
   * Render pending citations as HTML anchor tags.
   */
  private renderCitationLinks(
    citations: Array<{ url: string; title?: string; citedText?: string }>
  ): string {
    return citations
      .map(c => {
        const href = this.escapeHtmlAttr(c.url);
        const title = this.escapeHtmlAttr(c.title || '');
        const cited = this.escapeHtmlAttr(c.citedText || '');
        return `<a href="${href}" target="_blank" rel="noopener noreferrer" title="${title}" data-cited="${cited}" class="citation-link">src</a>`;
      })
      .join(', ');
  }

  /**
   * Finalize the assembled content for storage: new groups, copies of the
   * text/thinking/web_search/web_fetch/error blocks, other blocks shared.
   * Applies any pending citations to the current text block.
   * This method does not modify the assembler's internal state.
   */
  finalize(): RenderingBlockGroup[] {
    // Deep copy groups
    const resultGroups: RenderingBlockGroup[] = this.groups.map(group => ({
      category: group.category,
      blocks: group.blocks.map(block => {
        if (block.type === 'text') {
          // Deep copy text block - may have citations appended
          return { ...block };
        }
        if (block.type === 'thinking') {
          return { ...block };
        }
        if (block.type === 'web_search') {
          return { ...block, results: [...block.results] };
        }
        if (block.type === 'web_fetch') {
          return { ...block };
        }
        if (block.type === 'error') {
          return { ...block };
        }
        return block;
      }),
    }));

    // Apply any pending citations to the last text block
    if (this.pendingCitations.length > 0) {
      const citationLinks = this.pendingCitations
        .map(c => {
          const href = this.escapeHtmlAttr(c.url);
          const title = this.escapeHtmlAttr(c.title || '');
          const cited = this.escapeHtmlAttr(c.citedText || '');
          return `<a href="${href}" target="_blank" rel="noopener noreferrer" title="${title}" data-cited="${cited}" class="citation-link">src</a>`;
        })
        .join(', ');

      // Find last text block and append citations
      for (let i = resultGroups.length - 1; i >= 0; i--) {
        const group = resultGroups[i];
        if (group.category === 'text') {
          for (let j = group.blocks.length - 1; j >= 0; j--) {
            const block = group.blocks[j];
            if (block.type === 'text') {
              (block as TextRenderBlock).text += citationLinks;
              return resultGroups;
            }
          }
        }
      }
    }

    return resultGroups;
  }

  /**
   * Escape HTML attribute value, including markdown/math special characters.
   * Uses HTML entities to prevent markdown parser from interpreting them.
   */
  private escapeHtmlAttr(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\$/g, '&#36;')
      .replace(/\*/g, '&#42;')
      .replace(/_/g, '&#95;')
      .replace(/`/g, '&#96;')
      .replace(/\[/g, '&#91;')
      .replace(/\]/g, '&#93;');
  }
}

function streamedText(block: RenderingContentBlock): string {
  if (block.type === 'text') return block.text;
  if (block.type === 'thinking') return block.thinking;
  return '';
}
