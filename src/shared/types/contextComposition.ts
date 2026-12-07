import type { ContextCategoryId } from './session';

/** Which stored request a composition describes: the execution scope, its turn directory and the request id. */
export interface ContextRequestRef {
  scopeId: string;
  turnKey: string;
  requestId: string;
}

/**
 * What a composition row is. Categories hold groups or items; a group (a turn, an MCP server, the skill catalog, a
 * deferred source) holds items; items are what the request actually carried.
 */
export type ContextNodeKind =
  | 'category'
  | 'segment'
  | 'skill'
  | 'skill-entry'
  | 'skill-catalog'
  | 'tool'
  | 'mcp-server'
  | 'deferred-source'
  | 'summary'
  | 'turn'
  | 'user-message'
  | 'assistant-text'
  | 'thinking'
  | 'tool-call'
  | 'tool-result'
  | 'image'
  | 'request-tail';

/**
 * One row of a context composition. `name` is the row's own name when it has one the user knows (a tool, a skill, an
 * instruction file, an MCP server, a prompt section heading); the renderer localizes everything else from `kind`.
 */
export interface ContextNode {
  /** Unique within the composition; used to read a node's full text. */
  id: string;
  kind: ContextNodeKind;
  category: ContextCategoryId;
  tokens: number;
  name?: string;
  /** The prompt segment id a segment row stands for, so known sections get a localized name. */
  segmentId?: string;
  scope?: 'builtin' | 'user' | 'project' | 'runtime';
  /** Items a group or category holds, when that number means something (tools, messages, skills). */
  count?: number;
  /** The start of the row's text, at most `CONTEXT_NODE_PREVIEW_CHARS` characters. */
  preview?: string;
  /** The row's full text is longer than its preview and can be read page by page. */
  hasMore?: boolean;
  /** A tool result whose full output was stored as an artifact; the window carries a summary of `originalBytes`. */
  offloadedBytes?: number;
  /** Width and height are absent when the image header could not be read. */
  image?: { mimeType: string; bytes: number; width?: number; height?: number };
  /** The 1-based turn a turn row stands for. */
  turn?: number;
  children?: ContextNode[];
}

/** What one stored request carried, item by item, with tokens scaled to what the provider reported when it did. */
export interface ContextComposition {
  request: ContextRequestRef;
  createdAt: string;
  agentId: string | null;
  providerId: string;
  modelId: string;
  /** Tokens that occupy the window: the provider's input count when reported, otherwise the estimate. */
  occupiedTokens: number;
  promptBudgetTokens: number | null;
  contextWindowTokens: number | null;
  /** True when the item tokens were scaled to the provider's reported input; false while they are estimates. */
  calibrated: boolean;
  /** The Agents the `subagent` tool may delegate to in this request. */
  delegates: string[];
  categories: ContextNode[];
}

export const CONTEXT_NODE_PREVIEW_CHARS = 600;
export const CONTEXT_NODE_TEXT_PAGE_CHARS = 64 * 1024;

export interface ContextCompositionRequest {
  sessionId: string;
  /** Omitted: the session's latest own request. */
  request?: ContextRequestRef;
}

export interface ContextNodeTextRequest {
  sessionId: string;
  request: ContextRequestRef;
  nodeId: string;
  offset: number;
}

export interface ContextNodeTextPage {
  text: string;
  offset: number;
  total: number;
}
