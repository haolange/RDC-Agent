import path from 'path';
import { charsToTokens } from '@shared/utils/tokens';
import { CONTEXT_NODE_PREVIEW_CHARS } from '@shared/types/contextComposition';
import { CONTEXT_CATEGORY_IDS } from '@shared/types/session';
import { parseMcpPrefixedName } from '../agent/mcpToolNames';
import { composeConversation, type MessagePiece } from './contextCompositionConversation';
import { finalizeComposition, type CompositionDraft } from './contextCompositionDraft';
import type { ContextNode } from '@shared/types/contextComposition';
import type { ContextCategoryId, ContextUsageBreakdownEntry } from '@shared/types/session';
import type { PromptSegment, RequestCompositionFacts } from '@shared/types/rdcRuntime';

export interface CompositionTool {
  name: string;
  description: string;
  parameters: unknown;
}

/** Everything one request carried, as the composition reads it; the same shape whether live or read back. */
export interface ContextCompositionInput {
  segments: readonly PromptSegment[];
  tools: readonly CompositionTool[];
  /** The request's messages, each as its composition piece (`messagePiece`). */
  conversation: readonly MessagePiece[];
  facts: RequestCompositionFacts;
  countText: (text: string) => number;
  /** The provider's input token count for this request; when present the items are scaled to it. */
  reportedInputTokens?: number;
}

export interface ComposedContext {
  categories: ContextNode[];
  occupiedTokens: number;
  calibrated: boolean;
  /** Every item's full text by node id, for reading a node page by page. */
  texts: ReadonlyMap<string, string>;
}

type CategoryDraft = Omit<CompositionDraft, 'children'> & { children: CompositionDraft[] };

const SEGMENT_CATEGORY: Record<PromptSegment['kind'], ContextCategoryId> = {
  'core-contract': 'system_prompt',
  'agent-profile': 'system_prompt',
  'scoped-instruction': 'instructions',
  'preloaded-skill': 'skills',
  'skill-catalog': 'skills',
  'tool-capability': 'runtime_context',
  'runtime-fact': 'runtime_context',
  'plan-revision': 'runtime_context',
  'delegation-capsule': 'runtime_context',
};

const CATALOG_ENTRY = /^- ([^:\s]+): .*$/u;

/** A prompt section's own heading, without its leading `#` and any `Kind ·` prefix. */
function headingOf(content: string): string | undefined {
  const line = content.split('\n').find((value) => value.startsWith('# '));
  if (!line) return undefined;
  const heading = line.slice(2).trim();
  const dot = heading.indexOf(' · ');
  return dot >= 0 ? heading.slice(dot + 3).trim() : heading;
}

function previewOf(text: string): Pick<CompositionDraft, 'preview' | 'hasMore'> {
  return text.length > CONTEXT_NODE_PREVIEW_CHARS
    ? { preview: text.slice(0, CONTEXT_NODE_PREVIEW_CHARS), hasMore: true }
    : { preview: text };
}

function segmentName(segment: PromptSegment): string {
  switch (segment.kind) {
    case 'agent-profile':
      return segment.id.replace(/^agent:/u, '');
    case 'scoped-instruction':
      return path.basename(segment.sourcePath);
    default:
      return headingOf(segment.content) ?? segment.id.replace(/^[a-z]+:/u, '');
  }
}

function catalogDraft(segment: PromptSegment, countText: (text: string) => number): CompositionDraft {
  const lines = segment.content.split('\n');
  const entries = lines.filter((line) => CATALOG_ENTRY.test(line));
  const header = lines.filter((line) => !CATALOG_ENTRY.test(line)).join('\n');
  return {
    id: `skills/${segment.id}`,
    kind: 'skill-catalog',
    category: 'skills',
    own: countText(header),
    count: entries.length,
    children: entries.map((line) => ({
      id: `skills/${segment.id}/${CATALOG_ENTRY.exec(line)![1]}`,
      kind: 'skill-entry',
      category: 'skills',
      name: CATALOG_ENTRY.exec(line)![1],
      own: countText(line),
      text: line,
      ...previewOf(line),
    })),
  };
}

function segmentDraft(segment: PromptSegment, countText: (text: string) => number): CompositionDraft {
  if (segment.kind === 'skill-catalog') return catalogDraft(segment, countText);
  const category = SEGMENT_CATEGORY[segment.kind];
  return {
    id: `${category}/${segment.id}`,
    kind: segment.kind === 'preloaded-skill' ? 'skill' : 'segment',
    category,
    name: segmentName(segment),
    segmentId: segment.id,
    scope: segment.scope,
    own: countText(segment.content),
    text: segment.content,
    ...previewOf(segment.content),
  };
}

/** `server` and `tool` of an `mcp__<server>__<tool>` name. */
function mcpToolParts(name: string): { server: string; tool: string } | null {
  const parsed = parseMcpPrefixedName(name);
  return parsed ? { server: parsed.serverId, tool: parsed.toolName } : null;
}

function toolDraft(tool: CompositionTool, category: ContextCategoryId, countText: (text: string) => number) {
  const wire = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters });
  const text = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }, null, 2);
  const mcp = category === 'mcp_tools' ? mcpToolParts(tool.name) : null;
  return {
    id: `${category}/${tool.name}`,
    kind: 'tool' as const,
    category,
    name: mcp?.tool ?? tool.name,
    own: countText(wire),
    text,
    // The preview is the description; the full text is the whole schema the request sent.
    preview: tool.description.slice(0, CONTEXT_NODE_PREVIEW_CHARS),
    hasMore: true,
  };
}

/** Items grouped under one row per MCP server, keyed by the server's decoded name. */
function byServer(drafts: CompositionDraft[], names: string[], category: ContextCategoryId): CompositionDraft[] {
  const groups = new Map<string, CompositionDraft[]>();
  drafts.forEach((draft, index) => {
    const server = mcpToolParts(names[index]!)?.server ?? names[index]!;
    groups.set(server, [...(groups.get(server) ?? []), draft]);
  });
  return [...groups.entries()].map(([server, children]) => ({
    id: `${category}/server:${server}`,
    kind: 'mcp-server',
    category,
    name: server,
    own: 0,
    count: children.length,
    children,
  }));
}

function deferredDrafts(facts: RequestCompositionFacts): CompositionDraft[] {
  const tool = (entry: RequestCompositionFacts['deferredTools'][number]): CompositionDraft => ({
    id: `deferred_tools/${entry.name}`,
    kind: 'tool',
    category: 'deferred_tools',
    name: entry.source === 'mcp' ? (mcpToolParts(entry.name)?.tool ?? entry.name) : entry.name,
    own: charsToTokens(entry.chars),
  });
  const builtin = facts.deferredTools.filter((entry) => entry.source === 'builtin');
  const mcp = facts.deferredTools.filter((entry) => entry.source === 'mcp');
  return [
    ...(builtin.length
      ? [
          {
            id: 'deferred_tools/source:builtin',
            kind: 'deferred-source' as const,
            category: 'deferred_tools' as const,
            name: 'builtin',
            own: 0,
            count: builtin.length,
            children: builtin.map(tool),
          },
        ]
      : []),
    ...byServer(
      mcp.map(tool),
      mcp.map((entry) => entry.name),
      'deferred_tools',
    ),
  ];
}

function toolCategory(name: string): ContextCategoryId {
  if (name === 'subagent') return 'subagents';
  return name.startsWith('mcp__') ? 'mcp_tools' : 'tools';
}

/** What a category's count stands for: turns in the conversation, items everywhere else. */
function categoryCount(id: ContextCategoryId, children: readonly CompositionDraft[]): number {
  if (id === 'conversation') return children.filter((child) => child.kind === 'turn').length;
  const leaves = (drafts: readonly CompositionDraft[]): number =>
    drafts.reduce((total, draft) => total + (draft.children ? leaves(draft.children) : 1), 0);
  return leaves(children);
}

function categoryDrafts(input: ContextCompositionInput): CategoryDraft[] {
  const { countText } = input;
  const items = new Map<ContextCategoryId, CompositionDraft[]>(CONTEXT_CATEGORY_IDS.map((id) => [id, []]));
  for (const segment of input.segments) {
    const draft = segmentDraft(segment, countText);
    items.get(draft.category)!.push(draft);
  }
  const mcpTools = input.tools.filter((tool) => toolCategory(tool.name) === 'mcp_tools');
  for (const tool of input.tools.filter((value) => toolCategory(value.name) !== 'mcp_tools')) {
    items.get(toolCategory(tool.name))!.push(toolDraft(tool, toolCategory(tool.name), countText));
  }
  items.get('mcp_tools')!.push(
    ...byServer(
      mcpTools.map((tool) => toolDraft(tool, 'mcp_tools', countText)),
      mcpTools.map((tool) => tool.name),
      'mcp_tools',
    ),
  );
  const conversation = composeConversation(input.conversation);
  items.get('runtime_context')!.push(...conversation.requestTail);
  items.get('conversation')!.push(...conversation.items);
  items.get('deferred_tools')!.push(...deferredDrafts(input.facts));
  return CONTEXT_CATEGORY_IDS.map((id) => ({
    id,
    kind: 'category' as const,
    category: id,
    own: 0,
    count: categoryCount(id, items.get(id)!),
    children: items.get(id)!,
  })).filter((draft) => draft.children.length > 0);
}

/**
 * What one request carried, item by item. Items are counted with `countText`; when the provider reported the
 * request's input tokens, every item that occupies the window is scaled so they add up to exactly that number.
 * Deferred tool schemas were not sent and keep their estimate.
 */
export function composeContext(input: ContextCompositionInput): ComposedContext {
  return finalizeComposition(categoryDrafts(input), input.reportedInputTokens);
}

/** The composition's categories as breakdown entries, with the rest of the prompt budget as free space. */
export function summarizeComposition(
  composed: Pick<ComposedContext, 'categories' | 'occupiedTokens'>,
  promptBudgetTokens: number | null,
): ContextUsageBreakdownEntry[] {
  return [
    ...composed.categories.map((node) => ({
      id: node.category,
      tokens: node.tokens,
      ...(node.count !== undefined ? { count: node.count } : {}),
    })),
    ...(promptBudgetTokens
      ? [{ id: 'free' as const, tokens: Math.max(0, promptBudgetTokens - composed.occupiedTokens) }]
      : []),
  ];
}
