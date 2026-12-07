import { describe, expect, it } from 'vitest';
import { buildMcpPrefixedName } from '../agent/mcpToolNames';
import { composeContext, summarizeComposition, type ContextCompositionInput } from './contextComposition';
import { messagePiece, type CompositionMessage } from './contextCompositionConversation';
import type { ContextNode } from '@shared/types/contextComposition';
import type { PromptSegment } from '@shared/types/rdcRuntime';

/** One token per character keeps every expected number readable. */
const countText = (text: string) => text.length;

function segment(fields: Pick<PromptSegment, 'id' | 'kind' | 'content'> & Partial<PromptSegment>): PromptSegment {
  return {
    scope: 'builtin',
    sourcePath: `builtin://${fields.id}`,
    sourceHash: 'hash',
    precedence: 0,
    stability: 'stable',
    tokenEstimate: 0,
    ...fields,
  };
}

const input = ({
  messages = [],
  ...fields
}: Partial<ContextCompositionInput> & { messages?: CompositionMessage[] }): ContextCompositionInput => ({
  segments: [],
  tools: [],
  conversation: messages.map((message) => messagePiece(message, countText)),
  facts: { deferredTools: [], delegates: [] },
  countText,
  ...fields,
});

const category = (categories: ContextNode[], id: string) => categories.find((node) => node.category === id);
const leaves = (nodes: readonly ContextNode[]): ContextNode[] =>
  nodes.flatMap((node) => (node.children ? leaves(node.children) : [node]));

describe('composeContext', () => {
  it('files each prompt section under its category, named by what the user knows it as', () => {
    const { categories } = composeContext(
      input({
        segments: [
          segment({ id: 'core', kind: 'core-contract', content: '# Core · Working rules\nrules' }),
          segment({ id: 'agent:debugger', kind: 'agent-profile', content: 'profile' }),
          segment({
            id: 'instruction:project',
            kind: 'scoped-instruction',
            scope: 'project',
            sourcePath: '/work/game/AGENTS.md',
            content: 'project rules',
          }),
          segment({ id: 'runtime:permission', kind: 'runtime-fact', scope: 'runtime', content: 'permission facts' }),
          segment({ id: 'capsule', kind: 'delegation-capsule', content: 'capsule' }),
        ],
      }),
    );
    expect(category(categories, 'system_prompt')?.children?.map((node) => node.name)).toEqual([
      'Working rules',
      'debugger',
    ]);
    expect(category(categories, 'instructions')?.children?.[0]).toMatchObject({ name: 'AGENTS.md', scope: 'project' });
    expect(category(categories, 'runtime_context')?.children?.map((node) => node.segmentId)).toEqual([
      'runtime:permission',
      'capsule',
    ]);
  });

  it('splits the skill catalog into one row per listed skill', () => {
    const catalog =
      'Skills you can load:\n- shader-review: Review shaders [project]\n- pass-diff: Compare passes [builtin]';
    const { categories } = composeContext(
      input({ segments: [segment({ id: 'skills:catalog', kind: 'skill-catalog', content: catalog })] }),
    );
    const group = category(categories, 'skills')!.children![0]!;
    expect(group).toMatchObject({ kind: 'skill-catalog', count: 2 });
    expect(group.children?.map((node) => node.name).sort()).toEqual(['pass-diff', 'shader-review']);
    expect(category(categories, 'skills')!.count).toBe(2);
  });

  it('groups MCP tools under their server and keeps subagent and builtin tools apart', () => {
    const tool = (name: string) => ({ name, description: `${name} tool`, parameters: { type: 'object' } });
    const { categories } = composeContext(
      input({
        tools: [
          tool('shell'),
          tool('subagent'),
          tool(buildMcpPrefixedName('docs', 'search')),
          tool(buildMcpPrefixedName('docs', 'fetch')),
        ],
      }),
    );
    expect(category(categories, 'tools')?.children?.map((node) => node.name)).toEqual(['shell']);
    expect(category(categories, 'subagents')?.children?.map((node) => node.name)).toEqual(['subagent']);
    const server = category(categories, 'mcp_tools')!.children![0]!;
    expect(server).toMatchObject({ kind: 'mcp-server', name: 'docs', count: 2 });
    expect(server.children?.map((node) => node.name).sort()).toEqual(['fetch', 'search']);
  });

  it('reads the conversation as summary then turns, attaching bridged images to the tool result before them', () => {
    const { categories } = composeContext(
      input({
        messages: [
          { role: 'user', content: 'Earlier work, summarized.', derivedContext: { kind: 'compaction' } },
          { role: 'user', content: 'Why is the hair black?\nDetails follow.' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking' },
              { type: 'text', text: 'Looking.' },
              { type: 'toolCall', id: 'c1', name: 'rdc_probe', arguments: { eid: 42 } },
            ],
          },
          {
            role: 'toolResult',
            toolCallId: 'c1',
            toolName: 'rdc_probe',
            content: [{ type: 'text', text: 'summary of a long output' }],
            details: { artifactized: true, bytes: 90_000 },
          },
          {
            role: 'user',
            hostOrigin: 'tool-images',
            content: [{ type: 'image', mimeType: 'image/png', byteLength: 4000, width: 1536, height: 1024 }],
          },
          { role: 'user', hostOrigin: 'request-tail', content: 'Continue within the turn budget.' },
        ],
      }),
    );
    const conversation = category(categories, 'conversation')!;
    expect(conversation.count).toBe(1);
    expect(conversation.children?.map((node) => node.kind)).toEqual(['summary', 'turn']);
    const turn = conversation.children![1]!;
    expect(turn.name).toBe('Why is the hair black?');
    expect(turn.children?.map((node) => node.kind)).toEqual([
      'user-message',
      'assistant-text',
      'tool-call',
      'tool-result',
    ]);
    const result = turn.children![3]!;
    expect(result).toMatchObject({ name: 'rdc_probe', offloadedBytes: 90_000 });
    // A redacted image is counted from the dimensions its snapshot kept, not from its length.
    expect(result.children).toMatchObject([{ kind: 'image', tokens: 1536, image: { width: 1536, height: 1024 } }]);
    expect(category(categories, 'runtime_context')?.children?.map((node) => node.kind)).toEqual(['request-tail']);
  });

  it('names an MCP tool call and its result by server and tool, not by the encoded wire name', () => {
    const wireName = buildMcpPrefixedName('docs', 'search');
    const { categories } = composeContext(
      input({
        messages: [
          { role: 'user', content: 'Find the shader docs.' },
          { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: wireName, arguments: { q: 'hair' } }] },
          { role: 'toolResult', toolCallId: 'c1', toolName: wireName, content: [{ type: 'text', text: 'Two pages.' }] },
        ],
      }),
    );
    const turn = category(categories, 'conversation')!.children![0]!;
    expect(turn.children?.filter((node) => node.kind !== 'user-message').map((node) => node.name)).toEqual([
      'docs/search',
      'docs/search',
    ]);
  });

  it('scales the items that occupy the window to the reported input exactly, leaving deferred schemas unscaled', () => {
    const composed = composeContext(
      input({
        segments: [
          segment({ id: 'core', kind: 'core-contract', content: 'x'.repeat(333) }),
          segment({ id: 'agent:general', kind: 'agent-profile', content: 'y'.repeat(111) }),
        ],
        messages: [{ role: 'user', content: 'z'.repeat(77) }],
        facts: {
          deferredTools: [{ name: buildMcpPrefixedName('docs', 'search'), source: 'mcp', chars: 400 }],
          delegates: [],
        },
        reportedInputTokens: 1000,
      }),
    );
    expect(composed.calibrated).toBe(true);
    expect(composed.occupiedTokens).toBe(1000);
    const occupying = composed.categories.filter((node) => node.category !== 'deferred_tools');
    expect(leaves(occupying).reduce((total, node) => total + node.tokens, 0)).toBe(1000);
    expect(composed.categories.at(-1)).toMatchObject({ category: 'deferred_tools', tokens: 100 });
    expect(summarizeComposition(composed, 1500).at(-1)).toEqual({ id: 'free', tokens: 500 });
  });

  it('keeps every item readable in full by its id', () => {
    const long = 'w'.repeat(2000);
    const composed = composeContext(
      input({ segments: [segment({ id: 'core', kind: 'core-contract', content: long })] }),
    );
    const row = category(composed.categories, 'system_prompt')!.children![0]!;
    expect(row.hasMore).toBe(true);
    expect(row.preview?.length).toBeLessThan(long.length);
    expect(composed.texts.get(row.id)).toBe(long);
  });
});
